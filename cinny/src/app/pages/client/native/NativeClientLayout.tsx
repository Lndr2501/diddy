import React, { ReactNode, useState } from 'react';
import { Box, Button, Icon, Icons, Text, config } from 'folds';
import { useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { TitleBar, useHasCustomTitleBar } from '../../../components/titlebar';
import * as titleBarCss from '../../../components/titlebar/TitleBar.css';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { leaveNativeBackend } from '../../../../client/nativeBackend';
import { extractRoomIdFromPath } from '../../../../client/nativeRoomSettings';
import { Modal500 } from '../../../components/Modal500';
import { Settings } from '../../../features/settings';
import { RoomSettingsRenderer } from '../../../features/room-settings';
import { UserRoomProfileRenderer } from '../../../components/UserRoomProfileRenderer';
import { NativeMembersDrawer } from '../../../features/room/NativeMembersDrawer';
import { ClientRoomsNotificationPreferences } from '../ClientRoomsNotificationPreferences';
import { useSettingsSync } from '../../../plugins/diddy/useSettingsSync';
import { useOpenRoomSettings } from '../../../state/hooks/roomSettings';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';

function NativeSettingsSync() {
  useSettingsSync();
  return null;
}

type NativeBarProps = {
  activeRoomId: string | undefined;
  membersOpen: boolean;
  onToggleMembers: () => void;
  onOpenSettings: () => void;
};

function NativeBar({
  activeRoomId,
  membersOpen,
  onToggleMembers,
  onOpenSettings,
}: NativeBarProps) {
  const { t } = useTranslation();
  const session = useNativeSession();
  const openRoomSettings = useOpenRoomSettings();
  const userId = session?.identity()?.userId;

  return (
    <Box
      shrink="No"
      alignItems="Center"
      gap="200"
      style={{ padding: `${config.space.S200} ${config.space.S300}` }}
    >
      <Text size="L400">{t('nativeBackend.bar.badge')}</Text>
      {userId && (
        <Text size="T200" priority="300" truncate>
          {t('nativeBackend.bar.signedInAs', { userId })}
        </Text>
      )}
      <Box grow="Yes" />
      {activeRoomId && (
        <>
          <Button
            variant={membersOpen ? 'Primary' : 'Secondary'}
            fill="Soft"
            size="300"
            aria-pressed={membersOpen}
            before={<Icon size="100" src={Icons.User} />}
            onClick={onToggleMembers}
          >
            <Text size="B300">{t('room.membersDrawer.members')}</Text>
          </Button>
          <Button
            variant="Secondary"
            fill="Soft"
            size="300"
            before={<Icon size="100" src={Icons.Setting} />}
            onClick={() => openRoomSettings(activeRoomId)}
          >
            <Text size="B300">Room Settings</Text>
          </Button>
        </>
      )}
      <Button
        variant="Secondary"
        fill="Soft"
        size="300"
        before={<Icon size="100" src={Icons.Setting} />}
        onClick={onOpenSettings}
      >
        <Text size="B300">{t('settings.page.settings')}</Text>
      </Button>
      <Button variant="Secondary" fill="Soft" size="300" onClick={leaveNativeBackend}>
        <Text size="B300">{t('nativeBackend.switchBack')}</Text>
      </Button>
      <Button
        variant="Secondary"
        fill="Soft"
        size="300"
        onClick={() => {
          session?.logout().catch(() => undefined);
        }}
      >
        <Text size="B300">{t('nativeBackend.bar.logout')}</Text>
      </Button>
    </Box>
  );
}

/** The shell around the native routes: a bar with Settings/Members/Room Settings, and the routed area below. */
export function NativeClientLayout({ children }: { children: ReactNode }) {
  const hasTitleBar = useHasCustomTitleBar();
  const session = useNativeSession();
  const location = useLocation();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useSetting(settingsAtom, 'isPeopleDrawer');
  const activeRoomId = extractRoomIdFromPath(location.pathname);

  const content = (
    <ClientRoomsNotificationPreferences>
      <NativeSettingsSync />
      <Box grow="Yes" direction="Column" style={{ minWidth: 0, minHeight: 0 }}>
        <NativeBar
          activeRoomId={activeRoomId}
          membersOpen={membersOpen}
          onToggleMembers={() => setMembersOpen(!membersOpen)}
          onOpenSettings={() => setSettingsOpen(true)}
        />
        <Box grow="Yes" style={{ minWidth: 0, minHeight: 0 }}>
          <Box grow="Yes" style={{ minWidth: 0, minHeight: 0 }}>
            {children}
          </Box>
          {session && activeRoomId && membersOpen && (
            <NativeMembersDrawer
              roomId={activeRoomId}
              session={session}
              onClose={() => setMembersOpen(false)}
            />
          )}
        </Box>
      </Box>
      {settingsOpen && (
        <Modal500 requestClose={() => setSettingsOpen(false)}>
          <Settings requestClose={() => setSettingsOpen(false)} />
        </Modal500>
      )}
      <RoomSettingsRenderer />
      <UserRoomProfileRenderer />
    </ClientRoomsNotificationPreferences>
  );
  if (!hasTitleBar) return <Box grow="Yes">{content}</Box>;
  return (
    <Box grow="Yes" direction="Column">
      <TitleBar />
      <Box grow="Yes" className={titleBarCss.ClientLayoutContent}>
        {content}
      </Box>
    </Box>
  );
}
