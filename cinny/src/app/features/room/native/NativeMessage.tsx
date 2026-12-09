import React, { MouseEventHandler, useMemo, useState } from 'react';
import { Avatar, Box, Button, Icon, IconButton, Icons, Menu, Text, color, toRem } from 'folds';
import { HTMLReactParserOptions } from 'html-react-parser';
import { Opts as LinkifyOpts } from 'linkifyjs';
import classNames from 'classnames';
import {
  AvatarBase,
  BubbleLayout,
  CompactLayout,
  MessageBase,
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
import { Reaction } from '../../../components/message/Reaction';
import { ReplyLayout } from '../../../components/message/Reply';
import { UserAvatar } from '../../../components/user-avatar';
import { useNativeMediaUrl } from '../../../hooks/useNativeMediaUrl';
import { MessageLayout, MessageSpacing } from '../../../state/settings';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { replyPreviewText } from '../../../utils/replyPreview';
import { JUMBO_EMOJI_REG } from '../../../utils/regex';
import colorMXID from '../../../../util/colorMXID';
import * as css from '../message/styles.css';
import type { NativeSession } from '../../../../client/nativeSession';
import type { NativeTimelineItem } from '../../../../client/nativeTimelineView';
import { NativeFile, NativeImage, NativePlayer } from './NativeMedia';

/** The quick reactions of the hover bar. */
export const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🎉'];

export type NativeMessageActions = {
  onReply: (item: NativeTimelineItem) => void;
  onEdit: (item: NativeTimelineItem) => void;
  onDelete: (item: NativeTimelineItem) => void;
  /** Adds the reaction, or takes ours back when we already reacted with that key. */
  onReact: (item: NativeTimelineItem, key: string) => void;
  onRetry: (item: NativeTimelineItem) => void;
  onDiscard: (item: NativeTimelineItem) => void;
  /**
   * Opens the thread of a message (a new one, or the one the message starts). Left out in the
   * thread panel itself, where there is no thread inside a thread.
   */
  onOpenThread?: (item: NativeTimelineItem) => void;
  /** Saves or removes the message from `app.diddy.saved_messages`. */
  onToggleSave?: (item: NativeTimelineItem) => void;
};

type NativeMessageProps = NativeMessageActions & {
  session: NativeSession;
  item: NativeTimelineItem;
  layout: MessageLayout;
  spacing: MessageSpacing;
  hour24Clock: boolean;
  dateFormatString: string;
  htmlReactParserOptions: HTMLReactParserOptions;
  linkifyOpts: LinkifyOpts;
  /** Shows the item as being edited in the composer. */
  editing?: boolean;
  /** Name of a user id, when known; the local part otherwise. */
  nameOf: (userId: string) => string;
  /** Sender avatar MXC URI from room members, when known. */
  avatarMxc?: string;
  /** Whether the delete button shows: our own messages, or any with the `redact` power level. */
  canDelete?: boolean;
  /** Whether the message is currently bookmarked in Inbox → Saved. */
  saved?: boolean;
  /** Scrolls to the answered event if it is loaded. */
  onJumpTo?: (eventId: string) => void;
};

function NativeBody({
  item,
  session,
  nameOf,
  htmlReactParserOptions,
  linkifyOpts,
}: Pick<
  NativeMessageProps,
  'item' | 'session' | 'nameOf' | 'htmlReactParserOptions' | 'linkifyOpts'
>) {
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
    let content;
    if (kind === 'image')
      content = <NativeImage session={session} media={media} alt={item.body || media.filename} />;
    else if (kind === 'video' || kind === 'audio') {
      content = <NativePlayer session={session} media={media} video={kind === 'video'} />;
    } else content = <NativeFile session={session} media={media} />;
    return (
      <Box direction="Column" gap="100">
        {content}
      </Box>
    );
  }
  const text = (
    <RenderBody
      body={item.body}
      customBody={item.formattedBody}
      htmlReactParserOptions={htmlReactParserOptions}
      linkifyOpts={linkifyOpts}
    />
  );
  return (
    <MessageTextBody
      emote={kind === 'emote'}
      notice={kind === 'notice'}
      preWrap={item.formattedBody === undefined}
      jumboEmoji={JUMBO_EMOJI_REG.test(item.body)}
    >
      {kind === 'emote' && <b>{`${nameOf(item.sender)} `}</b>}
      {text}
      {item.edited && <MessageEditedContent />}
    </MessageTextBody>
  );
}

