import React, {
  MouseEventHandler,
  forwardRef,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Avatar,
  Box,
  Button,
  Icon,
  IconButton,
  Icons,
  Menu,
  MenuItem,
  PopOut,
  RectCords,
  Text,
  config,
  toRem,
} from 'folds';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useAtom, useAtomValue } from 'jotai';
import FocusTrap from 'focus-trap-react';
import { factoryRoomIdByActivity, factoryRoomIdByAtoZ } from '../../../utils/sort';
import { useDirectRooms } from '../direct/useDirectRooms';
import { useDirectCreateSelected } from '../../../hooks/router/useDirectSelected';
import {
  NavButton,
  NavCategory,
  NavCategoryHeader,
  NavEmptyCenter,
  NavEmptyLayout,
  NavItem,
  NavItemContent,
  NavLink,
} from '../../../components/nav';
import {
  encodeSearchParamValueArray,
  getExplorePath,
  getHomeCreatePath,
  getHomeRoomPath,
  getHomeSearchPath,
  getDirectRoomPath,
  getDirectCreatePath,
  withSearchParam,
} from '../../pathUtils';
import { getCanonicalAliasOrRoomId } from '../../../utils/matrix';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import {
  useHomeCreateSelected,
  useHomeSearchSelected,
} from '../../../hooks/router/useHomeSelected';
import { useHomeRooms } from './useHomeRooms';
import { useMatrixClient, useMatrixClientOptional } from '../../../hooks/useMatrixClient';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import {
  useNativeRoomAdapter,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import {
  compareRoomActivity,
  resolveRoomIdFromAlias,
} from '../../../../client/nativeRoomListStore';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { isRoomAlias } from '../../../utils/matrix';
import { VirtualTile } from '../../../components/virtualizer';
import { RoomNavCategoryButton, RoomNavItem } from '../../../features/room-nav';
import { makeNavCategoryId } from '../../../state/closedNavCategories';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { favouriteRoomsAtom } from '../../../state/room/favouriteRooms';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { mDirectAtom } from '../../../state/mDirectList';
import { useCategoryHandler } from '../../../hooks/useCategoryHandler';
import { useNavToActivePathMapper } from '../../../hooks/useNavToActivePathMapper';
import { PageNav, PageNavHeader, PageNavContent } from '../../../components/page';
import * as pageCss from '../../../components/page/style.css';
import { useRoomsUnread, useUnreadRoomIds } from '../../../state/hooks/unread';
import { useRoomActivityTick } from '../../../hooks/useRoomActivityTick';
import { markAsRead } from '../../../utils/notifications';
import { useClosedNavCategoriesAtom } from '../../../state/hooks/closedNavCategories';
import { stopPropagation } from '../../../utils/keyboard';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { JoinAddressPrompt } from '../../../components/join-address-prompt';
import { _RoomSearchParams } from '../../paths';
import { useTranslation } from 'react-i18next';
import { roomNavRowKey } from '../../../utils/roomNavKey';

type HomeMenuProps = {
  requestClose: () => void;
};
const HomeMenu = forwardRef<HTMLDivElement, HomeMenuProps>(({ requestClose }, ref) => {
  const { t } = useTranslation();
  const orphanRooms = useHomeRooms();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const unread = useRoomsUnread(orphanRooms, roomToUnreadAtom);
  const nativeSession = useNativeSession();
  const nativeStore = useNativeRoomListStore();
  const mx = useMatrixClientOptional();

  const handleMarkAsRead = () => {
    if (!unread) return;
    if (nativeSession) {
      orphanRooms.forEach((rId) => {
        nativeStore?.markAsRead(rId, hideActivity).catch(() => undefined);
      });
    } else if (mx) {
      orphanRooms.forEach((rId) => markAsRead(mx, rId, hideActivity));
    }
    requestClose();
  };

  return (
    <Menu ref={ref} style={{ maxWidth: toRem(160), width: '100vw' }}>
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        <MenuItem
          onClick={handleMarkAsRead}
          size="300"
          after={<Icon size="100" src={Icons.CheckTwice} />}
          radii="300"
          aria-disabled={!unread}
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            {t('nav.home.markAsRead')}
          </Text>
        </MenuItem>
      </Box>
    </Menu>
  );
});

function HomeHeader() {
  const { t } = useTranslation();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const cords = evt.currentTarget.getBoundingClientRect();
    setMenuAnchor((currentState) => {
      if (currentState) return undefined;
      return cords;
    });
  };

  return (
    <>
      <PageNavHeader>
        <Box alignItems="Center" grow="Yes" gap="300">
          <Box grow="Yes">
            <Text size="H4" className={pageCss.PageNavHeaderTitle} truncate>
              {t('nav.home.home')}
            </Text>
          </Box>
          <Box>
            <IconButton
              className={pageCss.PageNavHeaderButton}
              aria-pressed={!!menuAnchor}
              aria-label={t('nav.home.moreOptions')}
              variant="Background"
              radii="300"
              onClick={handleOpenMenu}
            >
              <Icon src={Icons.VerticalDots} size="200" />
            </IconButton>
          </Box>
        </Box>
      </PageNavHeader>
      <PopOut
        anchor={menuAnchor}
        position="Bottom"
        align="End"
        offset={6}
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              returnFocusOnDeactivate: false,
              onDeactivate: () => setMenuAnchor(undefined),
              clickOutsideDeactivates: true,
              isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
              isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
              escapeDeactivates: stopPropagation,
            }}
          >
            <HomeMenu requestClose={() => setMenuAnchor(undefined)} />
          </FocusTrap>
        }
      />
    </>
  );
}

