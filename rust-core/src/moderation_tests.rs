use serde_json::{json, Value};

use super::tests::{login_response, temp_dir, MockHomeserver};
use super::{client_builder, inner_of};
use crate::protocol::Backend;

const USER: &str = "@alice:hs";
const ROOM: &str = "!room:hs";
const URL_PREFIX: &str = "/_matrix/client/v3";

async fn login(mock: &MockHomeserver) -> Backend {
    let backend = Backend::new(temp_dir("moderation"));
    let client = client_builder(&mock.url).build().await.unwrap();
    client.matrix_auth().login_username(USER, "pw").send().await.unwrap();
    inner_of(backend.state()).unwrap().client = Some(client);
    backend
}

fn decode_path(path: &str) -> String {
    path.replace("%21", "!").replace("%3A", ":").replace("%40", "@")
}

#[tokio::test]
async fn kick_ban_and_unban_reach_the_server_and_forbidden_stays_typed() {
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "MODERATION")], |method, path, body| {
        let path = decode_path(path);
        let action = ["kick", "ban", "unban"]
            .into_iter()
            .find(|action| path == format!("{URL_PREFIX}/rooms/{ROOM}/{action}"))?;
        assert_eq!(method, "POST");
        let request: Value = serde_json::from_slice(body).unwrap();
        // A power-level refusal for one user, success for everyone else.
        Some(if request["user_id"] == "@admin:hs" {
            (
                403,
                json!({"errcode": "M_FORBIDDEN", "error": format!("You do not have permission to {action} this user")}),
            )
        } else {
            (200, json!({}))
        })
    });
    let backend = login(&mock).await;

    let args = |user: &str, reason: Value| json!({"roomId": ROOM, "userId": user, "reason": reason});
    for command in ["backend_kick", "backend_ban", "backend_unban"] {
        assert_eq!(
            backend.invoke(command, args("@bob:hs", json!("spam"))).await.unwrap(),
            Value::Null
        );
        // Without a reason, and with a blank one: no `reason` goes to the server.
        backend
            .invoke(command, json!({"roomId": ROOM, "userId": "@bob:hs"}))
            .await
            .unwrap();
        backend.invoke(command, args("@bob:hs", json!("  "))).await.unwrap();
        let error = backend.invoke(command, args("@admin:hs", Value::Null)).await.unwrap_err().to_string();
        assert!(error.contains("[403 / M_FORBIDDEN]"), "{command}: {error}");
        assert!(error.starts_with(&format!("{}: ", command.trim_start_matches("backend_"))), "{error}");
        // A malformed id never reaches the network.
        for bad in [json!({"roomId": ROOM, "userId": "bob"}), json!({"roomId": "room", "userId": "@bob:hs"})] {
            assert!(backend.invoke(command, bad).await.is_err(), "{command}");
        }
        assert!(backend.invoke(command, json!({"roomId": ROOM})).await.is_err());
    }

    let requests = mock.requests();
    let body_of = |action: &str| -> Vec<Value> {
        requests
            .iter()
            .filter_map(|r| r.strip_prefix(&format!("POST {URL_PREFIX}/rooms/{ROOM}/{action} ")))
            .map(|body| serde_json::from_str(body).unwrap())
            .collect()
    };
    for action in ["kick", "ban", "unban"] {
        assert_eq!(
            body_of(action),
            [
                json!({"user_id": "@bob:hs", "reason": "spam"}),
                json!({"user_id": "@bob:hs"}),
                json!({"user_id": "@bob:hs"}),
                json!({"user_id": "@admin:hs"}),
            ],
            "{action}"
        );
    }
    backend
        .invoke("backend_logout", json!({"localOnly": true}))
        .await
        .unwrap();
    std::fs::remove_dir_all(backend.data_dir()).unwrap();
}
