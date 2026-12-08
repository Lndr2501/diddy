import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Icon, IconButton, Icons, Spinner, Text, color, toRem } from 'folds';
import { useSetAtom } from 'jotai';
import { imageViewerAtom } from '../../../state/imageViewer';
import { bytesToSize } from '../../../utils/common';
import { saveAttachment } from '../../../utils/saveAttachment';
import type { NativeSession } from '../../../../client/nativeSession';
import type { NativeMedia } from '../../../../client/nativeTimelineView';
import { downloadNativeMedia, mediaErrorOf } from '../../../../client/nativeMedia';
import { sessionMediaCache, mediaKeyOf } from '../../../../client/nativeMediaCache';
import type { BackendThumbnail } from '../../../../client/rustBackend';

const THUMBNAIL: BackendThumbnail = { width: 800, height: 600, method: 'scale' };

type Download = { blob?: Blob; error?: string; loading: boolean };

/** Downloads a media source through the sidecar once per account and mimetype variant. */
const useNativeDownload = (
  session: NativeSession,
  media: NativeMedia,
  thumbnail: BackendThumbnail | undefined,
  enabled: boolean
): Download & { reload: () => void } => {
  const [state, setState] = useState<Download>({ loading: enabled });
  const [attempt, setAttempt] = useState(0);
  const generation = session.activeGeneration();

  useEffect(() => {
    if (!enabled || generation === undefined) return undefined;
    const cache = sessionMediaCache(session);
    const key = mediaKeyOf(String(generation), media.source, thumbnail);
    const cached = key ? cache?.get(key) : undefined;
    if (cached) {
      setState({ blob: cached, loading: false });
      return undefined;
    }
    const abort = new AbortController();
    setState({ loading: true });
    downloadNativeMedia(session, media.source, media.mimetype, {
      signal: abort.signal,
      thumbnail,
    }).then(
      (blob) => {
        if (abort.signal.aborted || session.activeGeneration() !== generation) return;
        if (key) cache?.set(key, blob);
        setState({ blob, loading: false });
      },
      (err: unknown) => {
        if (abort.signal.aborted || session.activeGeneration() !== generation) return;
        setState({ error: mediaErrorOf(err).message, loading: false });
      }
    );
    return () => abort.abort();
  }, [session, media, thumbnail, enabled, generation, attempt]);

  return { ...state, reload: () => setAttempt((n) => n + 1) };
};

const useObjectUrl = (blob: Blob | undefined): string | undefined => {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob) {
      setUrl(undefined);
      return undefined;
    }
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
};

function MediaError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <Box alignItems="Center" gap="200">
      <Text size="T300" style={{ color: color.Critical.Main }}>
        Could not load: {message}
      </Text>
      <IconButton
        size="300"
        variant="SurfaceVariant"
        radii="300"
        onClick={onRetry}
        aria-label="Retry"
      >
        <Icon src={Icons.Reload} size="100" />
      </IconButton>
    </Box>
  );
}

type Props = { session: NativeSession; media: NativeMedia; alt: string };

