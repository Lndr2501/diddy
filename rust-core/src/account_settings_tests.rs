use std::sync::Mutex;

use serde_json::{json, Value};

use super::tests::{login_response, temp_dir, MockHomeserver};
use super::{client_builder, inner_of};
use crate::protocol::Backend;

const USER: &str = "@alice:hs";
const ROOM: &str = "!room:hs";
const URL_PREFIX: &str = "/_matrix/client/v3";

async fn login(mock: &MockHomeserver) -> Backend {
    let backend = Backend::new(temp_dir("account-settings"));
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

fn decode_path(path: &str) -> String {
    path.replace("%21", "!").replace("%3A", ":").replace("%40", "@")
}

/// `(method, path, body)` of the requests that reached the push-rule routes.
fn rule_requests(mock: &MockHomeserver) -> Vec<(String, String, Value)> {
    mock.requests()
        .iter()
        .filter_map(|line| {
            let mut parts = line.splitn(3, ' ');
            let (method, path, body) = (parts.next()?, decode_path(parts.next()?), parts.next().unwrap_or(""));
            path.strip_prefix(&format!("{URL_PREFIX}/pushrules/global/"))?;
            Some((
                method.to_owned(),
                path.strip_prefix(URL_PREFIX).unwrap().to_owned(),
                serde_json::from_str(body).unwrap_or(Value::Null),
            ))
        })
        .collect()
}

#[tokio::test]
async fn push_rule_writes_reach_the_server_with_the_right_kind_and_body() {
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "RULES")], |method, path, _| {
        let path = decode_path(path);
        if !path.starts_with(&format!("{URL_PREFIX}/pushrules/global/")) {
            return None;
        }
        Some(match method {
            "DELETE" if path.ends_with("/gone") => (
                404,
                json!({"errcode": "M_NOT_FOUND", "error": "Push rule does not exist"}),
            ),
            "PUT" if path.contains("denied") => (403, json!({"errcode": "M_FORBIDDEN", "error": "no"})),
            _ => (200, json!({})),
        })
    });
    let backend = login(&mock).await;

    // Actions of a default rule (not stored yet): the server creates the entry.
    let actions = json!(["notify", {"set_tweak": "sound", "value": "default"}]);
    assert_eq!(
        backend
            .invoke(
                "backend_set_push_rule_actions",
                json!({"kind": "underride", "ruleId": ".m.rule.message", "actions": actions}),
            )
            .await
            .unwrap(),
        Value::Null
    );
    // No actions turn a rule off.
    backend
        .invoke(
            "backend_set_push_rule_actions",
            json!({"kind": "override", "ruleId": ".m.rule.contains_display_name", "actions": []}),
        )
        .await
        .unwrap();

    // A keyword is a content rule with a pattern.
    backend
        .invoke(
            "backend_put_push_rule",
            json!({"kind": "content", "rule": {
                "rule_id": "diddy", "enabled": true, "default": false, "pattern": "diddy", "actions": ["notify"],
            }}),
        )
        .await
        .unwrap();
    // A rule written disabled is switched off afterwards; conditions travel with override rules.
    backend
        .invoke(
            "backend_put_push_rule",
            json!({"kind": "override", "rule": {
                "rule_id": "quiet", "enabled": false, "default": false, "actions": [],
                "conditions": [{"kind": "event_match", "key": "room_id", "pattern": ROOM}],
            }}),
        )
        .await
        .unwrap();
    backend
        .invoke(
            "backend_delete_push_rule",
            json!({"kind": "content", "ruleId": "diddy"}),
        )
        .await
        .unwrap();
    // A rule that is already gone is not an error.
    backend
        .invoke("backend_delete_push_rule", json!({"kind": "content", "ruleId": "gone"}))
        .await
        .unwrap();

    // Refusals keep the server's status; a rejected put does not go on to enable the rule.
    let error = backend
        .invoke(
            "backend_set_push_rule_actions",
            json!({"kind": "room", "ruleId": "!denied:hs", "actions": []}),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("[403 / M_FORBIDDEN]"), "{error}");
    let error = backend
        .invoke(
            "backend_put_push_rule",
            json!({"kind": "content", "rule": {"rule_id": "denied", "pattern": "x", "actions": [], "enabled": true}}),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(error.starts_with("put push rule: "), "{error}");
    assert!(error.contains("[403 / M_FORBIDDEN]"), "{error}");

    // Bad input never reaches the network.
    let before = mock.requests().len();
    for (command, args) in [
        (
            "backend_set_push_rule_actions",
            json!({"kind": "bogus", "ruleId": "x", "actions": []}),
        ),
        (
            "backend_set_push_rule_actions",
            json!({"kind": "room", "ruleId": "", "actions": []}),
        ),
        ("backend_set_push_rule_actions", json!({"kind": "room", "ruleId": "x"})),
        (
            "backend_put_push_rule",
            json!({"kind": "content", "rule": {"rule_id": "x", "actions": []}}),
        ),
        (
            "backend_put_push_rule",
            json!({"kind": "room", "rule": {"rule_id": "not-a-room", "actions": []}}),
        ),
        (
            "backend_put_push_rule",
            json!({"kind": "sender", "rule": {"rule_id": "bob", "actions": []}}),
        ),
        (
            "backend_put_push_rule",
            json!({"kind": "content", "rule": {"pattern": "x", "actions": []}}),
        ),
        ("backend_delete_push_rule", json!({"kind": "bogus", "ruleId": "x"})),
        ("backend_delete_push_rule", json!({"kind": "content"})),
    ] {
        assert!(backend.invoke(command, args.clone()).await.is_err(), "{command} {args}");
    }
    assert_eq!(mock.requests().len(), before);

    let got = rule_requests(&mock);
    let at = |index: usize| (got[index].0.as_str(), got[index].1.as_str());
    assert_eq!(at(0), ("PUT", "/pushrules/global/underride/.m.rule.message/actions"));
    assert_eq!(got[0].2, json!({"actions": actions}));
    assert_eq!(
        at(1),
        (
            "PUT",
            "/pushrules/global/override/.m.rule.contains_display_name/actions"
        )
    );
    assert_eq!(got[1].2, json!({"actions": []}));
    assert_eq!(at(2), ("PUT", "/pushrules/global/content/diddy"));
    assert_eq!(got[2].2, json!({"actions": ["notify"], "pattern": "diddy"}));
    assert_eq!(at(3), ("PUT", "/pushrules/global/content/diddy/enabled"));
    assert_eq!(got[3].2, json!({"enabled": true}));
    assert_eq!(at(4), ("PUT", "/pushrules/global/override/quiet"));
    assert_eq!(
        got[4].2,
        json!({"actions": [], "conditions": [{"kind": "event_match", "key": "room_id", "pattern": ROOM}]})
    );
    assert_eq!(at(5), ("PUT", "/pushrules/global/override/quiet/enabled"));
    assert_eq!(got[5].2, json!({"enabled": false}));
    assert_eq!(at(6), ("DELETE", "/pushrules/global/content/diddy"));
    assert_eq!(at(7), ("DELETE", "/pushrules/global/content/gone"));
    // The refused calls: the actions PUT, then only the rule PUT (no enable after the refusal).
    assert_eq!(at(8), ("PUT", "/pushrules/global/room/!denied:hs/actions"));
    assert_eq!(at(9), ("PUT", "/pushrules/global/content/denied"));
    assert_eq!(got.len(), 10, "{got:?}");
    logout(backend).await;
}

