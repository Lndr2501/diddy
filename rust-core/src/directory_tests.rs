//! `backend_search_messages`, `backend_public_rooms`, `backend_search_users`,
//! `backend_get_profile` and `backend_set_profile` against the mock homeserver.

use std::sync::Mutex;

use serde_json::{json, Value};

use super::tests::{login_response, temp_dir, MockHomeserver};
use super::{client_builder, inner_of};
use crate::protocol::Backend;

const USER: &str = "@alice:hs";

async fn login(mock: &MockHomeserver) -> Backend {
    let backend = Backend::new(temp_dir("directory"));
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

fn body_of(body: &[u8]) -> Value {
    serde_json::from_slice(body).unwrap_or(Value::Null)
}

fn event(id: &str, room: &str, content: Value) -> Value {
    json!({
        "type": "m.room.message",
        "event_id": id,
        "room_id": room,
        "sender": "@bob:hs",
        "origin_server_ts": 1_700_000_000_000u64,
        "content": content,
    })
}

#[tokio::test]
async fn message_search_sends_filters_and_paginates() {
    let seen = Mutex::new(Vec::<(String, Value)>::new());
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "DIR")], move |method, path, body| {
        if !path.contains("/search") || path.contains("user_directory") {
            return None;
        }
        assert_eq!(method, "POST");
        let mut seen = seen.lock().unwrap();
        seen.push((path.to_owned(), body_of(body)));
        let second = path.contains("next_batch=page2");
        Some((
            200,
            json!({"search_categories": {"room_events": {
                "count": 3,
                "highlights": ["hello"],
                "next_batch": if second { Value::Null } else { json!("page2") },
                "results": if second {
                    json!([])
                } else {
                    json!([
                        {"rank": 1.5, "context": {}, "result": event("$a", "!r:hs", json!({
                            "msgtype": "m.text", "body": "hello world",
                            "format": "org.matrix.custom.html", "formatted_body": "<b>hello</b> world",
                        }))},
                        {"rank": 0.5, "context": {}, "result": event("$edit", "!r:hs", json!({
                            "msgtype": "m.text", "body": "* hello again",
                            "m.new_content": {"msgtype": "m.text", "body": "hello again"},
                            "m.relates_to": {"rel_type": "m.replace", "event_id": "$orig"},
                        }))},
                    ])
                },
            }}}),
        ))
    });
    let backend = login(&mock).await;

    let first = backend
        .invoke(
            "backend_search_messages",
            json!({"term": "  hello ", "roomIds": ["!r:hs"], "senders": ["@bob:hs"], "orderBy": "rank", "limit": 500}),
        )
        .await
        .unwrap();
    assert_eq!(first["nextBatch"], "page2");
    assert_eq!(first["count"], 3);
    assert_eq!(first["highlights"], json!(["hello"]));
    let hits = first["results"].as_array().unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0]["eventId"], "$a");
    assert_eq!(hits[0]["originalEventId"], "$a");
    assert_eq!(hits[0]["roomId"], "!r:hs");
    assert_eq!(hits[0]["sender"], "@bob:hs");
    assert_eq!(hits[0]["body"], "hello world");
    assert_eq!(hits[0]["formattedBody"], "<b>hello</b> world");
    assert_eq!(hits[0]["edited"], false);
    assert_eq!(hits[0]["timestampMs"], 1_700_000_000_000u64);
    assert_eq!(hits[1]["eventId"], "$edit");
    assert_eq!(hits[1]["originalEventId"], "$orig");
    assert_eq!(hits[1]["edited"], true);
    assert_eq!(hits[1]["body"], "hello again");

    let second = backend
        .invoke("backend_search_messages", json!({"term": "hello", "nextBatch": "page2"}))
        .await
        .unwrap();
    assert_eq!(second["nextBatch"], Value::Null);
    assert_eq!(second["results"], json!([]));

    let requests: Vec<String> = mock.requests().into_iter().filter(|r| r.contains("/search")).collect();
    assert_eq!(requests.len(), 2);
    let criteria: Value = body_of(requests[0].split_once("/search").unwrap().1.split_once(' ').unwrap().1.as_bytes());
    let criteria = &criteria["search_categories"]["room_events"];
    assert_eq!(criteria["search_term"], "hello");
    assert_eq!(criteria["order_by"], "rank");
    assert_eq!(criteria["filter"]["rooms"], json!(["!r:hs"]));
    assert_eq!(criteria["filter"]["senders"], json!(["@bob:hs"]));
    assert_eq!(criteria["filter"]["limit"], 50, "the limit is capped");
    assert!(requests[1].contains("next_batch=page2"), "{}", requests[1]);

    // Nothing to ask for: refused before any request.
    for args in [
        json!({"term": "   "}),
        json!({"term": "x", "orderBy": "sideways"}),
        json!({"term": "x", "roomIds": ["not a room"]}),
    ] {
        backend.invoke("backend_search_messages", args).await.unwrap_err();
    }
    assert_eq!(mock.requests().iter().filter(|r| r.contains("/search")).count(), 2);
    logout(backend).await;
}