function HomeEmpty() {
  const { t } = useTranslation();
  const navigate = useNavigate();

  return (
    <NavEmptyCenter>
      <NavEmptyLayout
        icon={<Icon size="600" src={Icons.Hash} />}
        title={
          <Text size="H5" align="Center">
            {t('nav.home.noRooms')}
          </Text>
        }
        content={
          <Text size="T300" align="Center">
            {t('nav.home.youDoNotHave')}
          </Text>
        }
        options={
          <>
            <Button onClick={() => navigate(getHomeCreatePath())} variant="Secondary" size="300">
              <Text size="B300" truncate>
                {t('nav.home.createRoom')}
              </Text>
            </Button>
            <Button
              onClick={() => navigate(getExplorePath())}
              variant="Secondary"
              fill="Soft"
              size="300"
            >
              <Text size="B300" truncate>
                {t('nav.home.exploreCommunityRooms')}
              </Text>
            </Button>
          </>
        }
      />
    </NavEmptyCenter>
  );
}

const DEFAULT_CATEGORY_ID = makeNavCategoryId('home', 'room');
const FAVOURITE_CATEGORY_ID = makeNavCategoryId('home', 'favourite');
const DIRECT_CATEGORY_ID = makeNavCategoryId('home', 'direct');

type HomeVirtualItem =
  | { type: 'category'; id: string; name: string; closed: boolean }
  | { type: 'room'; roomId: string; direct?: boolean };
