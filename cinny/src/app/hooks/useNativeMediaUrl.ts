import { useEffect, useState } from 'react';
import { downloadNativeMedia } from '../../client/nativeMedia';
import { sessionMediaCache, mediaKeyOf } from '../../client/nativeMediaCache';
import type { NativeSession } from '../../client/nativeSession';
import type { BackendThumbnail } from '../../client/rustBackend';

/**
 * Resolves an `mxc://` URI to a short-lived `blob:` URL through the native
 * sidecar's chunked media download, backed by a bounded cache of blobs for this session.
 * Returns `undefined` when the sidecar does not advertise media support or while loading.
 */
export const useNativeMediaUrl = (
  session: NativeSession | undefined,
  mxcUrl: string | undefined | null,
  thumbnail?: BackendThumbnail
): string | undefined => {
  const generation = session?.activeGeneration();
  const [objectUrl, setObjectUrl] = useState<{ key: string; url: string }>();
  const thumbWidth = thumbnail?.width;
  const thumbHeight = thumbnail?.height;
  const thumbMethod = thumbnail?.method;
  const key = `${generation}|${mxcUrl}|${thumbWidth}|${thumbHeight}|${thumbMethod}`;

  useEffect(() => {
    if (
      !session ||
      generation === undefined ||
      !mxcUrl ||
      !mxcUrl.startsWith('mxc://') ||
      !session.capabilities.media
    ) {
      setObjectUrl(undefined);
      return undefined;
    }
    const thumb =
      thumbWidth && thumbHeight
        ? { width: thumbWidth, height: thumbHeight, method: thumbMethod }
        : undefined;
    const source = { url: mxcUrl };
    const cache = sessionMediaCache(session);
    const cacheKey = mediaKeyOf(String(generation), source, thumb);
    const cached = cacheKey ? cache?.get(cacheKey) : undefined;

    if (cached) {
      const url = URL.createObjectURL(cached);
      setObjectUrl({ key, url });
      return () => {
        URL.revokeObjectURL(url);
      };
    }

    const controller = new AbortController();
    let createdUrl: string | undefined;

    downloadNativeMedia(session, source, 'image/*', {
      signal: controller.signal,
      thumbnail: thumb,
    })
      .then((blob) => {
        if (controller.signal.aborted || session.activeGeneration() !== generation) return;
        if (cacheKey) cache?.set(cacheKey, blob);
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl({ key, url: createdUrl });
      })
      .catch(() => {
        if (!controller.signal.aborted) setObjectUrl(undefined);
      });

    return () => {
      controller.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [session, generation, key, mxcUrl, thumbWidth, thumbHeight, thumbMethod]);

  return objectUrl?.key === key ? objectUrl.url : undefined;
};
