import React, { KeyboardEvent as ReactKeyboardEvent, useEffect, useMemo } from 'react';
import { Editor } from 'slate';
import { Avatar, Box, Icon, Icons, MenuItem, Text, toRem } from 'folds';
import {
  AutocompleteMenu,
  AutocompleteQuery,
} from '../../../components/editor/autocomplete';
import { createEmoticonElement, createMentionElement, moveCursor, replaceWithElement } from '../../../components/editor/utils';
import { UserAvatar } from '../../../components/user-avatar';
import { UseAsyncSearchOptions, useAsyncSearch } from '../../../hooks/useAsyncSearch';
import { useEmojiData } from '../../../hooks/useEmojiData';
import { useKeyDown } from '../../../hooks/useKeyDown';
import { useNativeMediaUrl } from '../../../hooks/useNativeMediaUrl';
import { ImagePack, ImageUsage, PackImageReader } from '../../../plugins/custom-emoji';
import { IEmoji, emojis } from '../../../plugins/emoji';
import { getEmoticonSearchStr } from '../../../plugins/utils';
import { onTabPress } from '../../../utils/keyboard';
import type { NativeSession } from '../../../../client/nativeSession';
import type { BackendRoom, BackendRoomMember } from '../../../../client/rustBackend';
import {
  guessUserId,
  mentionRoomName,
  searchMembers,
  searchRooms,
} from '../../../../client/nativeMentions';

type Common = {
  editor: Editor;
  query: AutocompleteQuery<string>;
  requestClose: () => void;
};

const nameOfMember = (member: BackendRoomMember): string =>
  member.displayName?.trim() || member.userId.slice(1).split(':')[0] || member.userId;

function MemberRow({
  session,
  member,
  onPick,
}: {
  session: NativeSession;
  member: BackendRoomMember;
  onPick: (member: BackendRoomMember) => void;
}) {
  const name = nameOfMember(member);
  const src = useNativeMediaUrl(session, member.avatarUrl ?? undefined, {
    width: 32,
    height: 32,
    method: 'crop',
  });
  return (
    <MenuItem
      as="button"
      radii="300"
      onKeyDown={(evt: ReactKeyboardEvent<HTMLButtonElement>) =>
        onTabPress(evt, () => onPick(member))
      }
      onClick={() => onPick(member)}
      after={
        <Text size="T200" priority="300" truncate>
          {member.userId}
        </Text>
      }
      before={
        <Avatar size="200" radii="Pill">
          <UserAvatar
            surface="members"
            userId={member.userId}
            src={src}
            alt={name}
            renderFallback={() => <Icon size="50" src={Icons.User} filled />}
          />
        </Avatar>
      }
    >
      <Text style={{ flexGrow: 1 }} size="B400" truncate>
        {name}
      </Text>
    </MenuItem>
  );
}

type UserMentionProps = Common & {
  session: NativeSession;
  roomId: string;
  roomAlias?: string;
  members: BackendRoomMember[];
  selfUserId: string;
};

/** `@name`: the room's members, `@room`, or a typed user id nobody matched. */
export function NativeUserMentionAutocomplete({
  session,
  roomId,
  roomAlias,
  members,
  selfUserId,
  editor,
  query,
  requestClose,
}: UserMentionProps) {
  const matches = useMemo(() => searchMembers(members, query.text, 20), [members, query.text]);
  const roomMention = roomAlias || roomId;

  const pick = (userId: string, name: string) => {
    const element = createMentionElement(
      userId,
      name.startsWith('@') ? name : `@${name}`,
      userId === selfUserId || userId === roomMention
    );
    replaceWithElement(editor, query.range, element);
    moveCursor(editor, true);
    requestClose();
  };

  useKeyDown(window, (evt: KeyboardEvent) => {
    onTabPress(evt, () => {
      if (query.text === 'room') {
        pick(roomMention, '@room');
        return;
      }
      if (matches.length === 0) {
        const userId = guessUserId(query.text, selfUserId);
        pick(userId, userId);
        return;
      }
      pick(matches[0].userId, nameOfMember(matches[0]));
    });
  });

  const guessed = guessUserId(query.text, selfUserId);
  return (
    <AutocompleteMenu headerContent={<Text size="L400">Mentions</Text>} requestClose={requestClose}>
      {query.text === 'room' && (
        <MenuItem
          as="button"
          radii="300"
          onClick={() => pick(roomMention, '@room')}
          before={
            <Avatar size="200" radii="Pill">
              <Icon size="50" src={Icons.Hash} />
            </Avatar>
          }
        >
          <Text style={{ flexGrow: 1 }} size="B400">
            @room
          </Text>
        </MenuItem>
      )}
      {matches.length === 0 ? (
        <MenuItem
          as="button"
          radii="300"
          onClick={() => pick(guessed, guessed)}
          before={
            <Avatar size="200" radii="Pill">
              <Icon size="50" src={Icons.User} filled />
            </Avatar>
          }
        >
          <Text style={{ flexGrow: 1 }} size="B400">
            {guessed}
          </Text>
        </MenuItem>
      ) : (
        matches.map((member) => (
          <MemberRow
            key={member.userId}
            session={session}
            member={member}
            onPick={(m) => pick(m.userId, nameOfMember(m))}
          />
        ))
      )}
    </AutocompleteMenu>
  );
}

