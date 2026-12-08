import React, { ChangeEventHandler, FormEventHandler, useCallback, useState } from 'react';
import { Box, Button, Icon, IconButton, Icons, Input, Spinner, Text, color, config } from 'folds';
import { InsetGroup, InsetRow, InsetSection } from '../inset-list';
import { useMatrixClientOptional } from '../../../hooks/useMatrixClient';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { setNativeIgnoredUsers } from '../../../../client/nativeAccountData';
import { formatNativeError } from '../../../../client/nativeErrorText';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { isUserId } from '../../../utils/matrix';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';
import { useAlive } from '../../../hooks/useAlive';
import { BreakWord } from '../../../styles/Text.css';
import { useTranslation } from 'react-i18next';

function IgnoreUserInput({ userList }: { userList: string[] }) {
  const { t } = useTranslation();
  const nativeSession = useNativeSession();
  const mx = useMatrixClientOptional();
  const [userId, setUserId] = useState<string>('');
  const alive = useAlive();

  const [ignoreState, ignore] = useAsyncCallback<void, unknown, [string]>(
    useCallback(
      async (uId: string) => {
        const next = userList.includes(uId) ? userList : [...userList, uId];
        if (nativeSession) {
          await setNativeIgnoredUsers(nativeSession, next);
          return;
        }
        if (!mx) throw new Error('MatrixClient not initialized!');
        await mx.setIgnoredUsers(next);
      },
      [nativeSession, mx, userList]
    )
  );
  const ignoring = ignoreState.status === AsyncStatus.Loading;

  const handleChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const uId = evt.currentTarget.value;
    setUserId(uId);
  };

  const handleReset = () => {
    setUserId('');
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (ignoring) return;

    const target = evt.target as HTMLFormElement | undefined;
    const userIdInput = target?.userIdInput as HTMLInputElement | undefined;
    const uId = userIdInput?.value.trim();
    if (!uId) return;

    if (!isUserId(uId)) return;

    ignore(uId)
      .then(() => {
        if (alive()) {
          setUserId('');
        }
      })
      .catch(() => undefined);
  };

  return (
    <Box direction="Column" gap="100">
      <Box as="form" onSubmit={handleSubmit} gap="200" aria-disabled={ignoring}>
        <Box grow="Yes" direction="Column">
          <Input
            required
            name="userIdInput"
            placeholder={t('settings.ignoredUserList.userServer')}
            value={userId}
            onChange={handleChange}
            variant="Secondary"
            radii="300"
            style={{ paddingRight: config.space.S200 }}
            readOnly={ignoring}
            after={
              userId &&
              !ignoring && (
                <IconButton
                  type="reset"
                  onClick={handleReset}
                  size="300"
                  radii="300"
                  variant="Secondary"
                >
                  <Icon src={Icons.Cross} size="100" />
                </IconButton>
              )
            }
          />
        </Box>
        <Button
          size="400"
          variant="Secondary"
          fill="Soft"
          outlined
          radii="300"
          type="submit"
          disabled={ignoring}
        >
          {ignoring && <Spinner variant="Secondary" size="300" />}
          <Text size="B400">{t('settings.ignoredUserList.block')}</Text>
        </Button>
      </Box>
      {ignoreState.status === AsyncStatus.Error && (
        <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
          {nativeSession
            ? formatNativeError(ignoreState.error)
            : String((ignoreState.error as Error)?.message ?? ignoreState.error)}
        </Text>
      )}
    </Box>
  );
}

function IgnoredUserRow({ userId, userList }: { userId: string; userList: string[] }) {
  const { t } = useTranslation();
  const nativeSession = useNativeSession();
  const mx = useMatrixClientOptional();
  const [unignoreState, unignore] = useAsyncCallback<void, unknown, []>(
    useCallback(async () => {
      const next = userList.filter((uId) => uId !== userId);
      if (nativeSession) {
        await setNativeIgnoredUsers(nativeSession, next);
        return;
      }
      if (!mx) throw new Error('MatrixClient not initialized!');
      await mx.setIgnoredUsers(next);
    }, [nativeSession, mx, userId, userList])
  );

  const handleUnignore = () => {
    unignore().catch(() => undefined);
  };

  const unIgnoring = unignoreState.status === AsyncStatus.Loading;
  return (
    <InsetRow
      title={userId}
      after={
        <Button
          size="300"
          variant="Secondary"
          fill="Soft"
          radii="300"
          onClick={handleUnignore}
          disabled={unIgnoring}
          before={unIgnoring && <Spinner variant="Secondary" size="100" />}
        >
          <Text size="B300">{t('settings.ignoredUserList.unblock')}</Text>
        </Button>
      }
    >
      {unignoreState.status === AsyncStatus.Error && (
        <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
          {nativeSession
            ? formatNativeError(unignoreState.error)
            : String((unignoreState.error as Error)?.message ?? unignoreState.error)}
        </Text>
      )}
    </InsetRow>
  );
}

export function IgnoredUserList() {
  const { t } = useTranslation();
  const ignoredUsers = useIgnoredUsers();

  return (
    <InsetSection title={t('settings.ignoredUserList.blockedUsers')}>
      <InsetGroup>
        <InsetRow
          title={t('settings.ignoredUserList.blockUser')}
          description={t('settings.ignoredUserList.preventReceivingMessagesOr')}
        >
          <IgnoreUserInput userList={ignoredUsers} />
        </InsetRow>
        {ignoredUsers.map((userId) => (
          <IgnoredUserRow key={userId} userId={userId} userList={ignoredUsers} />
        ))}
      </InsetGroup>
    </InsetSection>
  );
}
