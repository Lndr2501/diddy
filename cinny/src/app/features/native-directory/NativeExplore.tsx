import React, { FormEventHandler, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Avatar,
  Box,
  Button,
  Icon,
  IconButton,
  Icons,
  Input,
  Scroll,
  Spinner,
  Text,
  color,
  config,
} from 'folds';
import { useTranslation } from 'react-i18next';
import {
  Page,
  PageContent,
  PageContentCenter,
  PageHeader,
  PageHero,
  PageHeroEmpty,
  PageHeroSection,
} from '../../components/page';
import { BackRouteHandler } from '../../components/BackRouteHandler';
import { SequenceCard } from '../../components/sequence-card';
import { RoomAvatar } from '../../components/room-avatar';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { BreakWord } from '../../styles/Text.css';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useNativeSession } from '../../hooks/useMatrixSession';
import {
  useNativeAvatarUrl,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../hooks/useNativeRoomList';
import { useNativePager } from '../../hooks/useNativePager';
import { useAlive } from '../../hooks/useAlive';
import { NativePager } from '../../../client/nativePager';
import {
  fetchNativePublicRooms,
  mergePublicRooms,
  normalizeServerName,
  publicRoomJoinTarget,
  publicRoomJoinable,
  publicRoomTitle,
} from '../../../client/nativeDirectory';
import { formatNativeError } from '../../../client/nativeErrorText';
import type { BackendPublicRoom, BackendPublicRoomsPage } from '../../../client/rustBackend';
import { getDirectRoomPath, getHomeRoomPath, getSpacePath } from '../../pages/pathUtils';

function DirectoryAvatar({ room }: { room: BackendPublicRoom }) {
  const src = useNativeAvatarUrl(room.avatarUrl, 48);
  return (
    <Avatar size="400" radii="400">
      <RoomAvatar
        roomId={room.roomId}
        src={src}
        alt={publicRoomTitle(room)}
        renderFallback={() => (
          <Icon size="200" src={room.roomType === 'm.space' ? Icons.Space : Icons.Hash} filled />
        )}
      />
    </Avatar>
  );
}

type DirectoryRowProps = {
  room: BackendPublicRoom;
  joined: boolean;
  /** The server whose directory listed the room; asked first when joining. */
  server?: string;
};
function DirectoryRow({ room, joined, server }: DirectoryRowProps) {
  const { t } = useTranslation();
  const store = useNativeRoomListStore();
  const state = useNativeRoomListState();
  const navigate = useNavigate();
  const alive = useAlive();
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string>();
  const isSpace = room.roomType === 'm.space';

  const open = (roomId: string) => {
    if (isSpace) navigate(getSpacePath(roomId));
    else if (state?.directRoomIds.has(roomId)) navigate(getDirectRoomPath(roomId));
    else navigate(getHomeRoomPath(roomId));
  };

  const join = async () => {
    if (!store || joining) return;
    setJoining(true);
    setError(undefined);
    try {
      const roomId = await store.joinRoom(publicRoomJoinTarget(room), server ? [server] : []);
      if (alive()) open(roomId);
    } catch (err) {
      if (alive()) setError(formatNativeError(err));
    } finally {
      if (alive()) setJoining(false);
    }
  };

  return (
    <SequenceCard
      variant="SurfaceVariant"
      direction="Column"
      gap="200"
      style={{ padding: config.space.S400 }}
    >
      <Box gap="300" alignItems="Center">
        <DirectoryAvatar room={room} />
        <Box grow="Yes" direction="Column" gap="100" style={{ minWidth: 0 }}>
          <Text size="H5" truncate>
            {publicRoomTitle(room)}
          </Text>
          <Text size="T200" priority="300" truncate>
            {[
              room.canonicalAlias,
              t('nativeBackend.explore.members', { count: room.numJoinedMembers }),
            ]
              .filter(Boolean)
              .join(' · ')}
          </Text>
        </Box>
        {joined ? (
          <Button size="300" variant="Secondary" fill="Soft" onClick={() => open(room.roomId)}>
            <Text size="B300">{t('nativeBackend.explore.open')}</Text>
          </Button>
        ) : (
          <Button
            size="300"
            variant="Primary"
            disabled={joining || !publicRoomJoinable(room)}
            before={joining ? <Spinner size="100" variant="Primary" fill="Solid" /> : undefined}
            onClick={join}
          >
            <Text size="B300">
              {publicRoomJoinable(room)
                ? t('nativeBackend.explore.join')
                : t('nativeBackend.explore.inviteOnly')}
            </Text>
          </Button>
        )}
      </Box>
      {room.topic && (
        <Text size="T300" priority="300" className={BreakWord} style={{ whiteSpace: 'pre-wrap' }}>
          {room.topic.length > 280 ? `${room.topic.slice(0, 280)}…` : room.topic}
        </Text>
      )}
      {error && (
        <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
          {error}
        </Text>
      )}
    </SequenceCard>
  );
}

/** The public room directory of the own or another server, with a filter and Join, on the native session. */
export function NativeExplore() {
  const { t } = useTranslation();
  const session = useNativeSession();
  const state = useNativeRoomListState();
  const screenSize = useScreenSizeContext();
  const serverRef = useRef<HTMLInputElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState<{ server?: string; filter?: string; run: number }>({ run: 0 });
  const [invalidServer, setInvalidServer] = useState(false);

  const { state: pager, more, restart } = useNativePager(() => {
    if (!session) return undefined;
    return new NativePager<BackendPublicRoomsPage, BackendPublicRoom[]>(
      (since) => fetchNativePublicRooms(session, query, since),
      (rooms, page) => mergePublicRooms(rooms ?? [], page.chunk),
      (page) => page.nextBatch
    );
  }, [session, query.server, query.filter, query.run]);

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const typed = serverRef.current?.value.trim() ?? '';
    const server = normalizeServerName(typed);
    if (typed && !server) {
      setInvalidServer(true);
      return;
    }
    setInvalidServer(false);
    setQuery((prev) => ({
      server,
      filter: filterRef.current?.value.trim() || undefined,
      run: prev.run + 1,
    }));
  };

  const rooms = pager.data ?? [];
  const loading = pager.status === 'loading' || pager.status === 'idle';

  return (
    <Page>
      <PageHeader balance>
        <Box grow="Yes" alignItems="Center" gap="200">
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
          <Box justifyContent="Center" alignItems="Center" gap="200">
            {screenSize !== ScreenSize.Mobile && <Icon size="400" src={Icons.Explore} />}
            <Text size="H3" truncate>
              {t('nativeBackend.area.explore')}
            </Text>
          </Box>
          <Box grow="Yes" basis="No" />
        </Box>
      </PageHeader>
      <Box style={{ position: 'relative' }} grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent>
            <PageContentCenter>
              <Box direction="Column" gap="600">
                <Box as="form" direction="Column" gap="300" onSubmit={handleSubmit}>
                  <Box direction="Column" gap="100">
                    <Text size="L400">{t('nativeBackend.explore.server')}</Text>
                    <Input
                      ref={serverRef}
                      name="serverInput"
                      size="500"
                      variant="Background"
                      placeholder={t('nativeBackend.explore.serverPlaceholder')}
                      autoComplete="off"
                      autoCapitalize="off"
                      spellCheck={false}
                    />
                    {invalidServer && (
                      <Text size="T200" style={{ color: color.Critical.Main }}>
                        {t('nativeBackend.explore.invalidServer')}
                      </Text>
                    )}
                  </Box>
                  <Box direction="Column" gap="100">
                    <Text size="L400">{t('nativeBackend.explore.filter')}</Text>
                    <Input
                      ref={filterRef}
                      name="filterInput"
                      size="500"
                      variant="Background"
                      placeholder={t('nativeBackend.explore.filterPlaceholder')}
                      autoComplete="off"
                      before={<Icon size="200" src={Icons.Search} />}
                    />
                  </Box>
                  <Box>
                    <Button type="submit" variant="Primary" disabled={loading}>
                      <Text size="B400">{t('nativeBackend.explore.search')}</Text>
                    </Button>
                  </Box>
                </Box>

                {loading && (
                  <Box justifyContent="Center">
                    <Spinner size="600" variant="Secondary" />
                  </Box>
                )}

                {pager.status === 'error' && (
                  <Box
                    className={ContainerColor({ variant: 'Critical' })}
                    style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
                    direction="Column"
                    gap="200"
                  >
                    <Text size="T300">
                      {t('nativeBackend.explore.failed', { message: formatNativeError(pager.error) })}
                    </Text>
                    <Box>
                      <Button
                        variant="Critical"
                        fill="Soft"
                        size="300"
                        onClick={pager.hasMore ? more : restart}
                      >
                        <Text size="B300">{t('nativeBackend.retry')}</Text>
                      </Button>
                    </Box>
                  </Box>
                )}

                {pager.status === 'ready' && rooms.length === 0 && (
                  <PageHeroEmpty>
                    <PageHeroSection>
                      <PageHero
                        icon={<Icon size="600" src={Icons.Explore} />}
                        title={t('nativeBackend.explore.emptyTitle')}
                        subTitle={t('nativeBackend.explore.emptyText')}
                      />
                    </PageHeroSection>
                  </PageHeroEmpty>
                )}

                {rooms.length > 0 && (
                  <Box direction="Column" gap="200">
                    {rooms.map((room) => (
                      <DirectoryRow
                        key={room.roomId}
                        room={room}
                        server={query.server}
                        joined={!!state?.roomsById[room.roomId]}
                      />
                    ))}
                  </Box>
                )}

                {pager.hasMore && pager.status !== 'error' && (
                  <Box justifyContent="Center">
                    <Button
                      variant="Secondary"
                      fill="Soft"
                      disabled={pager.status === 'loadingMore'}
                      before={
                        pager.status === 'loadingMore' ? (
                          <Spinner size="100" variant="Secondary" />
                        ) : undefined
                      }
                      onClick={more}
                    >
                      <Text size="B400">{t('nativeBackend.explore.more')}</Text>
                    </Button>
                  </Box>
                )}
              </Box>
            </PageContentCenter>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