type RoomMentionProps = Common & {
  roomId: string;
  rooms: BackendRoom[];
};

/** `#room`: the joined rooms, by name or alias. */
export function NativeRoomMentionAutocomplete({
  roomId,
  rooms,
  editor,
  query,
  requestClose,
}: RoomMentionProps) {
  const matches = useMemo(
    () => searchRooms(rooms.filter((room) => !room.isSpace), query.text, 20),
    [rooms, query.text]
  );

  const pick = (room: BackendRoom) => {
    const alias = room.canonicalAlias ?? room.roomId;
    const name = mentionRoomName(room);
    const element = createMentionElement(
      alias,
      name.startsWith('#') ? name : `#${name}`,
      room.roomId === roomId
    );
    replaceWithElement(editor, query.range, element);
    moveCursor(editor, true);
    requestClose();
  };

  useKeyDown(window, (evt: KeyboardEvent) => {
    onTabPress(evt, () => {
      if (matches.length > 0) pick(matches[0]);
    });
  });

  return (
    <AutocompleteMenu headerContent={<Text size="L400">Rooms</Text>} requestClose={requestClose}>
      {matches.length === 0 ? (
        <Box style={{ padding: toRem(8) }}>
          <Text size="T300" priority="300">
            No matching room
          </Text>
        </Box>
      ) : (
        matches.map((room) => (
          <MenuItem
            key={room.roomId}
            as="button"
            radii="300"
            onKeyDown={(evt: ReactKeyboardEvent<HTMLButtonElement>) =>
              onTabPress(evt, () => pick(room))
            }
            onClick={() => pick(room)}
            after={
              <Text size="T200" priority="300" truncate>
                {room.canonicalAlias ?? ''}
              </Text>
            }
            before={
              <Avatar size="200">
                <Icon src={Icons.Hash} size="100" />
              </Avatar>
            }
          >
            <Text style={{ flexGrow: 1 }} size="B400" truncate>
              {mentionRoomName(room)}
            </Text>
          </MenuItem>
        ))
      )}
    </AutocompleteMenu>
  );
}

type EmoticonItem = PackImageReader | IEmoji;

const SEARCH_OPTIONS: UseAsyncSearchOptions = { matchOptions: { contain: true } };

function EmoticonRow({
  session,
  item,
  onPick,
}: {
  session: NativeSession;
  item: EmoticonItem;
  onPick: (key: string, shortcode: string) => void;
}) {
  const custom = 'url' in item;
  const key = custom ? item.url : item.unicode;
  const src = useNativeMediaUrl(session, custom ? item.url : undefined, {
    width: 48,
    height: 48,
    method: 'scale',
  });
  return (
    <MenuItem
      as="button"
      radii="300"
      onKeyDown={(evt: ReactKeyboardEvent<HTMLButtonElement>) =>
        onTabPress(evt, () => onPick(key, item.shortcode))
      }
      onClick={() => onPick(key, item.shortcode)}
      before={
        custom ? (
          <Box
            shrink="No"
            as="img"
            src={src ?? ''}
            alt={item.shortcode}
            style={{ width: toRem(24), height: toRem(24), objectFit: 'contain' }}
          />
        ) : (
          <Box
            shrink="No"
            as="span"
            display="InlineFlex"
            style={{ fontSize: toRem(24), lineHeight: toRem(24) }}
          >
            {key}
          </Box>
        )
      }
    >
      <Text style={{ flexGrow: 1 }} size="B400" truncate>
        :{item.shortcode}:
      </Text>
    </MenuItem>
  );
}

type EmoticonProps = Common & {
  session: NativeSession;
  packs: ImagePack[];
};

/** `:shortcode:`: the unicode emoji and the custom emoji of the user's, the room's and global packs. */
export function NativeEmoticonAutocomplete({
  session,
  packs,
  editor,
  query,
  requestClose,
}: EmoticonProps) {
  const emojiData = useEmojiData();
  const searchList = useMemo(() => {
    const list: EmoticonItem[] = [];
    return list.concat(
      packs.flatMap((pack) => pack.getImages(ImageUsage.Emoticon)),
      emojis
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [packs, emojiData]);

  const [result, search, resetSearch] = useAsyncSearch(
    searchList,
    getEmoticonSearchStr,
    SEARCH_OPTIONS
  );
  const shown = result ? result.items.slice(0, 20) : [];

  useEffect(() => {
    if (query.text) search(query.text);
    else resetSearch();
  }, [query.text, search, resetSearch]);

  const pick = (key: string, shortcode: string) => {
    replaceWithElement(editor, query.range, createEmoticonElement(key, shortcode));
    moveCursor(editor, true);
    requestClose();
  };

  useKeyDown(window, (evt: KeyboardEvent) => {
    onTabPress(evt, () => {
      if (shown.length === 0) return;
      const first = shown[0];
      pick('url' in first ? first.url : first.unicode, first.shortcode);
    });
  });

  if (shown.length === 0) return null;
  return (
    <AutocompleteMenu headerContent={<Text size="L400">Emojis</Text>} requestClose={requestClose}>
      {shown.map((item) => (
        <EmoticonRow
          key={item.shortcode + ('url' in item ? item.url : item.unicode)}
          session={session}
          item={item}
          onPick={pick}
        />
      ))}
    </AutocompleteMenu>
  );
}
