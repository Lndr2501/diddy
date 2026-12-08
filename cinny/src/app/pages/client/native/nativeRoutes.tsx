import React from 'react';
import { Outlet, Route, createRoutesFromElements } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  CREATE_PATH,
  DIRECT_CREATE_PATH,
  DIRECT_PATH,
  EXPLORE_PATH,
  HOME_CREATE_PATH,
  HOME_PATH,
  HOME_SEARCH_PATH,
  INBOX_INVITES_PATH,
  INBOX_NOTIFICATIONS_PATH,
  INBOX_PATH,
  INBOX_SAVED_PATH,
  SPACE_LOBBY_PATH,
  SPACE_PATH,
  SPACE_SEARCH_PATH,
} from '../../paths';
import { NativeClientRoot } from './NativeClientRoot';
import { NativeClientLayout } from './NativeClientLayout';
import { NativeUnavailable } from './NativeUnavailable';
import { nativeRoomRoutes } from '../../../features/room/native/nativeRoomRoutes';
import { WelcomePage } from '../WelcomePage';
import { HomeCreateRoom } from '../home/CreateRoom';
import { DirectCreate } from '../direct';
import { RouteSpaceProvider } from '../space';
import { Invites } from '../inbox';
import { Create } from '../create';

/**
 * The routes of the native shell (opt-in Rust backend). Every area starts as `NativeUnavailable`;
 * the work that makes an area native replaces ITS entry below (one line per area, so parallel
 * changes do not collide) with its native component, which reads `useNativeSession()`.
 * Paths match the JS router (Router.tsx), so links and the last-opened path keep working.
 */
function AreaHome() {
  return <WelcomePage />;
}
function AreaHomeSearch() {
  const { t } = useTranslation();
  return <NativeUnavailable area={t('nav.home.messageSearch')} />;
}
function AreaDirect() {
  return <WelcomePage />;
}
function AreaSpace() {
  return (
    <RouteSpaceProvider>
      <WelcomePage />
    </RouteSpaceProvider>
  );
}
function AreaSpaceLobby() {
  const { t } = useTranslation();
  return (
    <RouteSpaceProvider>
      <NativeUnavailable area={t('nav.space.lobby')} />
    </RouteSpaceProvider>
  );
}
function AreaSpaceSearch() {
  const { t } = useTranslation();
  return (
    <RouteSpaceProvider>
      <NativeUnavailable area={t('nav.space.search')} />
    </RouteSpaceProvider>
  );
}
function AreaExplore() {
  const { t } = useTranslation();
  return <NativeUnavailable area={t('nativeBackend.area.explore')} />;
}
function AreaInbox() {
  return <Invites />;
}
function AreaInboxNotifications() {
  const { t } = useTranslation();
  return <NativeUnavailable area={t('nav.inbox.notifications')} />;
}
function AreaInboxSaved() {
  return <NativeUnavailable area="Saved" />;
}
function AreaCreate() {
  return <Create />;
}

export type NativeAreaRoute = { path: string; element: React.ReactElement };

/** One entry per area; a native implementation swaps `element`. */
// The path constants end in `/` (except CREATE_PATH), `*` takes everything below the area.
const below = (path: string) => `${path.replace(/\/$/, '')}/*`;

export const nativeAreaRoutes: NativeAreaRoute[] = [
  { path: HOME_CREATE_PATH, element: <HomeCreateRoom /> },
  { path: HOME_SEARCH_PATH, element: <AreaHomeSearch /> },
  { path: below(HOME_PATH), element: <AreaHome /> },
  { path: DIRECT_CREATE_PATH, element: <DirectCreate /> },
  { path: below(DIRECT_PATH), element: <AreaDirect /> },
  { path: SPACE_LOBBY_PATH, element: <AreaSpaceLobby /> },
  { path: SPACE_SEARCH_PATH, element: <AreaSpaceSearch /> },
  { path: below(SPACE_PATH), element: <AreaSpace /> },
  { path: below(EXPLORE_PATH), element: <AreaExplore /> },
  { path: INBOX_INVITES_PATH, element: <Invites /> },
  { path: INBOX_NOTIFICATIONS_PATH, element: <AreaInboxNotifications /> },
  { path: INBOX_SAVED_PATH, element: <AreaInboxSaved /> },
  { path: below(INBOX_PATH), element: <AreaInbox /> },
  { path: below(CREATE_PATH), element: <AreaCreate /> },
];

export const nativeRoutes = () =>
  createRoutesFromElements(
    <Route
      element={
        <NativeClientRoot>
          <NativeClientLayout>
            <Outlet />
          </NativeClientLayout>
        </NativeClientRoot>
      }
    >
      {nativeRoomRoutes.map((room) => (
        <Route key={room.path} path={room.path} element={room.element} />
      ))}
      {nativeAreaRoutes.map((area) => (
        <Route key={area.path} path={area.path} element={area.element} />
      ))}
      <Route path="*" element={<AreaHome />} />
    </Route>
  );
