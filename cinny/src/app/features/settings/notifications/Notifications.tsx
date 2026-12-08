import React, { useMemo } from 'react';
import { Badge, Box, Button, Spinner, Text, color } from 'folds';
import { IPushRule, IPushRules, RuleId } from 'matrix-js-sdk';
import { SystemNotification } from './SystemNotification';
import { AllMessagesNotifications } from './AllMessages';
import { SpecialMessagesNotifications } from './SpecialMessages';
import { KeywordMessagesNotifications } from './KeywordMessages';
import { InsetGroup, InsetRow, InsetSection, SettingsPage } from '../inset-list';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { useNativePushRules } from '../../../hooks/useNativeAccountData';
import { getNotificationMode, NotificationMode } from '../../../hooks/useNotificationMode';
import { NATIVE_UNSUPPORTED_NOTES } from '../../../../client/nativeAccountData';
import { formatNativeError } from '../../../../client/nativeErrorText';
import type { NativeSession } from '../../../../client/nativeSession';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { BreakWord } from '../../../styles/Text.css';
import { useTranslation } from 'react-i18next';

const findPushRule = (pushRules: IPushRules | undefined, ruleId: string): IPushRule | undefined => {
  const global = pushRules?.global;
  if (!global) return undefined;
  const groups = [global.override, global.content, global.room, global.sender, global.underride];
  for (let i = 0; i < groups.length; i += 1) {
    const found = groups[i]?.find((rule) => rule.rule_id === ruleId);
    if (found) return found;
  }
  return undefined;
};

const formatRuleModeLabel = (rule: IPushRule | undefined): string => {
  if (!rule) return 'Default';
  if (!rule.enabled) return 'Off';
  const mode = getNotificationMode(rule.actions);
  if (mode === NotificationMode.NotifyLoud) return 'Sound';
  if (mode === NotificationMode.Notify) return 'Silent';
  return 'Off';
};

function NativePushRulesView({ session }: { session: NativeSession }) {
  const { t } = useTranslation();
  const { data: pushRules, loading, error, refresh } = useNativePushRules(session);
  const userId = session.identity()?.userId ?? '';
  const username = getMxIdLocalPart(userId) ?? userId;

  const keywordRules = useMemo(() => {
    const content = pushRules?.global?.content ?? [];
    return content.filter((rule) => rule.default === false && typeof rule.pattern === 'string');
  }, [pushRules]);

  const roomRulesCount = useMemo(() => {
    const roomCount = pushRules?.global?.room?.length ?? 0;
    const muteCount = (pushRules?.global?.override ?? []).filter((rule) =>
      rule.rule_id.startsWith('!')
    ).length;
    return roomCount + muteCount;
  }, [pushRules]);

  return (
    <>
      <InsetSection title="Push Rules (Native Backend)">
        <InsetGroup>
          <InsetRow
            title="Global push rules"
            description={NATIVE_UNSUPPORTED_NOTES.globalPushRulesEdit}
            after={
              <Button
                size="300"
                variant="Secondary"
                fill="Soft"
                radii="300"
                disabled={loading}
                before={loading && <Spinner size="100" variant="Secondary" />}
                onClick={refresh}
              >
                <Text size="B300">Refresh</Text>
              </Button>
            }
          >
            {error !== undefined && (
              <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                {formatNativeError(error)}
              </Text>
            )}
          </InsetRow>
          <InsetRow
            title="Per-room overrides"
            description="Room notification modes can be changed in each room's General settings."
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">{String(roomRulesCount)}</Text>
              </Badge>
            }
          />
        </InsetGroup>
      </InsetSection>

      <InsetSection title={t('settings.allMessages.allMessages')}>
        <InsetGroup>
          <InsetRow
            title={t('settings.allMessages.n1To1Chats')}
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">{formatRuleModeLabel(findPushRule(pushRules, RuleId.DM))}</Text>
              </Badge>
            }
          />
          <InsetRow
            title={t('settings.allMessages.n1To1Chats2')}
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">
                  {formatRuleModeLabel(findPushRule(pushRules, RuleId.EncryptedDM))}
                </Text>
              </Badge>
            }
          />
          <InsetRow
            title={t('settings.allMessages.rooms')}
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">
                  {formatRuleModeLabel(findPushRule(pushRules, RuleId.Message))}
                </Text>
              </Badge>
            }
          />
          <InsetRow
            title={t('settings.allMessages.roomsEncrypted')}
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">
                  {formatRuleModeLabel(findPushRule(pushRules, RuleId.EncryptedMessage))}
                </Text>
              </Badge>
            }
          />
        </InsetGroup>
      </InsetSection>

      <InsetSection title={t('settings.specialMessages.mentions')}>
        <InsetGroup>
          <InsetRow
            title={t('settings.specialMessages.mentionUserId')}
            description={userId}
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">
                  {formatRuleModeLabel(findPushRule(pushRules, RuleId.IsUserMention))}
                </Text>
              </Badge>
            }
          />
          <InsetRow
            title={t('settings.specialMessages.containsDisplayName')}
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">
                  {formatRuleModeLabel(findPushRule(pushRules, RuleId.ContainsDisplayName))}
                </Text>
              </Badge>
            }
          />
          <InsetRow
            title={t('settings.specialMessages.containsUsername')}
            description={username ? `"${username}"` : undefined}
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">
                  {formatRuleModeLabel(findPushRule(pushRules, RuleId.ContainsUserName))}
                </Text>
              </Badge>
            }
          />
          <InsetRow
            title={t('settings.specialMessages.mentionRoom')}
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">
                  {formatRuleModeLabel(findPushRule(pushRules, RuleId.IsRoomMention))}
                </Text>
              </Badge>
            }
          />
          <InsetRow
            title={t('settings.specialMessages.containsRoom')}
            after={
              <Badge radii="300" variant="Secondary" fill="Soft">
                <Text size="L400">
                  {formatRuleModeLabel(findPushRule(pushRules, RuleId.AtRoomNotification))}
                </Text>
              </Badge>
            }
          />
        </InsetGroup>
      </InsetSection>

      <InsetSection title={t('settings.keywordMessages.keywords')}>
        <InsetGroup>
          {keywordRules.length === 0 ? (
            <InsetRow description="No custom keyword push rules configured." />
          ) : (
            keywordRules.map((rule) => (
              <InsetRow
                key={rule.rule_id}
                title={`"${rule.pattern}"`}
                after={
                  <Box gap="100" alignItems="Center">
                    <Badge radii="300" variant="Secondary" fill="Soft">
                      <Text size="L400">{formatRuleModeLabel(rule)}</Text>
                    </Badge>
                  </Box>
                }
              />
            ))
          )}
        </InsetGroup>
      </InsetSection>
    </>
  );
}

type NotificationsProps = {
  requestClose: () => void;
};
export function Notifications({ requestClose }: NotificationsProps) {
  const { t } = useTranslation();
  const nativeSession = useNativeSession();

  return (
    <SettingsPage title={t('settings.notifications.notifications')} requestClose={requestClose}>
      <SystemNotification />
      {nativeSession ? (
        <NativePushRulesView session={nativeSession} />
      ) : (
        <>
          <AllMessagesNotifications />
          <SpecialMessagesNotifications />
          <KeywordMessagesNotifications />
        </>
      )}
      <InsetSection title={t('settings.notifications.blockMessages')}>
        <InsetGroup>
          <InsetRow description={t('settings.notifications.thisOptionHasBeen')} />
        </InsetGroup>
      </InsetSection>
    </SettingsPage>
  );
}
