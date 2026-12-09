import React, { MouseEventHandler, forwardRef, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Avatar,
  Box,
  Chip,
  Header,
  Icon,
  IconButton,
  Icons,
  Menu,
  Scroll,
  Spinner,
  Text,
  color,
  config,
  toRem,
} from 'folds';
import { useTranslation } from 'react-i18next';
import type { NativeSession } from '../../../../client/nativeSession';
import type { BackendMessage } from '../../../../client/rustBackend';
import {
  resolveNativePinnedMessages,
  unpinNativeEvent,
} from '../../../../client/nativePinnedEvents';
import { NativeTimelineItem, buildTimelineItems } from '../../../../client/nativeTimelineView';
import { SequenceCard } from '../../../components/sequence-card';
import {
  AvatarBase,
  DefaultPlaceholder,
  ModernLayout,
  RenderBody,
  Time,
  Username,
  UsernameBold,
} from '../../../components/message';
import { MessageTextBody } from '../../../components/message/layout';
import {
  MessageBadEncryptedContent,
  MessageDeletedContent,
  MessageEditedContent,
  MessageUnsupportedContent,
} from '../../../components/message/content';
import { UserAvatar } from '../../../components/user-avatar';
import { useNativeAvatarUrl } from '../../../hooks/useNativeRoomList';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { LINKIFY_OPTS, getReactCustomHtmlParser } from '../../../plugins/react-custom-html-parser';
import { JUMBO_EMOJI_REG } from '../../../utils/regex';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import colorMXID from '../../../../util/colorMXID';
import * as css from '../room-pin-menu/RoomPinMenu.css';
import { NativeFile, NativeImage, NativePlayer } from './NativeMedia';

type NativePinnedItemProps = {
  session: NativeSession;
  roomId: string;
  eventId: string;
  item: NativeTimelineItem | undefined;
  loading: boolean;
  canPinEvent: boolean;
  nameOf: (userId: string) => string;
  avatarMxcOf: (userId: string) => string | undefined;
  hour24Clock: boolean;
  dateFormatString: string;
  htmlReactParserOptions: ReturnType<typeof getReactCustomHtmlParser>;
  onOpen: (eventId: string) => void;
  onUnpinned: (nextIds: string[]) => void;
};

