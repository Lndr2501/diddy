import React, { useEffect, useMemo, useState } from 'react';
import { Box, Chip, Icon, IconButton, Icons, Scroll, Text, config } from 'folds';
import {
  Page,
  PageContent,
  PageContentCenter,
  PageHeader,
  PageHeroEmpty,
} from '../../../components/page';
import { SequenceCard } from '../../../components/sequence-card';
import { Time } from '../../../components/message';
import { BackRouteHandler } from '../../../components/BackRouteHandler';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { useNativeRoomListState } from '../../../hooks/useNativeRoomList';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useSavedMessages } from '../../../hooks/useSavedMessages';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { SavedMessage } from '../../../utils/savedMessages';
import type { NativeSession } from '../../../../client/nativeSession';
import type { BackendRoom, BackendRoomMember } from '../../../../client/rustBackend';
import { roomDisplayName } from '../../../../client/nativeRoomListStore';
import { sharedNativeTimeline } from '../../../../client/nativeRoomTimeline';
import {
  NativeSavedMessageLookupResult,
  loadNativeSavedMessage,
  nativeSavedMessagePreview,
} from '../../../../client/nativeSavedMessages';
import { fetchNativeRoomMembers } from '../../../../client/nativeRoomSettings';

type NativeSavedItemProps = {
  session: NativeSession;
  item: SavedMessage;
  room: BackendRoom;
  senderNameOf: (roomId: string, userId: string) => string;
  hour24Clock: boolean;
  dateFormatString: string;
  onOpen: () => void;
  onRemove: () => void;
};

function NativeSavedItemLoaded({
  session,
  item,
  room,
  senderNameOf,
  hour24Clock,
  dateFormatString,
  onOpen,
  onRemove,
}: NativeSavedItemProps) {
  const [result, setResult] = useState<NativeSavedMessageLookupResult | undefined>(undefined);

  useEffect(() => {
    let active = true;
    const cached = sharedNativeTimeline(session).getState().messagesByRoom[item.room_id];
    setResult(undefined);
    loadNativeSavedMessage(session, item.room_id, item.event_id, cached)
      .then((res) => {
        if (active) setResult(res);
      })
      .catch(() => {
        if (active) setResult({ status: 'unavailable' });
      });
    return () => {
      active = false;
    };
  }, [session, item.room_id, item.event_id]);

  const name = roomDisplayName(room);
  let sender = '';
  let preview = 'Loading...';
  let ts = item.saved_ts;
  let missing = false;
  let hasTimestamp = false;

  if (result?.status === 'missing') {
    missing = true;
    preview = 'This message is gone (deleted, or no longer available to you).';
  } else if (result?.status === 'unavailable') {
    preview = 'Saved message (open room to view).';
  } else if (result?.status === 'found') {
    const msg = result.message;
    sender = senderNameOf(item.room_id, msg.sender);
    preview = nativeSavedMessagePreview(msg);
    ts = msg.timestampMs ?? item.saved_ts;
    hasTimestamp = true;
  }

  return (
    <SequenceCard
      style={{ padding: config.space.S400 }}
      variant="SurfaceVariant"
      direction="Column"
      gap="200"
    >
      <Box gap="200" alignItems="Center">
        <Box grow="Yes" direction="Column">
          <Text size="T300" priority="300" truncate>
            {sender ? `${sender} in ${name}` : name}
          </Text>
        </Box>
        {!missing && hasTimestamp && (
          <Time ts={ts} hour24Clock={hour24Clock} dateFormatString={dateFormatString} />
        )}
      </Box>
      <Text size="T400" priority={missing ? '300' : '400'} style={{ whiteSpace: 'pre-wrap' }}>
        {preview.length > 300 ? `${preview.slice(0, 300)}...` : preview}
      </Text>
      <Box gap="200">
        {!missing && (
          <Chip variant="Primary" radii="Pill" onClick={onOpen}>
            <Text size="B300">Open</Text>
          </Chip>
        )}
        <Chip variant="Secondary" radii="Pill" onClick={onRemove}>
          <Text size="B300">Remove from saved</Text>
        </Chip>
      </Box>
    </SequenceCard>
  );
}

