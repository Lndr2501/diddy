//! Account settings on the active sidecar session: writes to the global push rules, contact
//! details (`GET /account/3pid`), pushers (email notifications) and the account-data types.
//!
//! Like `account.rs` these go straight to the Matrix endpoints, so they work before the first
//! sync. A refusal keeps the server's `[status / errcode]` text in the error. The push-rule
//! writes share `BackendState::room_notification_rules` with `set_room_notification_mode`, so
//! two writes to the rules never interleave.

use matrix_sdk::ruma::{
    api::client::{
        account::get_3pids,
        error::ErrorKind,
        filter::{Filter, FilterDefinition, RoomFilter},
        push::{
            delete_pushrule, get_pushers, set_pusher, set_pushrule, set_pushrule_actions, set_pushrule_enabled, Pusher,
            PusherIds,
        },
        sync::sync_events,
    },
    presence::PresenceState,
    push::{
        Action, NewConditionalPushRule, NewPatternedPushRule, NewPushRule, NewSimplePushRule, PushCondition, RuleKind,
    },
    OwnedRoomId, OwnedUserId,
};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::backend::{client_of, BackendState};

/// The rule kinds a client may write to. `override` and `underride` carry conditions, `content`
/// a pattern, `room` and `sender` neither.
fn rule_kind(kind: &str) -> Result<RuleKind, String> {
    match kind {
        "override" => Ok(RuleKind::Override),
        "underride" => Ok(RuleKind::Underride),
        "sender" => Ok(RuleKind::Sender),
        "room" => Ok(RuleKind::Room),
        "content" => Ok(RuleKind::Content),
        _ => Err(format!("unknown push rule kind: {kind}")),
    }
}

fn check_rule_id(rule_id: &str) -> Result<(), String> {
    if rule_id.is_empty() {
        return Err("push rule id must not be empty".into());
    }
    Ok(())
}

/// Sets the actions of one rule (`PUT /pushrules/global/{kind}/{ruleId}/actions`). The server
/// also accepts this for its default rules that the account has not stored yet.
pub(crate) async fn set_push_rule_actions(
    state: &BackendState,
    kind: &str,
    rule_id: String,
    actions: Vec<Action>,
) -> Result<(), String> {
    let kind = rule_kind(kind)?;
    check_rule_id(&rule_id)?;
    let _guard = state.room_notification_rules.lock().await;
    client_of(state)?
        .send(set_pushrule_actions::v3::Request::new(kind, rule_id, actions))
        .await
        .map_err(|error| format!("set push rule actions: {error}"))?;
    Ok(())
}

/// A global push rule as the page sends it. `default` is not forwarded: the server decides.
#[derive(Deserialize)]
pub(crate) struct PushRuleArg {
    rule_id: String,
    /// When given, the rule is switched on or off after it is written (a `PUT` of an existing
    /// disabled rule does not enable it again).
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    pattern: Option<String>,
    #[serde(default)]
    conditions: Vec<PushCondition>,
    #[serde(default)]
    actions: Vec<Action>,
}

fn new_push_rule(kind: &RuleKind, rule: PushRuleArg) -> Result<NewPushRule, String> {
    let PushRuleArg {
        rule_id,
        pattern,
        conditions,
        actions,
        ..
    } = rule;
    check_rule_id(&rule_id)?;
    Ok(match kind {
        RuleKind::Override => NewPushRule::Override(NewConditionalPushRule::new(rule_id, conditions, actions)),
        RuleKind::Underride => NewPushRule::Underride(NewConditionalPushRule::new(rule_id, conditions, actions)),
        RuleKind::Content => {
            let pattern = pattern
                .filter(|pattern| !pattern.is_empty())
                .ok_or("a content push rule needs a pattern")?;
            NewPushRule::Content(NewPatternedPushRule::new(rule_id, pattern, actions))
        }
        RuleKind::Room => {
            let room_id: OwnedRoomId = rule_id.parse().map_err(|_| "a room push rule id must be a room id")?;
            NewPushRule::Room(NewSimplePushRule::new(room_id, actions))
        }
        RuleKind::Sender => {
            let user_id: OwnedUserId = rule_id.parse().map_err(|_| "a sender push rule id must be a user id")?;
            NewPushRule::Sender(NewSimplePushRule::new(user_id, actions))
        }
        _ => return Err("unsupported push rule kind".into()),
    })
}

/// Creates or replaces a rule (`PUT /pushrules/global/{kind}/{ruleId}`), a keyword for example.
pub(crate) async fn put_push_rule(state: &BackendState, kind: &str, rule: PushRuleArg) -> Result<(), String> {
    let kind = rule_kind(kind)?;
    let enabled = rule.enabled;
    let new_rule = new_push_rule(&kind, rule)?;
    let rule_id = new_rule.rule_id().to_owned();
    let _guard = state.room_notification_rules.lock().await;
    let client = client_of(state)?;
    client
        .send(set_pushrule::v3::Request::new(new_rule))
        .await
        .map_err(|error| format!("put push rule: {error}"))?;
    if let Some(enabled) = enabled {
        client
            .send(set_pushrule_enabled::v3::Request::new(kind, rule_id, enabled))
            .await
            .map_err(|error| format!("enable push rule: {error}"))?;
    }
    Ok(())
}

