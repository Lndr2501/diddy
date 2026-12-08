import React, {
  MouseEventHandler,
  forwardRef,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAtom, useAtomValue } from 'jotai';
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
import FocusTrap from 'focus-trap-react';
import { useNavigate } from 'react-router-dom';
import { useMatrixClient, useMatrixClientOptional } from '../../../hooks/useMatrixClient';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import {
  useNativeRoomAdapter,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import { factoryRoomIdByActivity } from '../../../utils/sort';
import {
  NavButton,
  NavCategory,
  NavCategoryHeader,
  NavEmptyCenter,
  NavEmptyLayout,
  NavItem,
  NavItemContent,
} from '../../../components/nav';
import { getDirectCreatePath, getDirectRoomPath } from '../../pathUtils';
import { getCanonicalAliasOrRoomId } from '../../../utils/matrix';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import { VirtualTile } from '../../../components/virtualizer';
import { RoomNavCategoryButton, RoomNavItem } from '../../../features/room-nav';
import { makeNavCategoryId } from '../../../state/closedNavCategories';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { favouriteRoomsAtom } from '../../../state/room/favouriteRooms';
import { useCategoryHandler } from '../../../hooks/useCategoryHandler';
import { useNavToActivePathMapper } from '../../../hooks/useNavToActivePathMapper';
import { useDirectRooms } from './useDirectRooms';
import { PageNav, PageNavContent, PageNavHeader } from '../../../components/page';
import * as pageCss from '../../../components/page/style.css';
import { useClosedNavCategoriesAtom } from '../../../state/hooks/closedNavCategories';
import { useRoomsUnread, useUnreadRoomIds } from '../../../state/hooks/unread';
import { useRoomActivityTick } from '../../../hooks/useRoomActivityTick';
import { markAsRead } from '../../../utils/notifications';
import { stopPropagation } from '../../../utils/keyboard';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { useDirectCreateSelected } from '../../../hooks/router/useDirectSelected';
import { useTranslation } from 'react-i18next';
import { roomNavRowKey } from '../../../utils/roomNavKey';

type DirectMenuProps = {
  requestClose: () => void;
};
const DirectMenu = forwardRef<HTMLDivElement, DirectMenuProps>(({ requestClose }, ref) => {
  const { t } = useTranslation();
  const nativeSession = useNativeSession();
  const nativeStore = useNativeRoomListStore();
  const mx = useMatrixClientOptional();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const orphanRooms = useDirectRooms();
  const unread = useRoomsUnread(orphanRooms, roomToUnreadAtom);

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
            {t('nav.direct.markAsRead')}
          </Text>
        </MenuItem>
      </Box>
    </Menu>
  );
});

function DirectHeader() {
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
              {t('nav.direct.directMessages')}
            </Text>
          </Box>
          <Box>
            <IconButton
              className={pageCss.PageNavHeaderButton}
              aria-pressed={!!menuAnchor}
              aria-label={t('nav.direct.moreOptions')}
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
            <DirectMenu requestClose={() => setMenuAnchor(undefined)} />
          </FocusTrap>
        }
      />
    </>
  );
}

function DirectEmpty() {
  const { t } = useTranslation();
  const navigate = useNavigate();

  return (
    <NavEmptyCenter>
      <NavEmptyLayout
        icon={<Icon size="600" src={Icons.Mention} />}
        title={
          <Text size="H5" align="Center">
            {t('nav.direct.noDirectMessages')}
          </Text>
        }
        content={
          <Text size="T300" align="Center">
            {t('nav.direct.youDoNotHave')}
          </Text>
        }
        options={
          <Button variant="Secondary" size="300" onClick={() => navigate(getDirectCreatePath())}>
            <Text size="B300" truncate>
              {t('nav.direct.directMessage')}
            </Text>
          </Button>
        }
      />
    </NavEmptyCenter>
  );
}

const DEFAULT_CATEGORY_ID = makeNavCategoryId('direct', 'direct');
const FAVOURITE_CATEGORY_ID = makeNavCategoryId('direct', 'favourite');

type DirectVirtualItem =
  | { type: 'category'; id: string; name: string; closed: boolean }
  | { type: 'room'; roomId: string };