function NativeSavedItem(
  props: Omit<NativeSavedItemProps, 'room'> & { room?: BackendRoom }
) {
  const { room, item, onRemove } = props;
  if (!room) {
    return (
      <SequenceCard
        style={{ padding: config.space.S400 }}
        variant="SurfaceVariant"
        direction="Column"
        gap="200"
      >
        <Text size="T400" priority="300">
          This message is in a room you are not in any more, so it cannot be shown.
        </Text>
        <Box>
          <Chip variant="Secondary" radii="Pill" onClick={onRemove}>
            <Text size="B300">Remove from saved</Text>
          </Chip>
        </Box>
      </SequenceCard>
    );
  }
  return <NativeSavedItemLoaded {...props} item={item} room={room} />;
}

export function NativeSaved() {
  const session = useNativeSession();
  const roomListState = useNativeRoomListState();
  const screenSize = useScreenSizeContext();
  const { navigateRoom } = useRoomNavigate();
  const { state, remove } = useSavedMessages();
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  const [membersByRoom, setMembersByRoom] = useState<
    Record<string, ReadonlyMap<string, BackendRoomMember>>
  >({});

  const items = useMemo(
    () =>
      state.saved.map((item) => ({
        item,
        room: roomListState?.roomsById[item.room_id],
      })),
    [roomListState?.roomsById, state.saved]
  );

  const uniqueRoomIdsKey = useMemo(
    () =>
      Array.from(
        new Set(items.filter((entry) => !!entry.room).map((entry) => entry.item.room_id))
      )
        .sort()
        .join('\u0000'),
    [items]
  );

  useEffect(() => {
    if (!session || !uniqueRoomIdsKey) return undefined;
    let active = true;
    const roomIds = uniqueRoomIdsKey.split('\u0000').filter(Boolean);
    Promise.all(
      roomIds.map(async (roomId) => {
        try {
          const list = await fetchNativeRoomMembers(session, roomId);
          const map = new Map<string, BackendRoomMember>();
          list.forEach((member) => map.set(member.userId, member));
          return [roomId, map] as const;
        } catch {
          return undefined;
        }
      })
    ).then((entries) => {
      if (!active) return;
      const next: Record<string, ReadonlyMap<string, BackendRoomMember>> = {};
      entries.forEach((entry) => {
        if (!entry) return;
        const [roomId, map] = entry;
        next[roomId] = map;
      });
      setMembersByRoom(next);
    });
    return () => {
      active = false;
    };
  }, [session, uniqueRoomIdsKey]);

  const senderNameOf = (roomId: string, userId: string): string => {
    const memberName = membersByRoom[roomId]?.get(userId)?.displayName?.trim();
    if (memberName) return memberName;
    return getMxIdLocalPart(userId) ?? userId;
  };

  if (!session) return null;

  return (
    <Page>
      <PageHeader balance>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" basis="No">
            {screenSize === ScreenSize.Mobile && (
              <BackRouteHandler>
                {(onBack) => (
                  <IconButton onClick={onBack}>
                    <Icon src={Icons.ArrowLeft} />
                  </IconButton>
                )}
              </BackRouteHandler>
            )}
          </Box>
          <Box alignItems="Center" gap="200">
            {screenSize !== ScreenSize.Mobile && <Icon size="400" src={Icons.Bookmark} />}
            <Text size="H3" truncate>
              Saved
            </Text>
          </Box>
          <Box grow="Yes" basis="No" />
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent>
            <PageContentCenter>
              <Box direction="Column" gap="200">
                <span data-spacing-node />
                {items.length === 0 && (
                  <PageHeroEmpty>
                    <Text size="H5" align="Center">
                      No saved messages
                    </Text>
                    <Text size="T300" align="Center" priority="300">
                      Click the bookmark button on a message to save it. Your list is the same on
                      all your devices.
                    </Text>
                  </PageHeroEmpty>
                )}
                {items.map(({ item, room }) => (
                  <NativeSavedItem
                    key={`${item.room_id}${item.event_id}`}
                    session={session}
                    item={item}
                    room={room}
                    senderNameOf={senderNameOf}
                    hour24Clock={hour24Clock}
                    dateFormatString={dateFormatString}
                    onOpen={() => navigateRoom(item.room_id, item.event_id)}
                    onRemove={() => {
                      remove([item]).catch(() => {
                        // eslint-disable-next-line no-alert
                        window.alert('Could not remove this bookmark. Please try again.');
                      });
                    }}
                  />
                ))}
              </Box>
            </PageContentCenter>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
