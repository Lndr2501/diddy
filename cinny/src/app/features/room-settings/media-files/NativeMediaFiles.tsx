import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Box,
  Button,
  Chip,
  Icon,
  IconButton,
  Icons,
  Scroll,
  Spinner,
  Text,
  config,
} from 'folds';
import { useSetAtom } from 'jotai';
import type { NativeSession } from '../../../../client/nativeSession';
import type {
  BackendHistoryPage,
  BackendMediaSource,
  BackendThumbnail,
} from '../../../../client/rustBackend';
import { NativePager } from '../../../../client/nativePager';
import { downloadNativeMedia } from '../../../../client/nativeMedia';
import { mediaKeyOf, sessionMediaCache } from '../../../../client/nativeMediaCache';
import { mediaItemFromBackendMessage } from '../../../../client/nativeHeaderHelpers';
import { useNativePager } from '../../../hooks/useNativePager';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useCloseRoomSettings } from '../../../state/hooks/roomSettings';
import { imageViewerAtom } from '../../../state/imageViewer';
import { saveAttachment } from '../../../utils/saveAttachment';
import { bytesToSize } from '../../../utils/common';
import { FALLBACK_MIMETYPE } from '../../../utils/mimeTypes';
import {
  MEDIA_KINDS,
  MediaEncryptedFile,
  MediaItem,
  MediaKind,
  mediaOfKind,
  mergeMediaItems,
} from '../../../plugins/mediaOverview';
import * as css from './styles.css';
import { Page, PageContent, PageHeader } from '../../../components/page';

const PAGE_SIZE = 100;
const THUMBNAIL: BackendThumbnail = { width: 320, height: 320, method: 'scale' };

const mediaSourceOf = (
  mxc: string,
  file: MediaEncryptedFile | undefined
): BackendMediaSource =>
  file ? { file: file as unknown as Record<string, unknown> } : { url: mxc };

const mergeHistoryPage = (
  current: MediaItem[] | undefined,
  page: BackendHistoryPage
): MediaItem[] => {
  const found = (page.messages ?? [])
    .map(mediaItemFromBackendMessage)
    .filter((item): item is MediaItem => !!item);
  return mergeMediaItems(current ?? [], found);
};

/** True once the element has been on screen; thumbnails are only downloaded then. */
const useSeen = (): [React.RefObject<HTMLButtonElement>, boolean] => {
  const ref = useRef<HTMLButtonElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || seen) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [seen]);
  return [ref, seen];
};

type TileProps = {
  session: NativeSession;
  item: MediaItem;
  onOpen: (item: MediaItem) => void;
};

