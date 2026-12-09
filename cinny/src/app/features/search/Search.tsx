import FocusTrap from 'focus-trap-react';
import {
  Avatar,
  Box,
  config,
  Icon,
  Icons,
  Input,
  MenuItem,
  Modal,
  Overlay,
  OverlayCenter,
  Scroll,
  Text,
} from 'folds';
import classNames from 'classnames';
import React, {
  ChangeEventHandler,
  KeyboardEventHandler,
  MouseEventHandler,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { isKeyHotkey } from 'is-hotkey';
import { useAtom, useAtomValue } from 'jotai';
import { Room } from 'matrix-js-sdk';
import { useNavigate } from 'react-router-dom';
import { useDirects, useOrphanSpaces, useRooms, useSpaces } from '../../state/hooks/roomList';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { mDirectAtom } from '../../state/mDirectList';
import { allRoomsAtom } from '../../state/room-list/roomList';
import {
  SearchItemStrGetter,
  useAsyncSearch,
  UseAsyncSearchOptions,
} from '../../hooks/useAsyncSearch';
import { useAllJoinedRoomsSet, useGetRoom } from '../../hooks/useGetRoom';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import {
  getAllParents,
  getDirectRoomAvatarUrl,
  getRoomAvatarUrl,
  guessPerfectParent,
} from '../../utils/room';
import { highlightText, makeHighlightRegex } from '../../plugins/react-custom-html-parser';
import { factoryRoomIdByActivity } from '../../utils/sort';
import { nameInitials } from '../../utils/common';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useListFocusIndex } from '../../hooks/useListFocusIndex';
import { getMxIdLocalPart, getMxIdServer, guessDmRoomUserId } from '../../utils/matrix';
import { roomToParentsAtom } from '../../state/room/roomToParents';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { UnreadBadge, UnreadBadgeCenter } from '../../components/unread-badge';
import { searchModalAtom } from '../../state/searchModal';
import { useKeyDown } from '../../hooks/useKeyDown';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { KeySymbol } from '../../utils/key-symbol';
import { isMacOS } from '../../utils/user-agent';
import { useNativeSession } from '../../hooks/useMatrixSession';
import {
  useNativeAvatarUrl,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../hooks/useNativeRoomList';
import {
  buildDmUserByRoom,
  nativeSearchStringsForRoom,
  NativeSearchFilter,
  parseNativeSearchQuery,
  partitionNativeSearchRooms,
  resolveNativeSearchParents,
  selectNativeSearchTargets,
  selectTopActiveNativeRooms,
} from '../../../client/nativeSearchModal';
import { findDmRoomForUser, roomDisplayName } from '../../../client/nativeRoomListStore';
import type { BackendDirectoryUser, BackendRoom } from '../../../client/rustBackend';
import { getDirectCreatePath, withSearchParam } from '../../pages/pathUtils';
import { UserAvatar } from '../../components/user-avatar';
import * as sheetCss from '../../components/sheet/Sheet.css';
import * as css from './Search.css';

enum SearchRoomType {
  Rooms = '#',
  Spaces = '*',
  Directs = '@',
}

const getSearchPrefixToRoomType = (prefix: string): SearchRoomType | undefined => {
  if (prefix === '#') return SearchRoomType.Rooms;
  if (prefix === '*') return SearchRoomType.Spaces;
  if (prefix === '@') return SearchRoomType.Directs;
  return undefined;
};

const useTopActiveRooms = (
  searchRoomType: SearchRoomType | undefined,
  rooms: string[],
  directs: string[],
  spaces: string[]
) => {
  const mx = useMatrixClient();

  return useMemo(() => {
    if (searchRoomType === SearchRoomType.Spaces) {
      return spaces;
    }
    if (searchRoomType === SearchRoomType.Directs) {
      return [...directs].sort(factoryRoomIdByActivity(mx)).slice(0, 20);
    }
    if (searchRoomType === SearchRoomType.Rooms) {
      return [...rooms].sort(factoryRoomIdByActivity(mx)).slice(0, 20);
    }
    return [...rooms, ...directs].sort(factoryRoomIdByActivity(mx)).slice(0, 20);
  }, [mx, rooms, directs, spaces, searchRoomType]);
};

const getDmUserId = (
  roomId: string,
  getRoom: (roomId: string) => Room | undefined,
  myUserId: string
): string | undefined => {
  const room = getRoom(roomId);
  const targetUserId = room && guessDmRoomUserId(room, myUserId);
  return targetUserId;
};

const useSearchTargetRooms = (
  searchRoomType: SearchRoomType | undefined,
  rooms: string[],
  directs: string[],
  spaces: string[]
) =>
  useMemo(() => {
    if (searchRoomType === undefined) {
      return [...rooms, ...directs, ...spaces];
    }
    if (searchRoomType === SearchRoomType.Rooms) return rooms;
    if (searchRoomType === SearchRoomType.Spaces) return spaces;
    if (searchRoomType === SearchRoomType.Directs) return directs;

    return [];
  }, [rooms, spaces, directs, searchRoomType]);

const SEARCH_OPTIONS: UseAsyncSearchOptions = {
  matchOptions: {
    contain: true,
  },
  normalizeOptions: {
    ignoreWhitespace: false,
  },
};

type SearchProps = {
  requestClose: () => void;
};
export function Search({ requestClose }: SearchProps) {
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const roomToUnread = useAtomValue(roomToUnreadAtom);

  const [searchRoomType, setSearchRoomType] = useState<SearchRoomType>();

  const allRoomsSet = useAllJoinedRoomsSet();
  const getRoom = useGetRoom(allRoomsSet);

  const roomToParents = useAtomValue(roomToParentsAtom);
  const orphanSpaces = useOrphanSpaces(mx, allRoomsAtom, roomToParents);
  const mDirects = useAtomValue(mDirectAtom);
  const rooms = useRooms(mx, allRoomsAtom, mDirects);
  const spaces = useSpaces(mx, allRoomsAtom);
  const directs = useDirects(mx, allRoomsAtom, mDirects);

  const topActiveRooms = useTopActiveRooms(searchRoomType, rooms, directs, spaces);
  const targetRooms = useSearchTargetRooms(searchRoomType, rooms, directs, spaces);

  const getTargetStr: SearchItemStrGetter<string> = useCallback(
    (roomId: string) => {
      const roomName = getRoom(roomId)?.name ?? roomId;
      if (mDirects.has(roomId)) {
        const targetUserId = getDmUserId(roomId, getRoom, mx.getSafeUserId());
        const targetUsername = targetUserId && getMxIdLocalPart(targetUserId);
        if (targetUsername) return [roomName, targetUsername];
      }
      return roomName;
    },
    [getRoom, mDirects, mx]
  );

  const [result, search, resetSearch] = useAsyncSearch(targetRooms, getTargetStr, SEARCH_OPTIONS);
  const roomsToRender = result ? result.items : topActiveRooms;
  const listFocus = useListFocusIndex(roomsToRender.length, 0);

  const queryHighlighRegex = result?.query
    ? makeHighlightRegex(result.query.split(' '))
    : undefined;

  const openRoomId = (roomId: string, isSpace: boolean) => {
    if (isSpace) navigateSpace(roomId);
    else navigateRoom(roomId);
    requestClose();
  };

  const handleInputChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    listFocus.reset();

    const target = evt.currentTarget;
    let value = target.value.trim();
    const prefix = value.match(/^[#@*]/)?.[0];
    const searchType = typeof prefix === 'string' && getSearchPrefixToRoomType(prefix);
    if (searchType) {
      value = value.slice(1);
      setSearchRoomType(searchType);
    } else {
      setSearchRoomType(undefined);
    }

    if (value === '') {
      resetSearch();
      return;
    }
    search(value);
  };

  const handleInputKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    const roomId = roomsToRender[listFocus.index];
    if (isKeyHotkey('enter', evt) && roomId) {
      openRoomId(roomId, spaces.includes(roomId));
      return;
    }
    if (isKeyHotkey('arrowdown', evt)) {
      evt.preventDefault();
      listFocus.next();
      return;
    }
    if (isKeyHotkey('arrowup', evt)) {
      evt.preventDefault();
      listFocus.previous();
    }
  };

  const handleRoomClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const target = evt.currentTarget;
    const roomId = target.getAttribute('data-room-id');
    const isSpace = target.getAttribute('data-space') === 'true';
    if (!roomId) return;
    openRoomId(roomId, isSpace);
  };

  useEffect(() => {
    const scrollView = scrollRef.current;
    const focusedItem = scrollView?.querySelector(`[data-focus-index="${listFocus.index}"]`);

    if (focusedItem && scrollView) {
      focusedItem.scrollIntoView({
        block: 'center',
      });
    }
  }, [listFocus.index]);

  return (
    <Overlay open>
      <OverlayCenter className={css.Position}>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: () => inputRef.current,
            returnFocusOnDeactivate: false,
            allowOutsideClick: true,
            clickOutsideDeactivates: true,
            onDeactivate: requestClose,
            escapeDeactivates: (evt) => {
              evt.stopPropagation();
              return true;
            },
          }}
        >
          <Modal size="400" className={classNames(sheetCss.Sheet, css.Panel)}>
            <div className={css.Field}>
              <Input
                ref={inputRef}
                className={css.FieldInput}
                size="500"
                variant="Surface"
                placeholder="Search"
                aria-label="Search rooms, people and spaces"
                before={<Icon className={css.FieldIcon} size="300" src={Icons.Search} />}
                onChange={handleInputChange}
                onKeyDown={handleInputKeyDown}
              />
            </div>
            <Box grow="Yes">
              {roomsToRender.length === 0 && (
                <Box
                  style={{ padding: `${config.space.S700} ${config.space.S400}` }}
                  grow="Yes"
                  alignItems="Center"
                  justifyContent="Center"
                  direction="Column"
                  gap="100"
                >
                  <Text size="H6" align="Center">
                    {result ? 'No Match Found' : 'No Rooms'}
                  </Text>
                  <Text size="T200" align="Center">
                    {result
                      ? `No match found for "${result.query}".`
                      : `You do not have any Rooms to display yet.`}
                  </Text>
                </Box>
              )}
              {roomsToRender.length > 0 && (
                <Scroll ref={scrollRef} size="300" hideTrack>
                  <div className={css.List}>
                    <Text as="span" size="T200" className={css.ListLabel}>
                      {result ? 'Results' : 'Recent'}
                    </Text>
                    {roomsToRender.map((roomId, index) => {
                      const room = getRoom(roomId);
                      if (!room) return null;

                      const dm = mDirects.has(roomId);
                      const dmUserId = dm && getDmUserId(roomId, getRoom, mx.getSafeUserId());
                      const dmUsername = dmUserId && getMxIdLocalPart(dmUserId);
                      const dmUserServer = dmUserId && getMxIdServer(dmUserId);

                      const allParents = getAllParents(roomToParents, roomId);
                      const orphanParents =
                        allParents && orphanSpaces.filter((o) => allParents.has(o));
                      const perfectOrphanParent =
                        orphanParents && guessPerfectParent(mx, roomId, orphanParents);

                      const exactParents = roomToParents.get(roomId);
                      const perfectParent =
                        exactParents && guessPerfectParent(mx, roomId, Array.from(exactParents));

                      const unread = roomToUnread.get(roomId);

                      return (
                        <MenuItem
                          key={roomId}
                          as="button"
                          data-focus-index={index}
                          data-room-id={roomId}
                          data-space={room.isSpaceRoom()}
                          onClick={handleRoomClick}
                          variant="Surface"
                          aria-pressed={listFocus.index === index}
                          className={css.Row}
                          radii="400"
                          after={
                            <Box gap="100">
                              {dmUserServer && (
                                <Text size="T200" priority="300" truncate>
                                  <b>{dmUserServer}</b>
                                </Text>
                              )}
                              {!dm && perfectOrphanParent && (
                                <Text size="T200" priority="300" truncate>
                                  <b>{getRoom(perfectOrphanParent)?.name ?? perfectOrphanParent}</b>
                                </Text>
                              )}
                              {unread && (
                                <UnreadBadgeCenter>
                                  <UnreadBadge
                                    highlight={unread.highlight > 0}
                                    count={unread.total}
                                  />
                                </UnreadBadgeCenter>
                              )}
                            </Box>
                          }
                          before={
                            <Avatar size="200" radii={dm ? '400' : '300'}>
                              {dm || room.isSpaceRoom() ? (
                                <RoomAvatar
                                  roomId={room.roomId}
                                  src={
                                    dm
                                      ? getDirectRoomAvatarUrl(mx, room, 32, useAuthentication)
                                      : getRoomAvatarUrl(mx, room, 32, useAuthentication)
                                  }
                                  alt={room.name}
                                  renderFallback={() => (
                                    <Text as="span" size="H6">
                                      {nameInitials(room.name)}
                                    </Text>
                                  )}
                                />
                              ) : (
                                <RoomIcon
                                  size="100"
                                  joinRule={room.getJoinRule()}
                                  roomType={room.getType()}
                                />
                              )}
                            </Avatar>
                          }
                        >
                          <Box grow="Yes" alignItems="Center" gap="100">
                            <Text size="T400" truncate>
                              {queryHighlighRegex
                                ? highlightText(queryHighlighRegex, [room.name])
                                : room.name}
                            </Text>
                            {dmUsername && (
                              <Text as="span" size="T200" priority="300" truncate>
                                @
                                {queryHighlighRegex
                                  ? highlightText(queryHighlighRegex, [dmUsername])
                                  : dmUsername}
                              </Text>
                            )}
                            {!dm && perfectParent && perfectParent !== perfectOrphanParent && (
                              <Text size="T200" priority="300" truncate>
                                — {getRoom(perfectParent)?.name ?? perfectParent}
                              </Text>
                            )}
                          </Box>
                        </MenuItem>
                      );
                    })}
                  </div>
                </Scroll>
              )}
            </Box>
            <div className={css.Hint}>
              <Text size="T200" priority="300" align="Center">
                Type <b>#</b> for rooms, <b>@</b> for DMs and <b>*</b> for spaces. Hotkey:{' '}
                <b>{isMacOS() ? KeySymbol.Command : 'Ctrl'} + k</b>
              </Text>
            </div>
          </Modal>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

