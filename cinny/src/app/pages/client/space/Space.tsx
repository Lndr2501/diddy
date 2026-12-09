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
  Box,
  Button,
  Icon,
  IconButton,
  Icons,
  Line,
  Menu,
  MenuItem,
  PopOut,
  RectCords,
  Spinner,
  Text,
  color,
  config,
  toRem,
} from 'folds';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Room } from 'matrix-js-sdk';
import FocusTrap from 'focus-trap-react';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { mDirectAtom } from '../../../state/mDirectList';
import {
  NavCategory,
  NavCategoryHeader,
  NavItem,
  NavItemContent,
  NavLink,
} from '../../../components/nav';
import { getSpaceLobbyPath, getSpaceRoomPath, getSpaceSearchPath } from '../../pathUtils';
import { getCanonicalAliasOrRoomId, isRoomAlias } from '../../../utils/matrix';
import { useSelectedRoom } from '../../../hooks/router/useSelectedRoom';
import {
  useSpaceLobbySelected,
  useSpaceSearchSelected,
} from '../../../hooks/router/useSelectedSpace';
import { useSpace } from '../../../hooks/useSpace';
import { VirtualTile } from '../../../components/virtualizer';
import { RoomNavCategoryButton, RoomNavItem } from '../../../features/room-nav';
import { makeNavCategoryId } from '../../../state/closedNavCategories';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { useCategoryHandler } from '../../../hooks/useCategoryHandler';
import { useNavToActivePathMapper } from '../../../hooks/useNavToActivePathMapper';
import { useRoomName } from '../../../hooks/useRoomMeta';
import { useSpaceJoinedHierarchy } from '../../../hooks/useSpaceHierarchy';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { PageNav, PageNavContent, PageNavHeader } from '../../../components/page';
import * as pageCss from '../../../components/page/style.css';
import { usePowerLevels } from '../../../hooks/usePowerLevels';
import { useRecursiveChildScopeFactory, useSpaceChildren } from '../../../state/hooks/roomList';
import { roomToParentsAtom } from '../../../state/room/roomToParents';
import { markAsRead } from '../../../utils/notifications';
import { useRoomsUnread, useUnreadRoomIds } from '../../../state/hooks/unread';
import { useRoomActivityTick } from '../../../hooks/useRoomActivityTick';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { LeaveSpacePrompt } from '../../../components/leave-space-prompt';
import { copyToClipboard } from '../../../utils/dom';
import { useClosedNavCategoriesAtom } from '../../../state/hooks/closedNavCategories';
import { useStateEvent } from '../../../hooks/useStateEvent';
import { Membership, StateEvent } from '../../../../types/matrix/room';
import { stopPropagation } from '../../../utils/keyboard';
import { getMatrixToRoom } from '../../../plugins/matrix-to';
import { getViaServers } from '../../../plugins/via-servers';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { useOpenSpaceSettings } from '../../../state/hooks/spaceSettings';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useRoomCreators } from '../../../hooks/useRoomCreators';
import { useRoomPermissions } from '../../../hooks/useRoomPermissions';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { AsyncStatus, useAsyncCallback, ignoreRejection } from '../../../hooks/useAsyncCallback';
import { BreakWord } from '../../../styles/Text.css';
import { InviteUserPrompt } from '../../../components/invite-user-prompt';
import { useCallEmbed } from '../../../hooks/useCallEmbed';
import { SpaceJoinMenuItems } from '../../../components/space-join/SpaceJoinMenuItems';
import * as css from './Space.css';
import { useDirectRooms } from '../direct/useDirectRooms';
import { factoryRoomIdByActivity } from '../../../utils/sort';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import {
  useNativeRoomAdapter,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import {
  buildSpaceJoinedHierarchy,
  canonicalAliasOrRoomId,
  getAllAncestors,
} from '../../../../client/nativeRoomListStore';

type SpaceMenuProps = {
  room: Room;
  requestClose: () => void;
};
const SpaceMenu = forwardRef<HTMLDivElement, SpaceMenuProps>(({ room, requestClose }, ref) => {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const [developerTools] = useSetting(settingsAtom, 'developerTools');
  const roomToParents = useAtomValue(roomToParentsAtom);
  const powerLevels = usePowerLevels(room);
  const creators = useRoomCreators(room);

  const permissions = useRoomPermissions(creators, powerLevels);
  const canInvite = permissions.action('invite', mx.getSafeUserId());
  const openSpaceSettings = useOpenSpaceSettings();
  const { navigateRoom } = useRoomNavigate();

  const [invitePrompt, setInvitePrompt] = useState(false);

  const allChild = useSpaceChildren(
    allRoomsAtom,
    room.roomId,
    useRecursiveChildScopeFactory(mx, roomToParents)
  );
  const unread = useRoomsUnread(allChild, roomToUnreadAtom);

  const handleMarkAsRead = () => {
    allChild.forEach((childRoomId) => markAsRead(mx, childRoomId, hideActivity));
    requestClose();
  };

  const handleCopyLink = () => {
    const roomIdOrAlias = getCanonicalAliasOrRoomId(mx, room.roomId);
    const viaServers = isRoomAlias(roomIdOrAlias) ? undefined : getViaServers(room);
    copyToClipboard(getMatrixToRoom(roomIdOrAlias, viaServers));
    requestClose();
  };

  const handleInvite = () => {
    setInvitePrompt(true);
  };

  const handleRoomSettings = () => {
    openSpaceSettings(room.roomId);
    requestClose();
  };

  const handleOpenTimeline = () => {
    navigateRoom(room.roomId);
    requestClose();
  };

  return (
    <Menu ref={ref} style={{ maxWidth: toRem(200), width: '100vw' }}>
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        {invitePrompt && room && (
          <InviteUserPrompt
            room={room}
            requestClose={() => {
              setInvitePrompt(false);
              requestClose();
            }}
          />
        )}
        <MenuItem
          onClick={handleMarkAsRead}
          size="300"
          after={<Icon size="100" src={Icons.CheckTwice} />}
          radii="300"
          disabled={!unread}
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            {t('nav.space.markAsRead')}
          </Text>
        </MenuItem>
        <SpaceJoinMenuItems space={room} />
      </Box>
      <Line variant="Surface" size="300" />
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        <MenuItem
          onClick={handleInvite}
          variant="Primary"
          fill="None"
          size="300"
          after={<Icon size="100" src={Icons.UserPlus} />}
          radii="300"
          aria-pressed={invitePrompt}
          disabled={!canInvite}
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            {t('nav.space.invite')}
          </Text>
        </MenuItem>
        <MenuItem
          onClick={handleCopyLink}
          size="300"
          after={<Icon size="100" src={Icons.Link} />}
          radii="300"
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            {t('nav.space.copyLink')}
          </Text>
        </MenuItem>
        <MenuItem
          onClick={handleRoomSettings}
          size="300"
          after={<Icon size="100" src={Icons.Setting} />}
          radii="300"
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            {t('nav.space.spaceSettings')}
          </Text>
        </MenuItem>
        {developerTools && (
          <MenuItem
            onClick={handleOpenTimeline}
            size="300"
            after={<Icon size="100" src={Icons.Terminal} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('nav.space.eventTimeline')}
            </Text>
          </MenuItem>
        )}
      </Box>
      <Line variant="Surface" size="300" />
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        <UseStateProvider initial={false}>
          {(promptLeave, setPromptLeave) => (
            <>
              <MenuItem
                onClick={() => setPromptLeave(true)}
                variant="Critical"
                fill="None"
                size="300"
                after={<Icon size="100" src={Icons.ArrowGoLeft} />}
                radii="300"
                aria-pressed={promptLeave}
              >
                <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                  {t('nav.space.leaveSpace')}
                </Text>
              </MenuItem>
              {promptLeave && (
                <LeaveSpacePrompt
                  roomId={room.roomId}
                  onDone={requestClose}
                  onCancel={() => setPromptLeave(false)}
                />
              )}
            </>
          )}
        </UseStateProvider>
      </Box>
    </Menu>
  );
});

function SpaceHeader() {
  const { t } = useTranslation();
  const space = useSpace();
  const spaceName = useRoomName(space);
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
          <Box grow="Yes" alignItems="Center" gap="100">
            <Text size="H4" className={pageCss.PageNavHeaderTitle} truncate>
              {spaceName}
            </Text>
            <Icon src={Icons.ChevronBottom} size="50" style={{ opacity: config.opacity.P300 }} />
          </Box>
          <Box shrink="No">
            <IconButton
              className={pageCss.PageNavHeaderButton}
              aria-pressed={!!menuAnchor}
              aria-label={t('nav.space.moreOptions')}
              variant="Background"
              radii="300"
              onClick={handleOpenMenu}
            >
              <Icon src={Icons.VerticalDots} size="200" />
            </IconButton>
          </Box>
        </Box>
      </PageNavHeader>
      {menuAnchor && (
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
              <SpaceMenu room={space} requestClose={() => setMenuAnchor(undefined)} />
            </FocusTrap>
          }
        />
      )}
    </>
  );
}

