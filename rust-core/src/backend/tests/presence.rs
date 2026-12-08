use super::*;
use crate::protocol::Backend;

#[tokio::test]
async fn sidecar_sends_receipts_and_typing_and_loads_members() {
    const ROOM: &str = "!presence:example.org";
    const ALICE: &str = "@alice:example.org";
    const BOB: &str = "@bob:example.org";
    let member = |id, user, content| {
        json!({
            "type": "m.room.member", "event_id": id, "sender": user, "state_key": user,
            "room_id": ROOM, "origin_server_ts": 1, "content": content,
        })
    };
    let alice = member("$alice", ALICE, json!({ "membership": "join" }));
    let bob = member(
        "$bob",
        BOB,
        json!({
            "membership": "join", "displayname": "Bob", "avatar_url": "mxc://example.org/bob",
        }),
    );
    let mock = MockHomeserver::with_responses(vec![], move |path| {
        if path.ends_with("/members") {
            return Some(json!({ "chunk": [alice, bob] }));
        }
        if path.contains("/sync?") && !path.contains("since=") {
            return Some(json!({
                "next_batch": "presence",
                "to_device": { "events": [{ "type": "m.call.test", "sender": BOB, "content": {} }] },
                "rooms": { "join": { (ROOM): {
                    "state": { "events": [
                        { "type": "m.room.create", "event_id": "$create", "sender": ALICE, "state_key": "",
                          "origin_server_ts": 1, "content": { "room_version": "11" } },
                        alice,
                        { "type": "m.room.power_levels", "event_id": "$powers", "sender": ALICE, "state_key": "",
                          "origin_server_ts": 1, "content": { "users": { (ALICE): 100 }, "users_default": 25 } },
                    ] },
                    "timeline": { "events": [
                        { "type": "m.rtc.test", "event_id": "$rtc", "sender": ALICE,
                          "origin_server_ts": 1, "content": {} },
                    ] },
                    "ephemeral": { "events": [
                        { "type": "m.typing", "content": { "user_ids": [BOB] } },
                        { "type": "m.receipt", "content": {
                            "$rtc": { "m.read": { (BOB): { "ts": 42, "thread_id": "main" } },
                                      "m.read.private": { (ALICE): {} } },
                        } },
                    ] },
                } } },
            }));
        }
        if path.contains("/sync?") && path.contains("since=presence") {
            return Some(json!({
                "next_batch": "clear",
                "rooms": { "join": { (ROOM): {
                    "ephemeral": { "events": [{ "type": "m.typing", "content": { "user_ids": [] } }] },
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

    let wait = || async {
        tokio::time::timeout(Duration::from_secs(10), backend.invoke("backend_wait_sync", json!({})))
            .await
            .expect("sync delta arrives")
            .unwrap()
    };
    let delta = wait().await;
    assert_eq!(delta["nextBatch"], "presence");
    assert_eq!(
        delta["rooms"],
        json!([{ "roomId": ROOM, "newEvents": 1, "limited": false }])
    );
    assert_eq!(delta["toDevice"][0]["type"], "m.call.test");
    assert_eq!(delta["rtcEvents"][0]["event"]["event_id"], "$rtc");
    assert_eq!(
        delta["ephemeral"],
        json!([{
            "roomId": ROOM,
            "typingUserIds": [BOB],
            "receipts": [
                { "eventId": "$rtc", "userId": BOB, "receiptType": "m.read", "ts": 42, "threadId": "main" },
                { "eventId": "$rtc", "userId": ALICE, "receiptType": "m.read.private" },
            ],
        }])
    );
    assert_eq!(
        wait().await["ephemeral"],
        json!([{ "roomId": ROOM, "typingUserIds": [] }])
    );
    assert!(wait().await.get("ephemeral").is_none());

    for receipt_type in ["m.read", "m.read.private"] {
        let args = json!({ "roomId": ROOM, "eventId": "$rtc", "receiptType": receipt_type });
        assert!(backend.invoke("backend_send_receipt", args).await.unwrap().is_null());
    }
    let invalid = json!({ "roomId": ROOM, "eventId": "$rtc", "receiptType": "m.fully_read" });
    assert!(backend.invoke("backend_send_receipt", invalid).await.is_err());
    for args in [
        json!({ "roomId": ROOM, "typing": true, "timeoutMs": 2500 }),
        json!({ "roomId": ROOM, "typing": false }),
        json!({ "roomId": ROOM, "typing": true }),
    ] {
        assert!(backend.invoke("backend_set_typing", args).await.unwrap().is_null());
    }

    let args = json!({ "roomId": ROOM });
    let members = backend.invoke("backend_room_members", args.clone()).await.unwrap();
    let cached = backend.invoke("backend_room_members", args).await.unwrap();
    let expected = [
        json!({ "userId": ALICE, "displayName": null, "avatarUrl": null, "membership": "join", "powerLevel": 100 }),
        json!({ "userId": BOB, "displayName": "Bob", "avatarUrl": "mxc://example.org/bob",
                "membership": "join", "powerLevel": 25 }),
    ];
    for result in [members, cached] {
        let list = result.as_array().unwrap();
        assert_eq!(list.len(), expected.len());
        assert!(expected.iter().all(|member| list.contains(member)), "{list:?}");
    }
    backend.shutdown(Duration::from_secs(1)).await;

    let requests = mock.requests();
    for receipt_type in ["m.read", "m.read.private"] {
        assert!(requests
            .iter()
            .any(|r| r.starts_with("POST ") && r.contains(&format!("/receipt/{receipt_type}/"))));
    }
    assert_eq!(requests.iter().filter(|r| r.contains("/receipt/")).count(), 2);
    let typing: Vec<serde_json::Value> = requests
        .iter()
        .filter(|r| r.starts_with("PUT ") && r.contains("/typing/"))
        .map(|r| serde_json::from_str(r.splitn(3, ' ').nth(2).unwrap()).unwrap())
        .collect();
    assert_eq!(
        typing,
        [
            json!({ "typing": true, "timeout": 2500 }),
            json!({ "typing": false }),
            json!({ "typing": true, "timeout": 4000 }),
        ]
    );
    assert_eq!(
        requests
            .iter()
            .filter(|r| r.split_whitespace().nth(1).is_some_and(|p| p.ends_with("/members")))
            .count(),
        1
    );
}
