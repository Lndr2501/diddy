import React from 'react';
import { useTranslation } from 'react-i18next';
import { SystemNotification } from './SystemNotification';
import { AllMessagesNotifications } from './AllMessages';
import { SpecialMessagesNotifications } from './SpecialMessages';
import { KeywordMessagesNotifications } from './KeywordMessages';
import { InsetGroup, InsetRow, InsetSection, SettingsPage } from '../inset-list';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { NativePushRulesView } from './NativePushRules';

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