type SpaceTombstoneProps = { roomId: string; replacementRoomId: string };
export function SpaceTombstone({ roomId, replacementRoomId }: SpaceTombstoneProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const { navigateSpace } = useRoomNavigate();

  const [joinState, handleJoin] = useAsyncCallback(
    useCallback(() => {
      const currentRoom = mx.getRoom(roomId);
      const via = currentRoom ? getViaServers(currentRoom) : [];
      return mx.joinRoom(replacementRoomId, {
        viaServers: via,
      });
    }, [mx, roomId, replacementRoomId])
  );
  const replacementRoom = mx.getRoom(replacementRoomId);

  const handleOpen = () => {
    if (replacementRoom) navigateSpace(replacementRoom.roomId);
    if (joinState.status === AsyncStatus.Success) navigateSpace(joinState.data.roomId);
  };

  return (
    <Box
      style={{
        padding: config.space.S200,
        borderRadius: config.radii.R400,
        borderWidth: config.borderWidth.B300,
      }}
      className={ContainerColor({ variant: 'Surface' })}
      direction="Column"
      gap="300"
    >
      <Box direction="Column" grow="Yes" gap="100">
        <Text size="L400">{t('nav.space.spaceUpgraded')}</Text>
        <Text size="T200">{t('nav.space.thisSpaceHasBeen')}</Text>
        {joinState.status === AsyncStatus.Error && (
          <Text className={BreakWord} style={{ color: color.Critical.Main }} size="T200">
            {(joinState.error as any)?.message ?? t('nav.space.failedToJoinReplacement')}
          </Text>
        )}
      </Box>
      <Box direction="Column" shrink="No">
        {replacementRoom?.getMyMembership() === Membership.Join ||
        joinState.status === AsyncStatus.Success ? (
          <Button onClick={handleOpen} size="300" variant="Success" fill="Solid" radii="300">
            <Text size="B300">{t('nav.space.openNewSpace')}</Text>
          </Button>
        ) : (
          <Button
            onClick={ignoreRejection(handleJoin)}
            size="300"
            variant="Primary"
            fill="Solid"
            radii="300"
            before={
              joinState.status === AsyncStatus.Loading && (
                <Spinner size="100" variant="Primary" fill="Solid" />
              )
            }
            disabled={joinState.status === AsyncStatus.Loading}
          >
            <Text size="B300">{t('nav.space.joinNewSpace')}</Text>
          </Button>
        )}
      </Box>
    </Box>
  );
}

