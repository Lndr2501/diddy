use std::collections::BTreeMap;
use std::sync::Mutex;

use serde_json::{json, Value};

use super::tests::{login_response, temp_dir, MockHomeserver};
use super::{client_builder, inner_of};
use crate::protocol::Backend;

const USER: &str = "@alice:hs";
const ROOM: &str = "!room:hs";
const URL_PREFIX: &str = "/_matrix/client/v3";

async fn login(mock: &MockHomeserver) -> Backend {
    let backend = Backend::new(temp_dir("account-admin"));
    // The lifecycle suite exercises SQLite and the keychain. Use a real Matrix
    // session in memory here so these tests focus on the command and wire contracts.
    let client = client_builder(&mock.url).build().await.unwrap();
    client.matrix_auth().login_username(USER, "pw").send().await.unwrap();
    inner_of(backend.state()).unwrap().client = Some(client);
    backend
}

async fn logout(backend: Backend) {
    backend
        .invoke("backend_logout", json!({"localOnly": true}))
        .await
        .unwrap();
    std::fs::remove_dir_all(backend.data_dir()).unwrap();
}

fn forbidden() -> (u16, Value) {
    (
        403,
        json!({"errcode": "M_FORBIDDEN", "error": "Insufficient permission"}),
    )
}

fn missing() -> (u16, Value) {
    (404, json!({"errcode": "M_NOT_FOUND", "error": "Not found"}))
}

fn decode_path(path: &str) -> String {
    path.replace("%21", "!").replace("%3A", ":").replace("%40", "@")
}

#[tokio::test]
async fn account_data_round_trips_without_sync_and_scopes_do_not_overlap() {
    let contents = Mutex::new(BTreeMap::new());
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "ACCOUNT")], move |method, path, body| {
        let path = decode_path(path);
        let global = format!("{URL_PREFIX}/user/{USER}/account_data/");
        let room = format!("{URL_PREFIX}/user/{USER}/rooms/{ROOM}/account_data/");
        if !path.starts_with(&global) && !path.starts_with(&room) {
            return None;
        }
        let mut contents = contents.lock().unwrap();
        Some(match method {
            "GET" => contents
                .get(&path)
                .cloned()
                .map_or_else(missing, |content| (200, content)),
            "PUT" => {
                let content: Value = serde_json::from_slice(body).unwrap();
                if content["denied"] == true {
                    forbidden()
                } else {
                    contents.insert(path, content);
                    (200, json!({}))
                }
            }
            _ => unreachable!(),
        })
    });
    let backend = login(&mock).await;
    let event = "app.diddy.saved_messages";
    for (room_id, content) in [
        (None, json!({"items": [{"id": "$global"}]})),
        (Some(ROOM), json!({"items": [{"id": "$room"}]})),
    ] {
        let get = json!({"eventType": event, "roomId": room_id});
        assert_eq!(
            backend.invoke("backend_get_account_data", get.clone()).await.unwrap(),
            Value::Null
        );
        backend
            .invoke(
                "backend_set_account_data",
                json!({
                    "eventType": event, "roomId": room_id, "content": content,
                }),
            )
            .await
            .unwrap();
        let error = backend
            .invoke(
                "backend_set_account_data",
                json!({
                    "eventType": event, "roomId": room_id, "content": {"denied": true},
                }),
            )
            .await
            .unwrap_err();
        assert!(error.to_string().contains("[403 / M_FORBIDDEN]"), "{error}");
        assert_eq!(backend.invoke("backend_get_account_data", get).await.unwrap(), content);
    }
    let global = backend
        .invoke("backend_get_account_data", json!({"eventType": event}))
        .await
        .unwrap();
    assert_eq!(global["items"][0]["id"], "$global");
    logout(backend).await;
}