/** An image: a thumbnail from the sidecar, the full file in the viewer on click. */
export function NativeImage({ session, media, alt }: Props) {
  const animated = media.mimetype === 'image/gif';
  const thumbnail = animated ? undefined : THUMBNAIL;
  const download = useNativeDownload(session, media, thumbnail, true);
  const src = useObjectUrl(download.blob);
  const setViewer = useSetAtom(imageViewerAtom);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string>();
  const fullDownload = useRef<AbortController>();
  useEffect(() => () => fullDownload.current?.abort(), []);

  const open = useCallback(async () => {
    const generation = session.activeGeneration();
    if (generation === undefined) return;
    fullDownload.current?.abort();
    const controller = new AbortController();
    fullDownload.current = controller;
    setOpening(true);
    setOpenError(undefined);
    try {
      const blob = await downloadNativeMedia(session, media.source, media.mimetype, {
        signal: controller.signal,
      });
      if (!controller.signal.aborted && session.activeGeneration() === generation) {
        setViewer({ blob, alt });
      }
    } catch (err) {
      if (!controller.signal.aborted) setOpenError(mediaErrorOf(err).message);
    } finally {
      if (!controller.signal.aborted) setOpening(false);
    }
  }, [session, media, alt, setViewer]);

  const ratio = media.width && media.height ? media.width / media.height : undefined;
  const width = Math.min(media.width ?? 400, 400);
  return (
    <Box direction="Column" gap="100" alignItems="Start">
      <button
        type="button"
        onClick={open}
        disabled={opening || !src}
        aria-label={`Open image ${alt}`}
        style={{
          border: 'none',
          padding: 0,
          background: 'transparent',
          cursor: src ? 'zoom-in' : 'default',
          width: toRem(width),
          maxWidth: '100%',
          aspectRatio: ratio ? String(ratio) : undefined,
          minHeight: src ? undefined : toRem(80),
        }}
      >
        {src ? (
          <img
            src={src}
            alt={alt}
            style={{ width: '100%', borderRadius: toRem(8), display: 'block' }}
          />
        ) : (
          download.loading && <Spinner variant="Secondary" size="400" />
        )}
      </button>
      {download.error && <MediaError message={download.error} onRetry={download.reload} />}
      {openError && <MediaError message={openError} onRetry={open} />}
    </Box>
  );
}

/** Audio and video play from the downloaded file once the user asks for it (no auto download). */
export function NativePlayer({ session, media, video }: Omit<Props, 'alt'> & { video: boolean }) {
  const [wanted, setWanted] = useState(false);
  const download = useNativeDownload(session, media, undefined, wanted);
  const src = useObjectUrl(download.blob);
  if (src) {
    return video ? (
      // eslint-disable-next-line jsx-a11y/media-has-caption -- user media has no captions
      <video src={src} controls style={{ maxWidth: toRem(400), borderRadius: toRem(8) }} />
    ) : (
      // eslint-disable-next-line jsx-a11y/media-has-caption -- user media has no captions
      <audio src={src} controls />
    );
  }
  return (
    <Box alignItems="Center" gap="200">
      <IconButton
        size="300"
        variant="SurfaceVariant"
        radii="300"
        disabled={download.loading}
        onClick={() => (wanted ? download.reload() : setWanted(true))}
        aria-label={video ? 'Load video' : 'Load audio'}
      >
        {download.loading ? (
          <Spinner size="100" variant="Secondary" />
        ) : (
          <Icon src={Icons.Play} size="100" />
        )}
      </IconButton>
      <Text size="T300" truncate>
        {media.filename}
        {media.size ? ` (${bytesToSize(media.size)})` : ''}
      </Text>
      {download.error && <MediaError message={download.error} onRetry={download.reload} />}
    </Box>
  );
}

/** A file: name and size, saved to disk on request. */
export function NativeFile({ session, media }: Omit<Props, 'alt'>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const save = useCallback(async () => {
    setBusy(true);
    setError(undefined);
    try {
      const blob = await downloadNativeMedia(session, media.source, media.mimetype);
      await saveAttachment(blob, media.filename);
    } catch (err) {
      setError(mediaErrorOf(err).message);
    } finally {
      setBusy(false);
    }
  }, [session, media]);
  return (
    <Box direction="Column" gap="100" alignItems="Start">
      <Box alignItems="Center" gap="200">
        <IconButton
          size="300"
          variant="SurfaceVariant"
          radii="300"
          disabled={busy}
          onClick={save}
          aria-label={`Download ${media.filename}`}
        >
          {busy ? (
            <Spinner size="100" variant="Secondary" />
          ) : (
            <Icon src={Icons.Download} size="100" />
          )}
        </IconButton>
        <Text size="T300" truncate>
          {media.filename}
          {media.size ? ` (${bytesToSize(media.size)})` : ''}
        </Text>
      </Box>
      {error && <MediaError message={error} onRetry={save} />}
    </Box>
  );
}
