import React, { FormEventHandler, useCallback, useState } from 'react';
import { Badge, Box, Button, Input, Spinner, Text, color } from 'folds';
import { IPushRules, PushRuleKind, RuleId } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { InsetGroup, InsetRow, InsetSection } from '../inset-list';
import { NotificationModeSwitcher } from './NotificationModeSwitcher';
import { getAllMessageDefaultRule } from './AllMessages';
import {
  DefaultAtRoomNotification,
  DefaultContainsDisplayName,
  DefaultIsRoomMention,
  getDefaultContainsUsername,
  getDefaultIsUserMention,
} from './SpecialMessages';
import { NOTIFY_MODE_OPS } from './KeywordMessages';
import { PushRuleData, getPushRule } from '../../../hooks/usePushRule';
import { useNativePushRules } from '../../../hooks/useNativeAccountData';
import {
  NotificationMode,
  getNotificationModeActions,
  NotificationModeOptions,
} from '../../../hooks/useNotificationMode';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { formatNativeError } from '../../../../client/nativeErrorText';
import {
  deleteNativePushRule,
  keywordFromInput,
  keywordRuleBody,
  putNativePushRule,
  setNativePushRuleActions,
} from '../../../../client/nativePushRules';
import type { NativeSession } from '../../../../client/nativeSession';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { BreakWord } from '../../../styles/Text.css';

type WriteRule = (write: () => Promise<unknown>) => Promise<boolean>;

type ModeRowProps = {
  title: string;
  data: PushRuleData;
  modeOptions?: NotificationModeOptions;
  session: NativeSession;
  onWrite: WriteRule;
};
/** One rule with its notification mode switcher, as the JS shell shows it. */
function NativeRuleModeRow({ title, data, modeOptions, session, onWrite }: ModeRowProps) {
  const { kind, pushRule } = data;
  const handleChange = useCallback(
    async (mode: NotificationMode) => {
      await onWrite(() =>
        setNativePushRuleActions(
          session,
          kind,
          pushRule.rule_id,
          getNotificationModeActions(mode, modeOptions)
        )
      );
    },
    [kind, pushRule.rule_id, modeOptions, session, onWrite]
  );
  return (
    <InsetRow
      title={title}
      after={<NotificationModeSwitcher pushRule={pushRule} onChange={handleChange} />}
    />
  );
}

/**
 * Settings > Notifications on the native backend: the same three sections as the JS shell
 * (all messages, mentions, keywords) with the same defaults, writing the global push rules
 * through the `backend_*_push_rule*` commands.
 */
