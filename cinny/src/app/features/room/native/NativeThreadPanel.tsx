import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Icon, IconButton, Icons, Scroll, Text, color, config, toRem } from 'folds';
import { HTMLReactParserOptions } from 'html-react-parser';
import { Opts as LinkifyOpts } from 'linkifyjs';
import { Page, PageHeader } from '../../../components/page';
import { PageColumnDivider } from '../../../components/page/style.css';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useFileDropZone } from '../../../hooks/useFileDrop';
import { useNativeThread } from '../../../hooks/useNativeThread';
import { useNativeTimelineState } from '../../../hooks/useNativeTimeline';
import { useSavedMessages } from '../../../hooks/useSavedMessages';
import { SAVED_MESSAGES_LIMIT } from '../../../utils/savedMessages';
import { MessageLayout, MessageSpacing } from '../../../state/settings';
import { asNativeError } from '../../../../client/nativeBackendError';
import type { NativeSession } from '../../../../client/nativeSession';
import type { NativeRoomTimeline } from '../../../../client/nativeRoomTimeline';
import { ComposedText, buildEditText, buildTextContent } from '../../../../client/nativeComposer';
import { mergeThreadMessages } from '../../../../client/nativeThread';
import { NativeTimelineItem, buildTimelineItems } from '../../../../client/nativeTimelineView';
import type { ReplyTarget } from '../../../../client/nativeRelations';
import { safeFile } from '../../../utils/mimeTypes';
import { NativeComposer, NativeComposerProps, PickedSticker } from './NativeComposer';
import { NativeMessage, NativeMessageActions } from './NativeMessage';
import { NativeUploads } from './NativeUploads';
import { useNativeAttachmentSender } from './useNativeAttachmentSender';
import { sendNativeSticker } from './nativeSticker';

type NativeThreadPanelProps = {
  session: NativeSession;
  timeline: NativeRoomTimeline;
  roomId: string;
  rootId: string;
  userId: string;
  /** Whether files go up encrypted; asked when a file's turn comes. */
  encrypt: () => Promise<boolean>;
  layout: MessageLayout;
  spacing: MessageSpacing;
  hour24Clock: boolean;
  dateFormatString: string;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: LinkifyOpts;
  nameOf: (userId: string) => string;
  avatarMxcOf: (userId: string) => string | undefined;
  /** What the composer's autocomplete reads: members, rooms and image packs of the room. */
  composer: Pick<NativeComposerProps, 'members' | 'rooms' | 'packs' | 'roomAlias'>;
  onClose: () => void;
};

/** A thread has no typing notifications of its own. */
const noTyping = () => undefined;

const failureText = (err: unknown): string | undefined => {
  const error = asNativeError(err);
  return error.code === 'stale_session' ? undefined : error.message || error.code;
};

/**
 * One thread next to the room: the root, its replies (read through `backend_room_thread`, so old
 * threads work too) and a composer whose messages carry the `m.thread` relation. The replies do
 * not show in the room's own timeline.
 */