#[tokio::test]
async fn public_rooms_filters_pages_and_asks_another_server() {
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "DIR")], |method, path, _| {
        if !path.contains("/publicRooms") {
            return None;
        }
        assert_eq!(method, "POST");
        Some((
            200,
            json!({
                "chunk": [
                    {"room_id": "!pub:other.org", "name": "Public", "topic": "Hi", "canonical_alias": "#pub:other.org",
                     "num_joined_members": 42, "world_readable": true, "guest_can_join": false,
                     "avatar_url": "mxc://other.org/abc", "join_rule": "public"},
                    {"room_id": "!bare:other.org", "num_joined_members": 1, "world_readable": false,
                     "guest_can_join": false, "room_type": "m.space"},
                ],
                "next_batch": "n1",
                "prev_batch": "p1",
                "total_room_count_estimate": 99,
            }),
        ))
    });
    let backend = login(&mock).await;
    let page = backend
        .invoke(
            "backend_public_rooms",
            json!({"server": "other.org", "filter": " rust ", "since": "s0", "limit": 5}),
        )
        .await
        .unwrap();
    assert_eq!(page["nextBatch"], "n1");
    assert_eq!(page["prevBatch"], "p1");
    assert_eq!(page["totalRoomCountEstimate"], 99);
    let rooms = page["chunk"].as_array().unwrap();
    assert_eq!(rooms[0]["roomId"], "!pub:other.org");
    assert_eq!(rooms[0]["name"], "Public");
    assert_eq!(rooms[0]["topic"], "Hi");
    assert_eq!(rooms[0]["canonicalAlias"], "#pub:other.org");
    assert_eq!(rooms[0]["avatarUrl"], "mxc://other.org/abc");
    assert_eq!(rooms[0]["numJoinedMembers"], 42);
    assert_eq!(rooms[0]["worldReadable"], true);
    assert_eq!(rooms[0]["joinRule"], "public");
    assert_eq!(rooms[1]["name"], Value::Null);
    assert_eq!(rooms[1]["roomType"], "m.space");

    let request = mock.requests().into_iter().find(|r| r.contains("/publicRooms")).unwrap();
    assert!(request.contains("server=other.org"), "{request}");
    let body: Value = body_of(request.split_once(' ').unwrap().1.split_once(' ').unwrap().1.as_bytes());
    assert_eq!(body["filter"]["generic_search_term"], "rust");
    assert_eq!(body["since"], "s0");
    assert_eq!(body["limit"], 5);

    backend
        .invoke("backend_public_rooms", json!({"server": "not a server name"}))
        .await
        .unwrap_err();
    assert_eq!(mock.requests().iter().filter(|r| r.contains("/publicRooms")).count(), 1);
    logout(backend).await;
}

#[tokio::test]
async fn user_directory_search_maps_users() {
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "DIR")], |_, path, body| {
        if !path.contains("/user_directory/search") {
            return None;
        }
        let body = body_of(body);
        assert_eq!(body["search_term"], "bo");
        assert_eq!(body["limit"], 7);
        Some((
            200,
            json!({"limited": true, "results": [
                {"user_id": "@bob:hs", "display_name": "Bob", "avatar_url": "mxc://hs/bob"},
                {"user_id": "@bo:hs"},
            ]}),
        ))
    });
    let backend = login(&mock).await;
    let answer = backend
        .invoke("backend_search_users", json!({"term": " bo ", "limit": 7}))
        .await
        .unwrap();
    assert_eq!(answer["limited"], true);
    assert_eq!(answer["results"][0]["userId"], "@bob:hs");
    assert_eq!(answer["results"][0]["displayName"], "Bob");
    assert_eq!(answer["results"][0]["avatarUrl"], "mxc://hs/bob");
    assert_eq!(answer["results"][1]["displayName"], Value::Null);
    backend.invoke("backend_search_users", json!({"term": ""})).await.unwrap_err();
    logout(backend).await;
}

