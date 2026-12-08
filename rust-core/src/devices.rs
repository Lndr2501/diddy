//! Device management on the native session (#312): the account's own devices
//! with their trust state, renaming, and deleting with the server's
//! user-interactive auth (UIA).
//!
//! Deleting devices always needs UIA. The page calls [`backend_delete_devices`]
//! twice: the first call (no `auth`) answers `{ "deleted": false, "uia": … }`
//! with the server's flows and session; the second carries the password and
//! that session. The password only lives in the argument of that call: it is
//! never stored, logged, or part of an error response. Recovery status, key recovery and cross-signing are
//! `backend_encryption_state`, `backend_recover` and
//! `backend_bootstrap_cross_signing` in `backend.rs`.

use matrix_sdk::ruma::api::client::uiaa::{AuthData, Password as UiaPassword, UiaaInfo, UserIdentifier};
use matrix_sdk::ruma::OwnedDeviceId;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::backend::{client_of, BackendState};
use crate::command_error::{error_kind_label, ApiFailure, CommandError};

/// One of the account's devices, as the devices list shows it.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    device_id: String,
    display_name: Option<String>,
    /// Signed by the account's own cross-signing identity (the same check as
    /// `deviceVerified` of `backend_encryption_state`; the SDK's local trust
    /// would make the current device always "verified"). Unknown devices
    /// count as not verified.
    verified: bool,
    /// Milliseconds since the epoch, when the server knows.
    last_seen_ts: Option<u64>,
    last_seen_ip: Option<String>,
    /// The device this session runs on.
    is_current: bool,
}

/// The password step of the UIA round trip. Never `Debug`-printed or logged.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceAuth {
    pub password: String,
    /// The `session` of the first call's `uia` answer.
    #[serde(default)]
    pub session: Option<String>,
}

/// The own devices, from the server, with the local trust state.
pub async fn backend_devices(state: &BackendState) -> Result<Vec<DeviceInfo>, String> {
    let client = client_of(state)?;
    let response = client.devices().await.map_err(|e| format!("devices: {e}"))?;
    let current = client.device_id().map(|id| id.to_string());
    let user = client.user_id().map(ToOwned::to_owned);
    let encryption = client.encryption();
    let mut devices = Vec::with_capacity(response.devices.len());
    for device in response.devices {
        // Not tracked (yet) or the store is busy: unknown, so not verified.
        let verified = match &user {
            Some(user) => matches!(
                encryption.get_device(user, &device.device_id).await,
                Ok(Some(known)) if known.is_cross_signed_by_owner()
            ),
            None => false,
        };
        let is_current = current.as_deref() == Some(device.device_id.as_str());
        devices.push(DeviceInfo {
            device_id: device.device_id.to_string(),
            display_name: device.display_name,
            verified,
            last_seen_ts: device.last_seen_ts.map(|ts| u64::from(ts.0)),
            last_seen_ip: device.last_seen_ip,
            is_current,
        });
    }
    Ok(devices)
}

/// Sets the display name of one of the own devices.
pub async fn backend_rename_device(state: &BackendState, device_id: &str, display_name: &str) -> Result<(), String> {
    let device_id = device_id.trim();
    if device_id.is_empty() {
        return Err("device id must not be empty".to_string());
    }
    let client = client_of(state)?;
    client
        .rename_device(&OwnedDeviceId::from(device_id), display_name)
        .await
        .map_err(|e| format!("rename device: {e}"))?;
    Ok(())
}

