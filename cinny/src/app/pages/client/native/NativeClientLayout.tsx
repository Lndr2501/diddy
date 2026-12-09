import React, { ReactNode, useState } from 'react';
import { Box, Button, Icon, Icons, Text, config } from 'folds';
import { useLocation, useMatch } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { TitleBar, useHasCustomTitleBar } from '../../../components/titlebar';
import * as titleBarCss from '../../../components/titlebar/TitleBar.css';
import { ImageViewerHost } from '../../../components/image-viewer/ImageViewerHost';
import { PageRoot } from '../../../components/page';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import {
  NativeRoomListProvider,
  useNativeRoomAdapter,
  useNativeRoomListState,
} from '../../../hooks/useNativeRoomList';
import { CapabilitiesProvider } from '../../../hooks/useCapabilities';
import { NativeCallProvider } from '../../../hooks/useNativeCall';
import { SpaceProvider } from '../../../hooks/useSpace';
import { resolveRoomIdFromAlias } from '../../../../client/nativeRoomListStore';
import { leaveNativeBackend } from '../../../../client/nativeBackend';
import { extractRoomIdFromPath } from '../../../../client/nativeRoomSettings';
import { SettingsSheet } from '../../../components/SettingsSheet';
import { Settings } from '../../../features/settings';
import { RoomSettingsRenderer } from '../../../features/room-settings';
import { UserRoomProfileRenderer } from '../../../components/UserRoomProfileRenderer';
import { NativeMembersDrawer } from '../../../features/room/NativeMembersDrawer';
import { ClientRoomsNotificationPreferences } from '../ClientRoomsNotificationPreferences';
import { useSettingsSync } from '../../../plugins/diddy/useSettingsSync';
import { useOpenRoomSettings } from '../../../state/hooks/roomSettings';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { ClientInitStorageAtom } from '../ClientInitStorageAtom';
import { SidebarNav } from '../SidebarNav';
import { Home } from '../home';
import { Inbox } from '../inbox';
import { Space } from '../space';
import { isRoomAlias } from '../../../utils/matrix';
import { NativeLoginSecurity } from './NativeLoginSecurity';

const EMPTY_CAPABILITIES = {};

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

/**
 * Keeps the active area's room list (Home, Space, or Inbox) mounted alongside `<Outlet />` so
 * navigating into a room route (`nativeRoomRoutes.tsx`) keeps the sidebar and room list visible.
 */
function NativeNavigationBody({ children }: { children: ReactNode }) {
  const nativeState = useNativeRoomListState();
  const getRoomAdapter = useNativeRoomAdapter();

  const homeMatch = useMatch('/home/*');
  const directMatch = useMatch('/direct/*');
  const inboxMatch = useMatch('/inbox/*');
  const exploreMatch = useMatch('/explore/*');
  const createMatch = useMatch('/create/*');
  const spaceMatch = useMatch('/:spaceIdOrAlias/*');

  let areaNav: ReactNode = null;
  if (homeMatch || directMatch) {
    areaNav = <Home />;
  } else if (inboxMatch) {
    areaNav = <Inbox />;
  } else if (!exploreMatch && !createMatch) {
    const rawSpace = spaceMatch?.params.spaceIdOrAlias;
    if (rawSpace && nativeState) {
      const decoded = decodeURIComponent(rawSpace);
      const resolvedId = isRoomAlias(decoded)
        ? resolveRoomIdFromAlias(nativeState.roomsById, decoded)
        : decoded;
      const spaceRoom =
        resolvedId && nativeState.spaceIds.includes(resolvedId)
          ? getRoomAdapter(resolvedId)
          : undefined;
      if (spaceRoom) {
        areaNav = (
          <SpaceProvider key={spaceRoom.roomId} value={spaceRoom}>
            <Space />
          </SpaceProvider>
        );
      }
    } else if (!rawSpace) {
      areaNav = <Home />;
    }
  }

  return (
    <Box grow="Yes">
      <Box shrink="No">
        <SidebarNav />
      </Box>
      <Box grow="Yes">{areaNav ? <PageRoot nav={areaNav}>{children}</PageRoot> : children}</Box>
    </Box>
  );
}

/** The shell around the native routes: a bar with Settings/Members/Room Settings, and the routed area below. */
export function NativeClientLayout({
  children,
  freshLogin,
}: {
  children: ReactNode;
  freshLogin: boolean;
}) {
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
        {session?.capabilities.recovery && (
          <NativeLoginSecurity session={session} freshLogin={freshLogin} />
        )}
        <Box grow="Yes" style={{ minWidth: 0, minHeight: 0 }}>
          <Box grow="Yes" style={{ minWidth: 0, minHeight: 0 }}>
            {session ? <NativeNavigationBody>{children}</NativeNavigationBody> : children}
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
        <SettingsSheet requestClose={() => setSettingsOpen(false)}>
          <Settings requestClose={() => setSettingsOpen(false)} />
        </SettingsSheet>
      )}
      <RoomSettingsRenderer />
      <UserRoomProfileRenderer />
      <ImageViewerHost />
    </ClientRoomsNotificationPreferences>
  );
  // The room list store and the providers the shared lists expect wrap everything, so settings,
  // drawers and the room view see the same native rooms.
  const body = session ? (
    <NativeRoomListProvider session={session}>
      <ClientInitStorageAtom>
        <CapabilitiesProvider value={EMPTY_CAPABILITIES}>
          <NativeCallProvider session={session}>{content}</NativeCallProvider>
        </CapabilitiesProvider>
      </ClientInitStorageAtom>
    </NativeRoomListProvider>
  ) : (
    content
  );
  if (!hasTitleBar) return <Box grow="Yes">{body}</Box>;
  return (
    <Box grow="Yes" direction="Column">
      <TitleBar />
      <Box grow="Yes" className={titleBarCss.ClientLayoutContent}>
        {body}
      </Box>
    </Box>
  );
}