function NativeSearchAvatar({
  room,
  dm,
}: {
  room: BackendRoom;
  dm: boolean;
}) {
  const src = useNativeAvatarUrl(room.avatarUrl, 32);
  const name = roomDisplayName(room);
  return (
    <Avatar size="200" radii={dm ? '400' : '300'}>
      {dm || room.isSpace ? (
        <RoomAvatar
          roomId={room.roomId}
          src={src}
          alt={name}
          renderFallback={() => (
            <Text as="span" size="H6">
              {nameInitials(name)}
            </Text>
          )}
        />
      ) : (
        <RoomIcon size="100" />
      )}
    </Avatar>
  );
}

function NativeDirectoryUserAvatar({ user }: { user: BackendDirectoryUser }) {
  const src = useNativeAvatarUrl(user.avatarUrl, 32);
  const label = user.displayName || getMxIdLocalPart(user.userId) || user.userId;
  return (
    <Avatar size="200" radii="400">
      <UserAvatar
        userId={user.userId}
        src={src}
        renderFallback={() => (
          <Text as="span" size="H6">
            {nameInitials(label)}
          </Text>
        )}
      />
    </Avatar>
  );
}

type NativeSearchEntry =
  | { kind: 'room'; roomId: string; isSpace: boolean }
  | { kind: 'user'; user: BackendDirectoryUser };