const DIRECTS_CATEGORY = 'diddy.directs';

/**
 * Your direct messages at the bottom of a space's room list (setting "Direct Messages in Spaces"),
 * newest activity first. They open inside the space (SpaceRouteRoomProvider lets DMs through).
 */
function SpaceDirects({
  spaceId,
  spaceIdOrAlias,
  hiddenRoomIds,
}: {
  spaceId: string;
  spaceIdOrAlias: string;
  /** rooms the space list already shows */
  hiddenRoomIds: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const directs = useDirectRooms();
  const unreadIds = useUnreadRoomIds(roomToUnreadAtom);
  const activityTick = useRoomActivityTick(mx);
  const selectedRoomId = useSelectedRoom();
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());
  const categoryId = makeNavCategoryId(spaceId, DIRECTS_CATEGORY);
  const closed = closedCategories.has(categoryId);
  const handleCategoryClick = useCategoryHandler(setClosedCategories, (id) =>
    closedCategories.has(id)
  );

  const roomIds = useMemo(() => {
    const sorted = directs
      .filter((rId) => !hiddenRoomIds.has(rId))
      .sort(factoryRoomIdByActivity(mx));
    // closed: like every category, unread and open chats stay visible
    return closed ? sorted.filter((rId) => unreadIds.has(rId) || rId === selectedRoomId) : sorted;
    // activityTick: says when to read the activity order from the rooms again
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mx, directs, hiddenRoomIds, closed, unreadIds, selectedRoomId, activityTick]);

  if (directs.length === 0) return null;
  return (
    <NavCategory data-space-directs>
      <div style={{ paddingTop: config.space.S400 }}>
        <NavCategoryHeader>
          <RoomNavCategoryButton
            data-category-id={categoryId}
            onClick={handleCategoryClick}
            closed={closed}
          >
            {t('nav.space.directMessages')}
          </RoomNavCategoryButton>
        </NavCategoryHeader>
      </div>
      {roomIds.map((roomId) => {
        const room = mx.getRoom(roomId);
        if (!room) return null;
        return (
          <RoomNavItem
            key={roomId}
            room={room}
            selected={selectedRoomId === roomId}
            showAvatar
            direct
            linkPath={getSpaceRoomPath(spaceIdOrAlias, getCanonicalAliasOrRoomId(mx, roomId))}
            notificationMode={getRoomNotificationMode(notificationPreferences, roomId)}
          />
        );
      })}
    </NavCategory>
  );
}

