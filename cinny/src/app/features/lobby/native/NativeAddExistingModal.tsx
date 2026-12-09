import FocusTrap from 'focus-trap-react';
import {
  Avatar,
  Box,
  Button,
  config,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Menu,
  MenuItem,
  Modal,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Scroll,
  Spinner,
  Text,
} from 'folds';
import React, {
  ChangeEventHandler,
  MouseEventHandler,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { JoinRule } from 'matrix-js-sdk';
import { stopPropagation } from '../../../utils/keyboard';
import { VirtualTile } from '../../../components/virtualizer';
import { RoomAvatar, RoomIcon } from '../../../components/room-avatar';
import { nameInitials } from '../../../utils/common';
import {
  SearchItemStrGetter,
  useAsyncSearch,
  UseAsyncSearchOptions,
} from '../../../hooks/useAsyncSearch';
import { highlightText, makeHighlightRegex } from '../../../plugins/react-custom-html-parser';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useAlive } from '../../../hooks/useAlive';
import * as sheetCss from '../../../components/sheet/Sheet.css';
import {
  useNativeAvatarUrl,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import type { NativeSession } from '../../../../client/nativeSession';
import type { BackendRoom } from '../../../../client/rustBackend';
import { compareRoomNameAtoZ, roomDisplayName } from '../../../../client/nativeRoomListStore';
import {
  addNativeSpaceChildren,
  serverNameFromMatrixId,
} from '../../../../client/nativeSpaceLobby';

const SEARCH_OPTS: UseAsyncSearchOptions = {
  limit: 500,
  matchOptions: {
    contain: true,
  },
  normalizeOptions: {
    ignoreWhitespace: false,
  },
};

function NativeRoomRowAvatar({ room, dm }: { room: BackendRoom; dm: boolean }) {
  const src = useNativeAvatarUrl(room.avatarUrl, 96);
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
        <RoomIcon
          size="200"
          joinRule={room.canonicalAlias ? JoinRule.Public : JoinRule.Invite}
        />
      )}
    </Avatar>
  );
}

type NativeAddExistingModalProps = {
  session: NativeSession;
  parentId: string;
  space?: boolean;
  requestClose: () => void;
};

