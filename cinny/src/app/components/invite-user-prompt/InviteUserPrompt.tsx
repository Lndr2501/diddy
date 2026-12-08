import React, {
  ChangeEventHandler,
  FormEventHandler,
  KeyboardEventHandler,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Box,
  config,
  Text,
  Input,
  Button,
  Spinner,
  color,
  TextArea,
  Dialog,
  Menu,
  toRem,
  Scroll,
  MenuItem,
} from 'folds';
import { Room } from 'matrix-js-sdk';
import { isKeyHotkey } from 'is-hotkey';
import FocusTrap from 'focus-trap-react';
import { NativeUserSuggestions } from '../../features/native-directory/NativeUserSuggestions';
import { useTranslation } from 'react-i18next';
import { SheetHeader } from '../sheet';
import * as sheetCss from '../sheet/Sheet.css';
import { stopPropagation } from '../../utils/keyboard';
import { useDirectUsers } from '../../hooks/useDirectUsers';
import { getMxIdLocalPart, getMxIdServer, isUserId } from '../../utils/matrix';
import { Membership } from '../../../types/matrix/room';
import { useAsyncSearch, UseAsyncSearchOptions } from '../../hooks/useAsyncSearch';
import { highlightText, makeHighlightRegex } from '../../plugins/react-custom-html-parser';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useMatrixClientOptional } from '../../hooks/useMatrixClient';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { useNativeRoomListStore } from '../../hooks/useNativeRoomList';
import { BreakWord } from '../../styles/Text.css';
import { useAlive } from '../../hooks/useAlive';
import type { NativeSession } from '../../../client/nativeSession';
import { inviteNativeMember } from '../../../client/nativeRoomSettings';
import { formatNativeError } from '../../../client/nativeErrorText';

const SEARCH_OPTIONS: UseAsyncSearchOptions = {
  limit: 1000,
  matchOptions: {
    contain: true,
  },
};
const getUserIdString = (userId: string) => getMxIdLocalPart(userId) ?? userId;