function JsSpace() {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const space = useSpace();
  useNavToActivePathMapper(space.roomId);
  const spaceIdOrAlias = getCanonicalAliasOrRoomId(mx, space.roomId);
  const scrollRef = useRef<HTMLDivElement>(null);
  const mDirects = useAtomValue(mDirectAtom);
  // only which rooms are unread: the hierarchy walk below depends on it
  const unreadIds = useUnreadRoomIds(roomToUnreadAtom);
  const activityTick = useRoomActivityTick(mx);
  const allRooms = useAtomValue(allRoomsAtom);
  const allJoinedRooms = useMemo(() => new Set(allRooms), [allRooms]);
  const notificationPreferences = useRoomsNotificationPreferencesContext();

  const tombstoneEvent = useStateEvent(space, StateEvent.RoomTombstone);
  const selectedRoomId = useSelectedRoom();
  const lobbySelected = useSpaceLobbySelected(spaceIdOrAlias);
  const searchSelected = useSpaceSearchSelected(spaceIdOrAlias);
  const callEmbed = useCallEmbed();

  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());
  const [directsInSpaces] = useSetting(settingsAtom, 'showDirectsInSpaces');

  const getRoom = useCallback(
    (rId: string): Room | undefined => {
      if (allJoinedRooms.has(rId)) {
        return mx.getRoom(rId) ?? undefined;
      }
      return undefined;
    },
    [mx, allJoinedRooms]
  );

  const hierarchy = useSpaceJoinedHierarchy(
    space.roomId,
    getRoom,
    useCallback(
      (parentId, roomId) => {
        if (!closedCategories.has(makeNavCategoryId(space.roomId, parentId))) {
          return false;
        }
        const showRoomAnyway =
          unreadIds.has(roomId) || roomId === selectedRoomId || callEmbed?.roomId === roomId;
        return !showRoomAnyway;
      },
      [space.roomId, closedCategories, unreadIds, selectedRoomId, callEmbed]
    ),
    useCallback(
      (sId) => closedCategories.has(makeNavCategoryId(space.roomId, sId)),
      // closed categories sort by activity: walk again when it changes (open ones sort by order)
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [closedCategories, space.roomId, closedCategories.size > 0 ? activityTick : 0]
    )
  );

  const virtualizer = useVirtualizer({
    count: hierarchy.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 0,
    overscan: 10,
  });

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );

  const getToLink = (roomId: string) =>
    getSpaceRoomPath(spaceIdOrAlias, getCanonicalAliasOrRoomId(mx, roomId));

  const hierarchyRoomIds = useMemo(
    () => new Set(hierarchy.map((item) => item.roomId)),
    [hierarchy]
  );

  return (
    <PageNav>
      <SpaceHeader />
      <PageNavContent scrollRef={scrollRef}>
        <Box direction="Column" gap="300">
          {tombstoneEvent && (
            <SpaceTombstone
              roomId={space.roomId}
              replacementRoomId={tombstoneEvent.getContent().replacement_room}
            />
          )}
          {/* the space's own pages as two compact buttons, set apart from the room list */}
          <Box gap="100" className={css.QuickRow}>
            <NavItem
              className={css.QuickItem}
              variant="Background"
              radii="400"
              aria-selected={lobbySelected}
            >
              <NavLink to={getSpaceLobbyPath(getCanonicalAliasOrRoomId(mx, space.roomId))}>
                <NavItemContent>
                  <Box as="span" grow="Yes" alignItems="Center" justifyContent="Center" gap="200">
                    <Icon src={Icons.Flag} size="100" filled={lobbySelected} />
                    <Text as="span" size="T300" truncate>
                      {t('nav.space.lobby')}
                    </Text>
                  </Box>
                </NavItemContent>
              </NavLink>
            </NavItem>
            <NavItem
              className={css.QuickItem}
              variant="Background"
              radii="400"
              aria-selected={searchSelected}
            >
              <NavLink to={getSpaceSearchPath(getCanonicalAliasOrRoomId(mx, space.roomId))}>
                <NavItemContent>
                  <Box as="span" grow="Yes" alignItems="Center" justifyContent="Center" gap="200">
                    <Icon src={Icons.Search} size="100" filled={searchSelected} />
                    <Text as="span" size="T300" truncate>
                      {t('nav.space.search')}
                    </Text>
                  </Box>
                </NavItemContent>
              </NavLink>
            </NavItem>
          </Box>
          <NavCategory
            style={{
              height: virtualizer.getTotalSize(),
              position: 'relative',
            }}
          >
            {virtualizer.getVirtualItems().map((vItem) => {
              const { roomId } = hierarchy[vItem.index] ?? {};
              const room = mx.getRoom(roomId);
              if (!room) return null;

              if (room.isSpaceRoom()) {
                const categoryId = makeNavCategoryId(space.roomId, roomId);

                return (
                  <VirtualTile
                    virtualItem={vItem}
                    key={vItem.index}
                    ref={virtualizer.measureElement}
                  >
                    <div style={{ paddingTop: vItem.index === 0 ? undefined : config.space.S400 }}>
                      <NavCategoryHeader>
                        <RoomNavCategoryButton
                          data-category-id={categoryId}
                          onClick={handleCategoryClick}
                          closed={closedCategories.has(categoryId)}
                        >
                          {roomId === space.roomId ? t('nav.space.rooms') : room?.name}
                        </RoomNavCategoryButton>
                      </NavCategoryHeader>
                    </div>
                  </VirtualTile>
                );
              }

              return (
                <VirtualTile
                  virtualItem={vItem}
                  key={`${vItem.index}:${roomId}`}
                  ref={virtualizer.measureElement}
                >
                  <RoomNavItem
                    room={room}
                    selected={selectedRoomId === roomId}
                    showAvatar={mDirects.has(roomId)}
                    direct={mDirects.has(roomId)}
                    linkPath={getToLink(roomId)}
                    notificationMode={getRoomNotificationMode(notificationPreferences, room.roomId)}
                  />
                </VirtualTile>
              );
            })}
          </NavCategory>
          {directsInSpaces && (
            <SpaceDirects
              spaceId={space.roomId}
              spaceIdOrAlias={spaceIdOrAlias}
              hiddenRoomIds={hierarchyRoomIds}
            />
          )}
        </Box>
      </PageNavContent>
    </PageNav>
  );
}

