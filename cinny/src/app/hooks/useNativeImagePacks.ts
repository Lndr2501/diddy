import { useEffect, useMemo, useState } from 'react';
import { ImagePack } from '../plugins/custom-emoji';
import type { PackContent } from '../plugins/custom-emoji';
import { NativePackSource, loadNativePacks } from '../../client/nativeImagePacks';
import type { NativeSession } from '../../client/nativeSession';

/**
 * The custom emoji and sticker packs of a room on the native session: the user's own, the room's
 * and the globally enabled ones, read through the sidecar. Empty while loading or when the
 * session has none.
 */
export const useNativeImagePacks = (
  session: NativeSession | undefined,
  roomId: string
): ImagePack[] => {
  const [sources, setSources] = useState<NativePackSource[]>([]);
  const userId = session?.identity()?.userId;

  useEffect(() => {
    if (!session || !userId) {
      setSources([]);
      return undefined;
    }
    let active = true;
    // Read once per room: a pack edited meanwhile shows when the room is opened again.
    loadNativePacks(session, userId, roomId)
      .then((next) => {
        if (active) setSources(next);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [session, userId, roomId]);

  return useMemo(
    () => sources.map((source) => new ImagePack(source.id, source.content as PackContent, undefined)),
    [sources]
  );
};
