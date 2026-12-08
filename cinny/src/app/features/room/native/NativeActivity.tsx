import React from 'react';
import { Avatar, Box, Icon, Icons, Text, config, toRem } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { TypingIndicator } from '../../../components/typing-indicator';
import { UserAvatar } from '../../../components/user-avatar';
import { useNativeMediaUrl } from '../../../hooks/useNativeMediaUrl';
import { MAX_READERS_SHOWN } from '../../../../client/nativeRoomActivity';
import type { NativeSession } from '../../../../client/nativeSession';
import * as css from '../RoomViewTyping.css';

type NativeTypingProps = {
  /** Display names of the people typing, ourselves already left out. */
  names: string[];
};

/** "X is typing…" above the composer, on the same pill as the matrix-js-sdk room view. */
export function NativeTypingIndicator({ names }: NativeTypingProps) {
  const { t } = useTranslation();
  if (names.length === 0) return null;
  const bold = (name: string) => <b key={name}>{name}</b>;
  const dim = (text: string, key: string) => (
    <Text key={key} as="span" size="Inherit" priority="300">
      {text}
    </Text>
  );
  let label;
  if (names.length === 1) {
    label = [bold(names[0]), dim(t('room.viewTyping.isTyping'), 'is')];
  } else if (names.length === 2) {
    label = [
      bold(names[0]),
      dim(t('room.viewTyping.and'), 'and'),
      bold(names[1]),
      dim(t('room.viewTyping.areTyping'), 'are'),
    ];
  } else if (names.length === 3) {
    label = [
      bold(names[0]),
      dim(', ', 'comma'),
      bold(names[1]),
      dim(t('room.viewTyping.and'), 'and'),
      bold(names[2]),
      dim(t('room.viewTyping.areTyping'), 'are'),
    ];
  } else {
    label = [
      bold(names[0]),
      dim(', ', 'comma1'),
      bold(names[1]),
      dim(', ', 'comma2'),
      bold(names[2]),
      dim(t('room.viewTyping.and'), 'and'),
      <b key="others">
        {names.length - 3} {t('room.viewTyping.others')}
      </b>,
      dim(t('room.viewTyping.areTyping'), 'are'),
    ];
  }
  return (
    <div className={css.TypingAnchor}>
      <div className={css.TypingColumn}>
        <Box
          className={classNames(css.RoomViewTyping)}
          alignItems="Center"
          gap="200"
          role="status"
          aria-live="polite"
          style={{ paddingRight: config.space.S300 }}
        >
          <TypingIndicator size="300" />
          <Text className={css.TypingText} size="T200" truncate>
            {label}
          </Text>
        </Box>
      </div>
    </div>
  );
}

type ReaderAvatarProps = {
  session: NativeSession;
  userId: string;
  name: string;
  avatarMxc?: string;
};

function ReaderAvatar({ session, userId, name, avatarMxc }: ReaderAvatarProps) {
  const src = useNativeMediaUrl(session, avatarMxc, { width: 32, height: 32, method: 'crop' });
  return (
    <Avatar size="200" radii="Pill" title={name}>
      <UserAvatar
        surface="chat"
        userId={userId}
        src={src}
        alt={name}
        renderFallback={() => <Icon size="50" src={Icons.User} filled />}
      />
    </Avatar>
  );
}

type NativeReadersProps = {
  session: NativeSession;
  /** Users whose read marker sits on this message. */
  userIds: string[];
  nameOf: (userId: string) => string;
  avatarMxcOf: (userId: string) => string | undefined;
};

/** The small avatars under a message: who has read up to here. */
export function NativeReaders({ session, userIds, nameOf, avatarMxcOf }: NativeReadersProps) {
  const shown = userIds.slice(0, MAX_READERS_SHOWN);
  const more = userIds.length - shown.length;
  return (
    <Box
      justifyContent="End"
      alignItems="Center"
      gap="100"
      data-read-by={userIds.join(' ')}
      title={`Read by ${userIds.map(nameOf).join(', ')}`}
      style={{ padding: `0 ${config.space.S400}`, minHeight: toRem(16) }}
    >
      {shown.map((userId) => (
        <ReaderAvatar
          key={userId}
          session={session}
          userId={userId}
          name={nameOf(userId)}
          avatarMxc={avatarMxcOf(userId)}
        />
      ))}
      {more > 0 && (
        <Text size="T200" priority="300">
          {`+${more}`}
        </Text>
      )}
    </Box>
  );
}
