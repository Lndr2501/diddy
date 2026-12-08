import React from 'react';
import { Outlet, Route, createRoutesFromElements } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  CREATE_PATH,
  DIRECT_PATH,
  EXPLORE_PATH,
  HOME_PATH,
  INBOX_PATH,
  SPACE_PATH,
} from '../../paths';
import { NativeClientRoot } from './NativeClientRoot';
import { NativeClientLayout } from './NativeClientLayout';
import { NativeUnavailable } from './NativeUnavailable';
import { nativeRoomRoutes } from '../../../features/room/native/nativeRoomRoutes';

/**
 * The routes of the native shell (opt-in Rust backend). Every area starts as `NativeUnavailable`;
 * the work that makes an area native replaces ITS entry below (one line per area, so parallel
 * changes do not collide) with its native component, which reads `useNativeSession()`.
 * Paths match the JS router (Router.tsx), so links and the last-opened path keep working.
 */
function AreaHome() {
  const { t } = useTranslation();
  return <NativeUnavailable area={t('nativeBackend.area.home')} />;
}
function AreaDirect() {
  const { t } = useTranslation();
  return <NativeUnavailable area={t('nativeBackend.area.direct')} />;
}
function AreaSpace() {
  const { t } = useTranslation();
  return <NativeUnavailable area={t('nativeBackend.area.space')} />;
}
function AreaExplore() {
  const { t } = useTranslation();
  return <NativeUnavailable area={t('nativeBackend.area.explore')} />;
}
function AreaInbox() {
  const { t } = useTranslation();
  return <NativeUnavailable area={t('nativeBackend.area.inbox')} />;
}
function AreaCreate() {
  const { t } = useTranslation();
  return <NativeUnavailable area={t('nativeBackend.area.create')} />;
}

export type NativeAreaRoute = { path: string; element: React.ReactElement };

/** One entry per area; a native implementation swaps `element`. */
// The path constants end in `/` (except CREATE_PATH), `*` takes everything below the area.
const below = (path: string) => `${path.replace(/\/$/, '')}/*`;

export const nativeAreaRoutes: NativeAreaRoute[] = [
  { path: below(HOME_PATH), element: <AreaHome /> },
  { path: below(DIRECT_PATH), element: <AreaDirect /> },
  { path: below(SPACE_PATH), element: <AreaSpace /> },
  { path: below(EXPLORE_PATH), element: <AreaExplore /> },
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