export function NativePushRulesView({ session }: { session: NativeSession }) {
  const { t } = useTranslation();
  const { data: pushRules, loading, error, refresh } = useNativePushRules(session);
  const [writeError, setWriteError] = useState<unknown>();
  const [keyword, setKeyword] = useState('');
  const userId = session.identity()?.userId ?? '';
  const username = getMxIdLocalPart(userId) ?? userId;
  const rules: IPushRules = pushRules ?? { global: {} };

  const onWrite: WriteRule = useCallback(
    async (write) => {
      setWriteError(undefined);
      try {
        await write();
      } catch (err) {
        setWriteError(err);
        return false;
      }
      refresh();
      return true;
    },
    [refresh]
  );

  const [addState, addKeyword] = useAsyncCallback<void, unknown, [string]>(
    useCallback(
      async (k: string) => {
        const saved = await onWrite(() =>
          putNativePushRule(
            session,
            PushRuleKind.ContentSpecific,
            keywordRuleBody(k, getNotificationModeActions(NotificationMode.Notify, NOTIFY_MODE_OPS))
          )
        );
        if (saved) setKeyword('');
      },
      [session, onWrite]
    )
  );
  const adding = addState.status === AsyncStatus.Loading;

  const handleAddKeyword: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const k = keywordFromInput(keyword);
    if (!k || adding) return;
    addKeyword(k).catch(() => undefined);
  };

  const keywordRules = (rules.global.content ?? []).filter(
    (rule) => rule.default === false && typeof rule.pattern === 'string'
  );

  const roomRulesCount =
    (rules.global.room?.length ?? 0) +
    (rules.global.override ?? []).filter((rule) => rule.rule_id.startsWith('!')).length;

  const allMessages = [
    { title: t('settings.allMessages.n1To1Chats'), ruleId: RuleId.DM, encrypted: false, oneToOne: true },
    { title: t('settings.allMessages.n1To1Chats2'), ruleId: RuleId.EncryptedDM, encrypted: true, oneToOne: true },
    { title: t('settings.allMessages.rooms'), ruleId: RuleId.Message, encrypted: false, oneToOne: false },
    { title: t('settings.allMessages.roomsEncrypted'), ruleId: RuleId.EncryptedMessage, encrypted: true, oneToOne: false },
  ];
  const mentions: Array<{ title: string; data: PushRuleData }> = [
    { title: t('settings.specialMessages.mentionUserId'), data: getDefaultIsUserMention(userId) },
    { title: t('settings.specialMessages.containsDisplayName'), data: DefaultContainsDisplayName },
    { title: t('settings.specialMessages.containsUsername'), data: getDefaultContainsUsername(username) },
    { title: t('settings.specialMessages.mentionRoom'), data: DefaultIsRoomMention },
    { title: t('settings.specialMessages.containsRoom'), data: DefaultAtRoomNotification },
  ];

  return (
    <>
      <InsetSection title={t('settings.allMessages.allMessages')}>
        <InsetGroup>
          {allMessages.map((row) => (
            <NativeRuleModeRow
              key={row.ruleId}
              title={row.title}
              data={
                getPushRule(rules, row.ruleId) ??
                getAllMessageDefaultRule(row.ruleId, row.encrypted, row.oneToOne)
              }
              session={session}
              onWrite={onWrite}
            />
          ))}
          <InsetRow
            title="Per-room overrides"
            description="Room notification modes can be changed in each room's General settings."
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">{String(roomRulesCount)}</Text>
              </Badge>
            }
          >
            {error !== undefined && (
              <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                {formatNativeError(error)}
              </Text>
            )}
            {writeError !== undefined && (
              <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                {formatNativeError(writeError, 'The notification setting could not be saved.')}
              </Text>
            )}
            {loading && <Spinner size="100" />}
          </InsetRow>
        </InsetGroup>
      </InsetSection>

      <InsetSection title={t('settings.specialMessages.mentions')}>
        <InsetGroup>
          {mentions.map((row) => (
            <NativeRuleModeRow
              key={row.data.pushRule.rule_id}
              title={row.title}
              data={getPushRule(rules, row.data.pushRule.rule_id) ?? row.data}
              modeOptions={NOTIFY_MODE_OPS}
              session={session}
              onWrite={onWrite}
            />
          ))}
        </InsetGroup>
      </InsetSection>

      <InsetSection
        title={t('settings.keywordMessages.keywords')}
        after={
          <Badge radii="300" variant="Primary" fill="Solid">
            <Text size="L400">{String(keywordRules.length)}</Text>
          </Badge>
        }
      >
        <InsetGroup>
          <InsetRow
            title={t('settings.keywordMessages.addKeyword')}
            description={t('settings.keywordMessages.setANotificationPreference')}
          >
            <form onSubmit={handleAddKeyword}>
              <Box gap="200" alignItems="Center">
                <Input
                  size="300"
                  value={keyword}
                  onChange={(evt) => setKeyword(evt.currentTarget.value)}
                  aria-label={t('settings.keywordMessages.addKeyword')}
                  name="keywordInput"
                />
                <Button
                  type="submit"
                  size="300"
                  variant="Secondary"
                  fill="Soft"
                  radii="300"
                  disabled={adding || !keywordFromInput(keyword)}
                  before={adding && <Spinner size="100" variant="Secondary" />}
                >
                  <Text size="B300">{t('settings.keywordMessages.addKeyword')}</Text>
                </Button>
              </Box>
            </form>
          </InsetRow>
          {keywordRules.map((rule) => (
            <InsetRow
              key={rule.rule_id}
              title={`"${rule.pattern}"`}
              before={
                <Button
                  size="300"
                  variant="Critical"
                  fill="None"
                  radii="300"
                  aria-label={`Remove ${rule.pattern}`}
                  onClick={() => {
                    onWrite(() =>
                      deleteNativePushRule(session, PushRuleKind.ContentSpecific, rule.rule_id)
                    ).catch(() => undefined);
                  }}
                >
                  <Text size="B300">×</Text>
                </Button>
              }
              after={
                <NotificationModeSwitcher
                  pushRule={rule}
                  onChange={async (mode) => {
                    await onWrite(() =>
                      setNativePushRuleActions(
                        session,
                        PushRuleKind.ContentSpecific,
                        rule.rule_id,
                        getNotificationModeActions(mode, NOTIFY_MODE_OPS)
                      )
                    );
                  }}
                />
              }
            />
          ))}
        </InsetGroup>
      </InsetSection>

    </>
  );
}