type NativeInviteUserPromptProps = {
  roomId: string;
  session: NativeSession;
  requestClose: () => void;
  onInvited?: () => void;
};
export function NativeInviteUserPrompt({
  roomId,
  session,
  requestClose,
  onInvited,
}: NativeInviteUserPromptProps) {
  const { t } = useTranslation();
  const alive = useAlive();
  const inputRef = useRef<HTMLInputElement>(null);
  const [validUserId, setValidUserId] = useState<string>();
  const [successMessage, setSuccessMessage] = useState<string>();
  const [term, setTerm] = useState('');
  const own = useMemo(() => new Set([session.identity()?.userId ?? '']), [session]);

  const [inviteState, invite] = useAsyncCallback<void, unknown, [string]>(
    useCallback((userId: string) => inviteNativeMember(session, roomId, userId), [session, roomId])
  );
  const inviting = inviteState.status === AsyncStatus.Loading;

  const handleChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const value = evt.currentTarget.value.trim();
    setSuccessMessage(undefined);
    setTerm(value);
    setValidUserId(isUserId(value) ? value : undefined);
  };

  const handlePick = (userId: string) => {
    if (inputRef.current) inputRef.current.value = userId;
    setTerm(userId);
    setSuccessMessage(undefined);
    setValidUserId(isUserId(userId) ? userId : undefined);
    inputRef.current?.focus();
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (inviting || !validUserId) return;
    const invitedId = validUserId;
    invite(invitedId).then(() => {
      if (!alive()) return;
      if (inputRef.current) inputRef.current.value = '';
      setValidUserId(undefined);
      setTerm('');
      setSuccessMessage(`Invited ${invitedId}`);
      onInvited?.();
    });
  };

  return (
    <Overlay open backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: () => inputRef.current,
            clickOutsideDeactivates: true,
            onDeactivate: requestClose,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog className={sheetCss.Sheet}>
            <Box grow="Yes" direction="Column">
              <SheetHeader title={t('common.inviteUserPrompt.invite')} onClose={requestClose} />
              <Box
                as="form"
                onSubmit={handleSubmit}
                shrink="No"
                className={sheetCss.SheetBody}
                direction="Column"
              >
                <Box direction="Column" gap="100">
                  <Text size="L400">{t('common.inviteUserPrompt.userId')}</Text>
                  <Input
                    size="500"
                    ref={inputRef}
                    onChange={handleChange}
                    placeholder={t('common.inviteUserPrompt.usernameServer')}
                    name="userIdInput"
                    variant="Background"
                    disabled={inviting}
                    autoComplete="off"
                    required
                  />
                </Box>
                {!inviting && !validUserId && (
                  <NativeUserSuggestions term={term} exclude={own} onPick={handlePick} />
                )}
                {successMessage && (
                  <Text size="T200" style={{ color: color.Success.Main }} className={BreakWord}>
                    {successMessage}
                  </Text>
                )}
                {inviteState.status === AsyncStatus.Error && (
                  <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                    <b>{formatNativeError(inviteState.error)}</b>
                  </Text>
                )}
                <div className={sheetCss.SheetFooter}>
                  <Button
                    className={sheetCss.Pill}
                    type="button"
                    variant="Secondary"
                    fill="Soft"
                    onClick={requestClose}
                  >
                    <Text size="B400">{t('common.inviteUserPrompt.cancel')}</Text>
                  </Button>
                  <Button
                    className={sheetCss.Pill}
                    type="submit"
                    disabled={!validUserId || inviting}
                    before={inviting && <Spinner size="200" variant="Primary" fill="Solid" />}
                  >
                    <Text size="B400">{t('common.inviteUserPrompt.invite')}</Text>
                  </Button>
                </div>
              </Box>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

type InviteUserProps = {
  room: Room;
  requestClose: () => void;
};
function JsInviteUserPrompt({ room, requestClose }: InviteUserProps) {
  const { t } = useTranslation();
  const nativeSession = useNativeSession();
  const nativeStore = useNativeRoomListStore();
  const mx = useMatrixClientOptional();
  const alive = useAlive();

  const inputRef = useRef<HTMLInputElement>(null);
  const directUsers = useDirectUsers();
  const [validUserId, setValidUserId] = useState<string>();

  const filteredUsers = useMemo(
    () =>
      directUsers.filter((userId) => {
        const membership = room.getMember(userId)?.membership;
        return membership !== Membership.Join;
      }),
    [directUsers, room]
  );
  const [result, search, resetSearch] = useAsyncSearch(
    filteredUsers,
    getUserIdString,
    SEARCH_OPTIONS
  );
  const queryHighlighRegex = result?.query
    ? makeHighlightRegex(result.query.split(' '))
    : undefined;

  const [inviteState, invite] = useAsyncCallback<void, Error, [string, string | undefined]>(
    useCallback(
      async (userId, reason) => {
        if (nativeSession) {
          if (!nativeStore) throw new Error('Native room list is not ready');
          await nativeStore.inviteUser(room.roomId, userId);
          return;
        }
        if (!mx) throw new Error('MatrixClient not initialized!');
        await mx.invite(room.roomId, userId, reason);
      },
      [nativeSession, nativeStore, mx, room]
    )
  );

  const inviting = inviteState.status === AsyncStatus.Loading;

  const handleReset = () => {
    if (inputRef.current) inputRef.current.value = '';
    setValidUserId(undefined);
    resetSearch();
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const target = evt.target as HTMLFormElement | undefined;

    if (inviting || !validUserId) return;

    const reasonInput = target?.reasonInput as HTMLTextAreaElement | undefined;
    const reason = reasonInput?.value.trim();

    invite(validUserId, reason || undefined).then(() => {
      if (alive()) {
        handleReset();
        if (reasonInput) reasonInput.value = '';
      }
    });
  };

  const handleSearchChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const value = evt.currentTarget.value.trim();
    if (isUserId(value)) {
      setValidUserId(value);
    } else {
      setValidUserId(undefined);
      const term = getMxIdLocalPart(value) ?? (value.startsWith('@') ? value.slice(1) : value);
      if (term) {
        search(term);
      } else {
        resetSearch();
      }
    }
  };

  const handleUserId = (userId: string) => {
    if (inputRef.current) {
      inputRef.current.value = userId;
      setValidUserId(userId);
      resetSearch();
      inputRef.current.focus();
    }
  };

  const handleKeyDown: KeyboardEventHandler<HTMLInputElement> = (evt) => {
    if (isKeyHotkey('escape', evt)) {
      resetSearch();
      return;
    }
    if (isKeyHotkey('tab', evt) && result && result.items.length > 0) {
      evt.preventDefault();
      const userId = result.items[0];
      handleUserId(userId);
    }
  };

  return (
    <Overlay open backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: () => inputRef.current,
            clickOutsideDeactivates: true,
            onDeactivate: requestClose,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog className={sheetCss.Sheet}>
            <Box grow="Yes" direction="Column">
              <SheetHeader title={t('common.inviteUserPrompt.invite')} onClose={requestClose} />
              <Box
                as="form"
                onSubmit={handleSubmit}
                shrink="No"
                className={sheetCss.SheetBody}
                direction="Column"
              >
                <Box direction="Column" gap="100">
                  <Text size="L400">{t('common.inviteUserPrompt.userId')}</Text>
                  <div>
                    <Input
                      size="500"
                      ref={inputRef}
                      onChange={handleSearchChange}
                      onKeyDown={handleKeyDown}
                      placeholder={t('common.inviteUserPrompt.usernameServer')}
                      name="userIdInput"
                      variant="Background"
                      disabled={inviting}
                      autoComplete="off"
                      required
                    />
                    {result && result.items.length > 0 && (
                      <FocusTrap
                        focusTrapOptions={{
                          initialFocus: false,
                          onDeactivate: resetSearch,
                          returnFocusOnDeactivate: false,
                          clickOutsideDeactivates: true,
                          allowOutsideClick: true,
                          isKeyForward: (evt: KeyboardEvent) => isKeyHotkey('arrowdown', evt),
                          isKeyBackward: (evt: KeyboardEvent) => isKeyHotkey('arrowup', evt),
                          escapeDeactivates: stopPropagation,
                        }}
                      >
                        <Box style={{ position: 'relative' }}>
                          <Menu
                            className={sheetCss.MenuMaterial}
                            style={{ position: 'absolute', top: 0, zIndex: 1, width: '100%' }}
                          >
                            <Scroll size="300" style={{ maxHeight: toRem(100) }}>
                              <div style={{ padding: config.space.S100 }}>
                                {result.items.map((userId) => {
                                  const username = `${getMxIdLocalPart(userId)}`;
                                  const userServer = getMxIdServer(userId);

                                  return (
                                    <MenuItem
                                      key={userId}
                                      type="button"
                                      size="300"
                                      variant="Surface"
                                      radii="300"
                                      onClick={() => handleUserId(userId)}
                                      after={
                                        <Text size="T200" truncate>
                                          {userServer}
                                        </Text>
                                      }
                                      disabled={inviting}
                                    >
                                      <Box grow="Yes">
                                        <Text size="T300" truncate>
                                          <b>
                                            {queryHighlighRegex
                                              ? highlightText(queryHighlighRegex, [
                                                  username ?? userId,
                                                ])
                                              : username}
                                          </b>
                                        </Text>
                                      </Box>
                                    </MenuItem>
                                  );
                                })}
                              </div>
                            </Scroll>
                          </Menu>
                        </Box>
                      </FocusTrap>
                    )}
                  </div>
                </Box>
                <Box direction="Column" gap="100">
                  <Text size="L400">{t('common.inviteUserPrompt.reasonOptional')}</Text>
                  <TextArea
                    size="500"
                    name="reasonInput"
                    variant="Background"
                    rows={4}
                    resize="None"
                  />
                </Box>
                {inviteState.status === AsyncStatus.Error && (
                  <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                    <b>{inviteState.error.message}</b>
                  </Text>
                )}
                <div className={sheetCss.SheetFooter}>
                  <Button
                    className={sheetCss.Pill}
                    type="button"
                    variant="Secondary"
                    fill="Soft"
                    onClick={requestClose}
                  >
                    <Text size="B400">{t('common.inviteUserPrompt.cancel')}</Text>
                  </Button>
                  <Button
                    className={sheetCss.Pill}
                    type="submit"
                    disabled={!validUserId || inviting}
                    before={inviting && <Spinner size="200" variant="Primary" fill="Solid" />}
                  >
                    <Text size="B400">{t('common.inviteUserPrompt.invite')}</Text>
                  </Button>
                </div>
              </Box>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

export function InviteUserPrompt({ room, requestClose }: InviteUserProps) {
  const nativeSession = useNativeSession();
  if (nativeSession) {
    return (
      <NativeInviteUserPrompt
        roomId={room.roomId}
        session={nativeSession}
        requestClose={requestClose}
      />
    );
  }
  return <JsInviteUserPrompt room={room} requestClose={requestClose} />;
}
