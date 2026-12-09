//! The room, space and notification commands of `room_tools.rs` against the mock homeserver.

use std::sync::Mutex;

use super::*;
use crate::protocol::Backend;

const ALICE: &str = "@alice:hs";
const ROOM: &str = "!room:hs";

fn decode(path: &str) -> String {
    path.replace("%21", "!")
        .replace("%3A", ":")
        .replace("%40", "@")
        .replace("%23", "#")
        .replace("%24", "$")
}

/// A signed-in backend whose room `ROOM` is synced (optionally encrypted), over `route` first and
/// the default mock answers after it. `features` become the server's `unstable_features`.
async fn backend_with_room(
    encrypted: bool,
    features: Value,
    route: impl Fn(&str, &str, &[u8]) -> Option<(u16, Value)> + Send + 'static,
) -> (Backend, MockHomeserver) {
    let mock = MockHomeserver::with_routes(vec![], move |method, path, body| {
        if let Some(answer) = route(method, path, body) {
            return Some(answer);
        }
        if path.contains("/versions") {
            return Some((200, json!({ "versions": ["v1.11"], "unstable_features": features })));
        }
        if path.contains("/sync?") && !path.contains("since=") {
            let mut state = vec![
                json!({ "type": "m.room.create", "event_id": "$create", "sender": ALICE, "state_key": "",
                    "origin_server_ts": 1, "content": { "room_version": "11" } }),
                json!({ "type": "m.room.member", "event_id": "$alice", "sender": ALICE, "state_key": ALICE,
                    "origin_server_ts": 1, "content": { "membership": "join" } }),
            ];
            if encrypted {
                state.push(
                    json!({ "type": "m.room.encryption", "event_id": "$enc", "sender": ALICE,
                    "state_key": "", "origin_server_ts": 2,
                    "content": { "algorithm": "m.megolm.v1.aes-sha2" } }),
                );
            }
            return Some((
                200,
                json!({ "next_batch": "s1", "rooms": { "join": { (ROOM): {
                    "state": { "events": state }, "timeline": { "events": [] },
                } } } }),
            ));
        }
        None
    });
    let client = client_builder(&mock.url).build().await.unwrap();
    client
        .restore_session(MatrixSession {
            meta: SessionMeta {
                user_id: ALICE.try_into().unwrap(),
                device_id: "DEVICE".into(),
            },
            tokens: SessionTokens {
                access_token: "mock-access".into(),
                refresh_token: None,
            },
        })
        .await
        .unwrap();
    let backend = Backend::new(PathBuf::new());
    let feed = Arc::new(SyncFeed::default());
    {
        let mut inner = backend.state().inner.lock().unwrap();
        inner.sync_task = Some(start_sync(client.clone(), feed.clone()));
        inner.client = Some(client);
        inner.sync_feed = Some(feed);
    }
    tokio::time::timeout(Duration::from_secs(10), backend.invoke("backend_wait_sync", json!({})))
        .await
        .expect("the room syncs")
        .unwrap();
    (backend, mock)
}

fn message(id: &str, ts: u64, body: &str) -> Value {
    json!({ "type": "m.room.message", "event_id": id, "sender": "@bob:hs", "origin_server_ts": ts,
        "content": { "msgtype": "m.text", "body": body } })
}

fn failure(error: crate::CommandError) -> Value {
    serde_json::to_value(&error).unwrap()
}