export function NativeAddExistingModal({
  session,
  parentId,
  space,
  requestClose,
}: NativeAddExistingModalProps) {
  const alive = useAlive();
  const roomListState = useNativeRoomListState();
  const roomListStore = useNativeRoomListStore();
  const scrollRef = useRef<HTMLDivElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);

  const [selected, setSelected] = useState<string[]>([]);

  const allItems: string[] = useMemo(() => {
    if (!roomListState) return [];
    const { roomsById, roomToParents } = roomListState;
    return roomListState.roomIds
      .filter((rId) => {
        if (rId === parentId) return false;
        const room = roomsById[rId];
        if (!room) return false;
        if (space ? !room.isSpace : room.isSpace) return false;
        return !roomToParents.get(rId)?.has(parentId);
      })
      .sort((a, b) => compareRoomNameAtoZ(roomsById[a], roomsById[b]));
  }, [roomListState, space, parentId]);

  const getRoomNameStr: SearchItemStrGetter<string> = useCallback(
    (rId) => {
      const room = roomListState?.roomsById[rId];
      return room ? roomDisplayName(room) : rId;
    },
    [roomListState?.roomsById]
  );

  const [searchResult, searchRoom, resetSearch] = useAsyncSearch(
    allItems,
    getRoomNameStr,
    SEARCH_OPTS
  );
  const queryHighlightRegex = searchResult?.query
    ? makeHighlightRegex(searchResult.query.split(' '))
    : undefined;

  const items = searchResult ? searchResult.items : allItems;

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 32,
    overscan: 5,
  });
  const vItems = virtualizer.getVirtualItems();

  const handleSearchChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const value = evt.currentTarget.value.trim();
    if (!value) {
      resetSearch();
      return;
    }
    searchRoom(value);
  };

  const [applyState, applyChanges] = useAsyncCallback<void, Error, [string[]]>(
    useCallback(
      async (roomIds) => {
        const fallbackServer = serverNameFromMatrixId(session.identity()?.userId);
        await addNativeSpaceChildren(session, parentId, roomIds, fallbackServer);
        await roomListStore?.refresh({ rooms: false, spaceIds: [parentId] });
      },
      [session, parentId, roomListStore]
    )
  );
  const applyingChanges = applyState.status === AsyncStatus.Loading;

  const handleRoomClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const roomId = evt.currentTarget.getAttribute('data-room-id');
    if (!roomId) return;
    if (selected.includes(roomId)) {
      setSelected(selected.filter((rId) => rId !== roomId));
      return;
    }
    setSelected([...selected, roomId]);
  };

  const handleApplyChanges = () => {
    applyChanges(selected).then(() => {
      if (alive()) {
        setSelected([]);
        requestClose();
      }
    });
  };

  const resetChanges = () => {
    setSelected([]);
  };

  return (
    <Overlay open backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            fallbackFocus: () => modalRef.current ?? document.body,
            clickOutsideDeactivates: true,
            onDeactivate: requestClose,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Modal ref={modalRef} className={sheetCss.Sheet} size="300" tabIndex={-1}>
            <Box grow="Yes" direction="Column">
              <Header
                className={sheetCss.SheetHeader}
                size="500"
                style={{
                  padding: config.space.S200,
                  paddingLeft: config.space.S400,
                }}
              >
                <Box grow="Yes">
                  <Text className={sheetCss.SheetTitle} size="H4">
                    Add Existing
                  </Text>
                </Box>
                <Box shrink="No">
                  <IconButton
                    size="300"
                    radii="300"
                    aria-label="Close"
                    onClick={requestClose}
                  >
                    <Icon src={Icons.Cross} />
                  </IconButton>
                </Box>
              </Header>
              <Box grow="Yes">
                <Scroll ref={scrollRef} size="300" hideTrack>
                  <Box
                    style={{ padding: config.space.S300, paddingRight: 0 }}
                    direction="Column"
                    gap="500"
                  >
                    <Box
                      direction="Column"
                      style={{ position: 'sticky', top: config.space.S300, zIndex: 1 }}
                    >
                      <Input
                        onChange={handleSearchChange}
                        before={<Icon size="200" src={Icons.Search} />}
                        placeholder="Search"
                        size="400"
                        variant="Background"
                        outlined
                      />
                    </Box>
                    {vItems.length === 0 && (
                      <Box
                        style={{ paddingTop: config.space.S700 }}
                        grow="Yes"
                        alignItems="Center"
                        justifyContent="Center"
                        direction="Column"
                        gap="100"
                      >
                        <Text size="H6" align="Center">
                          {searchResult ? 'No Match Found' : `No ${space ? 'Spaces' : 'Rooms'}`}
                        </Text>
                        <Text size="T200" align="Center">
                          {searchResult
                            ? `No match found for "${searchResult.query}".`
                            : `You do not have any ${space ? 'Spaces' : 'Rooms'} to display yet.`}
                        </Text>
                      </Box>
                    )}
                    <Box
                      style={{
                        position: 'relative',
                        height: virtualizer.getTotalSize(),
                      }}
                    >
                      {vItems.map((vItem) => {
                        const roomId = items[vItem.index];
                        const room = roomListState?.roomsById[roomId];
                        if (!room) return null;
                        const selectedItem = selected.includes(roomId);
                        const dm = roomListState?.directRoomIds.has(room.roomId) ?? false;
                        const name = roomDisplayName(room);

                        return (
                          <VirtualTile
                            virtualItem={vItem}
                            style={{ paddingBottom: config.space.S100 }}
                            ref={virtualizer.measureElement}
                            key={vItem.index}
                          >
                            <MenuItem
                              data-room-id={roomId}
                              onClick={handleRoomClick}
                              variant={selectedItem ? 'Success' : 'Surface'}
                              size="400"
                              radii="400"
                              disabled={applyingChanges}
                              aria-pressed={selectedItem}
                              before={<NativeRoomRowAvatar room={room} dm={dm} />}
                              after={selectedItem && <Icon size="200" src={Icons.Check} />}
                            >
                              <Box grow="Yes">
                                <Text truncate size="T400">
                                  {queryHighlightRegex
                                    ? highlightText(queryHighlightRegex, [name])
                                    : name}
                                </Text>
                              </Box>
                            </MenuItem>
                          </VirtualTile>
                        );
                      })}
                    </Box>
                    {selected.length > 0 && (
                      <Menu
                        style={{
                          position: 'sticky',
                          padding: config.space.S200,
                          paddingLeft: config.space.S400,
                          bottom: config.space.S400,
                          left: config.space.S400,
                          right: 0,
                          zIndex: 1,
                        }}
                        variant="Success"
                      >
                        <Box alignItems="Center" gap="400">
                          <Box grow="Yes" direction="Column">
                            {applyState.status === AsyncStatus.Error ? (
                              <Text size="T200">
                                <b>Failed to apply changes! Please try again.</b>
                              </Text>
                            ) : (
                              <Text size="T200">
                                <b>Apply when ready. ({selected.length} Selected)</b>
                              </Text>
                            )}
                          </Box>
                          <Box shrink="No" gap="200">
                            <Button
                              className={sheetCss.Pill}
                              size="300"
                              variant="Success"
                              fill="None"
                              radii="300"
                              disabled={applyingChanges}
                              onClick={resetChanges}
                            >
                              <Text size="B300">Reset</Text>
                            </Button>
                            <Button
                              className={sheetCss.Pill}
                              size="300"
                              variant="Success"
                              radii="300"
                              disabled={applyingChanges}
                              before={
                                applyingChanges && (
                                  <Spinner variant="Success" fill="Solid" size="100" />
                                )
                              }
                              onClick={handleApplyChanges}
                            >
                              <Text size="B300">Apply Changes</Text>
                            </Button>
                          </Box>
                        </Box>
                      </Menu>
                    )}
                  </Box>
                </Scroll>
              </Box>
            </Box>
          </Modal>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
