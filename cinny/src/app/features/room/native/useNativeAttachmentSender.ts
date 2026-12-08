import { useMemo } from 'react';
import type { NativeRoomTimeline } from '../../../../client/nativeRoomTimeline';
import { NativeAttachmentSender } from '../../../../client/nativeAttachments';
import { uploadNativeMedia } from '../../../../client/nativeMedia';
import type { NativeSession } from '../../../../client/nativeSession';
import { describeAttachment } from './nativeAttachmentMeta';

const shared = new WeakMap<NativeSession, NativeAttachmentSender>();

/**
 * The session's upload queue: files go up through the session's media commands and then out as
 * messages through the timeline's local echo. It outlives a room view, so leaving a room does not
 * stop a file that is going up; each strip shows the files of its room (and thread).
 */
export const useNativeAttachmentSender = (
  session: NativeSession,
  timeline: NativeRoomTimeline
): NativeAttachmentSender =>
  useMemo(() => {
    let sender = shared.get(session);
    if (!sender) {
      sender = new NativeAttachmentSender({
        upload: (file, options) => uploadNativeMedia(session, file, options),
        send: (roomId, content, reply) => timeline.sendContent(roomId, content, reply),
        describe: describeAttachment,
      });
      shared.set(session, sender);
    }
    return sender;
  }, [session, timeline]);