export function NativeMessage({
  session,
  item,
  layout,
  spacing,
  hour24Clock,
  dateFormatString,
  htmlReactParserOptions,
  linkifyOpts,
  editing,
  nameOf,
  avatarMxc,
  canDelete = item.mine,
  saved = false,
  onJumpTo,
  onReply,
  onEdit,
  onDelete,
  onReact,
  onRetry,
  onDiscard,
  onOpenThread,
  onToggleSave,
}: NativeMessageProps) {
  const [hover, setHover] = useState(false);
  const [reactMenu, setReactMenu] = useState(false);
  const confirmed = item.status === undefined;
  const actionable = confirmed && item.kind !== 'redacted' && item.kind !== 'undecryptable';
  const canEdit =
    item.mine &&
    actionable &&
    (item.kind === 'text' || item.kind === 'emote' || item.kind === 'notice');
  const name = nameOf(item.sender);
  const usernameColor = colorMXID(item.sender);
  const isModern = layout !== MessageLayout.Compact && layout !== MessageLayout.Bubble;

  const reply = useMemo(() => {
    if (!item.replyTo) return null;
    const { replyTo } = item;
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
        onClick={onJumpTo && replyTo.sender ? () => onJumpTo(replyTo.eventId) : undefined}
        style={onJumpTo && replyTo.sender ? { cursor: 'pointer' } : undefined}
      >
        <Text size="T300" truncate>
          {preview}
        </Text>
      </ReplyLayout>
    );
  }, [item, nameOf, onJumpTo]);

  const headerJSX = !item.collapse && (
    <Box
      gap="300"
      direction={layout === MessageLayout.Compact ? 'RowReverse' : 'Row'}
      justifyContent={layout === MessageLayout.Modern ? 'Start' : 'SpaceBetween'}
      alignItems="Baseline"
      grow="Yes"
    >
      <Box alignItems="Center" gap="200">
        <Username as="span" style={{ color: usernameColor }} data-user-id={item.sender}>
          <Text as="span" size={layout === MessageLayout.Bubble ? 'T300' : 'T400'} truncate>
            <UsernameBold>{name}</UsernameBold>
          </Text>
        </Username>
      </Box>
      {item.timestampMs !== null && (
        <Box shrink="No" gap="200" alignItems="Baseline">
          <Time
            ts={item.timestampMs}
            compact={layout === MessageLayout.Compact}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          />
        </Box>
      )}
    </Box>
  );

  const showAvatar = !item.collapse && layout !== MessageLayout.Compact;
  const avatarUrl = useNativeMediaUrl(session, showAvatar ? avatarMxc : undefined, {
    width: 96,
    height: 96,
    method: 'crop',
  });
  const avatarJSX = showAvatar && (
    <AvatarBase className={layout === MessageLayout.Bubble ? css.BubbleAvatarBase : undefined}>
      <Avatar className={css.MessageAvatar} size="400" radii="Pill">
        <UserAvatar
          surface="chat"
          userId={item.sender}
          src={avatarUrl}
          alt={name}
          renderFallback={() => <Icon size="200" src={Icons.User} filled />}
        />
      </Avatar>
    </AvatarBase>
  );

  const reactions =
    item.reactions.length > 0 ? (
      <Box className={css.ReactionsContainer} gap="200" wrap="Wrap">
        {item.reactions.map((reaction) => (
          <Reaction
            key={reaction.key}
            count={reaction.count}
            reaction={reaction.key}
            aria-pressed={reaction.mine}
            title={reaction.senders.map(nameOf).join(', ')}
            onClick={() => onReact(item, reaction.key)}
          />
        ))}
      </Box>
    ) : null;

  const summary = item.threadSummary;
  const threadJSX =
    summary && onOpenThread && actionable ? (
      <Box style={{ marginTop: toRem(4) }}>
        <Button
          size="300"
          variant="Secondary"
          fill="Soft"
          radii="300"
          before={<Icon src={Icons.Thread} size="100" />}
          onClick={() => onOpenThread(item)}
          aria-label={`Open thread, ${summary.count} ${summary.count === 1 ? 'reply' : 'replies'}`}
          data-thread-summary
        >
          <Text size="B300">
            {summary.count} {summary.count === 1 ? 'reply' : 'replies'}
          </Text>
          {summary.latestSender && (
            <Text size="T200" priority="300" truncate>
              {` · last by ${nameOf(summary.latestSender)}`}
            </Text>
          )}
        </Button>
      </Box>
    ) : null;

  const failed = item.status === 'failed';
  const statusJSX =
    item.status === undefined ? null : (
      <Box alignItems="Center" gap="200" style={{ marginTop: toRem(2) }}>
        {failed ? (
          <>
            <Text size="T200" style={{ color: color.Critical.Main }}>
              Not sent{item.error ? `: ${item.error}` : ''}
            </Text>
            <Button size="300" variant="Critical" fill="None" onClick={() => onRetry(item)}>
              <Text size="B300">Retry</Text>
            </Button>
            <Button size="300" variant="Secondary" fill="None" onClick={() => onDiscard(item)}>
              <Text size="B300">Discard</Text>
            </Button>
          </>
        ) : (
          <Text size="T200" priority="300">
            Sending…
          </Text>
        )}
      </Box>
    );

  const contentJSX = (
    <Box
      direction="Column"
      alignSelf="Start"
      style={{ maxWidth: '100%', opacity: item.status === 'sending' ? 0.6 : 1 }}
    >
      {isModern ? null : reply}
      <NativeBody
        item={item}
        session={session}
        nameOf={nameOf}
        htmlReactParserOptions={htmlReactParserOptions}
        linkifyOpts={linkifyOpts}
      />
      {reactions}
      {threadJSX}
      {statusJSX}
    </Box>
  );

  const toggleReactMenu: MouseEventHandler<HTMLButtonElement> = () => setReactMenu((open) => !open);

  return (
    <MessageBase
      className={classNames(css.MessageBase, {
        [css.MessageBaseBubbleCollapsed]: layout === MessageLayout.Bubble && item.collapse,
      })}
      tabIndex={0}
      space={spacing}
      collapse={item.collapse}
      selected={editing || reactMenu}
      data-event-id={item.eventId}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setReactMenu(false);
      }}
      onFocus={() => setHover(true)}
      onBlur={(evt: React.FocusEvent) => {
        if (!evt.currentTarget.contains(evt.relatedTarget as Node | null)) setHover(false);
      }}
    >
      {actionable && (hover || reactMenu) && (
        <div className={css.MessageOptionsBase}>
          <Menu className={css.MessageOptionsBar} variant="SurfaceVariant">
            <Box gap="100">
              <IconButton
                onClick={toggleReactMenu}
                variant="SurfaceVariant"
                size="300"
                radii="300"
                aria-label="React"
                aria-pressed={reactMenu}
              >
                <Icon src={Icons.SmilePlus} size="100" />
              </IconButton>
              <IconButton
                onClick={() => onReply(item)}
                variant="SurfaceVariant"
                size="300"
                radii="300"
                aria-label="Reply"
              >
                <Icon src={Icons.ReplyArrow} size="100" />
              </IconButton>
              {onOpenThread && (
                <IconButton
                  onClick={() => onOpenThread(item)}
                  variant="SurfaceVariant"
                  size="300"
                  radii="300"
                  aria-label={summary ? 'Open thread' : 'Reply in thread'}
                >
                  <Icon src={Icons.ThreadPlus} size="100" />
                </IconButton>
              )}
              {onToggleSave && (
                <IconButton
                  onClick={() => onToggleSave(item)}
                  variant="SurfaceVariant"
                  size="300"
                  radii="300"
                  aria-label={saved ? 'Remove from saved' : 'Save message'}
                  aria-pressed={saved}
                >
                  <Icon src={Icons.Bookmark} size="100" filled={saved} />
                </IconButton>
              )}
              {canEdit && (
                <IconButton
                  onClick={() => onEdit(item)}
                  variant="SurfaceVariant"
                  size="300"
                  radii="300"
                  aria-label="Edit"
                >
                  <Icon src={Icons.Pencil} size="100" />
                </IconButton>
              )}
              {canDelete && (
                <IconButton
                  onClick={() => onDelete(item)}
                  variant="SurfaceVariant"
                  size="300"
                  radii="300"
                  aria-label="Delete"
                >
                  <Icon src={Icons.Delete} size="100" />
                </IconButton>
              )}
            </Box>
          </Menu>
          {reactMenu && (
            <Menu style={{ marginTop: toRem(4), padding: toRem(4) }}>
              <Box gap="100">
                {QUICK_REACTIONS.map((key) => (
                  <IconButton
                    key={key}
                    size="300"
                    radii="300"
                    variant="SurfaceVariant"
                    aria-label={`React with ${key}`}
                    onClick={() => {
                      setReactMenu(false);
                      onReact(item, key);
                    }}
                  >
                    <Text size="T400">{key}</Text>
                  </IconButton>
                ))}
              </Box>
            </Menu>
          )}
        </div>
      )}
      {layout === MessageLayout.Compact && (
        <CompactLayout before={headerJSX}>{contentJSX}</CompactLayout>
      )}
      {layout === MessageLayout.Bubble && (
        <BubbleLayout before={avatarJSX} header={headerJSX}>
          {contentJSX}
        </BubbleLayout>
      )}
      {isModern && reply ? <div className={css.ReplyModernWrap}>{reply}</div> : null}
      {isModern && (
        <ModernLayout before={avatarJSX}>
          {headerJSX}
          {contentJSX}
        </ModernLayout>
      )}
    </MessageBase>
  );
}

/** The display name of a user id on the native session: the local part until profiles load. */
export const localPartName = (userId: string): string => getMxIdLocalPart(userId) ?? userId;