#[tokio::test]
async fn the_space_hierarchy_is_paged_and_keeps_the_child_events() {
    let queries = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen = queries.clone();
    let (backend, _mock) = backend_with_room(false, json!({}), move |method, path, _| {
        if !path.contains("/hierarchy") {
            return None;
        }
        assert_eq!(method, "GET");
        seen.lock().unwrap().push(decode(path));
        Some((
            200,
            json!({
                "next_batch": if path.contains("from=p2") { Value::Null } else { json!("p2") },
                "rooms": [{
                    "room_id": "!space:hs", "name": "Team", "topic": "t", "canonical_alias": "#team:hs",
                    "num_joined_members": 5, "world_readable": false, "guest_can_join": true,
                    "join_rule": "restricted", "room_type": "m.space",
                    "children_state": [
                        { "type": "m.space.child", "state_key": "!c:hs", "sender": ALICE, "origin_server_ts": 7,
                          "content": { "via": ["hs"], "order": "a", "suggested": true } },
                    ],
                }],
            }),
        ))
    })
    .await;

    let first = backend
        .invoke(
            "backend_space_hierarchy",
            json!({ "roomId": "!space:hs", "limit": 500, "suggestedOnly": true }),
        )
        .await
        .unwrap();
    assert_eq!(first["nextBatch"], "p2");
    let room = &first["rooms"][0];
    assert_eq!(room["roomId"], "!space:hs");
    assert_eq!(room["name"], "Team");
    assert_eq!(room["canonicalAlias"], "#team:hs");
    assert_eq!(room["numJoinedMembers"], 5);
    assert_eq!(room["guestCanJoin"], true);
    assert_eq!(room["joinRule"], "restricted");
    assert_eq!(room["roomType"], "m.space");
    assert_eq!(room["avatarUrl"], Value::Null);
    let child = &room["childrenState"][0];
    assert_eq!(child["type"], "m.space.child");
    assert_eq!(child["stateKey"], "!c:hs");
    assert_eq!(child["originServerTs"], 7);
    assert_eq!(child["content"]["via"], json!(["hs"]));
    assert_eq!(
        (child["via"].clone(), child["order"].clone(), child["suggested"].clone()),
        (json!(["hs"]), json!("a"), json!(true))
    );

    let last = backend
        .invoke(
            "backend_space_hierarchy",
            json!({ "roomId": "!space:hs", "maxDepth": 1, "from": "p2" }),
        )
        .await
        .unwrap();
    assert!(last["nextBatch"].is_null());

    let queries = queries.lock().unwrap();
    // The limit is capped; an absent maxDepth is not sent (unlimited).
    assert!(
        queries[0].contains("limit=100") && queries[0].contains("suggested_only=true"),
        "{}",
        queries[0]
    );
    assert!(!queries[0].contains("max_depth"), "{}", queries[0]);
    assert!(
        queries[1].contains("max_depth=1") && queries[1].contains("from=p2"),
        "{}",
        queries[1]
    );
    assert!(queries[0].contains("/rooms/!space:hs/hierarchy"));

    assert!(backend
        .invoke("backend_space_hierarchy", json!({ "roomId": "space" }))
        .await
        .is_err());
}

#[tokio::test]
async fn notifications_are_paged_filtered_and_shaped_like_messages() {
    let queries = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen = queries.clone();
    let (backend, _mock) = backend_with_room(false, json!({}), move |_, path, _| {
        if !path.contains("/notifications") {
            return None;
        }
        seen.lock().unwrap().push(path.to_owned());
        Some((
            200,
            json!({
                "next_token": "n2",
                "notifications": [
                    { "room_id": ROOM, "read": false, "ts": 1_700_000_000_000u64,
                      "actions": ["notify", { "set_tweak": "highlight" }],
                      "event": message("$m", 1_700_000_000_000, "hello") },
                    // An encrypted event of a room this account never synced stays undecryptable.
                    { "room_id": "!other:hs", "read": true, "ts": 5, "actions": ["notify"],
                      "event": { "type": "m.room.encrypted", "event_id": "$e", "sender": "@bob:hs",
                        "origin_server_ts": 5, "content": { "algorithm": "m.megolm.v1.aes-sha2" } } },
                ],
            }),
        ))
    })
    .await;

    let page = backend
        .invoke(
            "backend_notifications",
            json!({ "from": "n1", "only": "highlight", "limit": 10 }),
        )
        .await
        .unwrap();
    assert_eq!(page["nextToken"], "n2");
    let [first, second] = &page["notifications"].as_array().unwrap()[..] else {
        panic!("{page}")
    };
    assert_eq!(first["roomId"], ROOM);
    assert_eq!(first["read"], false);
    assert_eq!(first["ts"], 1_700_000_000_000u64);
    assert_eq!(first["actions"], json!(["notify", { "set_tweak": "highlight" }]));
    assert_eq!(first["event"]["eventId"], "$m");
    assert_eq!(first["event"]["sender"], "@bob:hs");
    assert_eq!(first["event"]["body"], "hello");
    assert_eq!(first["event"]["timestampMs"], 1_700_000_000_000u64);
    assert_eq!(first["event"]["utd"], false);
    assert_eq!(first["content"]["body"], "hello");
    assert_eq!(second["read"], true);
    assert_eq!(second["event"]["eventType"], "m.room.encrypted");
    assert_eq!(second["event"]["utd"], true);

    let query = queries.lock().unwrap()[0].clone();
    assert!(
        query.contains("from=n1") && query.contains("only=highlight") && query.contains("limit=10"),
        "{query}"
    );
    let error = backend
        .invoke("backend_notifications", json!({ "only": "everything" }))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("unknown notification filter"), "{error}");
}