function NativePinnedMessage({
  session,
  roomId,
  eventId,
  item,
  loading,
  canPinEvent,
  nameOf,
  avatarMxcOf,
  hour24Clock,
  dateFormatString,
  htmlReactParserOptions,
  onOpen,
  onUnpinned,
}: NativePinnedItemProps) {
  const { t } = useTranslation();
  const avatarMxc = item ? avatarMxcOf(item.sender) : undefined;
  const avatarUrl = useNativeAvatarUrl(avatarMxc, 48);

  const [unpinState, unpin] = useAsyncCallback(
    useCallback(async () => {
      const next = await unpinNativeEvent(session, roomId, eventId);
      onUnpinned(next);
      return next;
    }, [session, roomId, eventId, onUnpinned])
  );

  const handleOpenClick: MouseEventHandler = (evt) => {
    evt.stopPropagation();
    onOpen(eventId);
  };

  const handleUnpinClick: MouseEventHandler = (evt) => {
    evt.stopPropagation();
    unpin();
  };

  const renderOptions = () => (
    <Box shrink="No" gap="200" alignItems="Center">
      <Chip data-event-id={eventId} onClick={handleOpenClick} variant="Secondary" radii="Pill">
        <Text size="T200">{t('room.pinMenu.open')}</Text>
      </Chip>
      {canPinEvent && (
        <IconButton
          data-event-id={eventId}
          variant="Secondary"
          size="300"
          radii="Pill"
          aria-label="Unpin"
          onClick={unpinState.status === AsyncStatus.Loading ? undefined : handleUnpinClick}
          aria-disabled={unpinState.status === AsyncStatus.Loading}
        >
          {unpinState.status === AsyncStatus.Loading ? (
            <Spinner size="100" />
          ) : (
            <Icon src={Icons.Cross} size="100" />
          )}
        </IconButton>
      )}
    </Box>
  );

  if (!item && loading) return <DefaultPlaceholder variant="Secondary" />;
  if (!item) {
    return (
      <Box gap="300" justifyContent="SpaceBetween" alignItems="Center">
        <Box>
          <Text style={{ color: color.Critical.Main }}>
            {t('room.pinMenu.failedToLoadMessage')}
          </Text>
        </Box>
        {renderOptions()}
      </Box>
    );
  }

  const displayName = nameOf(item.sender);
  const usernameColor = colorMXID(item.sender);

  const renderBody = () => {
    const { kind, media } = item;
    if (kind === 'redacted') {
      return (
        <Text>
          <MessageDeletedContent />
        </Text>
      );
    }
    if (kind === 'undecryptable') {
      return (
        <Text>
          <MessageBadEncryptedContent />
        </Text>
      );
    }
    if (kind === 'unsupported') {
      return (
        <Text>
          <MessageUnsupportedContent />
        </Text>
      );
    }
    if ((kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'file') && media) {
      if (kind === 'image') {
        return <NativeImage session={session} media={media} alt={item.body || media.filename} />;
      }
      if (kind === 'video' || kind === 'audio') {
        return <NativePlayer session={session} media={media} video={kind === 'video'} />;
      }
      return <NativeFile session={session} media={media} />;
    }
    return (
      <MessageTextBody
        emote={kind === 'emote'}
        notice={kind === 'notice'}
        preWrap={item.formattedBody === undefined}
        jumboEmoji={JUMBO_EMOJI_REG.test(item.body)}
      >
        {kind === 'emote' && <b>{`${displayName} `}</b>}
        <RenderBody
          body={item.body}
          customBody={item.formattedBody}
          htmlReactParserOptions={htmlReactParserOptions}
          linkifyOpts={LINKIFY_OPTS}
        />
        {item.edited && <MessageEditedContent />}
      </MessageTextBody>
    );
  };

  return (
    <ModernLayout
      before={
        <AvatarBase>
          <Avatar size="300" radii="Pill">
            <UserAvatar
              surface="chat"
              userId={item.sender}
              src={avatarUrl}
              alt={displayName}
              renderFallback={() => <Icon size="200" src={Icons.User} filled />}
            />
          </Avatar>
        </AvatarBase>
      }
    >
      <Box gap="300" justifyContent="SpaceBetween" alignItems="Center" grow="Yes">
        <Box gap="200" alignItems="Baseline">
          <Username style={{ color: usernameColor }}>
            <Text as="span" truncate>
              <UsernameBold>{displayName}</UsernameBold>
            </Text>
          </Username>
          {item.timestampMs !== null && (
            <Time
              ts={item.timestampMs}
              hour24Clock={hour24Clock}
              dateFormatString={dateFormatString}
            />
          )}
        </Box>
        {renderOptions()}
      </Box>
      {renderBody()}
    </ModernLayout>
  );
}

export type NativeRoomPinMenuProps = {
  session: NativeSession;
  roomId: string;
  pinnedEventIds: readonly string[];
  messages: readonly BackendMessage[];
  canPinEvent: boolean;
  nameOf: (userId: string) => string;
  avatarMxcOf: (userId: string) => string | undefined;
  onOpen: (eventId: string) => void;
  onUnpinned: (nextIds: string[]) => void;
  requestClose: () => void;
};

