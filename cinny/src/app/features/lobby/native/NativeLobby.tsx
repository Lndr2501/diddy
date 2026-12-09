import React, { MouseEventHandler, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Avatar,
  Badge,
  Box,
  Chip,
  Icon,
  IconButton,
  Icons,
  Line,
  Menu,
  MenuItem,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  PopOut,
  RectCords,
  Scroll,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  color,
  config,
  toRem,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import classNames from 'classnames';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useAtom } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { JoinRule } from 'matrix-js-sdk';
import { useSpace } from '../../../hooks/useSpace';
import { Page, PageContent, PageContentCenter, PageHeroSection } from '../../../components/page';
import { VirtualTile } from '../../../components/virtualizer';
import { ScrollTopContainer } from '../../../components/scroll-top-container';
import { useElementSizeObserver } from '../../../hooks/useElementSizeObserver';
import { makeLobbyCategoryId } from '../../../state/closedLobbyCategories';
import { useCategoryHandler } from '../../../hooks/useCategoryHandler';
import { useClosedLobbyCategoriesAtom } from '../../../state/hooks/closedLobbyCategories';
import { getSpaceRoomPath } from '../../../pages/pathUtils';
import { SequenceCard } from '../../../components/sequence-card';
import { RoomAvatar, RoomIcon } from '../../../components/room-avatar';
import { RoomTopicViewer } from '../../../components/room-topic-viewer';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { BetaNoticeBadge } from '../../../components/BetaNoticeBadge';
import { CreateRoomType } from '../../../components/create-room/types';
import { millify } from '../../../plugins/millify';
import { nameInitials } from '../../../utils/common';
import { onEnterOrSpace, stopPropagation } from '../../../utils/keyboard';
import { AsyncStatus, ignoreRejection, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import {
  InCinnySpacesContent,
  parseNativeSidebar,
  sidebarItemWithout,
} from '../../../hooks/useSidebarItems';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import {
  useNativeAvatarUrl,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import { formatNativeError } from '../../../../client/nativeErrorText';
import type { NativeSession } from '../../../../client/nativeSession';
import type { BackendHierarchyRoom, BackendRoom } from '../../../../client/rustBackend';
import {
  NativeHierarchyItem,
  NativeHierarchyItemRoom,
  NativeHierarchyItemSpace,
  roomDisplayName,
} from '../../../../client/nativeRoomListStore';
import {
  NativeLobbyRoomMeta,
  applyNativeStateWrites,
  buildNativeSpaceLobbyHierarchy,
  canDropNativeLobbyItem,
  canEditNativeSpaceChildren,
  canInviteToNativeRoom,
  fetchNativeLobbyRoomMeta,
  fetchNativeSpaceHierarchy,
  planNativeRoomReorder,
  planNativeSpaceReorder,
  subspacesFromHierarchy,
} from '../../../../client/nativeSpaceLobby';
import {
  AfterItemDropTarget,
  CanDropCallback,
  ItemDraggableTarget,
  useDnDMonitor,
  useDraggableItem,
} from '../DnD';
import * as roomItemCss from '../RoomItem.css';
import * as spaceItemCss from '../SpaceItem.css';
import * as styleCss from '../style.css';
import { NativeLobbyHeader } from './NativeLobbyHeader';
import { NativeLobbyHero } from './NativeLobbyHero';
import { NativeHierarchyItemMenu } from './NativeHierarchyItemMenu';
import { NativeAddExistingModal } from './NativeAddExistingModal';
import { NativeCreateDialogMode, NativeCreateModal } from './NativeCreateModal';

const toJoinRuleEnum = (rule: string | null | undefined): JoinRule | undefined => {
  switch (rule) {
    case 'public':
      return JoinRule.Public;
    case 'invite':
      return JoinRule.Invite;
    case 'knock':
      return JoinRule.Knock;
    case 'restricted':
    case 'knock_restricted':
      return JoinRule.Restricted;
    default:
      return undefined;
  }
};

function NativeRoomJoinButton({ roomId, via }: { roomId: string; via?: string[] }) {
  const store = useNativeRoomListStore();
  const [joinState, join] = useAsyncCallback<string, unknown, []>(
    useCallback(async () => {
      if (!store) throw new Error('Native room list is not ready');
      return store.joinRoom(roomId, via ?? []);
    }, [store, roomId, via])
  );
  const canJoin = joinState.status === AsyncStatus.Idle || joinState.status === AsyncStatus.Error;
  const errText =
    joinState.status === AsyncStatus.Error ? formatNativeError(joinState.error) : undefined;

  return (
    <Box shrink="No" gap="200" alignItems="Center">
      {errText && (
        <TooltipProvider
          tooltip={
            <Tooltip variant="Critical" style={{ maxWidth: toRem(200) }}>
              <Text style={{ wordBreak: 'break-word' }} size="T300">
                {errText}
              </Text>
            </Tooltip>
          }
        >
          {(triggerRef) => (
            <Icon
              ref={triggerRef}
              style={{ color: color.Critical.Main, cursor: 'pointer' }}
              src={Icons.Warning}
              size="400"
              filled
              tabIndex={0}
              aria-label={errText}
            />
          )}
        </TooltipProvider>
      )}
      <Chip
        variant="Secondary"
        fill="Soft"
        size="400"
        radii="Pill"
        before={
          canJoin ? <Icon src={Icons.Plus} size="50" /> : <Spinner variant="Secondary" size="100" />
        }
        onClick={ignoreRejection(join)}
        disabled={!canJoin}
      >
        <Text size="B300">Join</Text>
      </Chip>
    </Box>
  );
}

function NativeRoomProfileLoading() {
  return (
    <Box grow="Yes" gap="300">
      <Avatar className={styleCss.AvatarPlaceholder} />
      <Box grow="Yes" direction="Column" gap="100">
        <Box gap="200" alignItems="Center">
          <Box className={styleCss.LinePlaceholder} shrink="No" style={{ maxWidth: toRem(80) }} />
        </Box>
        <Box gap="200" alignItems="Center">
          <Box className={styleCss.LinePlaceholder} shrink="No" style={{ maxWidth: toRem(40) }} />
          <Box className={styleCss.LinePlaceholder} shrink="No" style={{ maxWidth: toRem(120) }} />
        </Box>
      </Box>
    </Box>
  );
}

function NativeRoomProfile({
  roomId,
  roomType,
  name,
  topic,
  avatarMxc,
  suggested,
  memberCount,
  joinRule,
  options,
}: {
  roomId: string;
  roomType?: string;
  name: string;
  topic?: string;
  avatarMxc?: string | null;
  suggested?: boolean;
  memberCount?: number;
  joinRule?: JoinRule;
  options?: ReactNode;
}) {
  const avatarUrl = useNativeAvatarUrl(avatarMxc, 96);
  const topicRef = useRef<HTMLDivElement>(null);

  return (
    <Box grow="Yes" gap="300">
      <Avatar>
        <RoomAvatar
          roomId={roomId}
          src={avatarUrl}
          alt={name}
          renderFallback={() => <RoomIcon size="300" joinRule={joinRule} roomType={roomType} />}
        />
      </Avatar>
      <Box grow="Yes" direction="Column">
        <Box gap="200" alignItems="Center">
          <Text size="H5" truncate>
            {name}
          </Text>
          {suggested && (
            <Box shrink="No" alignItems="Center">
              <Badge variant="Success" fill="Soft" radii="Pill" outlined>
                <Text size="L400">Suggested</Text>
              </Badge>
            </Box>
          )}
        </Box>
        <Box gap="200" alignItems="Center">
          {memberCount !== undefined && memberCount > 0 && (
            <Box shrink="No" gap="200">
              <Text size="T200" priority="300">{`${millify(memberCount)} Members`}</Text>
            </Box>
          )}
          {memberCount !== undefined && memberCount > 0 && topic && (
            <Line
              variant="SurfaceVariant"
              style={{ height: toRem(12) }}
              direction="Vertical"
              size="400"
            />
          )}
          {topic && (
            <UseStateProvider initial={false}>
              {(view, setView) => (
                <>
                  <Text
                    className={roomItemCss.RoomProfileTopic}
                    size="T200"
                    priority="300"
                    truncate
                    onClick={() => setView(true)}
                    onKeyDown={onEnterOrSpace(() => setView(true))}
                    tabIndex={0}
                  >
                    {topic}
                  </Text>
                  <Overlay open={view} backdrop={<OverlayBackdrop />}>
                    <OverlayCenter>
                      <FocusTrap
                        focusTrapOptions={{
                          initialFocus: false,
                          fallbackFocus: () => topicRef.current ?? document.body,
                          clickOutsideDeactivates: true,
                          onDeactivate: () => setView(false),
                          escapeDeactivates: stopPropagation,
                        }}
                      >
                        <RoomTopicViewer
                          ref={topicRef}
                          name={name}
                          topic={topic}
                          requestClose={() => setView(false)}
                        />
                      </FocusTrap>
                    </OverlayCenter>
                  </Overlay>
                </>
              )}
            </UseStateProvider>
          )}
        </Box>
      </Box>
      {options}
    </Box>
  );
}

function NativeRoomProfileFallback({
  roomId,
  inaccessibleRoom,
  suggested,
  via,
}: {
  roomId: string;
  inaccessibleRoom: boolean;
  suggested?: boolean;
  via?: string[];
}) {
  return (
    <Box grow="Yes" gap="300">
      <Avatar>
        <RoomAvatar
          roomId={roomId}
          src={undefined}
          alt={roomId}
          renderFallback={() => (
            <RoomIcon
              size="300"
              joinRule={inaccessibleRoom ? JoinRule.Invite : JoinRule.Restricted}
              filled
            />
          )}
        />
      </Avatar>
      <Box grow="Yes" direction="Column" className={roomItemCss.ErrorNameContainer}>
        <Box gap="200" alignItems="Center">
          <Text size="H5" truncate>
            Unknown
          </Text>
          {suggested && (
            <Box shrink="No" alignItems="Center">
              <Badge variant="Success" fill="Soft" radii="Pill" outlined>
                <Text size="L400">Suggested</Text>
              </Badge>
            </Box>
          )}
        </Box>
        <Box gap="200" alignItems="Center">
          {inaccessibleRoom ? (
            <Badge variant="Secondary" fill="Soft" radii="300" size="500">
              <Text size="L400">Inaccessible</Text>
            </Badge>
          ) : (
            <Text size="T200" truncate>
              {roomId}
            </Text>
          )}
        </Box>
      </Box>
      {!inaccessibleRoom && <NativeRoomJoinButton roomId={roomId} via={via} />}
    </Box>
  );
}

function NativeRoomItemCard({
  item,
  joinedRoom,
  summary,
  joinRule,
  loading,
  hierarchySupported,
  onOpen,
  options,
  after,
  onDragging,
  canReorder,
  dragging,
}: {
  item: NativeHierarchyItemRoom;
  joinedRoom?: BackendRoom;
  summary?: BackendHierarchyRoom;
  joinRule?: JoinRule;
  loading: boolean;
  hierarchySupported: boolean;
  onOpen: MouseEventHandler<HTMLButtonElement>;
  options?: ReactNode;
  after?: ReactNode;
  onDragging: (item?: NativeHierarchyItem) => void;
  canReorder: boolean;
  dragging: boolean;
}) {
  const { roomId, content } = item;
  const targetRef = useRef<HTMLDivElement>(null);
  const targetHandleRef = useRef<HTMLDivElement>(null);
  useDraggableItem(item, targetRef, onDragging, targetHandleRef);

  return (
    <SequenceCard
      className={roomItemCss.RoomItemCard}
      variant="SurfaceVariant"
      gap="300"
      alignItems="Center"
      data-dragging={dragging}
    >
      <Box ref={canReorder ? targetRef : null} grow="Yes">
        {canReorder && <ItemDraggableTarget ref={targetHandleRef} />}
        {joinedRoom ? (
          <NativeRoomProfile
            roomId={roomId}
            name={roomDisplayName(joinedRoom)}
            topic={joinedRoom.topic ?? undefined}
            avatarMxc={joinedRoom.avatarUrl}
            memberCount={joinedRoom.joinedMembers}
            suggested={content.suggested}
            joinRule={
              joinRule ?? (joinedRoom.canonicalAlias ? JoinRule.Public : JoinRule.Invite)
            }
            options={
              <Box shrink="No" gap="100" alignItems="Center">
                <Chip
                  data-room-id={roomId}
                  onClick={onOpen}
                  variant="Secondary"
                  fill="None"
                  size="400"
                  radii="Pill"
                  aria-label="Open Room"
                >
                  <Icon size="50" src={Icons.ArrowRight} />
                </Chip>
              </Box>
            }
          />
        ) : (
          <>
            {!summary && loading && <NativeRoomProfileLoading />}
            {!summary && !loading && (
              <NativeRoomProfileFallback
                roomId={roomId}
                inaccessibleRoom={hierarchySupported}
                suggested={content.suggested}
                via={content.via}
              />
            )}
            {summary && (
              <NativeRoomProfile
                roomId={roomId}
                roomType={summary.roomType ?? undefined}
                name={summary.name || summary.canonicalAlias || roomId}
                topic={summary.topic ?? undefined}
                avatarMxc={summary.avatarUrl}
                memberCount={summary.numJoinedMembers}
                suggested={content.suggested}
                joinRule={toJoinRuleEnum(summary.joinRule)}
                options={<NativeRoomJoinButton roomId={roomId} via={content.via} />}
              />
            )}
          </>
        )}
      </Box>
      {options}
      {after}
    </SequenceCard>
  );
}

function NativeUnjoinedSpaceChip({
  roomId,
  via,
  name,
  avatarMxc,
  suggested,
}: {
  roomId: string;
  via?: string[];
  name?: string;
  avatarMxc?: string | null;
  suggested?: boolean;
}) {
  const store = useNativeRoomListStore();
  const avatarUrl = useNativeAvatarUrl(avatarMxc, 96);
  const [joinState, join] = useAsyncCallback<string, unknown, []>(
    useCallback(async () => {
      if (!store) throw new Error('Native room list is not ready');
      return store.joinRoom(roomId, via ?? []);
    }, [store, roomId, via])
  );
  const canJoin = joinState.status === AsyncStatus.Idle || joinState.status === AsyncStatus.Error;

  return (
    <Chip
      className={spaceItemCss.HeaderChip}
      variant="Surface"
      size="500"
      onClick={ignoreRejection(join)}
      disabled={!canJoin}
      before={
        <Avatar size="200" radii="300">
          <RoomAvatar
            roomId={roomId}
            src={avatarUrl}
            alt={name}
            renderFallback={() => (
              <Text as="span" size="H6">
                {nameInitials(name)}
              </Text>
            )}
          />
        </Avatar>
      }
      after={
        canJoin ? <Icon src={Icons.Plus} size="50" /> : <Spinner variant="Secondary" size="200" />
      }
    >
      <Box alignItems="Center" gap="200">
        <Text size="H4" truncate>
          {name || 'Unknown'}
        </Text>
        {suggested && (
          <Badge variant="Success" fill="Soft" radii="Pill" outlined>
            <Text size="L400">Suggested</Text>
          </Badge>
        )}
        {joinState.status === AsyncStatus.Error && (
          <Badge variant="Critical" fill="Soft" radii="Pill" outlined>
            <Text size="L400" truncate>
              {formatNativeError(joinState.error)}
            </Text>
          </Badge>
        )}
      </Box>
    </Chip>
  );
}

function NativeJoinedSpaceChip({
  room,
  suggested,
  closed,
  categoryId,
  handleClose,
}: {
  room: BackendRoom;
  suggested?: boolean;
  closed: boolean;
  categoryId: string;
  handleClose?: MouseEventHandler<HTMLButtonElement>;
}) {
  const name = roomDisplayName(room);
  const avatarUrl = useNativeAvatarUrl(room.avatarUrl, 96);
  return (
    <Chip
      data-category-id={categoryId}
      onClick={handleClose}
      className={spaceItemCss.HeaderChip}
      variant="Surface"
      size="500"
      before={
        <Avatar size="200" radii="300">
          <RoomAvatar
            roomId={room.roomId}
            src={avatarUrl}
            alt={name}
            renderFallback={() => (
              <Text as="span" size="H6">
                {nameInitials(name)}
              </Text>
            )}
          />
        </Avatar>
      }
      after={<Icon src={closed ? Icons.ChevronRight : Icons.ChevronBottom} size="50" />}
    >
      <Box alignItems="Center" gap="200">
        <Text size="H4" truncate>
          {name}
        </Text>
        {suggested && (
          <Badge variant="Success" fill="Soft" radii="Pill" outlined>
            <Text size="L400">Suggested</Text>
          </Badge>
        )}
      </Box>
    </Chip>
  );
}

function NativeAddRoomButton({
  session,
  spaceId,
  onOpenCreate,
}: {
  session: NativeSession;
  spaceId: string;
  onOpenCreate: (mode: NativeCreateDialogMode) => void;
}) {
  const [cords, setCords] = useState<RectCords>();
  const [addExisting, setAddExisting] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  return (
    <PopOut
      anchor={cords}
      position="Bottom"
      align="End"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            fallbackFocus: () => menuRef.current ?? document.body,
            onDeactivate: () => setCords(undefined),
            clickOutsideDeactivates: true,
            isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu ref={menuRef} style={{ padding: config.space.S100 }} tabIndex={-1}>
            <MenuItem
              size="300"
              radii="300"
              variant="Primary"
              fill="None"
              onClick={() => {
                setCords(undefined);
                onOpenCreate({ kind: 'room', parentId: spaceId, type: CreateRoomType.TextRoom });
              }}
            >
              <Text size="T300">Chat Room</Text>
            </MenuItem>
            <MenuItem
              size="300"
              radii="300"
              variant="Primary"
              fill="None"
              onClick={() => {
                setCords(undefined);
                onOpenCreate({ kind: 'room', parentId: spaceId, type: CreateRoomType.VoiceRoom });
              }}
              after={<BetaNoticeBadge />}
            >
              <Text size="T300">Voice Room</Text>
            </MenuItem>
            <MenuItem
              size="300"
              radii="300"
              fill="None"
              onClick={() => {
                setCords(undefined);
                setAddExisting(true);
              }}
            >
              <Text size="T300">Existing Room</Text>
            </MenuItem>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        variant="Primary"
        radii="Pill"
        before={<Icon src={Icons.Plus} size="50" />}
        onClick={(evt: React.MouseEvent<HTMLButtonElement>) =>
          setCords(evt.currentTarget.getBoundingClientRect())
        }
        aria-pressed={!!cords}
      >
        <Text size="B300">Add Room</Text>
      </Chip>
      {addExisting && (
        <NativeAddExistingModal
          session={session}
          parentId={spaceId}
          requestClose={() => setAddExisting(false)}
        />
      )}
    </PopOut>
  );
}

function NativeAddSpaceButton({
  session,
  spaceId,
  onOpenCreate,
}: {
  session: NativeSession;
  spaceId: string;
  onOpenCreate: (mode: NativeCreateDialogMode) => void;
}) {
  const [cords, setCords] = useState<RectCords>();
  const [addExisting, setAddExisting] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  return (
    <PopOut
      anchor={cords}
      position="Bottom"
      align="End"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            fallbackFocus: () => menuRef.current ?? document.body,
            onDeactivate: () => setCords(undefined),
            clickOutsideDeactivates: true,
            isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu ref={menuRef} style={{ padding: config.space.S100 }} tabIndex={-1}>
            <MenuItem
              size="300"
              radii="300"
              variant="Primary"
              fill="None"
              onClick={() => {
                setCords(undefined);
                onOpenCreate({ kind: 'space', parentId: spaceId });
              }}
            >
              <Text size="T300">New Space</Text>
            </MenuItem>
            <MenuItem
              size="300"
              radii="300"
              fill="None"
              onClick={() => {
                setCords(undefined);
                setAddExisting(true);
              }}
            >
              <Text size="T300">Existing Space</Text>
            </MenuItem>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        variant="SurfaceVariant"
        radii="Pill"
        before={<Icon src={Icons.Plus} size="50" />}
        onClick={(evt: React.MouseEvent<HTMLButtonElement>) =>
          setCords(evt.currentTarget.getBoundingClientRect())
        }
        aria-pressed={!!cords}
      >
        <Text size="B300">Add Space</Text>
      </Chip>
      {addExisting && (
        <NativeAddExistingModal
          session={session}
          space
          parentId={spaceId}
          requestClose={() => setAddExisting(false)}
        />
      )}
    </PopOut>
  );
}

type NativeSpaceSectionProps = {
  session: NativeSession;
  userId: string;
  spaceItem: NativeHierarchyItemSpace;
  roomItems?: NativeHierarchyItemRoom[];
  roomsById: Readonly<Record<string, BackendRoom>>;
  metaByRoom: ReadonlyMap<string, NativeLobbyRoomMeta>;
  discoveredSummary?: BackendHierarchyRoom;
  categoryId: string;
  closed: boolean;
  handleClose: MouseEventHandler<HTMLButtonElement>;
  draggingItem?: NativeHierarchyItem;
  onDragging: (item?: NativeHierarchyItem) => void;
  canDrop: CanDropCallback;
  disabledReorder: boolean;
  nextSpaceId?: string;
  pinned: boolean;
  togglePinToSidebar: (roomId: string) => void;
  onSpacesFound: (spaces: BackendHierarchyRoom[]) => void;
  onOpenRoom: MouseEventHandler<HTMLButtonElement>;
  onOpenCreate: (mode: NativeCreateDialogMode) => void;
};

function NativeSpaceSection({
  session,
  userId,
  spaceItem,
  roomItems,
  roomsById,
  metaByRoom,
  discoveredSummary,
  categoryId,
  closed,
  handleClose,
  draggingItem,
  onDragging,
  canDrop,
  disabledReorder,
  nextSpaceId,
  pinned,
  togglePinToSidebar,
  onSpacesFound,
  onOpenRoom,
  onOpenCreate,
}: NativeSpaceSectionProps) {
  const [hierarchyState, setHierarchyState] = useState<{
    loading: boolean;
    supported: boolean;
    rooms: Map<string, BackendHierarchyRoom>;
  }>({ loading: true, supported: true, rooms: new Map() });

  const joinedSpace = roomsById[spaceItem.roomId];
  const spaceRef = useRef<HTMLDivElement>(null);
  useDraggableItem(spaceItem, spaceRef, onDragging);

  useEffect(() => {
    let active = true;
    setHierarchyState((prev) => ({ ...prev, loading: true }));
    fetchNativeSpaceHierarchy(session, spaceItem.roomId).then((res) => {
      if (!active) return;
      setHierarchyState({
        loading: false,
        supported: res.supported,
        rooms: res.rooms,
      });
      const foundSpaces = subspacesFromHierarchy(res.rooms);
      if (foundSpaces.length > 0) {
        onSpacesFound(foundSpaces);
      }
    });
    return () => {
      active = false;
    };
  }, [session, spaceItem.roomId, onSpacesFound]);

  const subspaces = useMemo(() => {
    const map = new Map<string, BackendHierarchyRoom>();
    subspacesFromHierarchy(hierarchyState.rooms).forEach((s) => map.set(s.roomId, s));
    return map;
  }, [hierarchyState.rooms]);

  const spaceMeta = metaByRoom.get(spaceItem.roomId);
  const parentMeta = spaceItem.parentId ? metaByRoom.get(spaceItem.parentId) : undefined;
  const canEditThisSpace = canEditNativeSpaceChildren(spaceMeta, userId);
  const canEditParent = canEditNativeSpaceChildren(parentMeta, userId);
  const canReorderSpace = Boolean(spaceItem.parentId && canEditParent && !disabledReorder);

  const draggingSpace =
    draggingItem?.roomId === spaceItem.roomId && draggingItem.parentId === spaceItem.parentId;

  let childItems = roomItems?.filter((i) => !subspaces.has(i.roomId));
  if (!canEditThisSpace && hierarchyState.supported && !hierarchyState.loading) {
    childItems = childItems?.filter(
      (i) => Boolean(roomsById[i.roomId]) || hierarchyState.rooms.has(i.roomId)
    );
  }

  const spaceSummary = hierarchyState.rooms.get(spaceItem.roomId) ?? discoveredSummary;

  let spaceHeaderChip: ReactNode;
  if (joinedSpace && spaceItem.parentId) {
    spaceHeaderChip = (
      <NativeJoinedSpaceChip
        room={joinedSpace}
        suggested={spaceItem.content.suggested}
        closed={closed}
        categoryId={categoryId}
        handleClose={handleClose}
      />
    );
  } else if (joinedSpace) {
    spaceHeaderChip = (
      <Chip
        data-category-id={categoryId}
        onClick={handleClose}
        className={spaceItemCss.HeaderChip}
        variant="Surface"
        size="500"
        after={<Icon src={closed ? Icons.ChevronRight : Icons.ChevronBottom} size="50" />}
      >
        <Box alignItems="Center" gap="200">
          <Text size="H4" truncate>
            Rooms
          </Text>
        </Box>
      </Chip>
    );
  } else if (!spaceSummary && hierarchyState.loading) {
    spaceHeaderChip = (
      <Box gap="200" alignItems="Center">
        <Box
          grow="Yes"
          gap="200"
          alignItems="Center"
          className={spaceItemCss.HeaderChipPlaceholder}
        >
          <Avatar className={styleCss.AvatarPlaceholder} size="200" radii="300" />
          <Box
            className={styleCss.LinePlaceholder}
            shrink="No"
            style={{ width: '100vw', maxWidth: toRem(120) }}
          />
        </Box>
      </Box>
    );
  } else if (spaceSummary) {
    spaceHeaderChip = (
      <NativeUnjoinedSpaceChip
        roomId={spaceItem.roomId}
        via={spaceItem.content.via}
        name={spaceSummary.name || spaceSummary.canonicalAlias || spaceItem.roomId}
        avatarMxc={spaceSummary.avatarUrl}
        suggested={spaceItem.content.suggested}
      />
    );
  } else {
    spaceHeaderChip = (
      <NativeUnjoinedSpaceChip
        roomId={spaceItem.roomId}
        via={spaceItem.content.via}
        name={spaceItem.roomId}
        suggested={spaceItem.content.suggested}
      />
    );
  }

  return (
    <Box direction="Column" gap="100">
      <Box
        shrink="No"
        alignItems="Center"
        gap="200"
        className={classNames(spaceItemCss.SpaceItemCard({ outlined: !joinedSpace || closed }))}
        data-dragging={draggingSpace}
      >
        <Box grow="Yes" gap="100" alignItems="Inherit" justifyContent="SpaceBetween">
          <Box ref={canReorderSpace ? spaceRef : null}>{spaceHeaderChip}</Box>
          {joinedSpace && canEditThisSpace && (
            <Box shrink="No" alignItems="Inherit" gap="200">
              <NativeAddRoomButton
                session={session}
                spaceId={spaceItem.roomId}
                onOpenCreate={onOpenCreate}
              />
              {spaceItem.parentId === undefined && (
                <NativeAddSpaceButton
                  session={session}
                  spaceId={spaceItem.roomId}
                  onOpenCreate={onOpenCreate}
                />
              )}
            </Box>
          )}
        </Box>
        {spaceItem.parentId && (
          <NativeHierarchyItemMenu
            session={session}
            item={{ ...spaceItem, parentId: spaceItem.parentId }}
            joined={Boolean(joinedSpace)}
            canInvite={canInviteToNativeRoom(spaceMeta, userId)}
            canEditChild={canEditParent}
            pinned={pinned}
            onTogglePin={togglePinToSidebar}
          />
        )}
        <AfterItemDropTarget
          item={spaceItem}
          nextRoomId={closed ? nextSpaceId : childItems?.[0]?.roomId}
          afterSpace
          canDrop={canDrop}
        />
      </Box>

      {childItems && childItems.length > 0 ? (
        <div className={roomItemCss.RoomItemGroup}>
          {childItems.map((roomItem, index) => {
            const joinedRoom = roomsById[roomItem.roomId];
            const roomSummary = hierarchyState.rooms.get(roomItem.roomId);
            const roomMeta = metaByRoom.get(roomItem.roomId);
            const lastItem = index === childItems.length - 1;
            const nextRoomId = lastItem ? nextSpaceId : childItems[index + 1]?.roomId;
            const roomDragging =
              draggingItem?.roomId === roomItem.roomId &&
              draggingItem.parentId === roomItem.parentId;

            return (
              <NativeRoomItemCard
                key={roomItem.roomId}
                item={roomItem}
                joinedRoom={joinedRoom}
                summary={roomSummary}
                joinRule={toJoinRuleEnum(roomMeta?.joinRule)}
                loading={hierarchyState.loading}
                hierarchySupported={hierarchyState.supported}
                onOpen={onOpenRoom}
                canReorder={canEditThisSpace && !disabledReorder}
                dragging={roomDragging}
                onDragging={onDragging}
                options={
                  <NativeHierarchyItemMenu
                    session={session}
                    item={roomItem}
                    joined={Boolean(joinedRoom)}
                    canInvite={canInviteToNativeRoom(roomMeta, userId)}
                    canEditChild={canEditThisSpace}
                  />
                }
                after={
                  <AfterItemDropTarget
                    item={roomItem}
                    nextRoomId={nextRoomId}
                    canDrop={canDrop}
                  />
                }
              />
            );
          })}
        </div>
      ) : (
        childItems && (
          <SequenceCard variant="SurfaceVariant" gap="300" alignItems="Center">
            <Box
              grow="Yes"
              style={{ padding: config.space.S700 }}
              direction="Column"
              alignItems="Center"
              justifyContent="Center"
              gap="100"
            >
              <Text size="H5" align="Center">
                No Rooms
              </Text>
              <Text align="Center" size="T300" priority="300">
                This space does not contains rooms yet.
              </Text>
            </Box>
          </SequenceCard>
        )
      )}
    </Box>
  );
}

export function NativeLobby() {
  const navigate = useNavigate();
  const session = useNativeSession();
  const roomListState = useNativeRoomListState();
  const roomListStore = useNativeRoomListStore();
  const spaceAdapter = useSpace();
  const spaceId = spaceAdapter.roomId;
  const userId = session?.identity()?.userId ?? '';

  const scrollRef = useRef<HTMLDivElement>(null);
  const heroSectionRef = useRef<HTMLDivElement>(null);
  const [heroSectionHeight, setHeroSectionHeight] = useState<number>();
  const [onTop, setOnTop] = useState(true);
  const [closedCategories, setClosedCategories] = useAtom(useClosedLobbyCategoriesAtom());
  const [draggingItem, setDraggingItem] = useState<NativeHierarchyItem>();
  const [discoveredSpaces, setDiscoveredSpaces] = useState<Map<string, BackendHierarchyRoom>>(
    () => new Map()
  );
  const [metaByRoom, setMetaByRoom] = useState<Map<string, NativeLobbyRoomMeta>>(() => new Map());
  const [metaRevision, setMetaRevision] = useState(0);
  const [createModal, setCreateModal] = useState<NativeCreateDialogMode>();

  useElementSizeObserver(
    useCallback(() => heroSectionRef.current, []),
    useCallback((_w, height) => setHeroSectionHeight(height), [])
  );

  const knownSpaceIds = useMemo(() => new Set(discoveredSpaces.keys()), [discoveredSpaces]);

  const hierarchy = useMemo(() => {
    if (!roomListState) return [];
    return buildNativeSpaceLobbyHierarchy(
      spaceId,
      roomListState.roomsById,
      roomListState.spaceChildrenBySpace,
      knownSpaceIds,
      (childSpaceId) =>
        closedCategories.has(makeLobbyCategoryId(spaceId, childSpaceId)) ||
        (draggingItem ? 'space' in draggingItem : false)
    );
  }, [roomListState, spaceId, knownSpaceIds, closedCategories, draggingItem]);

  const joinedRoomIdsKey = useMemo(() => {
    if (!roomListState) return '';
    const ids = new Set<string>();
    hierarchy.forEach((group) => {
      if (roomListState.roomsById[group.space.roomId]) ids.add(group.space.roomId);
      group.rooms?.forEach((room) => {
        if (roomListState.roomsById[room.roomId]) ids.add(room.roomId);
      });
    });
    return Array.from(ids).sort().join('\u0000');
  }, [hierarchy, roomListState]);

  useEffect(() => {
    if (!session || !joinedRoomIdsKey) return undefined;
    let active = true;
    const ids = joinedRoomIdsKey.split('\u0000').filter(Boolean);
    Promise.all(
      ids.map(async (id) => {
        try {
          const meta = await fetchNativeLobbyRoomMeta(session, id);
          return [id, meta] as const;
        } catch {
          return undefined;
        }
      })
    ).then((entries) => {
      if (!active) return;
      const next = new Map<string, NativeLobbyRoomMeta>();
      entries.forEach((entry) => {
        if (!entry) return;
        const [id, meta] = entry;
        next.set(id, meta);
      });
      setMetaByRoom(next);
    });
    return () => {
      active = false;
    };
  }, [session, joinedRoomIdsKey, metaRevision]);

  useEffect(() => {
    if (!session) return undefined;
    return session.subscribe((evt) => {
      if (evt.type === 'sync' && evt.roomIds.length > 0) {
        setMetaRevision((rev) => rev + 1);
      }
    });
  }, [session]);

  const sidebarItems = useMemo(() => {
    if (!roomListState) return [];
    return parseNativeSidebar(
      roomListState.roomsById,
      roomListState.orphanSpaceIds,
      roomListState.cinnySpacesContent as InCinnySpacesContent | null
    );
  }, [roomListState]);

  const sidebarSpaces = useMemo(() => {
    const flat = sidebarItems.flatMap((entry) =>
      typeof entry === 'string' ? [entry] : entry.content
    );
    return new Set(flat);
  }, [sidebarItems]);

  const togglePinToSidebar = useCallback(
    (targetSpaceId: string) => {
      if (!roomListStore || !roomListState) return;
      const nextItems = sidebarItemWithout(sidebarItems, targetSpaceId);
      if (!sidebarSpaces.has(targetSpaceId)) {
        nextItems.push(targetSpaceId);
      }
      const base = (roomListState.cinnySpacesContent ?? {}) as InCinnySpacesContent;
      roomListStore.saveSidebarSpaces({ ...base, sidebar: nextItems }).catch(() => undefined);
    },
    [roomListStore, roomListState, sidebarItems, sidebarSpaces]
  );

  const canDrop: CanDropCallback = useCallback(
    (item, container) => {
      if (!roomListState) return false;
      return canDropNativeLobbyItem(
        spaceId,
        item as NativeHierarchyItem,
        { item: container.item as NativeHierarchyItem, nextRoomId: container.nextRoomId },
        roomListState.roomsById,
        metaByRoom,
        userId
      );
    },
    [spaceId, roomListState, metaByRoom, userId]
  );

  const [reorderState, runReorder] = useAsyncCallback(
    useCallback(
      async (item: NativeHierarchyItem, target: NativeHierarchyItem) => {
        if (!session) return;
        const writes =
          'space' in item
            ? planNativeSpaceReorder(hierarchy, item, target, metaByRoom, userId)
            : planNativeRoomReorder(hierarchy, item, target, metaByRoom);
        if (writes.length === 0) return;
        await applyNativeStateWrites(session, writes);
        const touchedSpaces = Array.from(
          new Set(writes.filter((w) => w.eventType === 'm.space.child').map((w) => w.roomId))
        );
        await roomListStore?.refresh({ rooms: false, spaceIds: touchedSpaces });
      },
      [session, hierarchy, metaByRoom, userId, roomListStore]
    )
  );
  const reordering = reorderState.status === AsyncStatus.Loading;

  useDnDMonitor(
    scrollRef,
    setDraggingItem,
    useCallback(
      (item, container) => {
        if (!canDrop(item, container)) return;
        runReorder(item as NativeHierarchyItem, container.item as NativeHierarchyItem).catch(
          () => undefined
        );
      },
      [canDrop, runReorder]
    )
  );

  const handleSpacesFound = useCallback((found: BackendHierarchyRoom[]) => {
    setDiscoveredSpaces((current) => {
      let changed = false;
      const next = new Map(current);
      found.forEach((s) => {
        if (!next.has(s.roomId)) {
          next.set(s.roomId, s);
          changed = true;
        }
      });
      return changed ? next : current;
    });
  }, []);

  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId) =>
    closedCategories.has(categoryId)
  );

  const handleOpenRoom: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const rId = evt.currentTarget.getAttribute('data-room-id');
    if (!rId) return;
    navigate(getSpaceRoomPath(spaceId, rId));
  };

  const virtualizer = useVirtualizer({
    count: hierarchy.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 80,
    overscan: 2,
    paddingStart: heroSectionHeight ?? 258,
  });
  const vItems = virtualizer.getVirtualItems();

  const spaceRoom = roomListState?.roomsById[spaceId];
  if (!session || !roomListState || !spaceRoom) return null;

  return (
    <Box grow="Yes">
      <Page>
        <NativeLobbyHeader
          session={session}
          space={spaceRoom}
          showProfile={!onTop}
          canInvite={canInviteToNativeRoom(metaByRoom.get(spaceId), userId)}
        />
        <Box style={{ position: 'relative' }} grow="Yes">
          <Scroll ref={scrollRef} hideTrack visibility="Hover">
            <PageContent>
              <PageContentCenter>
                <ScrollTopContainer
                  scrollRef={scrollRef}
                  anchorRef={heroSectionRef}
                  onVisibilityChange={setOnTop}
                >
                  <IconButton
                    onClick={() => virtualizer.scrollToOffset(0)}
                    variant="SurfaceVariant"
                    radii="Pill"
                    outlined
                    size="300"
                    aria-label="Scroll to Top"
                  >
                    <Icon src={Icons.ChevronTop} size="300" />
                  </IconButton>
                </ScrollTopContainer>
                <div
                  style={{
                    position: 'relative',
                    height: virtualizer.getTotalSize(),
                  }}
                >
                  <PageHeroSection ref={heroSectionRef} style={{ paddingTop: 0 }}>
                    <NativeLobbyHero space={spaceRoom} />
                  </PageHeroSection>
                  {vItems.map((vItem) => {
                    const group = hierarchy[vItem.index];
                    if (!group) return null;
                    const nextSpaceId = hierarchy[vItem.index + 1]?.space.roomId;
                    const categoryId = makeLobbyCategoryId(spaceId, group.space.roomId);

                    return (
                      <VirtualTile
                        virtualItem={vItem}
                        style={{
                          paddingTop: vItem.index === 0 ? 0 : config.space.S500,
                        }}
                        ref={virtualizer.measureElement}
                        key={vItem.index}
                      >
                        <NativeSpaceSection
                          session={session}
                          userId={userId}
                          spaceItem={group.space}
                          roomItems={group.rooms}
                          roomsById={roomListState.roomsById}
                          metaByRoom={metaByRoom}
                          discoveredSummary={discoveredSpaces.get(group.space.roomId)}
                          categoryId={categoryId}
                          closed={
                            closedCategories.has(categoryId) ||
                            (draggingItem ? 'space' in draggingItem : false)
                          }
                          handleClose={handleCategoryClick}
                          draggingItem={draggingItem}
                          onDragging={setDraggingItem}
                          canDrop={canDrop}
                          disabledReorder={reordering}
                          nextSpaceId={nextSpaceId}
                          pinned={sidebarSpaces.has(group.space.roomId)}
                          togglePinToSidebar={togglePinToSidebar}
                          onSpacesFound={handleSpacesFound}
                          onOpenRoom={handleOpenRoom}
                          onOpenCreate={setCreateModal}
                        />
                      </VirtualTile>
                    );
                  })}
                </div>
                {reordering && (
                  <Box
                    style={{
                      position: 'absolute',
                      bottom: config.space.S400,
                      left: 0,
                      right: 0,
                      zIndex: 2,
                      pointerEvents: 'none',
                    }}
                    justifyContent="Center"
                  >
                    <Chip
                      variant="Secondary"
                      outlined
                      radii="Pill"
                      before={<Spinner variant="Secondary" fill="Soft" size="100" />}
                    >
                      <Text size="L400">Reordering</Text>
                    </Chip>
                  </Box>
                )}
              </PageContentCenter>
            </PageContent>
          </Scroll>
        </Box>
      </Page>
      {createModal && (
        <NativeCreateModal mode={createModal} requestClose={() => setCreateModal(undefined)} />
      )}
    </Box>
  );
}
