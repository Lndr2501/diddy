//! Account data, push rules, and room administration on the active sidecar session.

use matrix_sdk::ruma::{
    api::client::{
        config::{get_room_account_data, set_room_account_data},
        error::ErrorKind,
        membership::invite_user::v3::{InvitationRecipient, Request as InviteRequest},
        push::{delete_pushrule, get_pushrules_all, set_pushrule, set_pushrule_enabled},
        room::{
            create_room::v3::{CreationContent, Request as CreateRoomRequest, RoomPreset},
            Visibility,
        },
    },
    events::{
        room::{encryption::RoomEncryptionEventContent, power_levels::RoomPowerLevelsEventContent},
        AnyInitialStateEvent, InitialStateEvent,
    },
    push::{Action, NewConditionalPushRule, NewPushRule, NewSimplePushRule, PushCondition, RuleKind, Tweak},
    serde::Raw,
    OwnedRoomId, OwnedUserId, RoomVersionId,
};
use serde::Deserialize;
use serde_json::Value;

use crate::backend::{client_of, BackendState};

/// Read the content from the server so a successful write is visible before the next sync.
/// A missing event returns null over the bridge.
pub(crate) async fn get_account_data(
    state: &BackendState,
    event_type: &str,
    room_id: Option<OwnedRoomId>,
) -> Result<Option<Value>, String> {
    let client = client_of(state)?;
    let content = match room_id {
        Some(room_id) => {
            let user_id = client.user_id().ok_or("backend not started")?.to_owned();
            let request = get_room_account_data::v3::Request::new(user_id, room_id, event_type.into());
            match client.send(request).await {
                Ok(response) => Some(response.account_data.cast_unchecked::<Value>()),
                Err(error) if matches!(error.client_api_error_kind(), Some(ErrorKind::NotFound)) => None,
                Err(error) => return Err(format!("get account data: {error}")),
            }
        }
        None => client
            .account()
            .fetch_account_data(event_type.into())
            .await
            .map_err(|error| format!("get account data: {error}"))?
            .map(Raw::cast_unchecked),
    };
    content
        .map(|raw| raw.deserialize())
        .transpose()
        .map_err(|error| format!("decode account data: {error}"))
}

pub(crate) async fn set_account_data(
    state: &BackendState,
    event_type: &str,
    content: Value,
    room_id: Option<OwnedRoomId>,
) -> Result<(), String> {
    if !content.is_object() {
        return Err("account data content must be a JSON object".into());
    }
    let client = client_of(state)?;
    let raw = Raw::new(&content).map_err(|error| format!("encode account data: {error}"))?;
    match room_id {
        Some(room_id) => {
            let user_id = client.user_id().ok_or("backend not started")?.to_owned();
            let request =
                set_room_account_data::v3::Request::new_raw(user_id, room_id, event_type.into(), raw.cast_unchecked());
            client
                .send(request)
                .await
                .map_err(|error| format!("set account data: {error}"))?;
        }
        None => {
            client
                .account()
                .set_account_data_raw(event_type.into(), raw.cast_unchecked())
                .await
                .map_err(|error| format!("set account data: {error}"))?;
        }
    }
    Ok(())
}

async fn fetch_push_rules(client: &matrix_sdk::Client) -> Result<get_pushrules_all::v3::Response, String> {
    client
        .send(get_pushrules_all::v3::Request::new())
        .await
        .map_err(|error| format!("get push rules: {error}"))
}