const NativeSpaceMenu = forwardRef<HTMLDivElement, SpaceMenuProps>(({ room, requestClose }, ref) => {
  const { t } = useTranslation();
  const store = useNativeRoomListStore();
  const nativeState = useNativeRoomListState();
  const openSpaceSettings = useOpenSpaceSettings();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const [invitePrompt, setInvitePrompt] = useState(false);

  const allChild = useMemo(() => {
    if (!nativeState) return [];
    const result: string[] = [];
    Object.values(nativeState.roomsById).forEach((candidate) => {
      if (candidate.isSpace) return;
      if (getAllAncestors(nativeState.roomToParents, candidate.roomId).has(room.roomId)) {
        result.push(candidate.roomId);
      }
    });
    return result;
  }, [nativeState, room.roomId]);

  const unread = useRoomsUnread(allChild, roomToUnreadAtom);

  const handleMarkAsRead = () => {
    allChild.forEach((childRoomId) => {
      store?.markAsRead(childRoomId, hideActivity).catch(() => undefined);
    });
    requestClose();
  };

  const handleCopyLink = () => {
    const roomIdOrAlias = nativeState
      ? canonicalAliasOrRoomId(nativeState.roomsById, room.roomId)
      : room.roomId;
    copyToClipboard(getMatrixToRoom(roomIdOrAlias));
    requestClose();
  };

  const handleSpaceSettings = () => {
    openSpaceSettings(room.roomId);
    requestClose();
  };

  return (
    <Menu ref={ref} style={{ maxWidth: toRem(200), width: '100vw' }}>
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        {invitePrompt && room && (
          <InviteUserPrompt
            room={room}
            requestClose={() => {
              setInvitePrompt(false);
              requestClose();
            }}
          />
        )}
        <MenuItem
          onClick={handleMarkAsRead}
          size="300"
          after={<Icon size="100" src={Icons.CheckTwice} />}
          radii="300"
          disabled={!unread}
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            {t('nav.space.markAsRead')}
          </Text>
        </MenuItem>
      </Box>
      <Line variant="Surface" size="300" />
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        <MenuItem
          onClick={() => setInvitePrompt(true)}
          variant="Primary"
          fill="None"
          size="300"
          after={<Icon size="100" src={Icons.UserPlus} />}
          radii="300"
          aria-pressed={invitePrompt}
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            {t('nav.space.invite')}
          </Text>
        </MenuItem>
        <MenuItem
          onClick={handleCopyLink}
          size="300"
          after={<Icon size="100" src={Icons.Link} />}
          radii="300"
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            {t('nav.space.copyLink')}
          </Text>
        </MenuItem>
        <MenuItem
          onClick={handleSpaceSettings}
          size="300"
          after={<Icon size="100" src={Icons.Setting} />}
          radii="300"
        >
          <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
            {t('nav.space.spaceSettings')}
          </Text>
        </MenuItem>
      </Box>
      <Line variant="Surface" size="300" />
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        <UseStateProvider initial={false}>
          {(promptLeave, setPromptLeave) => (
            <>
              <MenuItem
                onClick={() => setPromptLeave(true)}
                variant="Critical"
                fill="None"
                size="300"
                after={<Icon size="100" src={Icons.ArrowGoLeft} />}
                radii="300"
                aria-pressed={promptLeave}
              >
                <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                  {t('nav.space.leaveSpace')}
                </Text>
              </MenuItem>
              {promptLeave && (
                <LeaveSpacePrompt
                  roomId={room.roomId}
                  onDone={requestClose}
                  onCancel={() => setPromptLeave(false)}
                />
              )}
            </>
          )}
        </UseStateProvider>
      </Box>
    </Menu>
  );
});

