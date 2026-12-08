//! Threads for the desktop sidecar: the replies of one thread root, read from
//! the server's relations endpoint. The room history (`backend_room_history`)
//! carries the replies too, but only those inside the pages the chat loaded;
//! opening a thread needs all of them, however old the root is.

use matrix_sdk::{
    room::{IncludeRelations, RelationsOptions},
    ruma::{api::Direction, OwnedEventId, UInt},
};
use serde::Serialize;

use crate::backend::{room_of, summarize_event, BackendState, MessageSummary};

/// One page of a thread: the root (on the first page only), the replies and
/// whatever relates to them, oldest first, and the token for the page before.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadPage {
    #[serde(skip_serializing_if = "Option::is_none")]
    root: Option<MessageSummary>,
    messages: Vec<MessageSummary>,
    prev_batch: Option<String>,
}

/// Reads a page of the thread under `root_id`. Without `from` it is the newest
/// page and carries the root event; the token of a page gives the one before.
/// With `recurse` the server also returns edits and reactions of the replies
/// (a server that does not know the parameter returns the direct relations).
pub(crate) async fn backend_room_thread(
    state: &BackendState,
    room_id: &str,
    root_id: &str,
    from: Option<&str>,
    limit: Option<u32>,
) -> Result<ThreadPage, String> {
    let room = room_of(state, room_id)?;
    let root_id: OwnedEventId = root_id
        .parse()
        .map_err(|e: matrix_sdk::ruma::IdParseError| format!("rootId: {e}"))?;
    let limit = limit.unwrap_or(30).clamp(1, 100);
    let options = RelationsOptions {
        from: from.map(str::to_owned),
        dir: Direction::Backward,
        limit: Some(UInt::from(limit)),
        include_relations: IncludeRelations::AllRelations,
        recurse: true,
    };
    let relations = room
        .relations(root_id.clone(), options)
        .await
        .map_err(|e| format!("thread: {e}"))?;
    let root = if from.is_none() {
        // A root that cannot be read (not synced, removed) leaves the page without it.
        room.load_or_fetch_event(&root_id, None)
            .await
            .ok()
            .map(|event| summarize_event(&event))
    } else {
        None
    };
    let mut messages: Vec<MessageSummary> = relations.chunk.iter().map(summarize_event).collect();
    // Backward paging returns the newest first; the API hands out oldest first.
    messages.reverse();
    // Paging backward continues with `next_batch` (the end of this page in the direction asked).
    Ok(ThreadPage {
        root,
        messages,
        prev_batch: relations.next_batch_token,
    })
}