/// Deletes devices (signs them out). Without `auth` the server answers with
/// its UIA flows: `{ "deleted": false, "uia": { flows, session, … } }`. With
/// the password and that session the devices are deleted:
/// `{ "deleted": true }`. A wrong password answers `uia` again (with the
/// server's error); the current device cannot be deleted here — that is a
/// logout.
pub async fn backend_delete_devices(
    state: &BackendState,
    device_ids: &[String],
    auth: Option<DeviceAuth>,
) -> Result<Value, CommandError> {
    let client = client_of(state)?;
    let mut ids: Vec<OwnedDeviceId> = Vec::new();
    for id in device_ids.iter().map(|id| id.trim()).filter(|id| !id.is_empty()) {
        let id = OwnedDeviceId::from(id);
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    if ids.is_empty() {
        return Err("no devices given".to_string().into());
    }
    if client.device_id().is_some_and(|own| ids.iter().any(|id| id.as_str() == own.as_str())) {
        return Err("the current device cannot be deleted here, log out instead".to_string().into());
    }
    let user = client.user_id().ok_or_else(|| "backend not started".to_string())?;
    let auth_data = auth.as_ref().map(|auth| password_auth(user.as_str(), auth));
    match client.delete_devices(&ids, auth_data).await {
        Ok(_) => Ok(json!({ "deleted": true })),
        Err(error) => {
            if let Some(uia) = error
                .as_uiaa_response()
                .and_then(|info| uia_challenge(info, auth.as_ref()))
            {
                return Ok(json!({ "deleted": false, "uia": uia }));
            }
            Err(ApiFailure::sdk("unknown", "Could not delete the devices", false, &error.into()).into())
        }
    }
}

pub(crate) fn password_auth(user: &str, auth: &DeviceAuth) -> AuthData {
    let mut password = UiaPassword::new(UserIdentifier::UserIdOrLocalpart(user.to_owned()), auth.password.clone());
    password.session = auth.session.clone();
    AuthData::Password(password)
}

/// Only the fields the password flow needs. UIA params and free-form errors
/// are arbitrary server data and may contain a copy of the credential.
pub(crate) fn uia_challenge(info: &UiaaInfo, auth: Option<&DeviceAuth>) -> Option<Value> {
    let echoes_password = |text: &str| {
        auth.is_some_and(|auth| {
            let password = auth.password.trim();
            !password.is_empty() && text.contains(password)
        })
    };
    if info.session.as_deref().is_some_and(echoes_password) {
        return None;
    }
    let flows = info.flows.iter().map(|flow| {
        let stages = flow.stages.iter().map(|stage| match stage.as_str() {
            "m.login.password" | "m.login.sso" | "m.login.dummy" | "m.login.email.identity"
            | "m.login.msisdn" | "m.login.recaptcha" | "m.login.registration_token" | "m.login.terms" => stage.as_str(),
            _ => "unsupported",
        }).collect::<Vec<_>>();
        json!({ "stages": stages })
    }).collect::<Vec<_>>();
    let mut answer = json!({ "flows": flows, "session": info.session });
    if let Some(error) = &info.auth_error {
        answer["status"] = json!(401);
        if let Some(errcode) = error_kind_label(&error.kind) {
            answer["errcode"] = json!(errcode);
        }
        answer["error"] = json!("The homeserver rejected authentication");
    }
    Some(answer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use matrix_sdk::authentication::matrix::MatrixSession;
    use matrix_sdk::{Client, SessionMeta, SessionTokens};

    /// One canned answer: matched by `METHOD` and a path fragment, consumed
    /// in order (the last one repeats).
    struct Route {
        method: &'static str,
        path: &'static str,
        bodies: VecDeque<(u16, Value)>,
    }

    /// A small homeserver stand-in with per-route status codes (the shared
    /// mock in backend.rs answers 200 only; UIA needs 401). Records
    /// `METHOD path body` of every request.
    struct Mock {
        url: String,
        stop: Arc<AtomicBool>,
        requests: Arc<Mutex<Vec<String>>>,
    }

    impl Mock {
        fn start(routes: Vec<Route>) -> Self {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("port");
            let port = listener.local_addr().unwrap().port();
            listener.set_nonblocking(true).unwrap();
            let routes = Arc::new(Mutex::new(routes));
            let stop = Arc::new(AtomicBool::new(false));
            let requests = Arc::new(Mutex::new(Vec::new()));
            let (t_stop, t_requests) = (stop.clone(), requests.clone());
            std::thread::spawn(move || {
                while !t_stop.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            stream.set_nonblocking(false).ok();
                            serve(&mut stream, &routes, &t_requests);
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self { url: format!("http://127.0.0.1:{port}"), stop, requests }
        }

        fn requests(&self) -> Vec<String> {
            self.requests.lock().unwrap_or_else(|e| e.into_inner()).clone()
        }
    }

    impl Drop for Mock {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
        }
    }

    fn serve(stream: &mut std::net::TcpStream, routes: &Mutex<Vec<Route>>, requests: &Mutex<Vec<String>>) {
        stream.set_read_timeout(Some(Duration::from_millis(500))).ok();
        let mut head: Vec<u8> = Vec::new();
        let mut chunk = [0u8; 4096];
        let head_end = loop {
            match stream.read(&mut chunk) {
                Ok(0) | Err(_) => break None,
                Ok(n) => {
                    head.extend_from_slice(&chunk[..n]);
                    if let Some(pos) = head.windows(4).position(|w| w == b"\r\n\r\n") {
                        break Some(pos + 4);
                    }
                }
            }
        };
        let head_str = String::from_utf8_lossy(&head).into_owned();
        let mut first = head_str.lines().next().unwrap_or("").split_whitespace();
        let (method, path) = (first.next().unwrap_or("?").to_owned(), first.next().unwrap_or("/").to_owned());
        if let Some(end) = head_end {
            let length: usize = head_str
                .lines()
                .find(|l| l.to_ascii_lowercase().starts_with("content-length:"))
                .and_then(|l| l.split_once(':').and_then(|(_, v)| v.trim().parse().ok()))
                .unwrap_or(0);
            let mut body = head[end..].to_vec();
            while body.len() < length {
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => body.extend_from_slice(&chunk[..n]),
                }
            }
            requests
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(format!("{method} {path} {}", String::from_utf8_lossy(&body)));
        }
        let (status, body): (u16, Value) = if path.contains("/versions") {
            (200, json!({ "versions": ["v1.11"], "unstable_features": {} }))
        } else {
            let mut routes = routes.lock().unwrap_or_else(|e| e.into_inner());
            match routes.iter_mut().find(|r| r.method == method && path.contains(r.path)) {
                Some(route) => {
                    if route.bodies.len() > 1 {
                        route.bodies.pop_front().unwrap()
                    } else {
                        route.bodies.front().cloned().unwrap_or((200, json!({})))
                    }
                }
                None => (200, json!({})),
            }
        };
        let json = serde_json::to_string(&body).unwrap();
        let reason = if status == 200 { "OK" } else { "Error" };
        let response = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}",
            json.len()
        );
        let _ = stream.write_all(response.as_bytes());
        let _ = stream.flush();
    }

    /// A route answering `status` with `body`.
    fn route(method: &'static str, path: &'static str, status: u16, body: Value) -> Route {
        routes_of(method, path, vec![(status, body)])
    }

    /// A route answering a sequence (the last answer repeats).
    fn routes_of(method: &'static str, path: &'static str, bodies: Vec<(u16, Value)>) -> Route {
        Route { method, path, bodies: bodies.into() }
    }

    /// A state with a logged-in client (in-memory stores) on the mock.
    async fn session_on(mock: &Mock) -> BackendState {
        let client = Client::builder()
            .homeserver_url(&mock.url)
            .build()
            .await
            .expect("client");
        client
            .restore_session(MatrixSession {
                meta: SessionMeta {
                    user_id: "@alice:example.com".try_into().unwrap(),
                    device_id: "CURRENT".into(),
                },
                tokens: SessionTokens { access_token: "tok".to_owned(), refresh_token: None },
            })
            .await
            .expect("restore");
        let state = BackendState::default();
        crate::backend::install_test_client(&state, client);
        state
    }

    fn uia_challenge() -> Value {
        json!({
            "flows": [{ "stages": ["m.login.password"] }],
            "params": {},
            "session": "sess-1"
        })
    }

    #[tokio::test]
    async fn the_commands_need_a_session() {
        let state = BackendState::default();
        assert_eq!(backend_devices(&state).await.unwrap_err(), "backend not started");
        assert_eq!(backend_rename_device(&state, "D", "x").await.unwrap_err(), "backend not started");
        assert_eq!(
            backend_delete_devices(&state, &["D".into()], None).await.unwrap_err().to_string(),
            "backend not started"
        );
    }

    #[tokio::test]
    async fn devices_list_the_own_devices_and_mark_the_current_one() {
        let mock = Mock::start(vec![route(
            "GET",
            "/devices",
            200,
            json!({ "devices": [
                { "device_id": "CURRENT", "display_name": "Diddy", "last_seen_ts": 1700000000000u64, "last_seen_ip": "10.0.0.1" },
                { "device_id": "OLD", "display_name": null }
            ]}),
        )]);
        let state = session_on(&mock).await;
        let devices = backend_devices(&state).await.expect("devices");
        let value = serde_json::to_value(&devices).unwrap();
        assert_eq!(value[0]["deviceId"], "CURRENT");
        assert_eq!(value[0]["displayName"], "Diddy");
        assert_eq!(value[0]["lastSeenTs"], 1700000000000u64);
        assert_eq!(value[0]["lastSeenIp"], "10.0.0.1");
        assert_eq!(value[0]["isCurrent"], true);
        assert_eq!(value[0]["verified"], false, "not cross-signed here");
        assert_eq!(value[1]["deviceId"], "OLD");
        assert_eq!(value[1]["isCurrent"], false);
        assert!(value[1]["displayName"].is_null());
        assert!(value[1]["lastSeenTs"].is_null());
    }

    #[tokio::test]
    async fn rename_sends_the_new_display_name() {
        let mock = Mock::start(vec![route("PUT", "/devices/OLD", 200, json!({}))]);
        let state = session_on(&mock).await;
        backend_rename_device(&state, "OLD", "Work laptop").await.expect("rename");
        let requests = mock.requests();
        let put = requests.iter().find(|r| r.starts_with("PUT")).expect("a PUT");
        assert!(put.contains("/devices/OLD"));
        assert!(put.contains("Work laptop"));
        assert_eq!(backend_rename_device(&state, " ", "x").await.unwrap_err(), "device id must not be empty");
    }

    #[tokio::test]
    async fn delete_devices_round_trips_the_uia_challenge() {
        let mock = Mock::start(vec![routes_of(
            "POST",
            "/delete_devices",
            vec![(401, uia_challenge()), (200, json!({}))],
        )]);
        let state = session_on(&mock).await;

        // First call: no auth, the server answers its flows and session.
        let first = backend_delete_devices(&state, &["OLD".into(), "OLD".into()], None)
            .await
            .expect("first call");
        assert_eq!(first["deleted"], false);
        assert_eq!(first["uia"]["session"], "sess-1");
        assert_eq!(first["uia"]["flows"][0]["stages"][0], "m.login.password");
        let requests = mock.requests();
        let request = requests.iter().find(|r| r.contains("/delete_devices")).unwrap();
        assert!(request.contains(r#""devices":["OLD"]"#), "deduplicated: {request}");
        assert!(!request.contains("\"auth\""), "the first call carries no auth");

        // Second call: the password with the session of the first answer.
        let auth = DeviceAuth {
            password: "hunter2-secret".into(),
            session: first["uia"]["session"].as_str().map(str::to_owned),
        };
        let done = backend_delete_devices(&state, &["OLD".into()], Some(auth)).await.expect("delete");
        assert_eq!(done, json!({ "deleted": true }));
        let requests = mock.requests();
        let request = requests.iter().rev().find(|r| r.contains("/delete_devices")).unwrap();
        let body: Value = serde_json::from_str(request.split_once("delete_devices ").unwrap().1).unwrap();
        assert_eq!(body["auth"]["type"], "m.login.password");
        assert_eq!(body["auth"]["session"], "sess-1");
        assert_eq!(body["auth"]["password"], "hunter2-secret");
        assert_eq!(body["auth"]["identifier"]["user"], "@alice:example.com");
    }

    #[tokio::test]
    async fn cross_signing_round_trips_uia_and_keeps_secrets_out_of_the_challenge() {
        let mock = Mock::start(vec![
            route("POST", "/keys/query", 200, json!({ "device_keys": {} })),
            route("POST", "/keys/upload", 200, json!({ "one_time_key_counts": {} })),
            routes_of("POST", "/keys/device_signing/upload", vec![
                (401, uia_challenge()),
                (401, json!({
                    "flows": [{ "stages": ["m.login.password"] }],
                    "session": "sess-1",
                    "errcode": "M_FORBIDDEN",
                    "params": {"server": "fixture-password"},
                    "error": "server echoed fixture-password"
                })),
                (200, json!({})),
            ]),
            route("POST", "/keys/signatures/upload", 200, json!({ "failures": {} })),
        ]);
        let state = session_on(&mock).await;
        let first = crate::backend::backend_bootstrap_cross_signing(&state, None).await.unwrap();
        assert_eq!(first, json!({ "uia": { "flows": [{"stages": ["m.login.password"]}], "session": "sess-1" } }));
        let auth = || Some(DeviceAuth {
            password: "fixture-password".into(),
            session: first["uia"]["session"].as_str().map(str::to_owned),
        });
        let retry = crate::backend::backend_bootstrap_cross_signing(&state, auth()).await.unwrap();
        assert_eq!(retry["uia"]["errcode"], "M_FORBIDDEN");
        assert!(!retry.to_string().contains("fixture-password"));
        let done = crate::backend::backend_bootstrap_cross_signing(&state, auth()).await.unwrap();
        assert_eq!(done, json!({ "bootstrapped": true }));
        let requests = mock.requests();
        let uploads: Vec<Value> = requests.iter().filter_map(|request| {
            request.split_once("/keys/device_signing/upload ").map(|(_, body)| serde_json::from_str(body).unwrap())
        }).collect();
        assert_eq!(uploads.len(), 3);
        assert!(uploads[0]["auth"].is_null());
        assert_eq!(uploads[1]["auth"]["session"], "sess-1");
        assert_eq!(uploads[2]["auth"]["session"], "sess-1");
        assert_eq!(uploads[0]["master_key"], uploads[2]["master_key"]);
    }

    #[tokio::test]
    async fn a_wrong_password_answers_the_challenge_again_without_the_password() {
        let mock = Mock::start(vec![route(
            "POST",
            "/delete_devices",
            401,
            json!({
                "flows": [{ "stages": ["m.login.password"] }],
                "session": "sess-1",
                "errcode": "M_FORBIDDEN",
                "error": "Invalid password hunter2-secret"
            }),
        )]);
        let state = session_on(&mock).await;
        let auth = DeviceAuth { password: "hunter2-secret".into(), session: Some("sess-1".into()) };
        let answer = backend_delete_devices(&state, &["OLD".into()], Some(auth)).await.expect("answer");
        assert_eq!(answer["deleted"], false);
        assert_eq!(answer["uia"]["errcode"], "M_FORBIDDEN");
        assert!(!answer.to_string().contains("hunter2-secret"), "secret leaked: {answer}");
    }

    #[tokio::test]
    async fn errors_never_contain_the_password() {
        let mock = Mock::start(vec![route(
            "POST",
            "/delete_devices",
            400,
            json!({ "errcode": "M_BAD_JSON", "error": "boom hunter2-secret boom" }),
        )]);
        let state = session_on(&mock).await;
        let auth = DeviceAuth { password: "hunter2-secret".into(), session: None };
        let error = backend_delete_devices(&state, &["OLD".into()], Some(auth)).await.unwrap_err();
        let answer = serde_json::to_value(error).unwrap();
        assert_eq!(answer["status"], 400);
        assert_eq!(answer["errcode"], "M_BAD_JSON");
        assert!(!answer.to_string().contains("hunter2-secret"));
    }

    #[tokio::test]
    async fn the_current_device_and_empty_lists_are_refused_before_any_request() {
        let mock = Mock::start(vec![]);
        let state = session_on(&mock).await;
        assert!(backend_delete_devices(&state, &["CURRENT".into()], None)
            .await
            .unwrap_err().to_string()
            .contains("log out"));
        assert_eq!(
            backend_delete_devices(&state, &[" ".into()], None).await.unwrap_err().to_string(),
            "no devices given"
        );
        assert!(!mock.requests().iter().any(|r| r.contains("/delete_devices")));
    }

}