export function NativeThreadPanel({
  session,
  timeline,
  roomId,
  rootId,
  userId,
  encrypt,
  layout,
  spacing,
  hour24Clock,
  dateFormatString,
  htmlReactParserOptions,
  linkifyOpts,
  nameOf,
  avatarMxcOf,
  composer,
  onClose,
}: NativeThreadPanelProps) {
  const screenSize = useScreenSizeContext();
  const { thread, state, reload } = useNativeThread(session, roomId, rootId);
  const timelineState = useNativeTimelineState(timeline);
  const sender = useNativeAttachmentSender(session, timeline);
  const [replyTo, setReplyTo] = useState<NativeTimelineItem>();
  const [editing, setEditing] = useState<NativeTimelineItem>();
  const [deleting, setDeleting] = useState<NativeTimelineItem>();
  const [actionError, setActionError] = useState<string>();
  const { isSaved, save: saveBookmark, remove: removeBookmark } = useSavedMessages();
  const dropRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const report = useCallback((err: unknown) => {
    const text = failureText(err);
    if (text) setActionError(text);
  }, []);

  const items = useMemo(
    () =>
      buildTimelineItems(
        mergeThreadMessages(state.root ? [state.root] : [], state.messages, timeline.visibleMessages()),
        { userId, pending: timelineState.pending, scope: { threadRootId: rootId } }
      ),
    // `timelineState` changes with every update of the timeline; `visibleMessages` reads the same.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state, timeline, timelineState, userId, rootId]
  );
  const root = items.find((item) => item.eventId === rootId);
  const replies = items.filter((item) => item.eventId !== rootId);

  // Follow new replies while the reader is at the bottom.
  const lastId = items[items.length - 1]?.eventId;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastId]);

  // The message a plain reply hangs off: the newest confirmed one of the thread.
  const newestConfirmed = [...items].reverse().find((item) => item.status === undefined);
  const target = useCallback(
    (answered?: NativeTimelineItem): ReplyTarget => ({
      eventId: answered?.eventId ?? newestConfirmed?.eventId ?? rootId,
      threadRootId: rootId,
      fallback: !answered,
    }),
    [newestConfirmed?.eventId, rootId]
  );

  const reread = useCallback(() => {
    thread?.refresh().catch(() => undefined);
  }, [thread]);

  const actions: NativeMessageActions = useMemo(() => {
    const inFlight = new Set<string>();
    return {
      onReply: (item) => {
        setEditing(undefined);
        setReplyTo(item);
      },
      onEdit: (item) => {
        setReplyTo(undefined);
        setEditing(item);
      },
      onDelete: (item) => setDeleting(item),
      onToggleSave: (item) => {
        if (isSaved(roomId, item.eventId)) {
          removeBookmark([{ room_id: roomId, event_id: item.eventId }]).catch(report);
        } else {
          saveBookmark(roomId, item.eventId)
            .then((result) => {
              if (result === 'full') {
                setActionError(
                  `You can save up to ${SAVED_MESSAGES_LIMIT} messages. Remove some from Inbox > Saved first.`
                );
              }
            })
            .catch(report);
        }
      },
      onReact: (item, key) => {
        const token = `${item.eventId}\u0000${key}`;
        if (inFlight.has(token)) return;
        inFlight.add(token);
        const mine = item.reactions.find((reaction) => reaction.key === key)?.mineEventId;
        (mine ? timeline.unreact(roomId, mine) : timeline.react(roomId, item.eventId, key))
          .then(reread)
          .catch(report)
          .finally(() => inFlight.delete(token));
      },
      onRetry: (item) => {
        if (item.txnId) timeline.retry(item.txnId).catch(() => undefined);
      },
      onDiscard: (item) => {
        if (item.txnId) timeline.discard(item.txnId);
      },
    };
  }, [timeline, roomId, report, reread, isSaved, saveBookmark, removeBookmark]);

  const submit = useCallback(
    async (text: ComposedText): Promise<boolean> => {
      if (editing) {
        const content = buildEditText({ msgtype: 'm.text' }, text);
        if (!content) return false;
        if (content.body === editing.body && !content.formatted_body) {
          setEditing(undefined);
          return true;
        }
        try {
          await timeline.edit(roomId, editing.eventId, content);
          setEditing(undefined);
          reread();
          return true;
        } catch (err) {
          report(err);
          return false;
        }
      }
      const content = buildTextContent(text);
      if (!content) return false;
      setActionError(undefined);
      const answered = replyTo;
      setReplyTo(undefined);
      timeline.sendContent(roomId, content, target(answered)).catch(() => undefined);
      return true;
    },
    [timeline, roomId, editing, replyTo, target, report, reread]
  );

  const confirmDelete = useCallback(() => {
    const item = deleting;
    setDeleting(undefined);
    if (!item) return;
    timeline
      .redact(roomId, item.eventId)
      .then(reread)
      .catch(report);
  }, [deleting, timeline, roomId, report, reread]);

  const handleFiles = useCallback(
    (files: File[]) => {
      const answered = replyTo;
      setReplyTo(undefined);
      sender.add(roomId, files.map(safeFile), {
        encrypt,
        reply: target(answered),
        scope: rootId,
      });
    },
    [sender, roomId, encrypt, replyTo, target, rootId]
  );
  const dropActive = useFileDropZone(dropRef, handleFiles);

  const handleSticker = useCallback(
    (sticker: PickedSticker) => {
      const answered = replyTo;
      setReplyTo(undefined);
      sendNativeSticker(session, timeline, roomId, sticker, target(answered)).catch(report);
    },
    [session, timeline, roomId, replyTo, target, report]
  );

  const failure = state.error ?? actionError;
  const sentCount = replies.length;

  const renderMessage = (item: NativeTimelineItem) => (
    <NativeMessage
      session={session}
      item={item}
      layout={layout}
      spacing={spacing}
      hour24Clock={hour24Clock}
      dateFormatString={dateFormatString}
      htmlReactParserOptions={htmlReactParserOptions}
      linkifyOpts={linkifyOpts}
      editing={editing?.eventId === item.eventId}
      nameOf={nameOf}
      avatarMxc={avatarMxcOf(item.sender)}
      saved={isSaved(roomId, item.eventId)}
      {...actions}
    />
  );

  return (
    <Page
      className={screenSize === ScreenSize.Desktop ? PageColumnDivider : undefined}
      style={{
        width: screenSize === ScreenSize.Desktop ? toRem(400) : '100%',
        flexShrink: 0,
        flexGrow: 0,
        position: 'relative',
      }}
      aria-label="Thread"
      data-native-thread-panel
    >
      <PageHeader>
        <Box grow="Yes" alignItems="Center" gap="200">
          <Box grow="Yes">
            <Text size="H5" truncate>
              Thread
            </Text>
          </Box>
          <IconButton variant="Surface" aria-label="Close thread" onClick={onClose}>
            <Icon src={Icons.Cross} />
          </IconButton>
        </Box>
      </PageHeader>
      <Box ref={dropRef} grow="Yes" direction="Column" style={{ minHeight: 0 }}>
        <Box grow="Yes" style={{ minHeight: 0 }}>
          <Scroll ref={scrollRef} variant="Background" size="300" hideTrack visibility="Hover">
            <Box direction="Column" style={{ padding: `${config.space.S200} 0` }}>
              {root ? (
                renderMessage({ ...root, collapse: false, threadSummary: undefined })
              ) : (
                <Text size="T300" priority="300" style={{ padding: config.space.S300 }}>
                  {state.error
                    ? 'The first message of this thread could not be loaded.'
                    : 'Loading thread…'}
                </Text>
              )}
              <Box
                alignItems="Center"
                justifyContent="SpaceBetween"
                style={{ padding: `${config.space.S200} ${config.space.S300}` }}
              >
                <Text size="L400" priority="300">
                  {sentCount === 1 ? '1 reply' : `${sentCount} replies`}
                </Text>
                {state.prevBatch && (
                  <Button
                    size="300"
                    variant="Secondary"
                    fill="None"
                    disabled={state.loading}
                    onClick={() => thread?.loadOlder().catch(() => undefined)}
                  >
                    <Text size="B300">Older replies</Text>
                  </Button>
                )}
              </Box>
              {replies.map((item) => (
                <div key={item.txnId ?? item.eventId}>{renderMessage(item)}</div>
              ))}
            </Box>
          </Scroll>
        </Box>
        <Box direction="Column" shrink="No">
          {failure && (
            <Box
              alignItems="Center"
              gap="200"
              style={{
                padding: `${config.space.S100} ${config.space.S300}`,
                color: color.Critical.Main,
              }}
              role="alert"
            >
              <Text size="T300" style={{ flexGrow: 1 }}>
                {failure}
              </Text>
              {state.error && (
                <Button size="300" variant="Critical" fill="None" onClick={reload}>
                  <Text size="B300">Retry</Text>
                </Button>
              )}
              <Button
                size="300"
                variant="Secondary"
                fill="None"
                onClick={() => setActionError(undefined)}
              >
                <Text size="B300">Dismiss</Text>
              </Button>
            </Box>
          )}
          {deleting && (
            <Box
              alignItems="Center"
              gap="200"
              style={{ padding: `${config.space.S100} ${config.space.S300}` }}
            >
              <Text size="T300" style={{ flexGrow: 1 }}>
                Delete this message?
              </Text>
              <Button size="300" variant="Critical" onClick={confirmDelete}>
                <Text size="B300">Delete</Text>
              </Button>
              <Button
                size="300"
                variant="Secondary"
                fill="None"
                onClick={() => setDeleting(undefined)}
              >
                <Text size="B300">Cancel</Text>
              </Button>
            </Box>
          )}
          <div style={{ padding: `0 ${config.space.S300} ${config.space.S300}` }}>
            <NativeComposer
              session={session}
              roomId={roomId}
              editableName="NativeThreadInput"
              placeholder="Reply in thread"
              userId={userId}
              {...composer}
              onFiles={handleFiles}
              onSticker={handleSticker}
              uploads={<NativeUploads sender={sender} roomId={roomId} scope={rootId} />}
              replyTo={replyTo}
              editing={editing}
              nameOf={nameOf}
              onSubmit={submit}
              onTyping={noTyping}
              onCancelReply={() => setReplyTo(undefined)}
              onCancelEdit={() => setEditing(undefined)}
            />
          </div>
        </Box>
      </Box>
      {dropActive && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
            background: 'color-mix(in srgb, black 40%, transparent)',
          }}
        >
          <Text align="Center">Drop files to reply with them</Text>
        </div>
      )}
    </Page>
  );
}