function NativeSpaceHeader() {
  const { t } = useTranslation();
  const space = useSpace();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const cords = evt.currentTarget.getBoundingClientRect();
    setMenuAnchor((currentState) => (currentState ? undefined : cords));
  };

  return (
    <>
      <PageNavHeader>
        <Box alignItems="Center" grow="Yes" gap="300">
          <Box grow="Yes" alignItems="Center" gap="100">
            <Text size="H4" className={pageCss.PageNavHeaderTitle} truncate>
              {space.name}
            </Text>
            <Icon src={Icons.ChevronBottom} size="50" style={{ opacity: config.opacity.P300 }} />
          </Box>
          <Box shrink="No">
            <IconButton
              className={pageCss.PageNavHeaderButton}
              aria-pressed={!!menuAnchor}
              aria-label={t('nav.space.moreOptions')}
              variant="Background"
              radii="300"
              onClick={handleOpenMenu}
            >
              <Icon src={Icons.VerticalDots} size="200" />
            </IconButton>
          </Box>
        </Box>
      </PageNavHeader>
      {menuAnchor && (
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
              <NativeSpaceMenu room={space} requestClose={() => setMenuAnchor(undefined)} />
            </FocusTrap>
          }
        />
      )}
    </>
  );
}

function NativeSpaceDirects({
  spaceId,
  spaceIdOrAlias,
  hiddenRoomIds,
}: {
  spaceId: string;
  spaceIdOrAlias: string;
  hiddenRoomIds: ReadonlySet<string>;
}) {
  const { t } = useTranslation();
  const nativeState = useNativeRoomListState();
  const getRoomAdapter = useNativeRoomAdapter();
  const unreadIds = useUnreadRoomIds(roomToUnreadAtom);
  const selectedRoomId = useSelectedRoom();
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());
  const categoryId = makeNavCategoryId(spaceId, DIRECTS_CATEGORY);
  const closed = closedCategories.has(categoryId);
  const handleCategoryClick = useCategoryHandler(setClosedCategories, (id) =>
    closedCategories.has(id)
  );

  const directs = useMemo(() => (nativeState ? [...nativeState.directIds] : []), [nativeState]);
  const roomIds = useMemo(() => {
    const filtered = directs.filter((rId) => !hiddenRoomIds.has(rId));
    return closed ? filtered.filter((rId) => unreadIds.has(rId) || rId === selectedRoomId) : filtered;
  }, [directs, hiddenRoomIds, closed, unreadIds, selectedRoomId]);

  if (directs.length === 0) return null;
  return (
    <NavCategory data-space-directs>
      <div style={{ paddingTop: config.space.S400 }}>
        <NavCategoryHeader>
          <RoomNavCategoryButton
            data-category-id={categoryId}
            onClick={handleCategoryClick}
            closed={closed}
          >
            {t('nav.space.directMessages')}
          </RoomNavCategoryButton>
        </NavCategoryHeader>
      </div>
      {roomIds.map((roomId) => {
        const room = getRoomAdapter(roomId);
        if (!room) return null;
        return (
          <RoomNavItem
            key={roomId}
            room={room}
            selected={selectedRoomId === roomId}
            showAvatar
            direct
            linkPath={getSpaceRoomPath(spaceIdOrAlias, roomId)}
            notificationMode={getRoomNotificationMode(notificationPreferences, roomId)}
          />
        );
      })}
    </NavCategory>
  );
}

