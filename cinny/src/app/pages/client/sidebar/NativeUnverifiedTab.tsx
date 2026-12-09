import React, { useState } from 'react';
import { color, Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import { recoveryStep } from '../../../../client/nativeMigration';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import { SettingsSheet } from '../../../components/SettingsSheet';
import { Settings, SettingsPages } from '../../../features/settings';
import { useNativeEncryptionState } from '../../../hooks/useNativeAccountData';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import * as css from './UnverifiedTab.css';

/**
 * The shield in the sidebar when this device is not verified or the key backup still needs the
 * recovery key, like `UnverifiedTab` of the JS shell. It opens Settings, Devices, where the native
 * backend's recovery and verification controls live.
 */
export function NativeUnverifiedTab() {
  const { t } = useTranslation();
  const session = useNativeSession();
  const { data: encryption } = useNativeEncryptionState(session);
  const [settings, setSettings] = useState(false);
  const closeSettings = () => setSettings(false);

  const step = encryption ? recoveryStep(encryption) : 'wait';
  const needsAttention =
    !!encryption &&
    (!encryption.deviceVerified || step === 'enter_recovery_key' || step === 'verify_or_set_up');
  if (!needsAttention) return null;

  return (
    <>
      <SidebarItem active={settings} className={css.UnverifiedTab}>
        <SidebarItemTooltip tooltip={t('nav.unverified.unverifiedDevice')}>
          {(triggerRef) => (
            <SidebarAvatar
              className={css.UnverifiedAvatar}
              as="button"
              ref={triggerRef}
              outlined
              onClick={() => setSettings(true)}
            >
              <Icon style={{ color: color.Critical.Main }} src={Icons.ShieldUser} />
            </SidebarAvatar>
          )}
        </SidebarItemTooltip>
      </SidebarItem>
      {settings && (
        <SettingsSheet requestClose={closeSettings}>
          <Settings initialPage={SettingsPages.DevicesPage} requestClose={closeSettings} />
        </SettingsSheet>
      )}
    </>
  );
}