pub(crate) async fn push_rules(state: &BackendState) -> Result<Value, String> {
    let _guard = state.room_notification_rules.lock().await;
    let rules = fetch_push_rules(&client_of(state)?).await?;
    Ok(serde_json::json!({ "global": rules.global }))
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RoomNotificationMode {
    All,
    Mentions,
    Mute,
    Default,
}

pub(crate) async fn set_room_notification_mode(
    state: &BackendState,
    room_id: OwnedRoomId,
    mode: RoomNotificationMode,
) -> Result<(), String> {
    let _guard = state.room_notification_rules.lock().await;
    let client = client_of(state)?;
    let rules = fetch_push_rules(&client).await?.global;
    let rule_id = room_id.to_string();
    let rule = match mode {
        RoomNotificationMode::All | RoomNotificationMode::Mentions => {
            let actions = if matches!(mode, RoomNotificationMode::All) {
                vec![Action::Notify, Action::SetTweak(Tweak::Sound("default".into()))]
            } else {
                // Mentions and keywords have higher-priority rules than room rules.
                vec![]
            };
            Some(NewPushRule::Room(NewSimplePushRule::new(room_id, actions)))
        }
        RoomNotificationMode::Mute => Some(NewPushRule::Override(NewConditionalPushRule::new(
            rule_id.clone(),
            vec![PushCondition::EventMatch {
                key: "room_id".into(),
                pattern: rule_id.clone(),
            }],
            vec![],
        ))),
        RoomNotificationMode::Default => None,
    };
    // Install first so a rejected PUT cannot remove the existing preference.
    // If cleanup fails, the same request can be retried against the server's current rules.
    let keep = if let Some(rule) = rule {
        let kind = rule.kind();
        client
            .send(set_pushrule::v3::Request::new(rule))
            .await
            .map_err(|error| format!("set room notification mode: {error}"))?;
        if rules
            .get(kind.clone(), &rule_id)
            .is_some_and(|existing| !existing.enabled())
        {
            client
                .send(set_pushrule_enabled::v3::Request::enable(kind.clone(), rule_id.clone()))
                .await
                .map_err(|error| format!("enable room notification rule: {error}"))?;
        }
        Some(kind)
    } else {
        None
    };
    for kind in [RuleKind::Room, RuleKind::Override] {
        if keep.as_ref() == Some(&kind) || rules.get(kind.clone(), &rule_id).is_none() {
            continue;
        }
        let request = delete_pushrule::v3::Request::new(kind, rule_id.clone());
        match client.send(request).await {
            Ok(_) => {}
            Err(error) if matches!(error.client_api_error_kind(), Some(ErrorKind::NotFound)) => {}
            Err(error) => return Err(format!("delete room notification rule: {error}")),
        }
    }
    Ok(())
}

/// Matrix createRoom fields used by Cinny, with an encryption shortcut.
#[derive(Default, Deserialize)]
#[serde(default)]
pub(crate) struct CreateRoomOptions {
    creation_content: Option<Raw<CreationContent>>,
    initial_state: Vec<Raw<AnyInitialStateEvent>>,
    invite: Vec<OwnedUserId>,
    is_direct: bool,
    name: Option<String>,
    power_level_content_override: Option<Raw<RoomPowerLevelsEventContent>>,
    preset: Option<RoomPreset>,
    room_alias_name: Option<String>,
    room_version: Option<RoomVersionId>,
    topic: Option<String>,
    visibility: Visibility,
    encrypted: bool,
}

pub(crate) async fn create_room(state: &BackendState, options: CreateRoomOptions) -> Result<String, String> {
    let client = client_of(state)?;
    let mut request = CreateRoomRequest::new();
    request.creation_content = options.creation_content;
    request.initial_state = options.initial_state;
    request.invite = options.invite;
    request.is_direct = options.is_direct;
    request.name = options.name;
    request.power_level_content_override = options.power_level_content_override;
    request.preset = options.preset;
    request.room_alias_name = options.room_alias_name;
    request.room_version = options.room_version;
    request.topic = options.topic;
    request.visibility = options.visibility;
    if options.encrypted
        && !request.initial_state.iter().any(|event| {
            event.get_field::<&str>("type").ok().flatten() == Some("m.room.encryption")
                && matches!(event.get_field::<&str>("state_key"), Ok(None | Some("")))
        })
    {
        request.initial_state.push(
            InitialStateEvent::with_empty_state_key(RoomEncryptionEventContent::with_recommended_defaults())
                .to_raw_any(),
        );
    }
    let room = client
        .create_room(request)
        .await
        .map_err(|error| format!("create room: {error}"))?;
    Ok(room.room_id().to_string())
}

pub(crate) async fn invite(state: &BackendState, room_id: OwnedRoomId, user_id: OwnedUserId) -> Result<(), String> {
    let client = client_of(state)?;
    if let Some(room) = client.get_room(&room_id) {
        // The SDK refreshes membership before the next encrypted send.
        return room
            .invite_user_by_id(&user_id)
            .await
            .map_err(|error| format!("invite: {error}"));
    }
    let request = InviteRequest::new(room_id, InvitationRecipient::UserId { user_id });
    client.send(request).await.map_err(|error| format!("invite: {error}"))?;
    Ok(())
}