#[tokio::test]
async fn notification_modes_match_cinny_and_keep_unrelated_rules() {
    let existing = json!({"rule_id": "!other:hs", "actions": [], "enabled": true, "default": false});
    let rules = Mutex::new(BTreeMap::from([
        (("room".to_owned(), "!other:hs".to_owned()), existing.clone()),
        (
            ("room".to_owned(), "!denied:hs".to_owned()),
            json!({"rule_id": "!denied:hs", "actions": ["notify"], "enabled": true, "default": false}),
        ),
        (
            ("room".to_owned(), ROOM.to_owned()),
            json!({
                "rule_id": ROOM, "actions": [], "enabled": false, "default": false,
            }),
        ),
    ]));
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "PUSH")], move |method, path, body| {
        let path = decode_path(path);
        let mut rules = rules.lock().unwrap();
        if method == "GET" && path == format!("{URL_PREFIX}/pushrules/") {
            let by_kind = |kind| {
                rules
                    .iter()
                    .filter_map(|((key, _), value)| (key == kind).then_some(value))
                    .collect::<Vec<_>>()
            };
            return Some((
                200,
                json!({"global": {"room": by_kind("room"), "override": by_kind("override")}}),
            ));
        }
        let rule = path.strip_prefix(&format!("{URL_PREFIX}/pushrules/global/"))?;
        let (kind, id) = rule.split_once('/')?;
        if let Some(id) = id.strip_suffix("/enabled") {
            let key = (kind.to_owned(), id.to_owned());
            rules.get_mut(&key).unwrap()["enabled"] = serde_json::from_slice::<Value>(body).unwrap()["enabled"].clone();
            return Some((200, json!({})));
        }
        let key = (kind.to_owned(), id.to_owned());
        Some(match method {
            "PUT" if id == "!denied:hs" => forbidden(),
            "PUT" => {
                let mut rule: Value = serde_json::from_slice(body).unwrap();
                rule["rule_id"] = json!(id);
                rule["enabled"] = rules.get(&key).map_or(json!(true), |old| old["enabled"].clone());
                rule["default"] = json!(false);
                rules.insert(key, rule);
                (200, json!({}))
            }
            "DELETE" => rules.remove(&key).map_or_else(missing, |_| (200, json!({}))),
            _ => unreachable!(),
        })
    });
    let backend = login(&mock).await;
    for (mode, kind, actions) in [
        (
            "all",
            "room",
            json!(["notify", {"set_tweak":"sound", "value":"default"}]),
        ),
        ("mute", "override", json!([])),
        ("mentions", "room", json!([])),
        ("default", "", Value::Null),
        ("default", "", Value::Null),
    ] {
        backend
            .invoke(
                "backend_set_room_notification_mode",
                json!({"roomId": ROOM, "mode": mode}),
            )
            .await
            .unwrap();
        let push = backend.invoke("backend_push_rules", Value::Null).await.unwrap();
        assert!(push["global"]["room"].as_array().unwrap().contains(&existing));
        for rule_kind in ["room", "override"] {
            let rule = push["global"][rule_kind]
                .as_array()
                .into_iter()
                .flatten()
                .find(|rule| rule["rule_id"] == ROOM);
            if kind == rule_kind {
                let rule = rule.unwrap();
                assert_eq!(rule["actions"], actions);
                assert_eq!(rule["enabled"], true);
                if kind == "override" {
                    assert_eq!(
                        rule["conditions"],
                        json!([{"kind": "event_match", "key": "room_id", "pattern": ROOM}])
                    );
                }
            } else {
                assert!(rule.is_none(), "obsolete rule: {rule:?}");
            }
        }
    }
    let before = backend.invoke("backend_push_rules", Value::Null).await.unwrap();
    let error = backend
        .invoke(
            "backend_set_room_notification_mode",
            json!({"roomId": "!denied:hs", "mode": "mute"}),
        )
        .await
        .unwrap_err();
    assert!(error.to_string().contains("[403 / M_FORBIDDEN]"), "{error}");
    assert_eq!(backend.invoke("backend_push_rules", Value::Null).await.unwrap(), before);
    logout(backend).await;
}

