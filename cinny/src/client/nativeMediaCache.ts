/**
 * A small memory cache of downloaded media for the chat on the native session. Keyed per account
 * (`accountMediaCacheKey`), so one account never gets bytes fetched with another's token, and
 * bounded, so scrolling a long room does not keep every picture. Tested in
 * cinny/tests/nativeMediaCache.test.cjs.
 */
import { accountMediaCacheKey } from './nativeMediaContract';
import type { BackendMediaSource, BackendThumbnail } from './rustBackend';

/** The `mxc://` URI of a source: its `url`, or the `url` inside an encrypted `file`. */
export const sourceUri = (source: BackendMediaSource): string | undefined => {
  if ('url' in source) return source.url;
  const { url } = source.file;
  return typeof url === 'string' ? url : undefined;
};

/** The cache key of one download of an account, or `undefined` when the source has no valid URI. */
export const mediaKeyOf = (
  accountKey: string,
  source: BackendMediaSource,
  thumbnail?: BackendThumbnail
): string | undefined => {
  const uri = sourceUri(source);
  if (!uri) return undefined;
  const variant = thumbnail
    ? { width: thumbnail.width, height: thumbnail.height, method: thumbnail.method ?? 'scale' }
    : undefined;
  return accountMediaCacheKey(accountKey, uri, variant) ?? undefined;
};

export class MediaBlobCache {
  private readonly entries = new Map<string, Blob>();

  private readonly limit: number;

  constructor(limit = 64) {
    this.limit = limit;
  }

  get(key: string): Blob | undefined {
    const blob = this.entries.get(key);
    if (blob) {
      // Most recently used goes last.
      this.entries.delete(key);
      this.entries.set(key, blob);
    }
    return blob;
  }

  set(key: string, blob: Blob): void {
    this.entries.delete(key);
    this.entries.set(key, blob);
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

/** The page's cache; dropped when the session changes. */
export const mediaBlobCache = new MediaBlobCache();