#[tokio::test]
async fn profiles_are_read_and_written_field_by_field() {
    let profile = Mutex::new(json!({"displayname": "Alice", "avatar_url": "mxc://hs/old"}));
    let mock = MockHomeserver::with_routes(vec![login_response(USER, "DIR")], move |method, path, body| {
        let path = decode_path(path);
        let base = "/_matrix/client/v3/profile/";
        let rest = path.strip_prefix(base)?;
        let mut profile = profile.lock().unwrap();
        match (method, rest) {
            ("GET", user) if user == "@alice:hs" || user == "@bob:hs" => Some((200, profile.clone())),
            ("GET", _) => Some((404, json!({"errcode": "M_NOT_FOUND", "error": "no profile"}))),
            ("PUT", "@alice:hs/displayname") => {
                profile["displayname"] = body_of(body)["displayname"].clone();
                Some((200, json!({})))
            }
            ("PUT", "@alice:hs/avatar_url") => {
                profile["avatar_url"] = body_of(body)["avatar_url"].clone();
                Some((200, json!({})))
            }
            _ => None,
        }
    });
    let backend = login(&mock).await;

    let got = backend
        .invoke("backend_get_profile", json!({"userId": "@bob:hs"}))
        .await
        .unwrap();
    assert_eq!(got, json!({"userId": "@bob:hs", "displayName": "Alice", "avatarUrl": "mxc://hs/old"}));
    let error = backend
        .invoke("backend_get_profile", json!({"userId": "@ghost:hs"}))
        .await
        .unwrap_err();
    assert!(error.to_string().contains("M_NOT_FOUND"), "{error}");

    // Only the display name: the avatar request is never sent.
    backend
        .invoke("backend_set_profile", json!({"displayName": "  Alice B  "}))
        .await
        .unwrap();
    let writes = |mock: &MockHomeserver| mock.requests().into_iter().filter(|r| r.starts_with("PUT")).count();
    assert_eq!(writes(&mock), 1);
    let got = backend.invoke("backend_get_profile", json!({"userId": USER})).await.unwrap();
    assert_eq!(got["displayName"], "Alice B");
    assert_eq!(got["avatarUrl"], "mxc://hs/old");

    // A bad avatar changes nothing, not even the name sent with it.
    for args in [
        json!({"displayName": "Mallory", "avatarUrl": "https://evil.example/a.png"}),
        json!({"displayName": "x".repeat(300)}),
    ] {
        backend.invoke("backend_set_profile", args).await.unwrap_err();
    }
    assert_eq!(writes(&mock), 1);

    backend
        .invoke("backend_set_profile", json!({"avatarUrl": "mxc://hs/new"}))
        .await
        .unwrap();
    let got = backend.invoke("backend_get_profile", json!({"userId": USER})).await.unwrap();
    assert_eq!(got["displayName"], "Alice B");
    assert_eq!(got["avatarUrl"], "mxc://hs/new");

    // `null` removes the avatar; the server's answer then has none.
    backend.invoke("backend_set_profile", json!({"avatarUrl": null})).await.unwrap();
    let got = backend.invoke("backend_get_profile", json!({"userId": USER})).await.unwrap();
    assert_eq!(got["avatarUrl"], Value::Null);
    logout(backend).await;
}

#[tokio::test]
async fn directory_commands_need_a_session() {
    let backend = Backend::new(temp_dir("directory-none"));
    for (cmd, args) in [
        ("backend_search_messages", json!({"term": "x"})),
        ("backend_public_rooms", json!({})),
        ("backend_search_users", json!({"term": "x"})),
        ("backend_get_profile", json!({"userId": USER})),
        ("backend_set_profile", json!({"displayName": "x"})),
    ] {
        assert_eq!(backend.invoke(cmd, args).await.unwrap_err().to_string(), "backend not started", "{cmd}");
    }
    std::fs::remove_dir_all(backend.data_dir()).unwrap();
}