/// Removes a rule of the account. A rule that is already gone counts as removed.
pub(crate) async fn delete_push_rule(state: &BackendState, kind: &str, rule_id: String) -> Result<(), String> {
    let kind = rule_kind(kind)?;
    check_rule_id(&rule_id)?;
    let _guard = state.room_notification_rules.lock().await;
    match client_of(state)?
        .send(delete_pushrule::v3::Request::new(kind, rule_id))
        .await
    {
        Ok(_) => Ok(()),
        Err(error) if matches!(error.client_api_error_kind(), Some(ErrorKind::NotFound)) => Ok(()),
        Err(error) => Err(format!("delete push rule: {error}")),
    }
}

/// The contact details of the account (`GET /account/3pid`).
pub(crate) async fn threepids(state: &BackendState) -> Result<Value, String> {
    let response = client_of(state)?
        .send(get_3pids::v3::Request::new())
        .await
        .map_err(|error| format!("get 3pids: {error}"))?;
    let threepids: Vec<Value> = response
        .threepids
        .iter()
        .map(|id| {
            json!({
                "medium": id.medium.as_str(),
                "address": id.address,
                "validatedAt": u64::from(id.validated_at.0),
                "addedAt": u64::from(id.added_at.0),
            })
        })
        .collect();
    Ok(json!({ "threepids": threepids }))
}

/// The pushers of the account (`GET /pushers`), in the Matrix shape.
pub(crate) async fn pushers(state: &BackendState) -> Result<Value, String> {
    let response = client_of(state)?
        .send(get_pushers::v3::Request::new())
        .await
        .map_err(|error| format!("get pushers: {error}"))?;
    let pushers = serde_json::to_value(response.pushers).map_err(|error| format!("encode pushers: {error}"))?;
    Ok(json!({ "pushers": pushers }))
}

/// A pusher as the page sends it (`POST /pushers/set`); `kind: null` removes it.
#[derive(Deserialize)]
pub(crate) struct PusherArg {
    pushkey: String,
    app_id: String,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    app_display_name: Option<String>,
    #[serde(default)]
    device_display_name: Option<String>,
    #[serde(default)]
    profile_tag: Option<String>,
    #[serde(default)]
    lang: Option<String>,
    #[serde(default)]
    data: Option<Value>,
}

pub(crate) async fn set_pusher(state: &BackendState, pusher: PusherArg) -> Result<(), String> {
    let PusherArg {
        pushkey,
        app_id,
        kind,
        app_display_name,
        device_display_name,
        profile_tag,
        lang,
        data,
    } = pusher;
    if pushkey.is_empty() || app_id.is_empty() {
        return Err("a pusher needs a pushkey and an app id".into());
    }
    let request = match kind {
        None => set_pusher::v3::Request::delete(PusherIds::new(pushkey, app_id)),
        Some(kind) => {
            // The server requires the display names and `lang`; the JSON round trip through the
            // typed pusher keeps `data` as the page sent it for the `email` and custom kinds.
            let mut body = json!({
                "pushkey": pushkey,
                "app_id": app_id,
                "kind": kind,
                "app_display_name": app_display_name.unwrap_or_default(),
                "device_display_name": device_display_name.unwrap_or_default(),
                "lang": lang.unwrap_or_else(|| "en".into()),
                "data": data.unwrap_or_else(|| json!({})),
            });
            if let Some(tag) = profile_tag {
                body["profile_tag"] = Value::String(tag);
            }
            let pusher = serde_json::from_value::<Pusher>(body).map_err(|error| format!("invalid pusher: {error}"))?;
            set_pusher::v3::Request::post(pusher)
        }
    };
    client_of(state)?
        .send(request)
        .await
        .map_err(|error| format!("set pusher: {error}"))?;
    Ok(())
}

/// The global account-data event types of the account. The SDK's store cannot list them, so
/// this is one initial `/sync` that filters out every room and all presence and keeps the
/// account data; it does not touch the SDK's own sync position. `set_presence=offline` keeps
/// it from marking the user online.
pub(crate) async fn account_data_types(state: &BackendState) -> Result<Value, String> {
    let mut filter = FilterDefinition::default();
    filter.room = RoomFilter::ignore_all();
    filter.presence = Filter::ignore_all();
    let mut request = sync_events::v3::Request::new();
    request.filter = Some(sync_events::v3::Filter::FilterDefinition(filter));
    request.set_presence = PresenceState::Offline;
    let response = client_of(state)?
        .send(request)
        .await
        .map_err(|error| format!("account data types: {error}"))?;
    let mut types: Vec<String> = response
        .account_data
        .events
        .iter()
        .filter_map(|event| event.get_field::<String>("type").ok().flatten())
        .collect();
    types.sort();
    types.dedup();
    Ok(json!({ "types": types }))
}
