import React, { MouseEventHandler, useEffect, useRef, useState } from 'react';
import { Avatar, Box, Icon, IconButton, Icons, Menu, PopOut, RectCords, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import * as css from './UserPanel.css';
import { UserAvatar } from '../user-avatar';
import { UserPanelFace, statusInfo } from './UserPanelFace';
import { ActiveCallButtons, IdleCallButtons, StatusOptions } from './UserPanel';
import { SettingsSheet } from '../SettingsSheet';
import { Settings } from '../../features/settings';
import { ConnectionsMenu } from '../connection-recovery/AccountSwitcher';
import { ConnectionOverview } from '../connection-recovery/ConnectionRecovery';
import { getConnectionProfile, recordAccount, visibleHomeserver } from '../../plugins/connections';
import { openIntro } from '../../plugins/diddy/intro';
import { DiddyStatus } from '../../plugins/diddy/types';
import { setNativeMyStatus, useNativeMyStatus } from '../../plugins/diddy/nativeProfiles';
import { useOwnAgentTalking } from '../../state/agentVoice';
import { getMxIdLocalPart } from '../../utils/matrix';
import { nameInitials } from '../../utils/common';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { useNativeAvatarUrl } from '../../hooks/useNativeRoomList';
import { useNativeCall } from '../../hooks/useNativeCall';
import { getNativeProfile, subscribeNativeOwnProfile } from '../../../client/nativeDirectory';
import type { BackendProfile } from '../../../client/rustBackend';

/**
 * The user panel of the native shell (Rust backend): the same face, status picker, account menu,
 * active call mute/deafen/PTT buttons and settings button as `UserPanel`, backed by the native
 * session instead of a matrix-js-sdk client.
 */
export function NativeUserPanel() {
  const { t } = useTranslation();
  const session = useNativeSession();
  const nativeCall = useNativeCall();
  const identity = session?.identity();
  const userId = identity?.userId ?? '';
  const [profile, setProfile] = useState<BackendProfile>();
  const [profileRev, setProfileRev] = useState(0);
  const [settings, setSettings] = useState(false);
  const [manage, setManage] = useState(false);
  const [menuCords, setMenuCords] = useState<RectCords>();
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  const storedStatus = useNativeMyStatus(session);
  const [pickedStatus, setPickedStatus] = useState<DiddyStatus>();
  useEffect(() => setPickedStatus(undefined), [storedStatus]);
  const status = pickedStatus ?? storedStatus;
  const agentTalking = useOwnAgentTalking();
  const statusLabel = agentTalking
    ? t('common.userPanel.talkingToAgent')
    : statusInfo(status).label;

  // tells the settings list of accounts who is signed in in this window
  useEffect(() => (userId ? recordAccount(userId) : undefined), [userId]);

  useEffect(() => {
    if (!session) return undefined;
    return subscribeNativeOwnProfile(session, () => setProfileRev((v) => v + 1));
  }, [session]);

  useEffect(() => {
    if (!session || !userId) return undefined;
    let cancelled = false;
    getNativeProfile(session, userId)
      .then((next) => {
        if (!cancelled) setProfile(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [session, userId, profileRev]);

  const avatarUrl = useNativeAvatarUrl(profile?.avatarUrl, 96);

  useEffect(() => {
    if (!menuCords) return undefined;
    const onPointerDown = (evt: PointerEvent) => {
      const target = evt.target as Node | null;
      if (!target || menuRef.current?.contains(target) || buttonRef.current?.contains(target)) {
        return;
      }
      setMenuCords(undefined);
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key !== 'Escape') return;
      setMenuCords(undefined);
      buttonRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuCords]);

  if (!session || !userId) return null;

  const displayName = profile?.displayName ?? getMxIdLocalPart(userId) ?? userId;
  const connection = getConnectionProfile();
  const serverLabel = connection
    ? visibleHomeserver(connection.server).replace(/^https?:\/\//, '')
    : (identity?.homeserver ?? '').replace(/^https?:\/\//, '');
  const closeMenu = () => setMenuCords(undefined);
  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const cords = evt.currentTarget.getBoundingClientRect();
    setMenuCords((current) => (current ? undefined : cords));
  };
  const handleSelectStatus = (next: DiddyStatus) => {
    setMenuCords(undefined);
    setPickedStatus(next);
    setNativeMyStatus(session, next).catch(() => undefined);
  };

  return (
    <div className={css.UserPanel}>
      <PopOut
        anchor={menuCords}
        position="Top"
        align="Start"
        content={
          <div ref={menuRef}>
            <Menu>
              <ConnectionsMenu
                account={
                  <>
                    <Box alignItems="Center" gap="300" style={{ padding: 4 }}>
                      <Avatar size="400" radii="Pill" style={{ flexShrink: 0 }}>
                        <UserAvatar
                          surface="account"
                          userId={userId}
                          src={avatarUrl}
                          renderFallback={() => <Text size="H4">{nameInitials(displayName)}</Text>}
                        />
                      </Avatar>
                      <Box direction="Column" style={{ minWidth: 0 }}>
                        <Text size="H6" truncate>
                          {displayName}
                        </Text>
                        <Text size="T200" priority="300" truncate>
                          {userId}
                          {serverLabel ? ` · ${serverLabel}` : ''}
                        </Text>
                      </Box>
                    </Box>
                    <StatusOptions status={status} onSelect={handleSelectStatus} />
                  </>
                }
                onSettings={() => {
                  closeMenu();
                  setSettings(true);
                }}
                onIntro={() => {
                  closeMenu();
                  openIntro();
                }}
                onManage={() => {
                  closeMenu();
                  setManage(true);
                }}
                onDone={closeMenu}
              />
            </Menu>
          </div>
        }
      >
        <button
          ref={buttonRef}
          type="button"
          className={css.UserPanelProfileButton}
          onClick={handleOpenMenu}
          aria-haspopup="menu"
          aria-expanded={menuCords !== undefined}
          aria-label={t('common.userPanel.accountAndStatus', { status: statusLabel })}
          title={t('common.userPanel.accountAndStatus')}
          data-agent={agentTalking || undefined}
        >
          <UserPanelFace
            userId={userId}
            displayName={displayName}
            avatarUrl={avatarUrl}
            status={status}
            agentTalking={agentTalking}
          />
        </button>
      </PopOut>
      <div className={css.UserPanelActions}>
        {nativeCall?.embed ? (
          <ActiveCallButtons callEmbed={nativeCall.embed} />
        ) : (
          <IdleCallButtons />
        )}
        <IconButton
          variant="SurfaceVariant"
          fill="None"
          size="300"
          radii="300"
          className={css.UserPanelButton}
          aria-label={t('common.userPanel.userSettings')}
          title={t('common.userPanel.userSettings')}
          onClick={() => setSettings(true)}
        >
          <Icon size="100" src={Icons.Setting} />
        </IconButton>
      </div>
      {settings && (
        <SettingsSheet requestClose={() => setSettings(false)}>
          <Settings requestClose={() => setSettings(false)} />
        </SettingsSheet>
      )}
      <ConnectionOverview open={manage} onClose={() => setManage(false)} />
    </div>
  );
}