/** Pinned messages menu on the native Rust backend, matching JS `RoomPinMenu`. */
export const NativeRoomPinMenu = forwardRef<HTMLDivElement, NativeRoomPinMenuProps>(
  (
    {
      session,
      roomId,
      pinnedEventIds,
      messages,
      canPinEvent,
      nameOf,
      avatarMxcOf,
      onOpen,
      onUnpinned,
      requestClose,
    },
    ref
  ) => {
    const { t } = useTranslation();
    const [hour24Clock] = useSetting(settingsAtom, 'hour24Clock');
    const [dateFormatString] = useSetting(settingsAtom, 'dateFormatString');
    const userId = session.identity()?.userId ?? '';

    const sortedPinnedEvents = useMemo(
      () => Array.from(pinnedEventIds).reverse(),
      [pinnedEventIds]
    );
    const pinnedKey = sortedPinnedEvents.join('\u0000');

    const [resolvedMessages, setResolvedMessages] = useState<BackendMessage[]>(() => [...messages]);
    const [resolving, setResolving] = useState<boolean>(sortedPinnedEvents.length > 0);

    useEffect(() => {
      if (sortedPinnedEvents.length === 0) {
        setResolvedMessages([...messages]);
        setResolving(false);
        return undefined;
      }
      let active = true;
      setResolving(true);
      resolveNativePinnedMessages(session, roomId, sortedPinnedEvents, messages)
        .then((result) => {
          if (!active) return;
          setResolvedMessages(result.messages);
          setResolving(false);
        })
        .catch(() => {
          if (!active) return;
          setResolving(false);
        });
      return () => {
        active = false;
      };
      // Re-run when the pinned IDs or room changes; `messages` seeds the search.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [session, roomId, pinnedKey]);

    const itemsById = useMemo(() => {
      const built = buildTimelineItems(resolvedMessages, { userId, scope: 'all' });
      return new Map<string, NativeTimelineItem>(built.map((item) => [item.eventId, item]));
    }, [resolvedMessages, userId]);

    const htmlReactParserOptions = useMemo(
      () => getReactCustomHtmlParser(undefined, roomId, { linkifyOpts: LINKIFY_OPTS }),
      [roomId]
    );

    const handleOpen = useCallback(
      (eventId: string) => {
        onOpen(eventId);
        requestClose();
      },
      [onOpen, requestClose]
    );

    return (
      <Menu ref={ref} className={css.PinMenu}>
        <Box grow="Yes" direction="Column">
          <Header className={css.PinMenuHeader} size="500">
            <Box grow="Yes">
              <Text size="H5">{t('room.pinMenu.pinnedMessages')}</Text>
            </Box>
            <Box shrink="No">
              <IconButton size="300" onClick={requestClose} radii="300" aria-label="Close">
                <Icon src={Icons.Cross} size="400" />
              </IconButton>
            </Box>
          </Header>
          <Box grow="Yes">
            <Scroll size="300" hideTrack visibility="Hover">
              <Box className={css.PinMenuContent} direction="Column" gap="200">
                {sortedPinnedEvents.length > 0 ? (
                  sortedPinnedEvents.map((eventId) => (
                    <SequenceCard
                      key={eventId}
                      style={{ padding: config.space.S400, borderRadius: config.radii.R300 }}
                      variant="SurfaceVariant"
                      direction="Column"
                    >
                      <NativePinnedMessage
                        session={session}
                        roomId={roomId}
                        eventId={eventId}
                        item={itemsById.get(eventId)}
                        loading={resolving}
                        canPinEvent={canPinEvent}
                        nameOf={nameOf}
                        avatarMxcOf={avatarMxcOf}
                        hour24Clock={hour24Clock}
                        dateFormatString={dateFormatString}
                        htmlReactParserOptions={htmlReactParserOptions}
                        onOpen={handleOpen}
                        onUnpinned={onUnpinned}
                      />
                    </SequenceCard>
                  ))
                ) : (
                  <Box
                    className={ContainerColor({ variant: 'SurfaceVariant' })}
                    style={{
                      marginBottom: config.space.S200,
                      padding: `${config.space.S700} ${config.space.S400} ${toRem(60)}`,
                      borderRadius: config.radii.R300,
                    }}
                    grow="Yes"
                    direction="Column"
                    gap="400"
                    justifyContent="Center"
                    alignItems="Center"
                  >
                    <Icon src={Icons.Pin} size="600" />
                    <Box
                      style={{ maxWidth: toRem(300) }}
                      direction="Column"
                      gap="200"
                      alignItems="Center"
                    >
                      <Text size="H4" align="Center">
                        {t('room.pinMenu.noPinnedMessages')}
                      </Text>
                      <Text size="T400" align="Center">
                        {t('room.pinMenu.usersWithSufficientPower')}
                      </Text>
                    </Box>
                  </Box>
                )}
              </Box>
            </Scroll>
          </Box>
        </Box>
      </Menu>
    );
  }
);
