import { useEffect, useState } from 'react';
import { canonicalSessionKey } from '../../client/matrixBackendContract';
import { downloadNativeMedia } from '../../client/nativeMedia';
import { mediaBlobCache, mediaKeyOf } from '../../client/nativeMediaCache';
import type { NativeSession } from '../../client/nativeSession';
import type { BackendThumbnail } from '../../client/rustBackend';

const accountKeyOf = (session: NativeSession): string | undefined => {
  const id = session.identity();
  if (!id) return undefined;
  try {
    return canonicalSessionKey(id.homeserver, id.userId);
  } catch {
    return `${id.homeserver}\n${id.userId}`;
  }
};

/**
 * Resolves an `mxc://` URI to a short-lived `blob:` URL through the native
 * sidecar's chunked media download, backed by the per-account `mediaBlobCache`.
 * Returns `undefined` when the sidecar does not advertise media support or while loading.
 */
export const useNativeMediaUrl = (
  session: NativeSession | undefined,
  mxcUrl: string | undefined | null,
  thumbnail?: BackendThumbnail
): string | undefined => {
  const [objectUrl, setObjectUrl] = useState<string | undefined>();
  const thumbWidth = thumbnail?.width;
  const thumbHeight = thumbnail?.height;
  const thumbMethod = thumbnail?.method;

  useEffect(() => {
    if (!session || !mxcUrl || !mxcUrl.startsWith('mxc://') || !session.capabilities.media) {
      setObjectUrl(undefined);
      return undefined;
    }
    const thumb =
      thumbWidth && thumbHeight
        ? { width: thumbWidth, height: thumbHeight, method: thumbMethod }
        : undefined;
    const source = { url: mxcUrl };
    const accountKey = accountKeyOf(session);
    const cacheKey = accountKey ? mediaKeyOf(accountKey, source, thumb) : undefined;
    const cached = cacheKey ? mediaBlobCache.get(cacheKey) : undefined;

    if (cached) {
      const url = URL.createObjectURL(cached);
      setObjectUrl(url);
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
        if (controller.signal.aborted) return;
        if (cacheKey) mediaBlobCache.set(cacheKey, blob);
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      })
      .catch(() => {
        if (!controller.signal.aborted) setObjectUrl(undefined);
      });

    return () => {
      controller.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [session, mxcUrl, thumbWidth, thumbHeight, thumbMethod]);

  return objectUrl;
};
