import { getImageInfo } from '../../../utils/matrix';
import { loadImageElement } from '../../../utils/dom';
import { downloadNativeMedia } from '../../../../client/nativeMedia';
import type { NativeSession } from '../../../../client/nativeSession';
import type { NativeRoomTimeline } from '../../../../client/nativeRoomTimeline';
import type { ReplyTarget } from '../../../../client/nativeRelations';
import type { PickedSticker } from './NativeComposer';

/** The size and type of a sticker: from its pack when the pack says them, else from the image. */
const stickerInfo = async (
  session: NativeSession,
  sticker: PickedSticker
): Promise<Record<string, unknown>> => {
  const known = sticker.info ?? {};
  if (typeof known.w === 'number' && typeof known.h === 'number') return known;
  try {
    const blob = await downloadNativeMedia(session, { url: sticker.mxc }, 'image/*');
    const url = URL.createObjectURL(blob);
    try {
      return { ...known, ...getImageInfo(await loadImageElement(url), blob) };
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    // A sticker without its size is still a sticker.
    return known;
  }
};

/**
 * Sends a sticker (`m.sticker`, the same content the JS composer sends) into the room or, with a
 * thread target, its thread. A failed send stays in the timeline as "Not sent" with a retry.
 */
export const sendNativeSticker = async (
  session: NativeSession,
  timeline: NativeRoomTimeline,
  roomId: string,
  sticker: PickedSticker,
  reply?: ReplyTarget
): Promise<void> => {
  const info = await stickerInfo(session, sticker);
  timeline
    .sendEvent(roomId, 'm.sticker', { body: sticker.label, url: sticker.mxc, info }, sticker.label, reply)
    .catch(() => undefined);
};