function NativeSpace() {
  const { t } = useTranslation();
  const nativeState = useNativeRoomListState();
  const getRoomAdapter = useNativeRoomAdapter();
  const space = useSpace();
  useNavToActivePathMapper(space.roomId);
  const spaceIdOrAlias = space.roomId;
  const scrollRef = useRef<HTMLDivElement>(null);
  const mDirects = useAtomValue(mDirectAtom);
  const unreadIds = useUnreadRoomIds(roomToUnreadAtom);
  const notificationPreferences = useRoomsNotificationPreferencesContext();

  const selectedRoomId = useSelectedRoom();
  const lobbySelected = useSpaceLobbySelected(spaceIdOrAlias);
  const searchSelected = useSpaceSearchSelected(spaceIdOrAlias);

  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());
  const [directsInSpaces] = useSetting(settingsAtom, 'showDirectsInSpaces');

  const hierarchy = useMemo(() => {
    if (!nativeState) return [];
    return buildSpaceJoinedHierarchy(
      space.roomId,
      nativeState,
      (parentId, roomId) => {
        if (!closedCategories.has(makeNavCategoryId(space.roomId, parentId))) {
          return false;
        }
        return !(unreadIds.has(roomId) || roomId === selectedRoomId);
      },
      (sId) => closedCategories.has(makeNavCategoryId(space.roomId, sId))
    );
  }, [nativeState, space.roomId, closedCategories, unreadIds, selectedRoomId]);

  const virtualizer = useVirtualizer({
    count: hierarchy.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 38,
    overscan: 10,
  });

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );

  const getToLink = (roomId: string) => getSpaceRoomPath(spaceIdOrAlias, roomId);

  const hierarchyRoomIds = useMemo(
    () => new Set(hierarchy.map((item) => item.roomId)),
    [hierarchy]
  );

  return (
    <PageNav>
      <NativeSpaceHeader />
      <PageNavContent scrollRef={scrollRef}>
        <Box direction="Column" gap="300">
          <Box gap="100" className={css.QuickRow}>
            <NavItem
              className={css.QuickItem}
              variant="Background"
              radii="400"
              aria-selected={lobbySelected}
            >
              <NavLink to={getSpaceLobbyPath(spaceIdOrAlias)}>
                <NavItemContent>
                  <Box as="span" grow="Yes" alignItems="Center" justifyContent="Center" gap="200">
                    <Icon src={Icons.Flag} size="100" filled={lobbySelected} />
                    <Text as="span" size="T300" truncate>
                      {t('nav.space.lobby')}
                    </Text>
                  </Box>
                </NavItemContent>
              </NavLink>
            </NavItem>
            <NavItem
              className={css.QuickItem}
              variant="Background"
              radii="400"
              aria-selected={searchSelected}
            >
              <NavLink to={getSpaceSearchPath(spaceIdOrAlias)}>
                <NavItemContent>
                  <Box as="span" grow="Yes" alignItems="Center" justifyContent="Center" gap="200">
                    <Icon src={Icons.Search} size="100" filled={searchSelected} />
                    <Text as="span" size="T300" truncate>
                      {t('nav.space.search')}
                    </Text>
                  </Box>
                </NavItemContent>
              </NavLink>
            </NavItem>
          </Box>
          <NavCategory
            style={{
              height: virtualizer.getTotalSize(),
              position: 'relative',
            }}
          >
            {virtualizer.getVirtualItems().map((vItem) => {
              const { roomId } = hierarchy[vItem.index] ?? {};
              const room = getRoomAdapter(roomId);
              if (!room) return null;

              if (room.isSpaceRoom()) {
                const categoryId = makeNavCategoryId(space.roomId, roomId);
                return (
                  <VirtualTile
                    virtualItem={vItem}
                    key={vItem.index}
                    ref={virtualizer.measureElement}
                  >
                    <div style={{ paddingTop: vItem.index === 0 ? undefined : config.space.S400 }}>
                      <NavCategoryHeader>
                        <RoomNavCategoryButton
                          data-category-id={categoryId}
                          onClick={handleCategoryClick}
                          closed={closedCategories.has(categoryId)}
                        >
                          {roomId === space.roomId ? t('nav.space.rooms') : room.name}
                        </RoomNavCategoryButton>
                      </NavCategoryHeader>
                    </div>
                  </VirtualTile>
                );
              }

              return (
                <VirtualTile
                  virtualItem={vItem}
                  key={`${vItem.index}:${roomId}`}
                  ref={virtualizer.measureElement}
                >
                  <RoomNavItem
                    room={room}
                    selected={selectedRoomId === roomId}
                    showAvatar={mDirects.has(roomId)}
                    direct={mDirects.has(roomId)}
                    linkPath={getToLink(roomId)}
                    notificationMode={getRoomNotificationMode(notificationPreferences, room.roomId)}
                  />
                </VirtualTile>
              );
            })}
          </NavCategory>
          {directsInSpaces && (
            <NativeSpaceDirects
              spaceId={space.roomId}
              spaceIdOrAlias={spaceIdOrAlias}
              hiddenRoomIds={hierarchyRoomIds}
            />
          )}
        </Box>
      </PageNavContent>
    </PageNav>
  );
}

export function Space() {
  const nativeSession = useNativeSession();
  if (nativeSession) {
    return <NativeSpace />;
  }
  return <JsSpace />;
}