#[tokio::test]
async fn create_rooms_and_invite_through_matrix_and_preserve_forbidden_errors() {
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "CREATE")], |method, path, body| {
        let path = decode_path(path);
        if method == "POST" && path.ends_with("/createRoom") {
            let request: Value = serde_json::from_slice(body).unwrap();
            return Some(match request["name"].as_str() {
                Some("denied") => forbidden(),
                Some("space") => (200, json!({"room_id": "!space:hs"})),
                _ if request["is_direct"] == true => (200, json!({"room_id": "!dm:hs"})),
                _ => (200, json!({"room_id": ROOM})),
            });
        }
        if method == "POST" && path == format!("{URL_PREFIX}/rooms/{ROOM}/invite") {
            let request: Value = serde_json::from_slice(body).unwrap();
            return Some(if request["user_id"] == "@blocked:hs" {
                forbidden()
            } else {
                (200, json!({}))
            });
        }
        if method == "PUT" && path.contains("/state/m.room.power_levels/") {
            let request: Value = serde_json::from_slice(body).unwrap();
            return Some(if request["users"]["@bob:hs"] == 25 {
                (200, json!({"event_id": "$power_levels"}))
            } else {
                forbidden()
            });
        }
        None
    });
    let backend = login(&mock).await;
    for (options, room_id) in [
        (json!({"name": "room", "topic": "topic"}), ROOM),
        (
            json!({"name": "space", "creation_content": {"type": "m.space"}}),
            "!space:hs",
        ),
        (
            json!({"is_direct": true, "preset": "trusted_private_chat", "invite": ["@bob:hs"], "encrypted": true}),
            "!dm:hs",
        ),
    ] {
        let created = backend
            .invoke("backend_create_room", json!({"options": options}))
            .await
            .unwrap();
        assert_eq!(created, room_id);
    }
    backend
        .invoke("backend_invite", json!({"roomId": ROOM, "userId": "@bob:hs"}))
        .await
        .unwrap();
    assert_eq!(
        backend
            .invoke(
                "backend_send_state",
                json!({
                    "roomId": ROOM, "eventType": "m.room.power_levels", "stateKey": "",
                    "content": {"users": {"@bob:hs": 25}},
                })
            )
            .await
            .unwrap(),
        "$power_levels"
    );
    for (command, args) in [
        ("backend_create_room", json!({"options": {"name": "denied"}})),
        ("backend_invite", json!({"roomId": ROOM, "userId": "@blocked:hs"})),
        (
            "backend_send_state",
            json!({"roomId": ROOM, "eventType": "m.room.power_levels", "stateKey": "", "content": {"users": {"@bob:hs": 50}}}),
        ),
    ] {
        let error = backend.invoke(command, args).await.unwrap_err();
        assert!(error.to_string().contains("[403 / M_FORBIDDEN]"), "{command}: {error}");
    }
    assert_eq!(
        backend.invoke("backend_whoami", Value::Null).await.unwrap()["userId"],
        USER
    );
    let requests = mock.requests();
    let create_requests: Vec<Value> = requests
        .iter()
        .filter_map(|request| request.strip_prefix(&format!("POST {URL_PREFIX}/createRoom ")))
        .map(|body| serde_json::from_str(body).unwrap())
        .collect();
    assert_eq!(create_requests[0], json!({"name": "room", "topic": "topic"}));
    assert_eq!(create_requests[1]["creation_content"]["type"], "m.space");
    assert_eq!(create_requests[2]["invite"], json!(["@bob:hs"]));
    assert_eq!(
        create_requests[2]["initial_state"][0]["content"]["algorithm"],
        "m.megolm.v1.aes-sha2"
    );
    let direct = requests
        .iter()
        .find_map(|request| {
            let req = decode_path(request);
            req.strip_prefix(&format!("PUT {URL_PREFIX}/user/{USER}/account_data/m.direct "))
                .map(|body| serde_json::from_str::<Value>(body).unwrap())
        })
        .unwrap();
    assert_eq!(direct["@bob:hs"], json!(["!dm:hs"]));
    logout(backend).await;
}
