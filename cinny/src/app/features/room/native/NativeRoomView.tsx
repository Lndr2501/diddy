import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Button, Spinner, Text, color, config } from 'folds';
import { Page } from '../../../components/page';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useFileDropZone } from '../../../hooks/useFileDrop';
import { useNativeImagePacks } from '../../../hooks/useNativeImagePacks';
import { safeFile } from '../../../utils/mimeTypes';
import { LINKIFY_OPTS, getReactCustomHtmlParser } from '../../../plugins/react-custom-html-parser';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { useNativeTimeline, useNativeTimelineState } from '../../../hooks/useNativeTimeline';
import {
  useNativeRoomMemberLookup,
  useNativeRoomSnapshot,
} from '../../../hooks/useNativeRoomSettings';
import {
  useNativeActivity,
  useNativeReceipts,
  useNativeTyping,
} from '../../../hooks/useNativeRoomActivity';
import { getRoomPermissionsAPI } from '../../../hooks/useRoomPermissions';
import { useSavedMessages } from '../../../hooks/useSavedMessages';
import { SAVED_MESSAGES_LIMIT } from '../../../utils/savedMessages';
import type { NativeSession } from '../../../../client/nativeSession';
import { asNativeError } from '../../../../client/nativeBackendError';
import {
  ComposedText,
  NativeReceiptSender,
  NativeTypingNotifier,
  buildEditText,
  buildTextContent,
} from '../../../../client/nativeComposer';
import {
  NativeTimelineItem,
  buildTimelineItems,
  receiptTarget,
} from '../../../../client/nativeTimelineView';
import { creatorsFromMembers } from '../../../../client/nativeRoomSettings';
import { findEventAtTimestamp } from '../../../../client/nativeHeaderHelpers';
import { canDeleteNativeMessage } from '../../../../client/nativeModeration';
import { readersByMessage, typingNames } from '../../../../client/nativeRoomActivity';
import { roomNeedsEncryption } from '../../../../client/nativeAttachments';
import { NativeReaders, NativeTypingIndicator } from './NativeActivity';
import { NativeRoomHeader } from './NativeRoomHeader';
import { NativeComposer, PickedSticker } from './NativeComposer';
import { NativeMessage, NativeMessageActions, localPartName } from './NativeMessage';
import { NativeThreadPanel } from './NativeThreadPanel';
import { NativeTimelineList } from './NativeTimelineList';
import { NativeUploads } from './NativeUploads';
import { sendNativeSticker } from './nativeSticker';
import { useNativeAttachmentSender } from './useNativeAttachmentSender';

type NativeRoomViewProps = {
  session: NativeSession;
  roomId: string;
  focusEventId?: string;
  parentSpaceId?: string;
};

const MAX_JUMP_HISTORY_PAGES = 15;
const MAX_FOCUS_LOAD_PAGES = 6;

/** The text of a failure for the banner; a replaced session's answer is not one. */
const failureText = (err: unknown): string | undefined => {
  const error = asNativeError(err);
  return error.code === 'stale_session' ? undefined : error.message || error.code;
};

/**
 * The chat of one room on the native session: timeline, composer and the actions on messages.
 * Everything comes from the session's shared timeline (`sharedNativeTimeline`); nothing here
 * touches matrix-js-sdk. Mount it with a `key` of the room id.
 */
