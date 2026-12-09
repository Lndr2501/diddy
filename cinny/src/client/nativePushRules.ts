import type { PushRuleAction, PushRuleKind } from 'matrix-js-sdk';
import type { NativeSession } from './nativeSession';

/**
 * Writes to the account's global push rules on the native backend (Settings > Notifications).
 * The JS shell does these through matrix-js-sdk (`setPushRuleActions`, `addPushRule`,
 * `deletePushRule`); the sidecar needs the three commands below. Until `rust-core/` serves them,
 * `NativeSession.call` rejects with `not_installed` and the settings show that error.
 */

/** A global push rule as sent to the sidecar (`PUT /pushrules/global/{kind}/{ruleId}`). */
export type NativePushRuleBody = {
  rule_id: string;
  enabled: boolean;
  default: boolean;
  pattern?: string;
  conditions?: unknown[];
  actions: PushRuleAction[];
};

/** Sets the actions of one rule. Default rules that are not stored yet are created by the server. */
export const setNativePushRuleActions = (
  session: NativeSession,
  kind: PushRuleKind,
  ruleId: string,
  actions: PushRuleAction[]
): Promise<unknown> => session.call('backend_set_push_rule_actions', { kind, ruleId, actions });

/** Creates or replaces a rule (keywords are `content` rules with a `pattern`). */
export const putNativePushRule = (
  session: NativeSession,
  kind: PushRuleKind,
  rule: NativePushRuleBody
): Promise<unknown> => session.call('backend_put_push_rule', { kind, rule });

/** Removes a rule of the account (a keyword, for example). */
export const deleteNativePushRule = (
  session: NativeSession,
  kind: PushRuleKind,
  ruleId: string
): Promise<unknown> => session.call('backend_delete_push_rule', { kind, ruleId });

/** The keyword as typed, or undefined when there is nothing but spaces. */
export const keywordFromInput = (raw: string): string | undefined => {
  const keyword = raw.trim();
  return keyword.length > 0 ? keyword : undefined;
};

/** The rule body for a new keyword, the same as the JS shell creates (`pattern` = keyword). */
export const keywordRuleBody = (
  keyword: string,
  actions: PushRuleAction[]
): NativePushRuleBody => ({
  rule_id: keyword,
  enabled: true,
  default: false,
  pattern: keyword,
  actions,
});