function NativeSearch({ requestClose }: SearchProps) {
  const session = useNativeSession();
  const nativeState = useNativeRoomListState();
  const nativeStore = useNativeRoomListStore();
  const navigate = useNavigate();
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const roomToUnread = useAtomValue(roomToUnreadAtom);

  const [filter, setFilter] = useState<NativeSearchFilter>();
  const [term, setTerm] = useState('');
  const [directoryUsers, setDirectoryUsers] = useState<BackendDirectoryUser[]>([]);

  const myUserId = session?.identity()?.userId;
  const roomsById = nativeState?.roomsById;
  const mDirectContent = nativeState?.mDirectContent;

  const dmUserByRoom = useMemo(
    () => (mDirectContent ? buildDmUserByRoom(mDirectContent) : new Map<string, string>()),
    [mDirectContent]
  );

  const { rooms, directs, spaces } = useMemo(() => {
    if (!nativeState) return { rooms: [], directs: [], spaces: [] };
    return partitionNativeSearchRooms(
      nativeState.roomsById,
      nativeState.directRoomIds,
      nativeState.spaceIds,
      nativeState.directIds
    );
  }, [nativeState]);

  const topActiveRooms = useMemo(() => {
    if (!nativeState) return [];
    return selectTopActiveNativeRooms(
      filter,
      rooms,
      directs,
      spaces,
      nativeState.activityTsByRoom,
      nativeState.roomsById
    );
  }, [nativeState, filter, rooms, directs, spaces]);

  const targetRooms = useMemo(
    () => selectNativeSearchTargets(filter, rooms, directs, spaces),
    [filter, rooms, directs, spaces]
  );

  const getTargetStr: SearchItemStrGetter<string> = useCallback(
    (roomId: string) =>
      roomsById ? nativeSearchStringsForRoom(roomId, roomsById, dmUserByRoom) : roomId,
    [roomsById, dmUserByRoom]
  );

  const [result, search, resetSearch] = useAsyncSearch(targetRooms, getTargetStr, SEARCH_OPTIONS);
  const roomsToRender = result ? result.items : topActiveRooms;

  // Query server user directory when searching people or general terms (debounced).
  useEffect(() => {
    const trimmed = term.trim();
    if (!session || trimmed.length < 2 || (filter !== undefined && filter !== 'directs')) {
      setDirectoryUsers([]);
      return undefined;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      session
        .call<{ results: BackendDirectoryUser[]; limited: boolean }>('backend_search_users', {
          term: trimmed,
          limit: 5,
        })
        .then((res) => {
          if (cancelled) return;
          setDirectoryUsers(Array.isArray(res?.results) ? res.results : []);
        })
        .catch(() => {
          if (!cancelled) setDirectoryUsers([]);
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [session, term, filter]);

  const visibleDirectoryUsers = useMemo(() => {
    if (directoryUsers.length === 0) return [];
    const shownDmUsers = new Set<string>();
    roomsToRender.forEach((roomId) => {
      const uid = dmUserByRoom.get(roomId);
      if (uid) shownDmUsers.add(uid);
    });
    return directoryUsers.filter(
      (user) => user.userId !== myUserId && !shownDmUsers.has(user.userId)
    );
  }, [directoryUsers, roomsToRender, dmUserByRoom, myUserId]);

  const entries: NativeSearchEntry[] = useMemo(() => {
    const list: NativeSearchEntry[] = roomsToRender.map((roomId) => ({
      kind: 'room',
      roomId,
      isSpace: Boolean(roomsById?.[roomId]?.isSpace),
    }));
    visibleDirectoryUsers.forEach((user) => list.push({ kind: 'user', user }));
    return list;
  }, [roomsToRender, roomsById, visibleDirectoryUsers]);

  const listFocus = useListFocusIndex(entries.length, 0);

  const queryHighlighRegex = result?.query
    ? makeHighlightRegex(result.query.split(' '))
    : undefined;

  const openRoomId = useCallback(
    (roomId: string, isSpace: boolean) => {
      if (isSpace) navigateSpace(roomId);
      else navigateRoom(roomId);
      requestClose();
    },
    [navigateSpace, navigateRoom, requestClose]
  );

  const openDirectoryUser = useCallback(
    (userId: string) => {
      const state = nativeStore?.getState() ?? nativeState;
      const existingDm =
        state && findDmRoomForUser(state.mDirectContent, state.roomsById, userId);
      if (existingDm) {
        navigateRoom(existingDm);
      } else {
        navigate(withSearchParam(getDirectCreatePath(), { userId }));
      }
      requestClose();
    },
    [nativeStore, nativeState, navigateRoom, navigate, requestClose]
  );

  const handleInputChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    listFocus.reset();
    const parsed = parseNativeSearchQuery(evt.currentTarget.value);
    setFilter(parsed.filter);
    setTerm(parsed.term);
    if (parsed.term === '') {
      resetSearch();
      return;
    }
    search(parsed.term);
  };

  const handleInputKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    const entry = entries[listFocus.index];
    if (isKeyHotkey('enter', evt) && entry) {
      if (entry.kind === 'room') openRoomId(entry.roomId, entry.isSpace);
      else openDirectoryUser(entry.user.userId);
      return;
    }
    if (isKeyHotkey('arrowdown', evt)) {
      evt.preventDefault();
      listFocus.next();
      return;
    }
    if (isKeyHotkey('arrowup', evt)) {
      evt.preventDefault();
      listFocus.previous();
    }
  };

  useEffect(() => {
    const scrollView = scrollRef.current;
    const focusedItem = scrollView?.querySelector(`[data-focus-index="${listFocus.index}"]`);
    if (focusedItem && scrollView) {
      focusedItem.scrollIntoView({ block: 'center' });
    }
  }, [listFocus.index]);

  const directRoomIds = nativeState?.directRoomIds;
  const roomToParents = nativeState?.roomToParents;
  const orphanSpaceIds = nativeState?.orphanSpaceIds ?? [];

  return (
    <Overlay open>
      <OverlayCenter className={css.Position}>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: () => inputRef.current ?? panelRef.current ?? document.body,
            fallbackFocus: () => panelRef.current ?? document.body,
            returnFocusOnDeactivate: false,
            allowOutsideClick: true,
            clickOutsideDeactivates: true,
            onDeactivate: requestClose,
            escapeDeactivates: (evt) => {
              evt.stopPropagation();
              return true;
            },
          }}
        >
          <Modal
            ref={panelRef}
            tabIndex={-1}
            size="400"
            className={classNames(sheetCss.Sheet, css.Panel)}
          >
            <div className={css.Field}>
              <Input
                ref={inputRef}
                className={css.FieldInput}
                size="500"
                variant="Surface"
                placeholder="Search"
                aria-label="Search rooms, people and spaces"
                before={<Icon className={css.FieldIcon} size="300" src={Icons.Search} />}
                onChange={handleInputChange}
                onKeyDown={handleInputKeyDown}
              />
            </div>
            <Box grow="Yes">
              {entries.length === 0 && (
                <Box
                  style={{ padding: `${config.space.S700} ${config.space.S400}` }}
                  grow="Yes"
                  alignItems="Center"
                  justifyContent="Center"
                  direction="Column"
                  gap="100"
                >
                  <Text size="H6" align="Center">
                    {result ? 'No Match Found' : 'No Rooms'}
                  </Text>
                  <Text size="T200" align="Center">
                    {result
                      ? `No match found for "${result.query}".`
                      : `You do not have any Rooms to display yet.`}
                  </Text>
                </Box>
              )}
              {entries.length > 0 && (
                <Scroll ref={scrollRef} size="300" hideTrack>
                  <div className={css.List}>
                    {roomsToRender.length > 0 && (
                      <Text as="span" size="T200" className={css.ListLabel}>
                        {result ? 'Results' : 'Recent'}
                      </Text>
                    )}
                    {roomsToRender.map((roomId, index) => {
                      const room = roomsById?.[roomId];
                      if (!room) return null;

                      const name = roomDisplayName(room);
                      const dm = Boolean(directRoomIds?.has(roomId));
                      const dmUserId = dm ? dmUserByRoom.get(roomId) : undefined;
                      const dmUsername = dmUserId && getMxIdLocalPart(dmUserId);
                      const dmUserServer = dmUserId && getMxIdServer(dmUserId);

                      const { orphanParent, directParent } = roomToParents
                        ? resolveNativeSearchParents(roomId, roomToParents, orphanSpaceIds)
                        : {};
                      const orphanParentRoom = orphanParent ? roomsById?.[orphanParent] : undefined;
                      const directParentRoom = directParent ? roomsById?.[directParent] : undefined;
                      const unread = roomToUnread.get(roomId);

                      return (
                        <MenuItem
                          key={roomId}
                          as="button"
                          data-focus-index={index}
                          data-room-id={roomId}
                          data-space={Boolean(room.isSpace)}
                          onClick={() => openRoomId(roomId, Boolean(room.isSpace))}
                          variant="Surface"
                          aria-pressed={listFocus.index === index}
                          className={css.Row}
                          radii="400"
                          after={
                            <Box gap="100">
                              {dmUserServer && (
                                <Text size="T200" priority="300" truncate>
                                  <b>{dmUserServer}</b>
                                </Text>
                              )}
                              {!dm && orphanParent && (
                                <Text size="T200" priority="300" truncate>
                                  <b>
                                    {orphanParentRoom
                                      ? roomDisplayName(orphanParentRoom)
                                      : orphanParent}
                                  </b>
                                </Text>
                              )}
                              {unread && (
                                <UnreadBadgeCenter>
                                  <UnreadBadge
                                    highlight={unread.highlight > 0}
                                    count={unread.total}
                                  />
                                </UnreadBadgeCenter>
                              )}
                            </Box>
                          }
                          before={<NativeSearchAvatar room={room} dm={dm} />}
                        >
                          <Box grow="Yes" alignItems="Center" gap="100">
                            <Text size="T400" truncate>
                              {queryHighlighRegex
                                ? highlightText(queryHighlighRegex, [name])
                                : name}
                            </Text>
                            {dmUsername && (
                              <Text as="span" size="T200" priority="300" truncate>
                                @
                                {queryHighlighRegex
                                  ? highlightText(queryHighlighRegex, [dmUsername])
                                  : dmUsername}
                              </Text>
                            )}
                            {!dm && directParent && directParent !== orphanParent && (
                              <Text size="T200" priority="300" truncate>
                                —{' '}
                                {directParentRoom
                                  ? roomDisplayName(directParentRoom)
                                  : directParent}
                              </Text>
                            )}
                          </Box>
                        </MenuItem>
                      );
                    })}
                    {visibleDirectoryUsers.length > 0 && (
                      <>
                        <Text as="span" size="T200" className={css.ListLabel}>
                          People
                        </Text>
                        {visibleDirectoryUsers.map((user, idx) => {
                          const focusIndex = roomsToRender.length + idx;
                          const displayName =
                            user.displayName || getMxIdLocalPart(user.userId) || user.userId;
                          const localpart = getMxIdLocalPart(user.userId);
                          const server = getMxIdServer(user.userId);
                          return (
                            <MenuItem
                              key={user.userId}
                              as="button"
                              data-focus-index={focusIndex}
                              data-user-id={user.userId}
                              onClick={() => openDirectoryUser(user.userId)}
                              variant="Surface"
                              aria-pressed={listFocus.index === focusIndex}
                              className={css.Row}
                              radii="400"
                              after={
                                server ? (
                                  <Text size="T200" priority="300" truncate>
                                    <b>{server}</b>
                                  </Text>
                                ) : undefined
                              }
                              before={<NativeDirectoryUserAvatar user={user} />}
                            >
                              <Box grow="Yes" alignItems="Center" gap="100">
                                <Text size="T400" truncate>
                                  {queryHighlighRegex
                                    ? highlightText(queryHighlighRegex, [displayName])
                                    : displayName}
                                </Text>
                                {localpart && (
                                  <Text as="span" size="T200" priority="300" truncate>
                                    @{localpart}
                                  </Text>
                                )}
                              </Box>
                            </MenuItem>
                          );
                        })}
                      </>
                    )}
                  </div>
                </Scroll>
              )}
            </Box>
            <div className={css.Hint}>
              <Text size="T200" priority="300" align="Center">
                Type <b>#</b> for rooms, <b>@</b> for DMs and <b>*</b> for spaces. Hotkey:{' '}
                <b>{isMacOS() ? KeySymbol.Command : 'Ctrl'} + k</b>
              </Text>
            </div>
          </Modal>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

export function SearchModalRenderer() {
  const [opened, setOpen] = useAtom(searchModalAtom);
  const nativeSession = useNativeSession();

  useKeyDown(
    window,
    useCallback(
      (event) => {
        if (isKeyHotkey('mod+k', event)) {
          event.preventDefault();
          if (opened) {
            setOpen(false);
            return;
          }

          const portalContainer = document.getElementById('portalContainer');
          if (portalContainer && portalContainer.children.length > 0) {
            return;
          }
          setOpen(true);
        }
      },
      [opened, setOpen]
    )
  );

  if (!opened) return null;
  if (nativeSession) return <NativeSearch requestClose={() => setOpen(false)} />;
  return <Search requestClose={() => setOpen(false)} />;
}
