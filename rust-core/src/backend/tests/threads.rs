use super::*;
use crate::protocol::Backend;

const ROOM: &str = "!thread:example.org";
const ALICE: &str = "@alice:example.org";
const BOB: &str = "@bob:example.org";

fn reply(id: &str, ts: u64, body: &str) -> Value {
    json!({
        "type": "m.room.message", "event_id": id, "sender": BOB, "room_id": ROOM,
        "origin_server_ts": ts,
        "content": { "msgtype": "m.text", "body": body, "m.relates_to": {
            "rel_type": "m.thread", "event_id": "$root", "is_falling_back": true,
            "m.in_reply_to": { "event_id": "$root" } } },
    })
}

#[tokio::test]
async fn a_thread_is_read_page_by_page_with_its_root() {
    let root = json!({
        "type": "m.room.message", "event_id": "$root", "sender": ALICE, "room_id": ROOM,
        "origin_server_ts": 1,
        "content": { "msgtype": "m.text", "body": "start" },
        "unsigned": { "m.relations": { "m.thread": {
            "count": 3, "current_user_participated": false,
            "latest_event": { "sender": BOB, "origin_server_ts": 30 } } } },
    });
    let served_root = root.clone();
    let mock = MockHomeserver::with_responses(vec![], move |path| {
        if path.contains("/relations/") {
            // Newest first, as the server returns it; the page before comes with `next_batch`.
            return Some(if path.contains("from=older") {
                json!({ "chunk": [reply("$r1", 10, "first")] })
            } else {
                json!({
                    "chunk": [reply("$r3", 30, "third"), reply("$r2", 20, "second")],
                    "next_batch": "older",
                })
            });
        }
        if path.contains("/event/") {
            return Some(served_root.clone());
        }
        if path.contains("/sync?") && !path.contains("since=") {
            return Some(json!({
                "next_batch": "s1",
                "rooms": { "join": { (ROOM): {
                    "state": { "events": [
                        { "type": "m.room.create", "event_id": "$create", "sender": ALICE, "state_key": "",
                          "origin_server_ts": 1, "content": { "room_version": "11" } },
                        { "type": "m.room.member", "event_id": "$alice", "sender": ALICE, "state_key": ALICE,
                          "origin_server_ts": 1, "content": { "membership": "join" } },
                    ] },
                    "timeline": { "events": [root.clone()] },
                } } },
            }));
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

    let first = backend
        .invoke(
            "backend_room_thread",
            json!({ "roomId": ROOM, "rootId": "$root", "limit": 2 }),
        )
        .await
        .unwrap();
    assert_eq!(first["root"]["eventId"], "$root");
    assert_eq!(first["root"]["thread"]["count"], 3);
    let ids: Vec<&str> = first["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["eventId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["$r2", "$r3"], "oldest first within the page");
    assert_eq!(first["messages"][0]["relation"]["relType"], "m.thread");
    assert_eq!(first["messages"][0]["relation"]["isFallingBack"], true);
    assert_eq!(first["prevBatch"], "older");

    let older = backend
        .invoke(
            "backend_room_thread",
            json!({ "roomId": ROOM, "rootId": "$root", "from": "older" }),
        )
        .await
        .unwrap();
    assert!(older.get("root").is_none(), "only the first page carries the root");
    assert_eq!(older["messages"][0]["eventId"], "$r1");
    assert!(older["prevBatch"].is_null(), "no token: the start of the thread");

    let bad = backend
        .invoke(
            "backend_room_thread",
            json!({ "roomId": ROOM, "rootId": "not an event id" }),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(bad.starts_with("rootId"), "{bad}");
    let unknown = backend
        .invoke(
            "backend_room_thread",
            json!({ "roomId": "!nowhere:example.org", "rootId": "$root" }),
        )
        .await
        .unwrap_err()
        .to_string();
    assert!(unknown.contains("room not found"), "{unknown}");
}