function JsHome() {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  useNavToActivePathMapper('home');
  const scrollRef = useRef<HTMLDivElement>(null);
  const rooms = useHomeRooms();
  const directs = useDirectRooms();
  const favouriteRooms = useAtomValue(favouriteRoomsAtom);
  const allRooms = useAtomValue(allRoomsAtom);
  const mDirects = useAtomValue(mDirectAtom);
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  // which rooms are unread, not their counts; activity re-sorts at most once a second
  const unreadIds = useUnreadRoomIds(roomToUnreadAtom);
  const activityTick = useRoomActivityTick(mx);
  const navigate = useNavigate();

  const selectedRoomId = useSelectedRoom();
  const createRoomSelected = useHomeCreateSelected();
  const searchSelected = useHomeSearchSelected();
  const createDirectSelected = useDirectCreateSelected();
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());

  const favouriteRoomIds = useMemo(
    () =>
      allRooms.filter((roomId) => {
        if (!favouriteRooms.has(roomId) || mDirects.has(roomId)) return false;
        const room = mx.getRoom(roomId);
        return !!room && !room.isSpaceRoom();
      }),
    [mx, allRooms, favouriteRooms, mDirects]
  );

  const otherRoomIds = useMemo(
    () => rooms.filter((roomId) => !favouriteRooms.has(roomId)),
    [rooms, favouriteRooms]
  );

  const noRoomToDisplay =
    otherRoomIds.length === 0 && favouriteRoomIds.length === 0 && directs.length === 0;

  // A–Z does not change with activity or unread state: sorted only when the rooms change.
  const favouritesAtoZ = useMemo(
    () => Array.from(favouriteRoomIds).sort(factoryRoomIdByAtoZ(mx)),
    [mx, favouriteRoomIds]
  );
  const othersAtoZ = useMemo(
    () => Array.from(otherRoomIds).sort(factoryRoomIdByAtoZ(mx)),
    [mx, otherRoomIds]
  );

  const virtualItems = useMemo(() => {
    const makeRoomList = (roomIds: string[], atoZ: string[], closed: boolean): string[] => {
      if (!closed) return atoZ;
      return Array.from(roomIds)
        .sort(factoryRoomIdByActivity(mx))
        .filter((rId) => unreadIds.has(rId) || rId === selectedRoomId);
    };

    const items: HomeVirtualItem[] = [];

    if (favouriteRoomIds.length > 0) {
      const closed = closedCategories.has(FAVOURITE_CATEGORY_ID);
      items.push({
        type: 'category',
        id: FAVOURITE_CATEGORY_ID,
        name: t('nav.home.favourites'),
        closed,
      });
      makeRoomList(favouriteRoomIds, favouritesAtoZ, closed).forEach((roomId) =>
        items.push({ type: 'room', roomId })
      );
    }

    if (otherRoomIds.length > 0 || (favouriteRoomIds.length === 0 && directs.length === 0)) {
      const closed = closedCategories.has(DEFAULT_CATEGORY_ID);
      items.push({ type: 'category', id: DEFAULT_CATEGORY_ID, name: t('nav.home.rooms'), closed });
      makeRoomList(otherRoomIds, othersAtoZ, closed).forEach((roomId) =>
        items.push({ type: 'room', roomId })
      );
    }

    if (directs.length > 0) {
      const closed = closedCategories.has(DIRECT_CATEGORY_ID);
      items.push({
        type: 'category',
        id: DIRECT_CATEGORY_ID,
        name: t('nav.home.directMessages'),
        closed,
      });
      Array.from(directs)
        .sort(factoryRoomIdByActivity(mx))
        .filter((rId) => !closed || unreadIds.has(rId) || rId === selectedRoomId)
        .forEach((roomId) => items.push({ type: 'room', roomId, direct: true }));
    }

    return items;
    // activityTick: the activity order is read from the rooms, the tick says when to read it again
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    mx,
    favouriteRoomIds,
    otherRoomIds,
    favouritesAtoZ,
    othersAtoZ,
    directs,
    closedCategories,
    unreadIds,
    selectedRoomId,
    activityTick,
    ,
    t,
  ]);

  // heights follow the room, not the position (#262); a new list gives a new key function
  const getItemKey = useCallback(
    (index: number) => roomNavRowKey(virtualItems[index], index),
    [virtualItems]
  );
  const virtualizer = useVirtualizer({
    count: virtualItems.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    getItemKey,
    overscan: 10,
  });

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );

  return (
    <PageNav>
      <HomeHeader />
      {noRoomToDisplay ? (
        <HomeEmpty />
      ) : (
        <PageNavContent scrollRef={scrollRef}>
          <Box direction="Column" gap="300">
            <NavCategory>
              <NavItem variant="Background" radii="400" aria-selected={createRoomSelected}>
                <NavButton onClick={() => navigate(getHomeCreatePath())}>
                  <NavItemContent>
                    <Box as="span" grow="Yes" alignItems="Center" gap="200">
                      <Avatar size="200" radii="400">
                        <Icon src={Icons.Plus} size="100" />
                      </Avatar>
                      <Box as="span" grow="Yes">
                        <Text as="span" size="Inherit" truncate>
                          {t('nav.home.createRoom')}
                        </Text>
                      </Box>
                    </Box>
                  </NavItemContent>
                </NavButton>
              </NavItem>
              <UseStateProvider initial={false}>
                {(open, setOpen) => (
                  <>
                    <NavItem variant="Background" radii="400">
                      <NavButton onClick={() => setOpen(true)}>
                        <NavItemContent>
                          <Box as="span" grow="Yes" alignItems="Center" gap="200">
                            <Avatar size="200" radii="400">
                              <Icon src={Icons.Link} size="100" />
                            </Avatar>
                            <Box as="span" grow="Yes">
                              <Text as="span" size="Inherit" truncate>
                                {t('nav.home.joinWithAddress')}
                              </Text>
                            </Box>
                          </Box>
                        </NavItemContent>
                      </NavButton>
                    </NavItem>
                    {open && (
                      <JoinAddressPrompt
                        onCancel={() => setOpen(false)}
                        onOpen={(roomIdOrAlias, viaServers, eventId) => {
                          setOpen(false);
                          const path = getHomeRoomPath(roomIdOrAlias, eventId);
                          navigate(
                            viaServers
                              ? withSearchParam<_RoomSearchParams>(path, {
                                  viaServers: encodeSearchParamValueArray(viaServers),
                                })
                              : path
                          );
                        }}
                      />
                    )}
                  </>
                )}
              </UseStateProvider>
              <NavItem variant="Background" radii="400" aria-selected={createDirectSelected}>
                <NavButton onClick={() => navigate(getDirectCreatePath())}>
                  <NavItemContent>
                    <Box as="span" grow="Yes" alignItems="Center" gap="200">
                      <Avatar size="200" radii="400">
                        <Icon src={Icons.Mention} size="100" />
                      </Avatar>
                      <Box as="span" grow="Yes">
                        <Text as="span" size="Inherit" truncate>
                          {t('nav.home.newMessage')}
                        </Text>
                      </Box>
                    </Box>
                  </NavItemContent>
                </NavButton>
              </NavItem>
              <NavItem variant="Background" radii="400" aria-selected={searchSelected}>
                <NavLink to={getHomeSearchPath()}>
                  <NavItemContent>
                    <Box as="span" grow="Yes" alignItems="Center" gap="200">
                      <Avatar size="200" radii="400">
                        <Icon src={Icons.Search} size="100" filled={searchSelected} />
                      </Avatar>
                      <Box as="span" grow="Yes">
                        <Text as="span" size="Inherit" truncate>
                          {t('nav.home.messageSearch')}
                        </Text>
                      </Box>
                    </Box>
                  </NavItemContent>
                </NavLink>
              </NavItem>
            </NavCategory>
            <NavCategory
              style={{
                height: virtualizer.getTotalSize(),
                position: 'relative',
              }}
            >
              {virtualizer.getVirtualItems().map((vItem) => {
                const item = virtualItems[vItem.index];
                if (!item) return null;

                if (item.type === 'category') {
                  return (
                    <VirtualTile
                      virtualItem={vItem}
                      key={vItem.index}
                      ref={virtualizer.measureElement}
                    >
                      <div
                        style={{ paddingTop: vItem.index === 0 ? undefined : config.space.S400 }}
                      >
                        <NavCategoryHeader>
                          <RoomNavCategoryButton
                            closed={item.closed}
                            data-category-id={item.id}
                            onClick={handleCategoryClick}
                          >
                            {item.name}
                          </RoomNavCategoryButton>
                        </NavCategoryHeader>
                      </div>
                    </VirtualTile>
                  );
                }

                const room = mx.getRoom(item.roomId);
                if (!room) return null;
                const selected = selectedRoomId === item.roomId;

                return (
                  <VirtualTile
                    virtualItem={vItem}
                    // by room: a chat moving up keeps its row instead of remounting the ones between
                    key={item.roomId}
                    ref={virtualizer.measureElement}
                  >
                    <RoomNavItem
                      room={room}
                      selected={selected}
                      showAvatar={item.direct}
                      direct={item.direct}
                      linkPath={
                        item.direct
                          ? getDirectRoomPath(getCanonicalAliasOrRoomId(mx, item.roomId))
                          : getHomeRoomPath(getCanonicalAliasOrRoomId(mx, item.roomId))
                      }
                      notificationMode={getRoomNotificationMode(
                        notificationPreferences,
                        room.roomId
                      )}
                    />
                  </VirtualTile>
                );
              })}
            </NavCategory>
          </Box>
        </PageNavContent>
      )}
    </PageNav>
  );
}