#[tokio::test]
async fn a_single_event_is_fetched_and_a_missing_one_is_null() {
    let (backend, _mock) = backend_with_room(false, json!({}), |_, path, _| {
        let path = decode(path);
        if path.contains("/event/$gone") {
            return Some((404, json!({ "errcode": "M_NOT_FOUND", "error": "Event not found." })));
        }
        if path.contains("/event/$denied") {
            return Some((
                403,
                json!({ "errcode": "M_FORBIDDEN", "error": "You don't have permission" }),
            ));
        }
        if path.contains("/event/$boom") {
            return Some((400, json!({ "errcode": "M_BAD_JSON", "error": "boom" })));
        }
        path.contains("/event/$pinned")
            .then(|| (200, message("$pinned", 42, "pinned text")))
    })
    .await;

    let found = backend
        .invoke("backend_room_event", json!({ "roomId": ROOM, "eventId": "$pinned" }))
        .await
        .unwrap();
    assert_eq!(found["eventId"], "$pinned");
    assert_eq!(found["body"], "pinned text");
    assert_eq!(found["timestampMs"], 42);
    for missing in ["$gone", "$denied"] {
        let value = backend
            .invoke("backend_room_event", json!({ "roomId": ROOM, "eventId": missing }))
            .await
            .unwrap();
        assert!(value.is_null(), "{missing}");
    }
    let error = backend
        .invoke("backend_room_event", json!({ "roomId": ROOM, "eventId": "$boom" }))
        .await
        .unwrap_err()
        .to_string();
    assert!(error.starts_with("room event: "), "{error}");
    let unknown = backend
        .invoke(
            "backend_room_event",
            json!({ "roomId": "!nowhere:hs", "eventId": "$pinned" }),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(unknown.contains("room not found"), "{unknown}");
}

#[tokio::test]
async fn jump_to_time_finds_an_event_and_types_the_failures() {
    let queries = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen = queries.clone();
    let (backend, _mock) = backend_with_room(false, json!({}), move |_, path, _| {
        if !path.contains("/timestamp_to_event") {
            return None;
        }
        seen.lock().unwrap().push(path.to_owned());
        Some(if path.contains("ts=1000") {
            (
                404,
                json!({ "errcode": "M_NOT_FOUND", "error": "Unable to find event" }),
            )
        } else if path.contains("ts=2000") {
            (
                404,
                json!({ "errcode": "M_UNRECOGNIZED", "error": "Unrecognized request" }),
            )
        } else {
            (200, json!({ "event_id": "$found", "origin_server_ts": 1_234 }))
        })
    })
    .await;

    let found = backend
        .invoke(
            "backend_timestamp_to_event",
            json!({ "roomId": ROOM, "ts": 5_000, "dir": "b" }),
        )
        .await
        .unwrap();
    assert_eq!(found, json!({ "eventId": "$found", "ts": 1_234 }));
    backend
        .invoke(
            "backend_timestamp_to_event",
            json!({ "roomId": ROOM, "ts": 5_000, "dir": "forward" }),
        )
        .await
        .unwrap();
    {
        let queries = queries.lock().unwrap();
        assert!(
            queries[0].contains("ts=5000") && queries[0].contains("dir=b"),
            "{}",
            queries[0]
        );
        assert!(queries[1].contains("dir=f"), "{}", queries[1]);
    }

    // No event there: a plain error the page reads as "nothing found", not as "unsupported".
    let none = backend
        .invoke(
            "backend_timestamp_to_event",
            json!({ "roomId": ROOM, "ts": 1_000, "dir": "f" }),
        )
        .await
        .unwrap_err();
    assert!(none.to_string().contains("M_NOT_FOUND"), "{none}");
    // An old server has no such endpoint.
    let old = failure(
        backend
            .invoke(
                "backend_timestamp_to_event",
                json!({ "roomId": ROOM, "ts": 2_000, "dir": "f" }),
            )
            .await
            .unwrap_err(),
    );
    assert_eq!(old["code"], "unsupported");
    assert_eq!(old["status"], 404);
    for bad in [
        json!({ "roomId": ROOM, "ts": 1, "dir": "up" }),
        json!({ "roomId": ROOM, "ts": 1 }),
    ] {
        assert!(backend.invoke("backend_timestamp_to_event", bad).await.is_err());
    }
}

#[tokio::test]
async fn delayed_events_are_listed_sent_updated_and_never_sent_early() {
    let delay_feature = json!({ "org.matrix.msc4140": true });
    let (backend, mock) = backend_with_room(false, delay_feature, |method, path, body| {
        let path = decode(path);
        if path.contains("/delayed_events/") {
            assert_eq!(method, "POST");
            return Some(if path.ends_with("/gone") {
                (
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "No such delayed event" }),
                )
            } else {
                assert!(serde_json::from_slice::<Value>(body).unwrap()["action"].is_string());
                (200, json!({}))
            });
        }
        if path.contains("/delayed_events") {
            assert_eq!(method, "GET");
            return Some((
                200,
                json!({ "scheduled": [{
                    "delay_id": "d1", "room_id": ROOM, "type": "m.room.message", "delay": 60_000,
                    "running_since": 1_000, "content": { "msgtype": "m.text", "body": "later" },
                }], "finalised": [] }),
            ));
        }
        if path.contains("/send/") && path.contains("org.matrix.msc4140.delay=") {
            assert_eq!(method, "PUT");
            return Some(if path.contains("delay=999999999") {
                (
                    400,
                    json!({ "errcode": "M_MAX_DELAY_EXCEEDED", "error": "too long",
                        "org.matrix.msc4140.max_delay": 86_400_000 }),
                )
            } else {
                assert_eq!(serde_json::from_slice::<Value>(body).unwrap()["body"], "hello later");
                (200, json!({ "delay_id": "d-new" }))
            });
        }
        if path.contains("/state/") && path.contains("org.matrix.msc4140.delay=") {
            return Some((200, json!({ "delay_id": "d-state" })));
        }
        None
    })
    .await;

    let sent = backend
        .invoke(
            "backend_send_delayed_event",
            json!({ "roomId": ROOM, "eventType": "m.room.message", "delayMs": 60_000,
                "content": { "msgtype": "m.text", "body": "hello later" } }),
        )
        .await
        .unwrap();
    assert_eq!(sent, json!({ "delayId": "d-new" }));
    let state = backend
        .invoke(
            "backend_send_delayed_event",
            json!({ "roomId": ROOM, "eventType": "org.matrix.msc3401.call.member", "stateKey": "@alice:hs_D",
                "delayMs": 8_000, "content": {} }),
        )
        .await
        .unwrap();
    assert_eq!(state, json!({ "delayId": "d-state" }));

    let too_long = failure(
        backend
            .invoke(
                "backend_send_delayed_event",
                json!({ "roomId": ROOM, "eventType": "m.room.message", "delayMs": 999_999_999,
                    "content": { "msgtype": "m.text", "body": "x" } }),
            )
            .await
            .unwrap_err(),
    );
    assert_eq!(too_long["errcode"], "M_MAX_DELAY_EXCEEDED");
    assert_eq!(too_long["maxDelayMs"], 86_400_000);
    assert_eq!(too_long["status"], 400);

    let list = backend.invoke("backend_delayed_events_list", json!({})).await.unwrap();
    assert_eq!(list["events"].as_array().unwrap().len(), 1);
    assert_eq!(list["events"][0]["delayId"], "d1");
    assert_eq!(list["events"][0]["eventType"], "m.room.message");
    assert_eq!(list["events"][0]["sendAt"], 61_000);

    for action in ["send", "cancel", "restart"] {
        let done = backend
            .invoke(
                "backend_update_delayed_event",
                json!({ "delayId": "d1", "action": action }),
            )
            .await
            .unwrap();
        assert!(done.is_null(), "{action}");
    }
    let gone = backend
        .invoke(
            "backend_update_delayed_event",
            json!({ "delayId": "gone", "action": "cancel" }),
        )
        .await
        .unwrap_err();
    assert!(gone.to_string().contains("M_NOT_FOUND"), "{gone}");
    for bad in [
        json!({ "delayId": "d1", "action": "explode" }),
        json!({ "delayId": " ", "action": "send" }),
    ] {
        assert!(backend.invoke("backend_update_delayed_event", bad).await.is_err());
    }
    for bad in [
        json!({ "roomId": ROOM, "eventType": "m.room.message", "delayMs": 0, "content": {} }),
        json!({ "roomId": ROOM, "eventType": "m.room.message", "delayMs": 5, "content": "text" }),
    ] {
        assert!(backend.invoke("backend_send_delayed_event", bad).await.is_err());
    }
    let requests = mock.requests();
    let updates: Vec<&String> = requests.iter().filter(|r| r.contains("/delayed_events/d1")).collect();
    assert_eq!(updates.len(), 3);
    assert!(updates[1].ends_with(r#"{"action":"cancel"}"#), "{}", updates[1]);
}

#[tokio::test]
async fn a_server_without_delayed_events_is_never_asked_to_send_one() {
    let (backend, mock) = backend_with_room(false, json!({}), |_, _, _| None).await;
    for (cmd, args) in [
        (
            "backend_send_delayed_event",
            json!({ "roomId": ROOM, "eventType": "m.room.message", "delayMs": 5_000, "content": { "body": "now?" } }),
        ),
        ("backend_delayed_events_list", json!({})),
        (
            "backend_update_delayed_event",
            json!({ "delayId": "d1", "action": "send" }),
        ),
    ] {
        let error = failure(backend.invoke(cmd, args).await.unwrap_err());
        assert_eq!(error["code"], "unsupported", "{cmd}");
        assert_eq!(error["retryable"], false);
    }
    // A server without the feature would send the message right away and drop the delay.
    assert!(
        !mock
            .requests()
            .iter()
            .any(|r| r.starts_with("PUT ") && r.contains("/send/")),
        "{:?}",
        mock.requests()
    );
}

#[tokio::test]
async fn an_encrypted_room_gets_no_plain_delayed_message_but_a_delayed_state_event() {
    let (backend, mock) = backend_with_room(true, json!({ "org.matrix.msc4140": true }), |_, path, _| {
        path.contains("/state/")
            .then(|| (200, json!({ "delay_id": "d-state" })))
    })
    .await;
    let refused = failure(
        backend
            .invoke(
                "backend_send_delayed_event",
                json!({ "roomId": ROOM, "eventType": "m.room.message", "delayMs": 5_000,
                    "content": { "msgtype": "m.text", "body": "plaintext-zebra" } }),
            )
            .await
            .unwrap_err(),
    );
    assert_eq!(refused["code"], "unsupported");
    assert!(
        !mock.requests().iter().any(|r| r.contains("plaintext-zebra")),
        "{:?}",
        mock.requests()
    );
    let state = backend
        .invoke(
            "backend_send_delayed_event",
            json!({ "roomId": ROOM, "eventType": "org.matrix.msc3401.call.member", "stateKey": "", "delayMs": 5_000,
                "content": {} }),
        )
        .await
        .unwrap();
    assert_eq!(state["delayId"], "d-state");
}

#[tokio::test]
async fn addresses_directory_visibility_and_upgrade_reach_the_server() {
    let (backend, mock) = backend_with_room(false, json!({}), |method, path, body| {
        let path = decode(path);
        if path.contains("/directory/room/#taken:hs") {
            return Some((
                409,
                json!({ "errcode": "M_ROOM_IN_USE", "error": "Room alias already taken" }),
            ));
        }
        if path.contains("/directory/room/") {
            return Some((200, json!({})));
        }
        if path.contains("/directory/list/room/") {
            return Some(if method == "GET" {
                (200, json!({ "visibility": "public" }))
            } else {
                assert_eq!(
                    serde_json::from_slice::<Value>(body).unwrap(),
                    json!({ "visibility": "private" })
                );
                (200, json!({}))
            });
        }
        if path.contains("/aliases") {
            return Some((200, json!({ "aliases": ["#a:hs", "#b:hs"] })));
        }
        if path.contains("/upgrade") {
            return Some(
                if serde_json::from_slice::<Value>(body).unwrap()["new_version"] == "99" {
                    (
                        400,
                        json!({ "errcode": "M_UNSUPPORTED_ROOM_VERSION", "error": "Unsupported room version" }),
                    )
                } else {
                    (200, json!({ "replacement_room": "!new:hs" }))
                },
            );
        }
        None
    })
    .await;

    assert!(backend
        .invoke("backend_set_room_alias", json!({ "roomId": ROOM, "alias": "#new:hs" }))
        .await
        .unwrap()
        .is_null());
    let taken = backend
        .invoke(
            "backend_set_room_alias",
            json!({ "roomId": ROOM, "alias": "#taken:hs" }),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(
        taken.starts_with("set room alias: ") && taken.contains("M_ROOM_IN_USE"),
        "{taken}"
    );
    assert!(backend
        .invoke("backend_set_room_alias", json!({ "alias": "#new:hs" }))
        .await
        .is_err());
    assert!(backend
        .invoke("backend_set_room_alias", json!({ "roomId": ROOM, "alias": "new" }))
        .await
        .is_err());
    assert!(backend
        .invoke("backend_delete_room_alias", json!({ "alias": "#new:hs" }))
        .await
        .unwrap()
        .is_null());
    let aliases = backend
        .invoke("backend_room_aliases", json!({ "roomId": ROOM }))
        .await
        .unwrap();
    assert_eq!(aliases, json!({ "aliases": ["#a:hs", "#b:hs"] }));

    let visibility = backend
        .invoke("backend_get_room_visibility", json!({ "roomId": ROOM }))
        .await
        .unwrap();
    assert_eq!(visibility, json!({ "visibility": "public" }));
    backend
        .invoke(
            "backend_set_room_visibility",
            json!({ "roomId": ROOM, "visibility": "private" }),
        )
        .await
        .unwrap();
    assert!(backend
        .invoke(
            "backend_set_room_visibility",
            json!({ "roomId": ROOM, "visibility": "secret" })
        )
        .await
        .is_err());

    let upgraded = backend
        .invoke("backend_upgrade_room", json!({ "roomId": ROOM, "newVersion": "11" }))
        .await
        .unwrap();
    assert_eq!(upgraded, json!({ "replacementRoom": "!new:hs" }));
    let refused = backend
        .invoke("backend_upgrade_room", json!({ "roomId": ROOM, "newVersion": "99" }))
        .await
        .unwrap_err()
        .to_string();
    assert!(refused.contains("M_UNSUPPORTED_ROOM_VERSION"), "{refused}");

    let requests: Vec<String> = mock.requests().iter().map(|r| decode(r)).collect();
    assert!(
        requests
            .iter()
            .any(|r| r.starts_with("PUT /_matrix/client/v3/directory/room/#new:hs ")
                && r.contains(r#""room_id":"!room:hs""#)),
        "{requests:?}"
    );
    assert!(
        requests
            .iter()
            .any(|r| r.starts_with("DELETE /_matrix/client/v3/directory/room/#new:hs")),
        "{requests:?}"
    );
    assert!(
        requests
            .iter()
            .any(|r| r.starts_with("PUT /_matrix/client/v3/directory/list/room/!room:hs")),
        "{requests:?}"
    );
}
