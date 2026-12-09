import React, { MouseEventHandler, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Avatar,
  Box,
  Button,
  Chip,
  Header,
  Icon,
  IconButton,
  Icons,
  Scroll,
  Text,
  config,
  toRem,
} from 'folds';
import { useSearchParams } from 'react-router-dom';
import { JoinRule } from 'matrix-js-sdk';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Page, PageContent, PageContentCenter, PageHeader } from '../../../components/page';
import { InboxNotificationsPathSearchParams } from '../../paths';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { SequenceCard } from '../../../components/sequence-card';
import { RoomAvatar, RoomIcon } from '../../../components/room-avatar';
import { ScrollTopContainer } from '../../../components/scroll-top-container';
import { setVisibleInterval } from '../../../utils/visibleInterval';
import {
  AvatarBase,
  MessageEditedContent,
  MessageNotDecryptedContent,
  MessageUnsupportedContent,
  ModernLayout,
  RedactedContent,
  RenderBody,
  Time,
  Username,
  UsernameBold,
} from '../../../components/message';
import { MessageTextBody } from '../../../components/message/layout';
import { ReplyLayout } from '../../../components/message/Reply';
import { replyPreviewText } from '../../../utils/replyPreview';
import { LINKIFY_OPTS, getReactCustomHtmlParser } from '../../../plugins/react-custom-html-parser';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { MessageEvent, StateEvent } from '../../../../types/matrix/room';
import * as customHtmlCss from '../../../styles/CustomHtml.css';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { useRoomUnread } from '../../../state/hooks/unread';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { VirtualTile } from '../../../components/virtualizer';
import { UserAvatar } from '../../../components/user-avatar';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { BackRouteHandler } from '../../../components/BackRouteHandler';
import { isPollStartType, pollPreview } from '../../../plugins/polls';
import colorMXID from '../../../../util/colorMXID';
import { mDirectAtom } from '../../../state/mDirectList';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import {
  useNativeAvatarUrl,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import { useNativeRoomMemberLookup } from '../../../hooks/useNativeRoomSettings';
import { NativeFile, NativeImage, NativePlayer } from '../../../features/room/native/NativeMedia';
import type { NativeSession } from '../../../../client/nativeSession';
import type {
  BackendMessage,
  BackendNotification,
  BackendRoom,
} from '../../../../client/rustBackend';
import { roomDisplayName } from '../../../../client/nativeRoomListStore';
import { sharedNativeTimeline } from '../../../../client/nativeRoomTimeline';
import { loadNativeSavedMessage } from '../../../../client/nativeSavedMessages';
import {
  buildTimelineItems,
  type NativeReplyPreview,
  type NativeTimelineItem,
} from '../../../../client/nativeTimelineView';
import { formatNativeError } from '../../../../client/nativeErrorText';
import {
  NativeNotificationGroup,
  appendNotificationGroups,
  fetchNativeNotifications,
  groupNativeNotifications,
  isNotificationsUnsupportedError,
} from '../../../../client/nativeInboxNotifications';

type NotificationTimeline = {
  nextToken?: string;
  groups: NativeNotificationGroup[];
};

const DEFAULT_REFRESH_MS = 7000;
const PAGINATION_LIMIT = 24;

function NotificationSenderAvatar({
  userId,
  displayName,
  avatarMxc,
}: {
  userId: string;
  displayName: string;
  avatarMxc?: string;
}) {
  const src = useNativeAvatarUrl(avatarMxc, 48);
  return (
    <AvatarBase>
      <Avatar size="300" radii="Pill">
        <UserAvatar
          surface="chat"
          userId={userId}
          src={src}
          alt={displayName}
          renderFallback={() => <Icon size="200" src={Icons.User} filled />}
        />
      </Avatar>
    </AvatarBase>
  );
}

const EMPTY_MESSAGES: BackendMessage[] = [];

/**
 * The replied-to event when it is not loaded in the room yet. The room view fetches it the same way
 * (`loadNativeSavedMessage` checks the loaded messages first, then `backend_room_event`).
 */
function useNotificationReplyTarget(
  session: NativeSession,
  roomId: string,
  inReplyTo: string | undefined,
  cachedMessages: readonly BackendMessage[]
): BackendMessage | undefined {
  const isCached = !inReplyTo || cachedMessages.some((message) => message.eventId === inReplyTo);
  const cachedRef = useRef(cachedMessages);
  cachedRef.current = cachedMessages;
  const [fetched, setFetched] = useState<{ eventId: string; message: BackendMessage }>();

  useEffect(() => {
    if (!inReplyTo || isCached) return undefined;
    let active = true;
    loadNativeSavedMessage(session, roomId, inReplyTo, cachedRef.current)
      .then((result) => {
        if (active && result.status === 'found') {
          setFetched({ eventId: inReplyTo, message: result.message });
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [session, roomId, inReplyTo, isCached]);

  return fetched && fetched.eventId === inReplyTo ? fetched.message : undefined;
}

/** Quote of the message this notification replies to (same look as the room view). */
function NotificationReply({
  replyTo,
  nameOf,
  onClick,
}: {
  replyTo: NativeReplyPreview;
  nameOf: (userId: string) => string;
  onClick: () => void;
}) {
  let preview = 'Message not loaded';
  if (replyTo.kind === 'redacted') preview = 'Deleted message';
  else if (replyTo.kind === 'undecryptable') preview = 'Unable to decrypt';
  else if (replyTo.body !== undefined) preview = replyPreviewText(replyTo.body);
  return (
    <ReplyLayout
      userColor={replyTo.sender ? colorMXID(replyTo.sender) : undefined}
      username={
        replyTo.sender ? (
          <Text size="T300" truncate>
            <b>{nameOf(replyTo.sender)}</b>
          </Text>
        ) : undefined
      }
      onClick={onClick}
      style={{ cursor: 'pointer' }}
    >
      <Text size="T300" truncate>
        {preview}
      </Text>
    </ReplyLayout>
  );
}

/** Body of a message notification: media, unsupported content or text. */
function NativeNotificationItemBody({
  session,
  item,
  displayName,
  htmlReactParserOptions,
}: {
  session: NativeSession;
  item: NativeTimelineItem;
  displayName: string;
  htmlReactParserOptions: ReturnType<typeof getReactCustomHtmlParser>;
}) {
  if (
    (item.kind === 'image' ||
      item.kind === 'video' ||
      item.kind === 'audio' ||
      item.kind === 'file') &&
    item.media
  ) {
    if (item.kind === 'image') {
      return (
        <NativeImage session={session} media={item.media} alt={item.body || item.media.filename} />
      );
    }
    if (item.kind === 'video' || item.kind === 'audio') {
      return <NativePlayer session={session} media={item.media} video={item.kind === 'video'} />;
    }
    return <NativeFile session={session} media={item.media} />;
  }
  if (item.kind === 'unsupported') {
    return (
      <Text>
        <MessageUnsupportedContent />
      </Text>
    );
  }
  return (
    <MessageTextBody
      emote={item.kind === 'emote'}
      notice={item.kind === 'notice'}
      preWrap={item.formattedBody === undefined}
    >
      {item.kind === 'emote' && <b>{`${displayName} `}</b>}
      <RenderBody
        body={item.body}
        customBody={item.formattedBody}
        htmlReactParserOptions={htmlReactParserOptions}
        linkifyOpts={LINKIFY_OPTS}
      />
    </MessageTextBody>
  );
}

function NativeNotificationBody({
  session,
  roomId,
  notification,
  displayName,
  userId,
  nameOf,
  onOpen,
}: {
  session: NativeSession;
  roomId: string;
  notification: BackendNotification;
  displayName: string;
  userId: string;
  nameOf: (userId: string) => string;
  onOpen: (roomId: string, eventId: string) => void;
}) {
  const { t } = useTranslation();
  const { event } = notification;
  const htmlReactParserOptions = useMemo(
    () => getReactCustomHtmlParser(undefined, roomId, { linkifyOpts: LINKIFY_OPTS }),
    [roomId]
  );
  const cachedMessages =
    sharedNativeTimeline(session).getState().messagesByRoom[roomId] ?? EMPTY_MESSAGES;
  const replyTarget = useNotificationReplyTarget(
    session,
    roomId,
    event.relation?.inReplyTo ?? undefined,
    cachedMessages
  );

  if (event.redacted) {
    return <RedactedContent />;
  }
  if (event.utd) {
    return (
      <Text>
        <MessageNotDecryptedContent />
      </Text>
    );
  }
  if (isPollStartType(event.eventType)) {
    return <Text>{pollPreview(notification.content)}</Text>;
  }
  if (event.eventType === StateEvent.RoomTombstone) {
    const tombstoneBody =
      typeof notification.content?.body === 'string' ? notification.content.body : event.body ?? '';
    return (
      <Box grow="Yes" direction="Column">
        <Text size="T400" priority="300">
          {t('nav.notifications.roomTombstoneBody', { body: tombstoneBody })}
        </Text>
      </Box>
    );
  }

  if (event.eventType === MessageEvent.RoomMessage || event.eventType === MessageEvent.Sticker) {
    // Edits and replies are folded against the loaded messages, like in the room view.
    const messages = replyTarget
      ? [...cachedMessages, replyTarget, event]
      : [...cachedMessages, event];
    const item = buildTimelineItems(messages, { userId, scope: 'all' }).find(
      (candidate) => candidate.eventId === event.eventId
    );
    if (item) {
      return (
        <>
          {item.replyTo && (
            <NotificationReply
              replyTo={item.replyTo}
              nameOf={nameOf}
              onClick={() => onOpen(roomId, item.replyTo?.eventId ?? event.eventId)}
            />
          )}
          <NativeNotificationItemBody
            session={session}
            item={item}
            displayName={displayName}
            htmlReactParserOptions={htmlReactParserOptions}
          />
          {item.edited && <MessageEditedContent />}
        </>
      );
    }
  }

  return (
    <Box grow="Yes" direction="Column">
      <Text size="T400" priority="300">
        <code className={customHtmlCss.Code}>{event.eventType}</code>
        {t('nav.notifications.event')}
      </Text>
    </Box>
  );
}

type NativeRoomNotificationsGroupProps = {
  session: NativeSession;
  room: BackendRoom;
  notifications: BackendNotification[];
  hideActivity: boolean;
  onOpen: (roomId: string, eventId: string) => void;
  legacyUsernameColor?: boolean;
  hour24Clock: boolean;
  dateFormatString: string;
};

function NativeRoomNotificationsGroup({
  session,
  room,
  notifications,
  hideActivity,
  onOpen,
  legacyUsernameColor,
  hour24Clock,
  dateFormatString,
}: NativeRoomNotificationsGroupProps) {
  const { t } = useTranslation();
  const store = useNativeRoomListStore();
  const unread = useRoomUnread(room.roomId, roomToUnreadAtom);
  const avatarSrc = useNativeAvatarUrl(room.avatarUrl, 96);
  const { displayNameOf, avatarMxcOf } = useNativeRoomMemberLookup(session, room.roomId);
  const name = roomDisplayName(room);
  const userId = session.identity()?.userId ?? '';

  const handleOpenClick: MouseEventHandler = (evt) => {
    const eventId = evt.currentTarget.getAttribute('data-event-id');
    if (!eventId) return;
    onOpen(room.roomId, eventId);
  };

  const handleMarkAsRead = () => {
    store?.markAsRead(room.roomId, hideActivity).catch(() => undefined);
  };

  return (
    <Box direction="Column" gap="200">
      <Header size="300">
        <Box gap="200" grow="Yes">
          <Avatar size="200" radii="300">
            <RoomAvatar
              roomId={room.roomId}
              src={avatarSrc}
              alt={name}
              renderFallback={() => (
                <RoomIcon
                  size="50"
                  joinRule={room.canonicalAlias ? JoinRule.Public : JoinRule.Restricted}
                  filled
                />
              )}
            />
          </Avatar>
          <Text size="H4" truncate>
            {name}
          </Text>
        </Box>
        <Box shrink="No">
          {unread && (
            <Chip
              variant="Primary"
              radii="Pill"
              onClick={handleMarkAsRead}
              before={<Icon size="100" src={Icons.CheckTwice} />}
            >
              <Text size="T200">{t('nav.notifications.markAsRead')}</Text>
            </Chip>
          )}
        </Box>
      </Header>
      <Box direction="Column" gap="100">
        {notifications.map((notification) => {
          const { event } = notification;
          const displayName = displayNameOf(
            event.sender,
            getMxIdLocalPart(event.sender) ?? event.sender
          );
          const senderAvatarMxc = avatarMxcOf(event.sender);
          const usernameColor = legacyUsernameColor ? colorMXID(event.sender) : undefined;
          const ts = event.timestampMs ?? notification.ts;

          return (
            <SequenceCard
              key={event.eventId}
              style={{ padding: config.space.S400 }}
              variant="SurfaceVariant"
              direction="Column"
            >
              <ModernLayout
                before={
                  <NotificationSenderAvatar
                    userId={event.sender}
                    displayName={displayName}
                    avatarMxc={senderAvatarMxc}
                  />
                }
              >
                <Box gap="300" justifyContent="SpaceBetween" alignItems="Center" grow="Yes">
                  <Box gap="200" alignItems="Baseline">
                    <Box alignItems="Center" gap="200">
                      <Username style={{ color: usernameColor }}>
                        <Text as="span" truncate>
                          <UsernameBold>{displayName}</UsernameBold>
                        </Text>
                      </Username>
                    </Box>
                    <Time ts={ts} hour24Clock={hour24Clock} dateFormatString={dateFormatString} />
                  </Box>
                  <Box shrink="No" gap="200" alignItems="Center">
                    <Chip
                      data-event-id={event.eventId}
                      onClick={handleOpenClick}
                      variant="Secondary"
                      radii="400"
                    >
                      <Text size="T200">{t('nav.notifications.open')}</Text>
                    </Chip>
                  </Box>
                </Box>
                <NativeNotificationBody
                  session={session}
                  roomId={room.roomId}
                  notification={notification}
                  displayName={displayName}
                  userId={userId}
                  nameOf={(id) => displayNameOf(id, getMxIdLocalPart(id) ?? id)}
                  onOpen={onOpen}
                />
              </ModernLayout>
            </SequenceCard>
          );
        })}
      </Box>
    </Box>
  );
}

const useNotificationsSearchParams = (
  searchParams: URLSearchParams
): InboxNotificationsPathSearchParams =>
  useMemo(
    () => ({
      only: searchParams.get('only') ?? undefined,
    }),
    [searchParams]
  );

export function NativeNotifications() {
  const { t } = useTranslation();
  const session = useNativeSession();
  const roomListState = useNativeRoomListState();
  const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
  const [legacyUsernameColor] = useSetting(settingsAtom, 'legacyUsernameColor');
  const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
  const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
  const screenSize = useScreenSizeContext();
  const mDirects = useAtomValue(mDirectAtom);

  const { navigateRoom } = useRoomNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const notificationsSearchParams = useNotificationsSearchParams(searchParams);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollTopAnchorRef = useRef<HTMLDivElement>(null);
  const [refreshIntervalTime, setRefreshIntervalTime] = useState(DEFAULT_REFRESH_MS);

  const onlyHighlight = notificationsSearchParams.only === 'highlight';
  const setOnlyHighlighted = (highlight: boolean) => {
    if (highlight) {
      setSearchParams(new URLSearchParams({ only: 'highlight' }));
      return;
    }
    setSearchParams();
  };

  const allowedRooms = useMemo(
    () => new Set(roomListState?.roomIds ?? []),
    [roomListState?.roomIds]
  );

  const [notificationTimeline, setNotificationTimeline] = useState<NotificationTimeline>({
    groups: [],
  });
  const seenRef = useRef<Set<string>>(new Set());

  const loadPage = useCallback(
    async (from?: string) => {
      if (!session) return;
      if (!from) {
        seenRef.current = new Set();
        setNotificationTimeline({ groups: [] });
      }
      const data = await fetchNativeNotifications(session, {
        from,
        limit: PAGINATION_LIMIT,
        only: onlyHighlight ? 'highlight' : undefined,
      });
      const groups = groupNativeNotifications(data.notifications, allowedRooms, seenRef.current);
      setNotificationTimeline((current) => {
        if (current.nextToken === from) {
          return {
            nextToken: data.nextToken ?? undefined,
            groups: from ? appendNotificationGroups(current.groups, groups) : groups,
          };
        }
        return current;
      });
    },
    [session, onlyHighlight, allowedRooms]
  );

  const silentReload = useCallback(async () => {
    if (!session) return;
    try {
      const data = await fetchNativeNotifications(session, {
        limit: PAGINATION_LIMIT,
        only: onlyHighlight ? 'highlight' : undefined,
      });
      const seen = new Set<string>();
      const groups = groupNativeNotifications(data.notifications, allowedRooms, seen);
      seenRef.current = seen;
      setNotificationTimeline({
        nextToken: data.nextToken ?? undefined,
        groups,
      });
    } catch {
      // Silent background refresh ignores transient errors.
    }
  }, [session, onlyHighlight, allowedRooms]);

  const [timelineState, loadTimeline] = useAsyncCallback(loadPage);

  const virtualizer = useVirtualizer({
    count: notificationTimeline.groups.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 40,
    overscan: 4,
  });
  const vItems = virtualizer.getVirtualItems();

  useEffect(() => {
    if (refreshIntervalTime < 0) return undefined;
    if (
      timelineState.status === AsyncStatus.Error &&
      isNotificationsUnsupportedError(timelineState.error)
    ) {
      return undefined;
    }
    return setVisibleInterval(silentReload, refreshIntervalTime);
  }, [silentReload, refreshIntervalTime, timelineState]);

  const handleScrollTopVisibility = useCallback(
    (onTop: boolean) => setRefreshIntervalTime(onTop ? DEFAULT_REFRESH_MS : -1),
    []
  );

  useEffect(() => {
    loadTimeline().catch(() => undefined);
  }, [loadTimeline]);

  const lastVItem = vItems[vItems.length - 1];
  const lastVItemIndex: number | undefined = lastVItem?.index;
  useEffect(() => {
    if (
      timelineState.status === AsyncStatus.Success &&
      notificationTimeline.groups.length - 1 === lastVItemIndex &&
      notificationTimeline.nextToken
    ) {
      loadTimeline(notificationTimeline.nextToken).catch(() => undefined);
    }
  }, [timelineState, notificationTimeline, lastVItemIndex, loadTimeline]);

  if (!session) return null;

  const unsupported =
    timelineState.status === AsyncStatus.Error &&
    isNotificationsUnsupportedError(timelineState.error);

  return (
    <Page>
      <PageHeader balance>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" basis="No">
            {screenSize === ScreenSize.Mobile && (
              <BackRouteHandler>
                {(onBack) => (
                  <IconButton onClick={onBack}>
                    <Icon src={Icons.ArrowLeft} />
                  </IconButton>
                )}
              </BackRouteHandler>
            )}
          </Box>
          <Box alignItems="Center" gap="200">
            {screenSize !== ScreenSize.Mobile && <Icon size="400" src={Icons.Message} />}
            <Text size="H3" truncate>
              {t('nav.notifications.notificationMessages')}
            </Text>
          </Box>
          <Box grow="Yes" basis="No" />
        </Box>
      </PageHeader>

      <Box style={{ position: 'relative' }} grow="Yes">
        <Scroll ref={scrollRef} hideTrack visibility="Hover">
          <PageContent>
            <PageContentCenter>
              <Box direction="Column" gap="200">
                <Box ref={scrollTopAnchorRef} direction="Column" gap="100">
                  <span data-spacing-node />
                  <Text size="L400">{t('nav.notifications.filter')}</Text>
                  <Box gap="200">
                    <Chip
                      onClick={() => setOnlyHighlighted(false)}
                      variant={!onlyHighlight ? 'Success' : 'Surface'}
                      aria-pressed={!onlyHighlight}
                      before={!onlyHighlight && <Icon size="100" src={Icons.Check} />}
                      outlined
                    >
                      <Text size="T200">{t('nav.notifications.allNotifications')}</Text>
                    </Chip>
                    <Chip
                      onClick={() => setOnlyHighlighted(true)}
                      variant={onlyHighlight ? 'Success' : 'Surface'}
                      aria-pressed={onlyHighlight}
                      before={onlyHighlight && <Icon size="100" src={Icons.Check} />}
                      outlined
                    >
                      <Text size="T200">{t('nav.notifications.highlighted')}</Text>
                    </Chip>
                  </Box>
                </Box>
                <ScrollTopContainer
                  scrollRef={scrollRef}
                  anchorRef={scrollTopAnchorRef}
                  onVisibilityChange={handleScrollTopVisibility}
                >
                  <IconButton
                    onClick={() => virtualizer.scrollToOffset(0)}
                    variant="SurfaceVariant"
                    radii="Pill"
                    outlined
                    size="300"
                    aria-label={t('nav.notifications.scrollToTop')}
                  >
                    <Icon src={Icons.ChevronTop} size="300" />
                  </IconButton>
                </ScrollTopContainer>
                <div
                  style={{
                    position: 'relative',
                    height: virtualizer.getTotalSize(),
                  }}
                >
                  {vItems.map((vItem) => {
                    const group = notificationTimeline.groups[vItem.index];
                    if (!group) return null;
                    const groupRoom = roomListState?.roomsById[group.roomId];
                    if (!groupRoom) return null;

                    return (
                      <VirtualTile
                        virtualItem={vItem}
                        style={{ paddingTop: config.space.S500 }}
                        ref={virtualizer.measureElement}
                        key={vItem.index}
                      >
                        <NativeRoomNotificationsGroup
                          session={session}
                          room={groupRoom}
                          notifications={group.notifications}
                          hideActivity={hideActivity}
                          onOpen={navigateRoom}
                          legacyUsernameColor={
                            legacyUsernameColor || mDirects.has(groupRoom.roomId)
                          }
                          hour24Clock={hour24Clock}
                          dateFormatString={dateFormatString}
                        />
                      </VirtualTile>
                    );
                  })}
                </div>

                {timelineState.status === AsyncStatus.Success &&
                  notificationTimeline.groups.length === 0 && (
                    <Box
                      className={ContainerColor({ variant: 'SurfaceVariant' })}
                      style={{
                        padding: config.space.S300,
                        borderRadius: config.radii.R400,
                      }}
                      direction="Column"
                      gap="200"
                    >
                      <Text>{t('nav.notifications.noNotifications')}</Text>
                      <Text size="T200">{t('nav.notifications.youDonTHave')}</Text>
                    </Box>
                  )}

                {timelineState.status === AsyncStatus.Loading && (
                  <Box direction="Column" gap="100">
                    {[...Array(8).keys()].map((key) => (
                      <SequenceCard
                        variant="SurfaceVariant"
                        key={key}
                        style={{ minHeight: toRem(80) }}
                      />
                    ))}
                  </Box>
                )}

                {unsupported && (
                  <Box
                    className={ContainerColor({ variant: 'SurfaceVariant' })}
                    style={{
                      padding: config.space.S300,
                      borderRadius: config.radii.R400,
                    }}
                    direction="Column"
                    gap="200"
                  >
                    <Text size="L400">{t('nav.notifications.notificationMessages')}</Text>
                    <Text size="T300" priority="300">
                      This version of the Rust backend sidecar does not support fetching server
                      notifications yet (requires backend_notifications).
                    </Text>
                  </Box>
                )}

                {timelineState.status === AsyncStatus.Error && !unsupported && (
                  <Box
                    className={ContainerColor({ variant: 'Critical' })}
                    style={{
                      padding: config.space.S300,
                      borderRadius: config.radii.R400,
                    }}
                    direction="Column"
                    gap="200"
                  >
                    <Text size="T300">{formatNativeError(timelineState.error)}</Text>
                    <Box>
                      <Button
                        size="300"
                        variant="Critical"
                        fill="Soft"
                        onClick={() => {
                          loadTimeline().catch(() => undefined);
                        }}
                      >
                        <Text size="B300">{t('nativeBackend.retry')}</Text>
                      </Button>
                    </Box>
                  </Box>
                )}
              </Box>
            </PageContentCenter>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
