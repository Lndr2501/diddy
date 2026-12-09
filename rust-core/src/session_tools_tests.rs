//! Presence, room key export/import, cache clearing, access token and the
//! verification commands against a mock homeserver (no Synapse): the wire
//! requests, the argument and answer shapes and the failure paths.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use matrix_sdk::encryption::vodozemac::{
    megolm::{GroupSession, InboundGroupSession, SessionConfig},
    Curve25519PublicKey, Curve25519SecretKey, Ed25519SecretKey,
};
use serde_json::{json, Value};

use super::tests::{login_response, temp_dir, MockHomeserver};
use super::{client_builder, inner_of, install_test_feed, start_sync};
use crate::protocol::Backend;

const USER: &str = "@alice:hs";

async fn login(mock: &MockHomeserver, tag: &str) -> Backend {
    let backend = Backend::new(temp_dir(tag));
    let client = client_builder(&mock.url).build().await.unwrap();
    client.matrix_auth().login_username(USER, "pw").send().await.unwrap();
    inner_of(backend.state()).unwrap().client = Some(client);
    backend
}

fn quiet_mock(device: &str) -> MockHomeserver {
    MockHomeserver::with_routes(vec![login_response(USER, device)], |_, _, _| None)
}

fn decode(path: &str) -> String {
    path.replace("%21", "!").replace("%3A", ":").replace("%40", "@")
}

#[tokio::test]
async fn presence_is_put_with_the_status_message_and_read_back() {
    let put = std::sync::Arc::new(Mutex::new(Vec::<Value>::new()));
    let seen = put.clone();
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "P")], move |method, path, body| {
        let path = decode(path);
        let status = format!("/presence/{USER}/status");
        let other = "/presence/@bob:hs/status";
        match method {
            "PUT" if path.ends_with(&status) => {
                seen.lock().unwrap().push(serde_json::from_slice(body).unwrap());
                Some((200, json!({})))
            }
            "GET" if path.ends_with(other) => Some((
                200,
                json!({"presence": "unavailable", "status_msg": "lunch", "last_active_ago": 4200, "currently_active": false}),
            )),
            _ => None,
        }
    });
    let backend = login(&mock, "presence").await;
    let feed = install_test_feed(backend.state());

    let answer = backend
        .invoke(
            "backend_set_presence",
            json!({"presence": "unavailable", "statusMsg": "lunch"}),
        )
        .await
        .unwrap();
    assert_eq!(answer, Value::Null);
    // The sync loop announces the same state from its next request on.
    assert_eq!(feed.presence(), crate::user_presence::Presence::Unavailable);
    // An empty message clears the old one: it is not sent at all.
    backend
        .invoke("backend_set_presence", json!({"presence": "online", "statusMsg": ""}))
        .await
        .unwrap();
    assert_eq!(feed.presence(), crate::user_presence::Presence::Online);
    assert_eq!(
        *put.lock().unwrap(),
        vec![
            json!({"presence": "unavailable", "status_msg": "lunch"}),
            json!({"presence": "online"})
        ]
    );

    let bob = backend
        .invoke("backend_get_presence", json!({"userId": "@bob:hs"}))
        .await
        .unwrap();
    assert_eq!(
        bob,
        json!({"presence": "unavailable", "statusMsg": "lunch", "lastActiveAgo": 4200, "currentlyActive": false})
    );

    let error = backend
        .invoke("backend_set_presence", json!({"presence": "busy"}))
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("invalid args"), "{error}");
}

#[tokio::test]
async fn a_failed_presence_put_still_changes_what_the_sync_announces() {
    // Presence switched off on the server: the page ignores the error, the sync state follows anyway.
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "P2")], |method, path, _| {
        (method == "PUT" && path.contains("/presence/"))
            .then(|| (403, json!({"errcode": "M_FORBIDDEN", "error": "no"})))
    });
    let backend = login(&mock, "presence-off").await;
    let feed = install_test_feed(backend.state());
    backend
        .invoke("backend_set_presence", json!({"presence": "offline"}))
        .await
        .unwrap_err();
    assert_eq!(feed.presence(), crate::user_presence::Presence::Offline);
}