#[tokio::test]
async fn threepids_are_listed_in_the_page_shape() {
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "3PID")], |method, path, _| {
        (method == "GET" && path == format!("{URL_PREFIX}/account/3pid")).then(|| {
            (
                200,
                json!({"threepids": [
                    {"medium": "email", "address": "alice@example.org", "validated_at": 1700000000123u64, "added_at": 1700000001456u64},
                    {"medium": "msisdn", "address": "491234", "validated_at": 5, "added_at": 6},
                ]}),
            )
        })
    });
    let backend = login(&mock).await;
    let answer = backend.invoke("backend_threepids", json!({})).await.unwrap();
    assert_eq!(
        answer,
        json!({"threepids": [
            {"medium": "email", "address": "alice@example.org", "validatedAt": 1700000000123u64, "addedAt": 1700000001456u64},
            {"medium": "msisdn", "address": "491234", "validatedAt": 5, "addedAt": 6},
        ]})
    );
    // The page may send `null` for "no arguments".
    backend.invoke("backend_threepids", Value::Null).await.unwrap();
    logout(backend).await;
}

#[tokio::test]
async fn pushers_round_trip_with_email_data_and_removal() {
    let pushers = Mutex::new(Vec::<Value>::new());
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "PUSHERS")], move |method, path, body| {
        let mut pushers = pushers.lock().unwrap();
        match (method, path) {
            ("GET", p) if p == format!("{URL_PREFIX}/pushers") => Some((200, json!({"pushers": *pushers}))),
            ("POST", p) if p == format!("{URL_PREFIX}/pushers/set") => {
                let pusher: Value = serde_json::from_slice(body).unwrap();
                if pusher["app_id"] == "denied" {
                    return Some((403, json!({"errcode": "M_FORBIDDEN", "error": "no"})));
                }
                let same = |other: &Value| other["pushkey"] == pusher["pushkey"] && other["app_id"] == pusher["app_id"];
                pushers.retain(|other| !same(other));
                if pusher.get("kind").is_some_and(|kind| !kind.is_null()) {
                    pushers.push(pusher);
                }
                Some((200, json!({})))
            }
            _ => None,
        }
    });
    let backend = login(&mock).await;
    assert_eq!(
        backend.invoke("backend_pushers", json!({})).await.unwrap(),
        json!({"pushers": []})
    );

    // The body the JS shell sets for an address (nativeThreePids.emailPusherRequest).
    let email = json!({
        "kind": "email", "app_id": "m.email", "pushkey": "alice@example.org",
        "app_display_name": "Email Notifications", "device_display_name": "alice@example.org",
        "lang": "en", "data": {"brand": "Diddy"},
    });
    assert_eq!(
        backend
            .invoke("backend_set_pusher", json!({"pusher": email}))
            .await
            .unwrap(),
        Value::Null
    );
    assert_eq!(
        backend.invoke("backend_pushers", json!({})).await.unwrap(),
        json!({"pushers": [email]}),
    );

    // `kind: null` (and a missing kind) removes it again, with nothing but the ids on the wire.
    backend
        .invoke(
            "backend_set_pusher",
            json!({"pusher": {"pushkey": "alice@example.org", "app_id": "m.email", "kind": null}}),
        )
        .await
        .unwrap();
    assert_eq!(
        backend.invoke("backend_pushers", json!({})).await.unwrap(),
        json!({"pushers": []})
    );
    let sets: Vec<Value> = mock
        .requests()
        .iter()
        .filter_map(|line| line.strip_prefix(&format!("POST {URL_PREFIX}/pushers/set ")))
        .map(|body| serde_json::from_str(body).unwrap())
        .collect();
    assert_eq!(sets[0], email);
    assert_eq!(
        sets[1],
        json!({"pushkey": "alice@example.org", "app_id": "m.email", "kind": null})
    );

    // Refusals stay typed; bad input never goes out, and the address is not quoted in the error.
    let error = backend
        .invoke(
            "backend_set_pusher",
            json!({"pusher": {"pushkey": "a@b.c", "app_id": "denied", "kind": "email", "data": {}}}),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(error.contains("[403 / M_FORBIDDEN]"), "{error}");
    let before = mock.requests().len();
    for pusher in [
        json!({"pushkey": "", "app_id": "m.email", "kind": null}),
        json!({"pushkey": "a@b.c", "app_id": "", "kind": "email"}),
        // An http pusher needs a url.
        json!({"pushkey": "k", "app_id": "app", "kind": "http", "data": {}}),
    ] {
        assert!(backend
            .invoke("backend_set_pusher", json!({"pusher": pusher}))
            .await
            .is_err());
    }
    let error = backend
        .invoke("backend_set_pusher", json!({"pusher": "secret@example.org"}))
        .await
        .unwrap_err()
        .to_string();
    assert!(!error.contains("secret@example.org"), "{error}");
    assert_eq!(mock.requests().len(), before);
    logout(backend).await;
}