export function NativeRoomView({
  session,
  roomId,
  focusEventId,
  parentSpaceId,
}: NativeRoomViewProps) {
  const timeline = useNativeTimeline(session);
  const state = useNativeTimelineState(timeline);
  const [layout] = useSetting(settingsAtom, 'messageLayout');
  const [spacing] = useSetting(settingsAtom, 'messageSpacing');
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');

  const [actionError, setActionError] = useState<string>();
  const [replyTo, setReplyTo] = useState<NativeTimelineItem>();
  const [editing, setEditing] = useState<NativeTimelineItem>();
  const [deleting, setDeleting] = useState<NativeTimelineItem>();
  const [atBottom, setAtBottom] = useState(true);
  const [focusTick, setFocusTick] = useState(0);
  const [jumpTarget, setJumpTarget] = useState<{ eventId: string; requestId: number } | undefined>(
    () => (focusEventId ? { eventId: focusEventId, requestId: 1 } : undefined)
  );
  const [threadRootId, setThreadRootId] = useState<string>();
  const { isSaved, save: saveBookmark, remove: removeBookmark } = useSavedMessages();
  const screenSize = useScreenSizeContext();
  const userId = session.identity()?.userId ?? '';

  const report = useCallback((err: unknown) => {
    const text = failureText(err);
    if (text) setActionError(text);
  }, []);

  // Open the room (and read the room list once when nobody has).
  const [openError, setOpenError] = useState<string>();
  const open = useCallback(() => {
    setOpenError(undefined);
    timeline.open(roomId).catch((err) => setOpenError(failureText(err)));
    if (Object.keys(timeline.getState().rooms).length === 0) {
      timeline.loadRooms().catch((err) => setOpenError(failureText(err)));
    }
  }, [timeline, roomId]);
  useEffect(() => {
    open();
    return () => timeline.close(roomId);
  }, [open, roomId, timeline]);

  // Typing notifications and read receipts go through the session, so they are bound to it.
  const typing = useMemo(
    () =>
      new NativeTypingNotifier(
        (room, isTyping, timeoutMs) =>
          session.call('backend_set_typing', { roomId: room, typing: isTyping, timeoutMs }),
        report
      ),
    [session, report]
  );
  const receipts = useMemo(
    () =>
      new NativeReceiptSender(
        (room, eventId, receiptType) =>
          session.call('backend_send_receipt', { roomId: room, eventId, receiptType }),
        report
      ),
    [session, report]
  );
  useEffect(() => () => typing.stop(), [typing]);
  const onTyping = useCallback(
    (isTyping: boolean) => typing.input(roomId, isTyping),
    [typing, roomId]
  );

  const confirmed = state.activeRoomId === roomId;
  const messages = confirmed ? state.messagesByRoom[roomId] : undefined;
  const items = useMemo(
    () =>
      confirmed
        ? buildTimelineItems(timeline.visibleMessages(), {
            userId,
            pending: state.pending,
            scope: 'main',
          })
        : [],
    // `state` changes with every update of the timeline; `visibleMessages` reads the same state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [confirmed, timeline, state, userId]
  );

  // A read receipt for the newest event once it is on screen and the window is looked at.
  useEffect(() => {
    const onFocus = () => setFocusTick((n) => n + 1);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, []);
  const newest = messages ? receiptTarget(messages) : undefined;
  useEffect(() => {
    if (!atBottom || !newest) return;
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
    receipts.markRead(roomId, newest, hideActivity);
  }, [atBottom, newest, roomId, hideActivity, receipts, focusTick]);

  const linkifyOpts = LINKIFY_OPTS;
  const htmlReactParserOptions = useMemo(
    () => getReactCustomHtmlParser(undefined, roomId, { linkifyOpts }),
    [roomId, linkifyOpts]
  );

  const { membersById, displayNameOf, avatarMxcOf } = useNativeRoomMemberLookup(session, roomId);
  const members = useMemo(() => Array.from(membersById.values()), [membersById]);
  const rooms = useMemo(() => Object.values(state.rooms), [state.rooms]);
  const packs = useNativeImagePacks(session, roomId);
  const sender = useNativeAttachmentSender(session, timeline);
  const nameOf = useCallback(
    (id: string) => displayNameOf(id, localPartName(id)),
    [displayNameOf]
  );

  // Others' messages can be deleted with the room's `redact` power level.
  const { snapshot } = useNativeRoomSnapshot(session, roomId);
  const canRedactOthers = useMemo(() => {
    if (!userId) return false;
    const creators = new Set<string>(snapshot?.creators ?? []);
    creatorsFromMembers([...membersById.values()]).forEach((id) => creators.add(id));
    return getRoomPermissionsAPI(creators, snapshot?.powerLevels ?? {}).action('redact', userId);
  }, [snapshot, membersById, userId]);

  // Other people's typing and read markers come from the ephemeral part of the sync deltas.
  const activity = useNativeActivity(session);
  const typingUserIds = useNativeTyping(activity, roomId);
  const receiptsOfRoom = useNativeReceipts(activity, roomId);
  const typingList = useMemo(
    () => (hideActivity ? [] : typingNames(typingUserIds, userId, nameOf)),
    [hideActivity, typingUserIds, userId, nameOf]
  );
  const readers = useMemo(
    () =>
      hideActivity
        ? new Map<string, string[]>()
        : readersByMessage(
            messages ?? [],
            new Set(items.map((item) => item.eventId)),
            receiptsOfRoom,
            userId
          ),
    [hideActivity, messages, items, receiptsOfRoom, userId]
  );

  const loadOlder = useCallback(async () => {
    try {
      return await timeline.loadOlder();
    } catch (err) {
      report(err);
      return false;
    }
  }, [timeline, report]);

  useEffect(() => {
    if (!focusEventId) return;
    setJumpTarget((prev) => ({
      eventId: focusEventId,
      requestId: (prev?.requestId ?? 0) + 1,
    }));
  }, [focusEventId]);

  // If a focused event (from URL, pinned messages, media, search) is older than loaded history,
  // page backward up to a bounded limit so NativeTimelineList can scroll straight to it.
  const jumpEventId = jumpTarget?.eventId;
  const jumpRequestId = jumpTarget?.requestId;
  useEffect(() => {
    if (!confirmed || !jumpEventId) return undefined;
    let cancelled = false;
    const ensureLoaded = async () => {
      for (let page = 0; page < MAX_FOCUS_LOAD_PAGES; page += 1) {
        if (cancelled) return;
        const current = timeline.getState();
        const loaded = current.messagesByRoom[roomId] ?? [];
        if (loaded.some((m) => m.eventId === jumpEventId)) return;
        if (!current.hasMoreByRoom[roomId]) return;
        // eslint-disable-next-line no-await-in-loop
        const moreLoaded = await timeline.loadOlder().catch(() => false);
        if (!moreLoaded) return;
      }
    };
    ensureLoaded();
    return () => {
      cancelled = true;
    };
  }, [confirmed, jumpEventId, jumpRequestId, roomId, timeline]);

  const handleJumpToEvent = useCallback((eventId: string) => {
    setJumpTarget((prev) => ({
      eventId,
      requestId: (prev?.requestId ?? 0) + 1,
    }));
  }, []);

  const handleResolveTimestamp = useCallback(
    async (targetTs: number): Promise<string> => {
      const oldestOf = (list: readonly { timestampMs: number | null }[]): number | undefined => {
        let min: number | undefined;
        list.forEach((m) => {
          if (typeof m.timestampMs === 'number' && Number.isFinite(m.timestampMs)) {
            if (min === undefined || m.timestampMs < min) min = m.timestampMs;
          }
        });
        return min;
      };
      for (let page = 0; page < MAX_JUMP_HISTORY_PAGES; page += 1) {
        const current = timeline.getState();
        const loaded = current.messagesByRoom[roomId] ?? [];
        const oldest = oldestOf(loaded);
        const hasMore = current.hasMoreByRoom[roomId] ?? false;
        if (!hasMore || (oldest !== undefined && oldest <= targetTs)) break;
        // eslint-disable-next-line no-await-in-loop
        const moreLoaded = await timeline.loadOlder();
        if (!moreLoaded) break;
      }
      const after = timeline.getState();
      const loaded = after.messagesByRoom[roomId] ?? [];
      const oldest = oldestOf(loaded);
      const stillHasMore = after.hasMoreByRoom[roomId] ?? false;
      if (stillHasMore && oldest !== undefined && oldest > targetTs) {
        throw new Error(
          'That date is older than the scanned history window (server timestamp lookup is not yet supported on the native backend).'
        );
      }
      const eventId = findEventAtTimestamp(loaded, targetTs);
      if (!eventId) {
        throw new Error('No messages found for that date.');
      }
      return eventId;
    },
    [roomId, timeline]
  );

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
      onOpenThread: (item) => setThreadRootId(item.eventId),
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
          .catch(report)
          .finally(() => inFlight.delete(token));
      },
      // A failed send stays in the timeline as "Not sent" with its error; the rejection is that.
      onRetry: (item) => {
        if (item.txnId) timeline.retry(item.txnId).catch(() => undefined);
      },
      onDiscard: (item) => {
        if (item.txnId) timeline.discard(item.txnId);
      },
    };
  }, [timeline, roomId, report, isSaved, saveBookmark, removeBookmark]);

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
          return true;
        } catch (err) {
          report(err);
          return false;
        }
      }
      const content = buildTextContent(text);
      if (!content) return false;
      setActionError(undefined);
      const reply = replyTo
        ? { eventId: replyTo.eventId, threadRootId: replyTo.threadRootId }
        : undefined;
      setReplyTo(undefined);
      const sent =
        !reply &&
        content.msgtype === 'm.text' &&
        !content.formatted_body &&
        !content['m.mentions']
          ? timeline.send(roomId, content.body)
          : timeline.sendContent(roomId, content, reply);
      // A failed send stays in the timeline as "Not sent" with its error; the rejection is that.
      sent.catch(() => undefined);
      return true;
    },
    [timeline, roomId, editing, replyTo, report]
  );

  const confirmDelete = useCallback(() => {
    const item = deleting;
    setDeleting(undefined);
    if (!item) return;
    timeline.redact(roomId, item.eventId).catch(report);
  }, [deleting, timeline, roomId, report]);

  const room = state.rooms[roomId];
  const roomEncrypted = room?.encrypted;
  const encrypt = useCallback(
    () => roomNeedsEncryption(session, roomId, roomEncrypted),
    [session, roomId, roomEncrypted]
  );

  // Files picked, dropped or pasted go up one after the other, then out as messages.
  const handleFiles = useCallback(
    (files: File[]) => {
      const reply = replyTo ? { eventId: replyTo.eventId } : undefined;
      setReplyTo(undefined);
      setActionError(undefined);
      sender.add(roomId, files.map(safeFile), { encrypt, reply });
    },
    [sender, roomId, encrypt, replyTo]
  );
  const dropRef = useRef<HTMLDivElement>(null);
  const dropActive = useFileDropZone(dropRef, handleFiles);

  const handleSticker = useCallback(
    (sticker: PickedSticker) => {
      const reply = replyTo ? { eventId: replyTo.eventId } : undefined;
      setReplyTo(undefined);
      sendNativeSticker(session, timeline, roomId, sticker, reply).catch(report);
    },
    [session, timeline, roomId, replyTo, report]
  );
  const composerData = { members, rooms, packs, roomAlias: room?.canonicalAlias ?? undefined };
  const title = room?.displayName ?? room?.name ?? room?.canonicalAlias ?? roomId;
  const failure = openError ?? actionError ?? state.lastError?.message;
  const dismissFailure = () => {
    setOpenError(undefined);
    setActionError(undefined);
  };

  const threadOpen = threadRootId !== undefined;
  const hideRoom = threadOpen && screenSize !== ScreenSize.Desktop;
  if (!confirmed) {
    return (
      <Page>
        <Box grow="Yes" direction="Column" alignItems="Center" justifyContent="Center" gap="300">
          {failure ? (
            <>
              <Text role="alert">{failure}</Text>
              <Button variant="Secondary" onClick={open}>
                <Text size="B300">Retry</Text>
              </Button>
            </>
          ) : (
            <Spinner variant="Secondary" />
          )}
        </Box>
      </Page>
    );
  }

  return (
    <Box grow="Yes" style={{ minWidth: 0 }}>
    <Box
      ref={dropRef}
      grow="Yes"
      direction="Column"
      style={{ minWidth: 0, position: 'relative', display: hideRoom ? 'none' : undefined }}
    >
    <Page>
      <NativeRoomHeader
        session={session}
        roomId={roomId}
        room={room}
        snapshot={snapshot}
        members={members}
        messages={messages}
        title={title}
        nameOf={nameOf}
        avatarMxcOf={avatarMxcOf}
        parentSpaceId={parentSpaceId}
        onJumpToEvent={handleJumpToEvent}
        onResolveTimestamp={handleResolveTimestamp}
      />
      <Box grow="Yes" direction="Column" style={{ minHeight: 0 }}>
        <NativeTimelineList
          key={roomId}
          items={items}
          hasMore={state.hasMoreByRoom[roomId] ?? messages === undefined}
          loadOlder={loadOlder}
          onAtBottomChange={setAtBottom}
          focusEventId={jumpTarget?.eventId}
          focusRequestId={jumpTarget?.requestId}
          empty={
            <Box justifyContent="Center" style={{ padding: config.space.S400 }}>
              <Text priority="300">No messages yet.</Text>
            </Box>
          }
          renderItem={(item, jumpTo) => (
            <>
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
                canDelete={canDeleteNativeMessage(item.mine, canRedactOthers)}
                saved={isSaved(roomId, item.eventId)}
                onJumpTo={jumpTo}
                {...actions}
              />
              {readers.get(item.eventId) && (
                <NativeReaders
                  session={session}
                  userIds={readers.get(item.eventId) ?? []}
                  nameOf={nameOf}
                  avatarMxcOf={avatarMxcOf}
                />
              )}
            </>
          )}
        />
        <NativeTypingIndicator names={typingList} />
      </Box>
      <Box shrink="No" direction="Column">
        {failure && (
          <Box
            alignItems="Center"
            gap="200"
            style={{
              padding: `${config.space.S100} ${config.space.S400}`,
              color: color.Critical.Main,
            }}
            role="alert"
          >
            <Text size="T300" style={{ flexGrow: 1 }}>
              {failure}
            </Text>
            {openError && (
              <Button size="300" variant="Critical" fill="None" onClick={open}>
                <Text size="B300">Retry</Text>
              </Button>
            )}
            <Button size="300" variant="Secondary" fill="None" onClick={dismissFailure}>
              <Text size="B300">Dismiss</Text>
            </Button>
          </Box>
        )}
        {deleting && (
          <Box
            alignItems="Center"
            gap="200"
            style={{ padding: `${config.space.S100} ${config.space.S400}` }}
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
        <div
          style={{
            padding: `0 ${config.space.S400}`,
            width: '100%',
            maxWidth: '56.25rem',
            margin: '0 auto',
            boxSizing: 'border-box',
          }}
        >
          <NativeComposer
            session={session}
            roomId={roomId}
            userId={userId}
            {...composerData}
            onFiles={handleFiles}
            onSticker={handleSticker}
            uploads={<NativeUploads sender={sender} roomId={roomId} />}
            replyTo={replyTo}
            editing={editing}
            nameOf={nameOf}
            onSubmit={submit}
            onTyping={onTyping}
            onCancelReply={() => setReplyTo(undefined)}
            onCancelEdit={() => setEditing(undefined)}
          />
        </div>
      </Box>
    </Page>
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
        <Text align="Center">{`Drop files to send them to ${title}`}</Text>
      </div>
    )}
    </Box>
    {threadRootId && (
      <NativeThreadPanel
        key={threadRootId}
        session={session}
        timeline={timeline}
        roomId={roomId}
        rootId={threadRootId}
        userId={userId}
        encrypt={encrypt}
        layout={layout}
        spacing={spacing}
        hour24Clock={hour24Clock}
        dateFormatString={dateFormatString}
        htmlReactParserOptions={htmlReactParserOptions}
        linkifyOpts={linkifyOpts}
        nameOf={nameOf}
        avatarMxcOf={avatarMxcOf}
        composer={composerData}
        onClose={() => setThreadRootId(undefined)}
      />
    )}
    </Box>
  );
}