#[tokio::test]
async fn the_sync_loop_asks_for_the_chosen_presence() {
    let mock = quiet_mock("P3");
    let backend = login(&mock, "presence-sync").await;
    let feed = install_test_feed(backend.state());
    let client = crate::backend::client_of(backend.state()).unwrap();
    let task = start_sync(client, feed.clone());
    backend
        .invoke("backend_set_presence", json!({"presence": "unavailable"}))
        .await
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let found = loop {
        if mock
            .requests()
            .iter()
            .any(|r| r.contains("/sync") && r.contains("set_presence=unavailable"))
        {
            break true;
        }
        if Instant::now() >= deadline {
            break false;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    task.abort();
    assert!(found, "no /sync with set_presence=unavailable in {:?}", mock.requests());
}

fn exported_key(room_id: &str) -> (Value, String) {
    let session = GroupSession::new(SessionConfig::version_1());
    let mut inbound = InboundGroupSession::from(&session);
    let session_id = session.session_id();
    let key = json!({
        "algorithm": "m.megolm.v1.aes-sha2",
        "room_id": room_id,
        "sender_key": Curve25519PublicKey::from(&Curve25519SecretKey::new()).to_base64(),
        "session_id": session_id,
        "session_key": inbound.export_at(0).unwrap().to_base64(),
        "sender_claimed_keys": {"ed25519": Ed25519SecretKey::new().public_key().to_base64()},
        "forwarding_curve25519_key_chain": [],
    });
    (key, session_id)
}

#[tokio::test]
async fn room_keys_round_trip_through_the_json_list() {
    let mock = quiet_mock("K");
    let backend = login(&mock, "room-keys").await;

    let empty = backend.invoke("backend_export_room_keys", json!({})).await.unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(empty["keys"].as_str().unwrap()).unwrap(),
        json!([])
    );

    let (key, session_id) = exported_key("!room:hs");
    let list = serde_json::to_string(&json!([key])).unwrap();
    let answer = backend
        .invoke("backend_import_room_keys", json!({"keys": list}))
        .await
        .unwrap();
    assert_eq!(answer, Value::Null);

    let exported = backend.invoke("backend_export_room_keys", json!({})).await.unwrap();
    let keys: Value = serde_json::from_str(exported["keys"].as_str().unwrap()).unwrap();
    assert_eq!(keys.as_array().unwrap().len(), 1);
    assert_eq!(keys[0]["session_id"], session_id.as_str());
    assert_eq!(keys[0]["room_id"], "!room:hs");
    assert_eq!(keys[0]["algorithm"], "m.megolm.v1.aes-sha2");

    // No temporary key file stays behind.
    let leftovers: Vec<_> = std::fs::read_dir(backend.data_dir())
        .unwrap()
        .flatten()
        .filter(|entry| entry.file_name().to_string_lossy().starts_with("room-keys-"))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
}

#[tokio::test]
async fn a_broken_key_list_is_refused_without_quoting_it() {
    let mock = quiet_mock("K2");
    let backend = login(&mock, "room-keys-bad").await;
    for keys in [
        "not json SECRET-KEY-MATERIAL",
        "{\"session_key\":\"SECRET-KEY-MATERIAL\"}",
        "[{\"session_key\":\"SECRET-KEY-MATERIAL\"}]",
    ] {
        let error = backend
            .invoke("backend_import_room_keys", json!({"keys": keys}))
            .await
            .unwrap_err()
            .to_string();
        assert!(!error.contains("SECRET"), "{error}");
    }
    let error = backend
        .invoke("backend_import_room_keys", json!({"keys": 5}))
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("invalid args"), "{error}");
}

#[tokio::test]
async fn the_access_token_and_the_cache_commands() {
    let mock = quiet_mock("T");
    let backend = login(&mock, "tools").await;
    let token = backend.invoke("backend_access_token", json!({})).await.unwrap();
    assert_eq!(token, json!({"accessToken": "tok-T"}));
    // Clearing keeps the session: the client and its token are still there.
    assert_eq!(
        backend.invoke("backend_clear_cache", json!({})).await.unwrap(),
        Value::Null
    );
    assert_eq!(
        backend.invoke("backend_access_token", json!({})).await.unwrap(),
        json!({"accessToken": "tok-T"})
    );
}

#[tokio::test]
async fn the_new_commands_need_a_running_session() {
    let backend = Backend::new(temp_dir("tools-none"));
    for (cmd, args) in [
        ("backend_set_presence", json!({"presence": "online"})),
        ("backend_get_presence", json!({"userId": USER})),
        ("backend_verification_request", json!({})),
        ("backend_verification_accept", json!({"flowId": "f"})),
        ("backend_verification_start_sas", json!({"flowId": "f"})),
        ("backend_verification_confirm_sas", json!({"flowId": "f"})),
        ("backend_verification_cancel", json!({"flowId": "f"})),
        ("backend_export_room_keys", json!({})),
        ("backend_import_room_keys", json!({"keys": "[]"})),
        ("backend_clear_cache", json!({})),
        ("backend_access_token", json!({})),
    ] {
        let error = backend.invoke(cmd, args).await.unwrap_err().to_string();
        assert_eq!(error, "backend not started", "{cmd}");
    }
    let error = backend
        .invoke("backend_verification_accept", json!({}))
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("missing field `flowId`"), "{error}");
}

#[tokio::test]
async fn an_unknown_verification_flow_is_an_error_not_a_crash() {
    let mock = quiet_mock("V");
    let backend = login(&mock, "verification-unknown").await;
    for cmd in [
        "backend_verification_accept",
        "backend_verification_start_sas",
        "backend_verification_confirm_sas",
        "backend_verification_cancel",
    ] {
        let error = backend
            .invoke(cmd, json!({"flowId": "nope"}))
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("unknown verification") || error.contains("no emoji verification"),
            "{cmd}: {error}"
        );
    }
    let error = backend
        .invoke(
            "backend_verification_cancel",
            json!({"flowId": "nope", "mismatch": true}),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("unknown verification"), "{error}");
}