function NativeHome() {
  const { t } = useTranslation();
  useNavToActivePathMapper('home');
  const scrollRef = useRef<HTMLDivElement>(null);
  const nativeStore = useNativeRoomListStore();
  const nativeState = useNativeRoomListState();
  const getRoomAdapter = useNativeRoomAdapter();
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const unreadIds = useUnreadRoomIds(roomToUnreadAtom);
  const navigate = useNavigate();
  const { navigateRoom, navigateSpace } = useRoomNavigate();

  const selectedRoomId = useSelectedRoom();
  const createRoomSelected = useHomeCreateSelected();
  const searchSelected = useHomeSearchSelected();
  const createDirectSelected = useDirectCreateSelected();
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());

  const favouriteRoomIds = useMemo(
    () => (nativeState ? [...nativeState.favouriteHomeRoomIds] : []),
    [nativeState]
  );

  const otherRoomIds = useMemo(
    () =>
      nativeState
        ? nativeState.homeRoomIds.filter((roomId) => !nativeState.favouriteRoomIds.has(roomId))
        : [],
    [nativeState]
  );

  const directs = useMemo(
    () => (nativeState ? [...nativeState.directIds] : []),
    [nativeState]
  );

  const noRoomToDisplay =
    otherRoomIds.length === 0 && favouriteRoomIds.length === 0 && directs.length === 0;

  const virtualItems = useMemo(() => {
    if (!nativeState) return [];
    const { activityTsByRoom, roomsById } = nativeState;
    const makeRoomList = (roomIds: string[], closed: boolean): string[] => {
      if (!closed) return roomIds;
      return Array.from(roomIds)
        .sort((a, b) => compareRoomActivity(a, b, activityTsByRoom, roomsById))
        .filter((rId) => unreadIds.has(rId) || rId === selectedRoomId);
    };

    const items: HomeVirtualItem[] = [];

    if (favouriteRoomIds.length > 0) {
      const closed = closedCategories.has(FAVOURITE_CATEGORY_ID);
      items.push({
        type: 'category',
        id: FAVOURITE_CATEGORY_ID,
        name: t('nav.home.favourites'),
        closed,
      });
      makeRoomList(favouriteRoomIds, closed).forEach((roomId) =>
        items.push({ type: 'room', roomId })
      );
    }

    if (otherRoomIds.length > 0 || (favouriteRoomIds.length === 0 && directs.length === 0)) {
      const closed = closedCategories.has(DEFAULT_CATEGORY_ID);
      items.push({ type: 'category', id: DEFAULT_CATEGORY_ID, name: t('nav.home.rooms'), closed });
      makeRoomList(otherRoomIds, closed).forEach((roomId) => items.push({ type: 'room', roomId }));
    }

    if (directs.length > 0) {
      const closed = closedCategories.has(DIRECT_CATEGORY_ID);
      items.push({
        type: 'category',
        id: DIRECT_CATEGORY_ID,
        name: t('nav.home.directMessages'),
        closed,
      });
      directs
        .filter((rId) => !closed || unreadIds.has(rId) || rId === selectedRoomId)
        .forEach((roomId) => items.push({ type: 'room', roomId, direct: true }));
    }

    return items;
  }, [
    nativeState,
    favouriteRoomIds,
    otherRoomIds,
    directs,
    closedCategories,
    unreadIds,
    selectedRoomId,
    t,
  ]);

  const getItemKey = useCallback(
    (index: number) => roomNavRowKey(virtualItems[index], index),
    [virtualItems]
  );
  const virtualizer = useVirtualizer({
    count: virtualItems.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    getItemKey,
    overscan: 10,
  });

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );

  return (
    <PageNav>
      <HomeHeader />
      {noRoomToDisplay ? (
        <HomeEmpty />
      ) : (
        <PageNavContent scrollRef={scrollRef}>
          <Box direction="Column" gap="300">
            <NavCategory>
              <NavItem variant="Background" radii="400" aria-selected={createRoomSelected}>
                <NavButton onClick={() => navigate(getHomeCreatePath())}>
                  <NavItemContent>
                    <Box as="span" grow="Yes" alignItems="Center" gap="200">
                      <Avatar size="200" radii="400">
                        <Icon src={Icons.Plus} size="100" />
                      </Avatar>
                      <Box as="span" grow="Yes">
                        <Text as="span" size="Inherit" truncate>
                          {t('nav.home.createRoom')}
                        </Text>
                      </Box>
                    </Box>
                  </NavItemContent>
                </NavButton>
              </NavItem>
              <UseStateProvider initial={false}>
                {(open, setOpen) => (
                  <>
                    <NavItem variant="Background" radii="400">
                      <NavButton onClick={() => setOpen(true)}>
                        <NavItemContent>
                          <Box as="span" grow="Yes" alignItems="Center" gap="200">
                            <Avatar size="200" radii="400">
                              <Icon src={Icons.Link} size="100" />
                            </Avatar>
                            <Box as="span" grow="Yes">
                              <Text as="span" size="Inherit" truncate>
                                {t('nav.home.joinWithAddress')}
                              </Text>
                            </Box>
                          </Box>
                        </NavItemContent>
                      </NavButton>
                    </NavItem>
                    {open && (
                      <JoinAddressPrompt
                        onCancel={() => setOpen(false)}
                        onOpen={(roomIdOrAlias, _viaServers, eventId) => {
                          setOpen(false);
                          const existingId =
                            nativeState && isRoomAlias(roomIdOrAlias)
                              ? resolveRoomIdFromAlias(nativeState.roomsById, roomIdOrAlias)
                              : nativeState?.roomsById[roomIdOrAlias]?.roomId;
                          if (existingId) {
                            if (nativeState?.roomsById[existingId]?.isSpace) {
                              navigateSpace(existingId);
                            } else {
                              navigateRoom(existingId, eventId);
                            }
                            return;
                          }
                          if (!nativeStore) return;
                          nativeStore
                            .joinRoom(roomIdOrAlias)
                            .then((joinedId) => {
                              if (nativeStore.getState().roomsById[joinedId]?.isSpace) {
                                navigateSpace(joinedId);
                              } else {
                                navigateRoom(joinedId, eventId);
                              }
                            })
                            .catch(() => undefined);
                        }}
                      />
                    )}
                  </>
                )}
              </UseStateProvider>
              <NavItem variant="Background" radii="400" aria-selected={createDirectSelected}>
                <NavButton onClick={() => navigate(getDirectCreatePath())}>
                  <NavItemContent>
                    <Box as="span" grow="Yes" alignItems="Center" gap="200">
                      <Avatar size="200" radii="400">
                        <Icon src={Icons.Mention} size="100" />
                      </Avatar>
                      <Box as="span" grow="Yes">
                        <Text as="span" size="Inherit" truncate>
                          {t('nav.home.newMessage')}
                        </Text>
                      </Box>
                    </Box>
                  </NavItemContent>
                </NavButton>
              </NavItem>
              <NavItem variant="Background" radii="400" aria-selected={searchSelected}>
                <NavLink to={getHomeSearchPath()}>
                  <NavItemContent>
                    <Box as="span" grow="Yes" alignItems="Center" gap="200">
                      <Avatar size="200" radii="400">
                        <Icon src={Icons.Search} size="100" filled={searchSelected} />
                      </Avatar>
                      <Box as="span" grow="Yes">
                        <Text as="span" size="Inherit" truncate>
                          {t('nav.home.messageSearch')}
                        </Text>
                      </Box>
                    </Box>
                  </NavItemContent>
                </NavLink>
              </NavItem>
            </NavCategory>
            <NavCategory
              style={{
                height: virtualizer.getTotalSize(),
                position: 'relative',
              }}
            >
              {virtualizer.getVirtualItems().map((vItem) => {
                const item = virtualItems[vItem.index];
                if (!item) return null;

                if (item.type === 'category') {
                  return (
                    <VirtualTile
                      virtualItem={vItem}
                      key={vItem.index}
                      ref={virtualizer.measureElement}
                    >
                      <div
                        style={{ paddingTop: vItem.index === 0 ? undefined : config.space.S400 }}
                      >
                        <NavCategoryHeader>
                          <RoomNavCategoryButton
                            closed={item.closed}
                            data-category-id={item.id}
                            onClick={handleCategoryClick}
                          >
                            {item.name}
                          </RoomNavCategoryButton>
                        </NavCategoryHeader>
                      </div>
                    </VirtualTile>
                  );
                }

                const room = getRoomAdapter(item.roomId);
                if (!room) return null;
                const selected = selectedRoomId === item.roomId;

                return (
                  <VirtualTile
                    virtualItem={vItem}
                    key={item.roomId}
                    ref={virtualizer.measureElement}
                  >
                    <RoomNavItem
                      room={room}
                      selected={selected}
                      showAvatar={item.direct}
                      direct={item.direct}
                      linkPath={
                        item.direct ? getDirectRoomPath(item.roomId) : getHomeRoomPath(item.roomId)
                      }
                      notificationMode={getRoomNotificationMode(
                        notificationPreferences,
                        room.roomId
                      )}
                    />
                  </VirtualTile>
                );
              })}
            </NavCategory>
          </Box>
        </PageNavContent>
      )}
    </PageNav>
  );
}

export function Home() {
  const nativeSession = useNativeSession();
  if (nativeSession) {
    return <NativeHome />;
  }
  return <JsHome />;
}
