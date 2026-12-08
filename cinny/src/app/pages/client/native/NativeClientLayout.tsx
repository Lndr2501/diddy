import React, { ReactNode } from 'react';
import { useMatch } from 'react-router-dom';
import { Box, Button, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { TitleBar, useHasCustomTitleBar } from '../../../components/titlebar';
import * as titleBarCss from '../../../components/titlebar/TitleBar.css';
import { PageRoot } from '../../../components/page';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import {
  NativeRoomListProvider,
  useNativeRoomAdapter,
  useNativeRoomListState,
} from '../../../hooks/useNativeRoomList';
import { CapabilitiesProvider } from '../../../hooks/useCapabilities';
import {
  RoomsNotificationPreferences,
  RoomsNotificationPreferencesProvider,
} from '../../../hooks/useRoomsNotificationPreferences';
import { SpaceProvider } from '../../../hooks/useSpace';
import { resolveRoomIdFromAlias } from '../../../../client/nativeRoomListStore';
import { leaveNativeBackend } from '../../../../client/nativeBackend';
import { ClientInitStorageAtom } from '../ClientInitStorageAtom';
import { SidebarNav } from '../SidebarNav';
import { Home } from '../home';
import { Inbox } from '../inbox';
import { Space } from '../space';
import { isRoomAlias } from '../../../utils/matrix';

const EMPTY_CAPABILITIES = {};
const EMPTY_NOTIFICATION_PREFERENCES: RoomsNotificationPreferences = {
  mute: new Set(),
  specialMessages: new Set(),
  allMessages: new Set(),
};

function NativeBar() {
  const { t } = useTranslation();
  const session = useNativeSession();
  const userId = session?.identity()?.userId;
  return (
    <Box
      shrink="No"
      alignItems="Center"
      gap="300"
      style={{ padding: `${config.space.S200} ${config.space.S300}` }}
    >
      <Text size="L400">{t('nativeBackend.bar.badge')}</Text>
      {userId && (
        <Text size="T200" priority="300">
          {t('nativeBackend.bar.signedInAs', { userId })}
        </Text>
      )}
      <Box grow="Yes" />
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

/** The shell around the native routes: a bar with the way back, sidebar, room list, and routed area. */
export function NativeClientLayout({ children }: { children: ReactNode }) {
  const hasTitleBar = useHasCustomTitleBar();
  const session = useNativeSession();

  const body = session ? (
    <NativeRoomListProvider session={session}>
      <ClientInitStorageAtom>
        <CapabilitiesProvider value={EMPTY_CAPABILITIES}>
          <RoomsNotificationPreferencesProvider value={EMPTY_NOTIFICATION_PREFERENCES}>
            <NativeNavigationBody>{children}</NativeNavigationBody>
          </RoomsNotificationPreferencesProvider>
        </CapabilitiesProvider>
      </ClientInitStorageAtom>
    </NativeRoomListProvider>
  ) : (
    <Box grow="Yes">{children}</Box>
  );

  const content = (
    <Box grow="Yes" direction="Column">
      <NativeBar />
      {body}
    </Box>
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