#[tokio::test]
async fn account_data_types_come_from_a_room_less_initial_sync() {
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "TYPES")], |method, path, _| {
        if method != "GET" || !path.starts_with(&format!("{URL_PREFIX}/sync?")) {
            return None;
        }
        // The request must not carry a position, ask for no presence change and filter out rooms.
        assert!(!path.contains("since="), "{path}");
        assert!(path.contains("set_presence=offline"), "{path}");
        assert!(path.contains("rooms%22%3A%5B%5D"), "{path}");
        Some((
            200,
            json!({
                "next_batch": "s1",
                "account_data": {"events": [
                    {"type": "m.push_rules", "content": {}},
                    {"type": "m.direct", "content": {}},
                    {"type": "app.diddy.saved_messages", "content": {}},
                    {"type": "m.direct", "content": {}},
                ]},
            }),
        ))
    });
    let backend = login(&mock).await;
    assert_eq!(
        backend.invoke("backend_account_data_types", json!({})).await.unwrap(),
        json!({"types": ["app.diddy.saved_messages", "m.direct", "m.push_rules"]}),
    );
    logout(backend).await;
}

#[tokio::test]
async fn account_settings_commands_need_a_running_session() {
    let backend = Backend::new(temp_dir("account-settings-none"));
    for (command, args) in [
        ("backend_threepids", json!({})),
        ("backend_pushers", json!({})),
        ("backend_account_data_types", json!({})),
        ("backend_delete_push_rule", json!({"kind": "content", "ruleId": "x"})),
        (
            "backend_set_pusher",
            json!({"pusher": {"pushkey": "k", "app_id": "a", "kind": null}}),
        ),
    ] {
        assert!(backend.invoke(command, args).await.is_err(), "{command}");
    }
    std::fs::remove_dir_all(backend.data_dir()).ok();
}
