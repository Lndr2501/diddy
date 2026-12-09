import React, { FormEventHandler, useCallback, useMemo, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Avatar, Box, Button, Chip, Header, Icon, Icons, Spinner, Text, color, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { useNativeAvatarUrl, useNativeRoomListState } from '../../hooks/useNativeRoomList';
import { useNativePager } from '../../hooks/useNativePager';
import { NativePager } from '../../../client/nativePager';
import {
  SearchGroup,
  appendSearchGroups,
  groupSearchHits,
  highlightParts,
  searchNativeMessages,
  searchableRoomIds,
} from '../../../client/nativeDirectory';
import { roomDisplayName } from '../../../client/nativeRoomListStore';
import { parseRoomsSearchParam } from '../../../client/nativeHeaderHelpers';
import type { BackendRoom, BackendSearchHit, BackendSearchPage } from '../../../client/rustBackend';
import { formatNativeError } from '../../../client/nativeErrorText';
import { PageHero, PageHeroEmpty, PageHeroSection } from '../../components/page';
import { SequenceCard } from '../../components/sequence-card';
import { RoomAvatar } from '../../components/room-avatar';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { SearchInput } from '../message-search/SearchInput';
import { getDirectRoomPath, getHomeRoomPath } from '../../pages/pathUtils';
import { getMxIdLocalPart } from '../../utils/matrix';
import { BreakWord } from '../../styles/Text.css';

type SearchData = { groups: SearchGroup[]; highlights: string[]; seen: Set<string> };

const mergePage = (data: SearchData | undefined, page: BackendSearchPage): SearchData => {
  const seen = data?.seen ?? new Set<string>();
  const groups = appendSearchGroups(data?.groups ?? [], groupSearchHits(page.results, seen));
  const highlights = Array.from(new Set([...(data?.highlights ?? []), ...page.highlights]));
  return { groups, highlights, seen };
};

function HighlightedText({ text, highlights }: { text: string; highlights: string[] }) {
  return (
    <Text size="T300" className={BreakWord} style={{ whiteSpace: 'pre-wrap' }}>
      {highlightParts(text, highlights).map((part, index) =>
        part.match ? (
          // eslint-disable-next-line react/no-array-index-key
          <mark key={index}>{part.text}</mark>
        ) : (
          // eslint-disable-next-line react/no-array-index-key
          <React.Fragment key={index}>{part.text}</React.Fragment>
        )
      )}
    </Text>
  );
}

function GroupRoomAvatar({ room }: { room: BackendRoom | undefined }) {
  const src = useNativeAvatarUrl(room?.avatarUrl, 32);
  return (
    <Avatar size="200" radii="300">
      <RoomAvatar
        roomId={room?.roomId ?? ''}
        src={src}
        alt={room ? roomDisplayName(room) : ''}
        renderFallback={() => <Icon size="100" src={room?.isDirect ? Icons.User : Icons.Hash} filled />}
      />
    </Avatar>
  );
}

type ResultGroupProps = {
  group: SearchGroup;
  room: BackendRoom | undefined;
  highlights: string[];
  onOpen: (roomId: string, eventId?: string) => void;
};
function ResultGroup({ group, room, highlights, onOpen }: ResultGroupProps) {
  const { t } = useTranslation();
  return (
    <Box direction="Column" gap="200">
      <Header size="300">
        <Box grow="Yes" alignItems="Center" gap="200">
          <GroupRoomAvatar room={room} />
          <Text size="H4" truncate>
            {room ? roomDisplayName(room) : t('nativeBackend.search.unknownRoom')}
          </Text>
        </Box>
        <Chip variant="Surface" radii="Pill" onClick={() => onOpen(group.roomId)}>
          <Text size="B300">{t('nativeBackend.search.openRoom')}</Text>
        </Chip>
      </Header>
      <Box direction="Column" gap="100">
        {group.hits.map((hit: BackendSearchHit) => (
          <SequenceCard
            key={`${hit.originalEventId ?? hit.eventId}`}
            variant="SurfaceVariant"
            direction="Column"
            gap="100"
            style={{ padding: config.space.S300, cursor: 'pointer' }}
            role="button"
            tabIndex={0}
            onClick={() => onOpen(group.roomId, hit.originalEventId ?? hit.eventId ?? undefined)}
            onKeyDown={(evt: React.KeyboardEvent) => {
              if (evt.key === 'Enter') onOpen(group.roomId, hit.originalEventId ?? hit.eventId ?? undefined);
            }}
          >
            <Box gap="200" alignItems="Baseline">
              <Text size="T300" priority="400" truncate>
                <b>{hit.sender ? getMxIdLocalPart(hit.sender) ?? hit.sender : ''}</b>
              </Text>
              {hit.timestampMs !== null && (
                <Text size="T200" priority="300">
                  {new Date(hit.timestampMs).toLocaleString()}
                </Text>
              )}
              {hit.edited && (
                <Text size="T200" priority="300">
                  {t('nativeBackend.search.edited')}
                </Text>
              )}
            </Box>
            <HighlightedText text={hit.body ?? ''} highlights={highlights} />
          </SequenceCard>
        ))}
      </Box>
    </Box>
  );
}

type NativeMessageSearchProps = {
  /** The rooms of this page (Home or one space). All joined rooms without it. */
  scopeRoomIds?: readonly string[];
  /** Name of the scope for the switch ("Home", the space's name). */
  scopeName?: string;
};

/** Message search on the native session: the server's `/search`, grouped by room. */
export function NativeMessageSearch({ scopeRoomIds, scopeName }: NativeMessageSearchProps) {
  const { t } = useTranslation();
  const session = useNativeSession();
  const state = useNativeRoomListState();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const searchInputRef = useRef<HTMLInputElement>(null);

  const term = searchParams.get('term')?.trim() ?? '';
  const roomsParam = searchParams.get('rooms');
  const filteredRoomIds = useMemo(() => parseRoomsSearchParam(roomsParam), [roomsParam]);
  const hasRoomFilter = filteredRoomIds.length > 0;
  const effectiveScopeRoomIds = hasRoomFilter ? filteredRoomIds : scopeRoomIds;
  const effectiveScopeName = useMemo(() => {
    if (!hasRoomFilter) return scopeName;
    if (filteredRoomIds.length === 1) {
      const target = state?.roomsById[filteredRoomIds[0]];
      return target ? roomDisplayName(target) : filteredRoomIds[0];
    }
    return `${filteredRoomIds.length} rooms`;
  }, [hasRoomFilter, filteredRoomIds, scopeName, state?.roomsById]);
  const global = searchParams.get('global') === 'true' || !effectiveScopeRoomIds;
  const order = searchParams.get('order') === 'rank' ? 'rank' : 'recent';

  const rooms = useMemo(
    () => state?.roomIds.map((id) => state.roomsById[id]).filter((room): room is BackendRoom => !!room) ?? [],
    [state?.roomIds, state?.roomsById]
  );
  const { roomIds, encrypted } = useMemo(
    () => searchableRoomIds(rooms, global ? undefined : effectiveScopeRoomIds),
    [rooms, global, effectiveScopeRoomIds]
  );

  const { state: pager, more, restart } = useNativePager(() => {
    if (!session || !term || roomIds.length === 0) return undefined;
    return new NativePager<BackendSearchPage, SearchData>(
      (nextBatch) => searchNativeMessages(session, { term, roomIds, order, nextBatch }),
      mergePage,
      (page) => page.nextBatch
    );
  }, [session, term, order, roomIds]);

  const update = useCallback(
    (change: (params: URLSearchParams) => void) =>
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        change(next);
        return next;
      }),
    [setSearchParams]
  );
  const handleSearch = (value: string) => update((p) => p.set('term', value));
  const handleReset = () => {
    if (searchInputRef.current) searchInputRef.current.value = '';
    update((p) => p.delete('term'));
  };
  const handleGlobal: FormEventHandler = (evt) => {
    evt.preventDefault();
    update((p) => (global ? p.delete('global') : p.set('global', 'true')));
  };

  const handleOpen = (roomId: string, eventId?: string) => {
    const direct = state?.directRoomIds.has(roomId);
    navigate(direct ? getDirectRoomPath(roomId, eventId) : getHomeRoomPath(roomId, eventId));
  };

  const groups = pager.data?.groups ?? [];
  const loading = pager.status === 'loading';
  const searched = !!term && roomIds.length > 0;

  return (
    <Box direction="Column" gap="700">
      <Box direction="Column" gap="300">
        <SearchInput
          active={!!term}
          loading={loading}
          searchInputRef={searchInputRef}
          onSearch={handleSearch}
          onReset={handleReset}
        />
        <Box gap="200" wrap="Wrap" alignItems="Center">
          <Chip
            variant={order === 'recent' ? 'Primary' : 'SurfaceVariant'}
            radii="Pill"
            aria-pressed={order === 'recent'}
            onClick={() => update((p) => p.delete('order'))}
          >
            <Text size="B300">{t('nativeBackend.search.orderRecent')}</Text>
          </Chip>
          <Chip
            variant={order === 'rank' ? 'Primary' : 'SurfaceVariant'}
            radii="Pill"
            aria-pressed={order === 'rank'}
            onClick={() => update((p) => p.set('order', 'rank'))}
          >
            <Text size="B300">{t('nativeBackend.search.orderRank')}</Text>
          </Chip>
          {effectiveScopeRoomIds && (
            <Chip
              variant={global ? 'Primary' : 'SurfaceVariant'}
              radii="Pill"
              aria-pressed={global}
              onClick={handleGlobal}
            >
              <Text size="B300">{t('nativeBackend.search.allRooms')}</Text>
            </Chip>
          )}
        </Box>
        <Text size="T200" priority="300">
          {global || !effectiveScopeName
            ? t('nativeBackend.search.scopeAll')
            : t('nativeBackend.search.scopeIn', { name: effectiveScopeName })}
        </Text>
        {encrypted > 0 && (
          <Box
            className={ContainerColor({ variant: 'Warning' })}
            style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
            alignItems="Center"
            gap="200"
          >
            <Icon size="200" src={Icons.Info} />
            <Text size="T300">{t('nativeBackend.search.encryptedNote', { count: encrypted })}</Text>
          </Box>
        )}
      </Box>

      {!term && (
        <PageHeroEmpty>
          <PageHeroSection>
            <PageHero
              icon={<Icon size="600" src={Icons.Message} />}
              title={t('nativeBackend.search.emptyTitle')}
              subTitle={t('nativeBackend.search.emptyText')}
            />
          </PageHeroSection>
        </PageHeroEmpty>
      )}

      {term && roomIds.length === 0 && (
        <Text size="T300" priority="300">
          {t('nativeBackend.search.noRooms')}
        </Text>
      )}

      {searched && pager.status === 'ready' && groups.length === 0 && !pager.hasMore && (
        <Box
          className={ContainerColor({ variant: 'Warning' })}
          style={{ padding: config.space.S300, borderRadius: config.radii.R400 }}
          alignItems="Center"
          gap="200"
        >
          <Icon size="200" src={Icons.Info} />
          <Text>{t('nativeBackend.search.noResults', { term })}</Text>
        </Box>
      )}

      {groups.length > 0 && (
        <Box direction="Column" gap="500">
          <Text size="H5">{t('nativeBackend.search.resultsFor', { term })}</Text>
          {groups.map((group) => (
            <ResultGroup
              key={group.roomId}
              group={group}
              room={state?.roomsById[group.roomId]}
              highlights={pager.data?.highlights ?? []}
              onOpen={handleOpen}
            />
          ))}
        </Box>
      )}

      {searched && pager.hasMore && (
        <Box justifyContent="Center">
          <Button
            variant="Secondary"
            fill="Soft"
            disabled={pager.status === 'loadingMore'}
            before={pager.status === 'loadingMore' ? <Spinner size="100" variant="Secondary" /> : undefined}
            onClick={more}
          >
            <Text size="B400">{t('nativeBackend.search.more')}</Text>
          </Button>
        </Box>
      )}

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
          <Text size="T300" style={{ color: color.Critical.Main }}>
            {t('nativeBackend.search.failed', { message: formatNativeError(pager.error) })}
          </Text>
          <Button variant="Critical" fill="Soft" size="300" onClick={pager.hasMore ? more : restart}>
            <Text size="B300">{t('nativeBackend.retry')}</Text>
          </Button>
        </Box>
      )}
    </Box>
  );
}
