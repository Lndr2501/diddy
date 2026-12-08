import React, { useEffect, useMemo, useState } from 'react';
import { Avatar, Box, Icon, Icons, MenuItem, Spinner, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { UserAvatar } from '../../components/user-avatar';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { useNativeAvatarUrl } from '../../hooks/useNativeRoomList';
import {
  MIN_USER_SEARCH_CHARS,
  searchNativeUsers,
  userSuggestions,
} from '../../../client/nativeDirectory';
import type { BackendDirectoryUser } from '../../../client/rustBackend';
import { formatNativeError } from '../../../client/nativeErrorText';
import { getMxIdLocalPart } from '../../utils/matrix';

const SEARCH_DELAY_MS = 300;

function SuggestionRow({
  user,
  onPick,
}: {
  user: BackendDirectoryUser;
  onPick: (userId: string) => void;
}) {
  const src = useNativeAvatarUrl(user.avatarUrl, 32);
  const name = user.displayName || getMxIdLocalPart(user.userId) || user.userId;
  return (
    <MenuItem
      type="button"
      variant="Surface"
      radii="400"
      style={{ padding: `0 ${config.space.S200}` }}
      data-user-id={user.userId}
      onClick={() => onPick(user.userId)}
      before={
        <Avatar size="200" radii="Pill">
          <UserAvatar
            surface="members"
            userId={user.userId}
            src={src}
            alt={name}
            renderFallback={() => <Icon size="50" src={Icons.User} filled />}
          />
        </Avatar>
      }
    >
      <Box direction="Column" style={{ minWidth: 0 }}>
        <Text size="T300" truncate>
          {name}
        </Text>
        {name !== user.userId && (
          <Text size="T200" priority="300" truncate>
            {user.userId}
          </Text>
        )}
      </Box>
    </MenuItem>
  );
}

type NativeUserSuggestionsProps = {
  /** What the person typed so far. */
  term: string;
  /** People who must not be offered (the account itself, members who are already in). */
  exclude?: ReadonlySet<string>;
  onPick: (userId: string) => void;
};

/** The user directory's answers for a typed term, one click each. Renders nothing for a short term. */
export function NativeUserSuggestions({ term, exclude, onPick }: NativeUserSuggestionsProps) {
  const { t } = useTranslation();
  const session = useNativeSession();
  const typed = term.trim();
  const [found, setFound] = useState<{ term: string; users: BackendDirectoryUser[] }>();
  const [error, setError] = useState<{ term: string; message: string }>();

  useEffect(() => {
    if (!session || typed.length < MIN_USER_SEARCH_CHARS) return undefined;
    let current = true;
    const timer = window.setTimeout(() => {
      searchNativeUsers(session, typed)
        .then((users) => {
          if (!current) return;
          setError(undefined);
          setFound({ term: typed, users });
        })
        .catch((err: unknown) => {
          if (current) setError({ term: typed, message: formatNativeError(err) });
        });
    }, SEARCH_DELAY_MS);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [session, typed]);

  const users = useMemo(
    () => userSuggestions(typed, found?.users ?? [], exclude),
    [typed, found, exclude]
  );
  if (!session || typed.length < MIN_USER_SEARCH_CHARS) return null;
  const waiting = found?.term !== typed && error?.term !== typed;

  return (
    <Box direction="Column" gap="100" aria-live="polite">
      {users.map((user) => (
        <SuggestionRow key={user.userId} user={user} onPick={onPick} />
      ))}
      {waiting && users.length === 0 && <Spinner size="200" variant="Secondary" />}
      {!waiting && users.length === 0 && !error && (
        <Text size="T200" priority="300">
          {t('nativeBackend.userSearch.none')}
        </Text>
      )}
      {error?.term === typed && (
        <Text size="T200" priority="300">
          {t('nativeBackend.userSearch.failed', { message: error.message })}
        </Text>
      )}
    </Box>
  );
}