function JsDirect() {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  useNavToActivePathMapper('direct');
  const scrollRef = useRef<HTMLDivElement>(null);
  const directs = useDirectRooms();
  const favouriteRooms = useAtomValue(favouriteRoomsAtom);
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  // which rooms are unread, not their counts; activity re-sorts at most once a second
  const unreadIds = useUnreadRoomIds(roomToUnreadAtom);
  const activityTick = useRoomActivityTick(mx);
  const navigate = useNavigate();

  const createDirectSelected = useDirectCreateSelected();

  const selectedRoomId = useSelectedRoom();
  const noRoomToDisplay = directs.length === 0;
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());

  const [favouriteRoomIds, otherRoomIds] = useMemo(() => {
    const favs: string[] = [];
    const others: string[] = [];
    directs.forEach((roomId) => {
      if (favouriteRooms.has(roomId)) favs.push(roomId);
      else others.push(roomId);
    });
    return [favs, others];
  }, [directs, favouriteRooms]);

  const virtualItems = useMemo(() => {
    const makeDirectList = (roomIds: string[], closed: boolean): string[] => {
      const sorted = Array.from(roomIds).sort(factoryRoomIdByActivity(mx));
      return closed ? sorted.filter((rId) => unreadIds.has(rId) || rId === selectedRoomId) : sorted;
    };

    const items: DirectVirtualItem[] = [];

    if (favouriteRoomIds.length > 0) {
      const closed = closedCategories.has(FAVOURITE_CATEGORY_ID);
      items.push({
        type: 'category',
        id: FAVOURITE_CATEGORY_ID,
        name: t('nav.direct.favourites'),
        closed,
      });
      makeDirectList(favouriteRoomIds, closed).forEach((roomId) =>
        items.push({ type: 'room', roomId })
      );
    }

    if (otherRoomIds.length > 0 || favouriteRoomIds.length === 0) {
      const closed = closedCategories.has(DEFAULT_CATEGORY_ID);
      items.push({
        type: 'category',
        id: DEFAULT_CATEGORY_ID,
        name: t('nav.direct.chats'),
        closed,
      });
      makeDirectList(otherRoomIds, closed).forEach((roomId) =>
        items.push({ type: 'room', roomId })
      );
    }

    return items;
    // activityTick: says when to read the activity order from the rooms again
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    mx,
    favouriteRoomIds,
    otherRoomIds,
    closedCategories,
    unreadIds,
    selectedRoomId,
    activityTick,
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
      <DirectHeader />
      {noRoomToDisplay ? (
        <DirectEmpty />
      ) : (
        <PageNavContent scrollRef={scrollRef}>
          <Box direction="Column" gap="300">
            <NavCategory>
              <NavItem variant="Background" radii="400" aria-selected={createDirectSelected}>
                <NavButton onClick={() => navigate(getDirectCreatePath())}>
                  <NavItemContent>
                    <Box as="span" grow="Yes" alignItems="Center" gap="200">
                      <Avatar size="200" radii="400">
                        <Icon src={Icons.Plus} size="100" />
                      </Avatar>
                      <Box as="span" grow="Yes">
                        <Text as="span" size="Inherit" truncate>
                          {t('nav.direct.createChat')}
                        </Text>
                      </Box>
                    </Box>
                  </NavItemContent>
                </NavButton>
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
                    key={item.roomId}
                    ref={virtualizer.measureElement}
                  >
                    <RoomNavItem
                      room={room}
                      selected={selected}
                      showAvatar
                      direct
                      linkPath={getDirectRoomPath(getCanonicalAliasOrRoomId(mx, item.roomId))}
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

function NativeDirect() {
  const { t } = useTranslation();
  useNavToActivePathMapper('direct');
  const scrollRef = useRef<HTMLDivElement>(null);
  const nativeState = useNativeRoomListState();
  const getRoomAdapter = useNativeRoomAdapter();
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const unreadIds = useUnreadRoomIds(roomToUnreadAtom);
  const navigate = useNavigate();

  const createDirectSelected = useDirectCreateSelected();
  const selectedRoomId = useSelectedRoom();
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());

  const directs = useMemo(() => (nativeState ? [...nativeState.directIds] : []), [nativeState]);
  const favouriteRoomIds = useMemo(
    () => (nativeState ? [...nativeState.favouriteDirectRoomIds] : []),
    [nativeState]
  );
  const otherRoomIds = useMemo(
    () =>
      nativeState
        ? nativeState.directIds.filter((roomId) => !nativeState.favouriteRoomIds.has(roomId))
        : [],
    [nativeState]
  );

  const noRoomToDisplay = directs.length === 0;

  const virtualItems = useMemo(() => {
    const makeDirectList = (roomIds: string[], closed: boolean): string[] =>
      closed ? roomIds.filter((rId) => unreadIds.has(rId) || rId === selectedRoomId) : roomIds;

    const items: DirectVirtualItem[] = [];

    if (favouriteRoomIds.length > 0) {
      const closed = closedCategories.has(FAVOURITE_CATEGORY_ID);
      items.push({
        type: 'category',
        id: FAVOURITE_CATEGORY_ID,
        name: t('nav.direct.favourites'),
        closed,
      });
      makeDirectList(favouriteRoomIds, closed).forEach((roomId) =>
        items.push({ type: 'room', roomId })
      );
    }

    if (otherRoomIds.length > 0 || favouriteRoomIds.length === 0) {
      const closed = closedCategories.has(DEFAULT_CATEGORY_ID);
      items.push({
        type: 'category',
        id: DEFAULT_CATEGORY_ID,
        name: t('nav.direct.chats'),
        closed,
      });
      makeDirectList(otherRoomIds, closed).forEach((roomId) =>
        items.push({ type: 'room', roomId })
      );
    }

    return items;
  }, [favouriteRoomIds, otherRoomIds, closedCategories, unreadIds, selectedRoomId, t]);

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
      <DirectHeader />
      {noRoomToDisplay ? (
        <DirectEmpty />
      ) : (
        <PageNavContent scrollRef={scrollRef}>
          <Box direction="Column" gap="300">
            <NavCategory>
              <NavItem variant="Background" radii="400" aria-selected={createDirectSelected}>
                <NavButton onClick={() => navigate(getDirectCreatePath())}>
                  <NavItemContent>
                    <Box as="span" grow="Yes" alignItems="Center" gap="200">
                      <Avatar size="200" radii="400">
                        <Icon src={Icons.Plus} size="100" />
                      </Avatar>
                      <Box as="span" grow="Yes">
                        <Text as="span" size="Inherit" truncate>
                          {t('nav.direct.createChat')}
                        </Text>
                      </Box>
                    </Box>
                  </NavItemContent>
                </NavButton>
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
                      showAvatar
                      direct
                      linkPath={getDirectRoomPath(item.roomId)}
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

export function Direct() {
  const nativeSession = useNativeSession();
  if (nativeSession) {
    return <NativeDirect />;
  }
  return <JsDirect />;
}