function NativeMediaTile({ session, item, onOpen }: TileProps) {
  const [ref, seen] = useSeen();
  const [src, setSrc] = useState<string>();
  const [failed, setFailed] = useState(false);

  const picture =
    item.kind === 'pictures'
      ? { mxc: item.thumbMxc ?? item.mxc, file: item.thumbMxc ? item.thumbFile : item.file }
      : item.thumbMxc && { mxc: item.thumbMxc, file: item.thumbFile };
  const pictureMime =
    item.kind === 'pictures' && !item.thumbMxc
      ? item.mimeType ?? FALLBACK_MIMETYPE
      : item.thumbMimeType ?? 'image/jpeg';

  useEffect(() => {
    if (!seen || !picture) return undefined;
    const generation = session.activeGeneration();
    if (generation === undefined) return undefined;
    const source = mediaSourceOf(picture.mxc, picture.file);
    const cache = sessionMediaCache(session);
    const key = mediaKeyOf(String(generation), source, THUMBNAIL);
    let alive = true;
    let objectUrl: string | undefined;

    const cached = key ? cache?.get(key) : undefined;
    if (cached) {
      objectUrl = URL.createObjectURL(cached);
      setSrc(objectUrl);
      return () => {
        alive = false;
        if (objectUrl) URL.revokeObjectURL(objectUrl);
      };
    }

    const abort = new AbortController();
    downloadNativeMedia(session, source, pictureMime, {
      signal: abort.signal,
      thumbnail: THUMBNAIL,
    })
      .then((blob) => {
        if (!alive || abort.signal.aborted || session.activeGeneration() !== generation) return;
        if (key) cache?.set(key, blob);
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch(() => {
        if (alive && !abort.signal.aborted) setFailed(true);
      });

    return () => {
      alive = false;
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
    // The picture is fixed per item eventId.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seen, item.eventId, session]);

  return (
    <button
      ref={ref}
      type="button"
      className={css.Tile}
      onClick={() => onOpen(item)}
      title={item.name}
      aria-label={item.kind === 'videos' ? `Video ${item.name}` : item.name}
    >
      {src && !failed ? (
        <img
          className={css.TileImage}
          src={src}
          alt=""
          loading="lazy"
          onError={() => setFailed(true)}
        />
      ) : (
        <Box className={css.TileFallback} alignItems="Center" justifyContent="Center">
          {picture && seen && !failed ? (
            <Spinner variant="Secondary" size="200" />
          ) : (
            <Icon src={item.kind === 'videos' ? Icons.Vlc : Icons.Photo} />
          )}
        </Box>
      )}
      {item.kind === 'videos' && (
        <span className={css.PlayBadge}>
          <Icon size="100" src={Icons.Play} filled />
        </span>
      )}
    </button>
  );
}

type FileRowProps = {
  session: NativeSession;
  item: MediaItem;
  onJump: (item: MediaItem) => void;
};

function NativeFileRow({ session, item, onJump }: FileRowProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  const handleDownload = async () => {
    setBusy(true);
    setError(false);
    try {
      const source = mediaSourceOf(item.mxc, item.file);
      const blob = await downloadNativeMedia(
        session,
        source,
        item.mimeType ?? FALLBACK_MIMETYPE
      );
      await saveAttachment(blob, item.name);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  const meta = [
    typeof item.size === 'number' ? bytesToSize(item.size) : undefined,
    item.ts ? new Date(item.ts).toLocaleDateString() : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Box className={css.FileRow} alignItems="Center" gap="300">
      <Icon src={Icons.File} />
      <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
        <Text size="T300" truncate>
          {item.name}
        </Text>
        <Text size="T200" priority="300" truncate>
          {error ? 'Download failed' : meta}
        </Text>
      </Box>
      <IconButton
        size="300"
        radii="300"
        variant="SurfaceVariant"
        onClick={handleDownload}
        disabled={busy}
        aria-label="Download"
      >
        {busy ? (
          <Spinner size="100" variant="Secondary" />
        ) : (
          <Icon size="100" src={Icons.Download} />
        )}
      </IconButton>
      <IconButton
        size="300"
        radii="300"
        variant="SurfaceVariant"
        onClick={() => onJump(item)}
        aria-label="Show in chat"
      >
        <Icon size="100" src={Icons.ArrowGoRight} />
      </IconButton>
    </Box>
  );
}

type NativeMediaFilesProps = {
  roomId: string;
  session: NativeSession;
  requestClose: () => void;
};

/** "Media & Files" of the room settings on the native Rust backend: pictures, videos and files. */
export function NativeMediaFiles({ roomId, session, requestClose }: NativeMediaFilesProps) {
  const setViewerImage = useSetAtom(imageViewerAtom);
  const { navigateRoom } = useRoomNavigate();
  const closeSettings = useCloseRoomSettings();
  const [kind, setKind] = useState<MediaKind>('pictures');

  const { state: pager, more, restart } = useNativePager(
    () =>
      new NativePager<BackendHistoryPage, MediaItem[]>(
        (from) =>
          session.call<BackendHistoryPage>('backend_room_history', {
            roomId,
            from,
            limit: PAGE_SIZE,
          }),
        mergeHistoryPage,
        (page) => page.prevBatch
      ),
    [session, roomId]
  );

  const items = pager.data ?? [];
  const loading = pager.status === 'loading' || pager.status === 'loadingMore';
  const done = pager.status === 'ready' && !pager.hasMore;
  const error = pager.status === 'error';

  const jumpTo = useCallback(
    (item: MediaItem) => {
      closeSettings();
      navigateRoom(roomId, item.eventId);
    },
    [closeSettings, navigateRoom, roomId]
  );

  const openItem = useCallback(
    async (item: MediaItem) => {
      if (item.kind !== 'pictures') {
        jumpTo(item);
        return;
      }
      try {
        const source = mediaSourceOf(item.mxc, item.file);
        const blob = await downloadNativeMedia(
          session,
          source,
          item.mimeType ?? FALLBACK_MIMETYPE
        );
        setViewerImage({ blob, alt: item.name });
      } catch {
        jumpTo(item);
      }
    },
    [jumpTo, session, setViewerImage]
  );

  const shown = mediaOfKind(items, kind);
  const empty = {
    pictures: 'No pictures found yet.',
    videos: 'No videos found yet.',
    files: 'No files found yet.',
  }[kind];

  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              Media & Files
            </Text>
          </Box>
          <Box shrink="No">
            <IconButton onClick={requestClose} variant="Surface" aria-label="Close">
              <Icon src={Icons.Cross} />
            </IconButton>
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent>
            <Box direction="Column" gap="400">
              <Box gap="200" wrap="Wrap" role="tablist">
                {MEDIA_KINDS.map((entry) => (
                  <Chip
                    key={entry.kind}
                    role="tab"
                    aria-selected={kind === entry.kind}
                    variant={kind === entry.kind ? 'Primary' : 'SurfaceVariant'}
                    radii="Pill"
                    size="400"
                    outlined={kind !== entry.kind}
                    onClick={() => setKind(entry.kind)}
                  >
                    <Text size="B300">
                      {`${entry.label} (${mediaOfKind(items, entry.kind).length})`}
                    </Text>
                  </Chip>
                ))}
              </Box>
              {kind === 'files' ? (
                <Box direction="Column" gap="100">
                  {shown.map((item) => (
                    <NativeFileRow
                      key={item.eventId}
                      session={session}
                      item={item}
                      onJump={jumpTo}
                    />
                  ))}
                </Box>
              ) : (
                <div className={css.Grid}>
                  {shown.map((item) => (
                    <NativeMediaTile
                      key={item.eventId}
                      session={session}
                      item={item}
                      onOpen={openItem}
                    />
                  ))}
                </div>
              )}
              <Box
                direction="Column"
                alignItems="Center"
                gap="200"
                style={{ padding: config.space.S300 }}
              >
                {shown.length === 0 && !loading && (
                  <Text size="T300" priority="300">
                    {empty}
                  </Text>
                )}
                {error && (
                  <Text size="T300" style={{ color: 'var(--tc-critical-normal, #e5484d)' }}>
                    Could not load older messages.
                  </Text>
                )}
                {loading && <Spinner variant="Secondary" />}
                {!loading && pager.hasMore && (
                  <Button
                    size="300"
                    variant="Secondary"
                    fill="Soft"
                    radii="300"
                    onClick={() => {
                      if (error) restart();
                      else more();
                    }}
                  >
                    <Text size="B300">Load older</Text>
                  </Button>
                )}
                {!loading && error && !pager.hasMore && (
                  <Button
                    size="300"
                    variant="Secondary"
                    fill="Soft"
                    radii="300"
                    onClick={restart}
                  >
                    <Text size="B300">Retry</Text>
                  </Button>
                )}
                {done && shown.length > 0 && (
                  <Text size="T200" priority="300">
                    That is everything in this room.
                  </Text>
                )}
              </Box>
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
