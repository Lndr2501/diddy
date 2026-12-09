import React, { MouseEventHandler, forwardRef, useState } from 'react';
import FocusTrap from 'focus-trap-react';
import classNames from 'classnames';
import {
  Box,
  Icon,
  IconButton,
  Icons,
  Line,
  Menu,
  MenuItem,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  PopOut,
  RectCords,
  Text,
  Tooltip,
  TooltipProvider,
  config,
  toRem,
} from 'folds';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import type { BackendRoom } from '../../../../client/rustBackend';
import { canonicalAliasOrRoomId } from '../../../../client/nativeRoomListStore';
import { PageHeader } from '../../../components/page';
import { RoomAvatar, RoomIcon } from '../../../components/room-avatar';
import { RoomTopicViewer } from '../../../components/room-topic-viewer';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { InviteUserPrompt } from '../../../components/invite-user-prompt';
import { LeaveRoomPrompt } from '../../../components/leave-room-prompt';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { BackRouteHandler } from '../../../components/BackRouteHandler';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import {
  useNativeAvatarUrl,
  useNativeRoomAdapter,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import { useOpenRoomSettings } from '../../../state/hooks/roomSettings';
import { useRoomUnread } from '../../../state/hooks/unread';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { copyToClipboard } from '../../../utils/dom';
import { stopPropagation } from '../../../utils/keyboard';
import { getMatrixToRoom } from '../../../plugins/matrix-to';
import { millify } from '../../../plugins/millify';
import { HeaderSearchField } from '../../../components/top-actions';
import type { NativeSession } from '../../../../client/nativeSession';
import * as css from '../RoomViewHeader.css';
import { NativeCallBar } from './NativeCallBar';

type NativeRoomMenuProps = { roomId: string; requestClose: () => void };

/** The "more options" menu of the room header, as in the JS shell (`RoomMenu`). */
const NativeRoomMenu = forwardRef<HTMLDivElement, NativeRoomMenuProps>(
  ({ roomId, requestClose }, ref) => {
    const { t } = useTranslation();
    const store = useNativeRoomListStore();
    const nativeState = useNativeRoomListState();
    const getRoom = useNativeRoomAdapter();
    const room: Room | undefined = getRoom(roomId);
    const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
    const unread = useRoomUnread(roomId, roomToUnreadAtom);
    const openSettings = useOpenRoomSettings();
    const [invitePrompt, setInvitePrompt] = useState(false);

    const handleMarkAsRead = () => {
      store?.markAsRead(roomId, hideActivity).catch(() => undefined);
      requestClose();
    };
    const handleCopyLink = () => {
      const roomIdOrAlias = nativeState
        ? canonicalAliasOrRoomId(nativeState.roomsById, roomId)
        : roomId;
      copyToClipboard(getMatrixToRoom(roomIdOrAlias));
      requestClose();
    };
    const handleOpenSettings = () => {
      openSettings(roomId);
      requestClose();
    };

    return (
      <Menu ref={ref} style={{ maxWidth: toRem(160), width: '100vw' }}>
        {invitePrompt && room && (
          <InviteUserPrompt
            room={room}
            requestClose={() => {
              setInvitePrompt(false);
              requestClose();
            }}
          />
        )}
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <MenuItem
            onClick={handleMarkAsRead}
            size="300"
            after={<Icon size="100" src={Icons.CheckTwice} />}
            radii="300"
            disabled={!unread}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('room.viewHeader.markAsRead')}
            </Text>
          </MenuItem>
        </Box>
        <Line variant="Surface" size="300" />
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <MenuItem
            onClick={() => setInvitePrompt(true)}
            variant="Primary"
            fill="None"
            size="300"
            after={<Icon size="100" src={Icons.UserPlus} />}
            radii="300"
            aria-pressed={invitePrompt}
            disabled={!room}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('room.viewHeader.invite')}
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleCopyLink}
            size="300"
            after={<Icon size="100" src={Icons.Link} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('room.viewHeader.copyLink')}
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleOpenSettings}
            size="300"
            after={<Icon size="100" src={Icons.Setting} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('room.viewHeader.roomSettings')}
            </Text>
          </MenuItem>
        </Box>
        <Line variant="Surface" size="300" />
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <UseStateProvider initial={false}>
            {(promptLeave, setPromptLeave) => (
              <>
                <MenuItem
                  onClick={() => setPromptLeave(true)}
                  variant="Critical"
                  fill="None"
                  size="300"
                  after={<Icon size="100" src={Icons.ArrowGoLeft} />}
                  radii="300"
                  aria-pressed={promptLeave}
                >
                  <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                    {t('room.viewHeader.leaveRoom')}
                  </Text>
                </MenuItem>
                {promptLeave && (
                  <LeaveRoomPrompt
                    roomId={roomId}
                    onDone={requestClose}
                    onCancel={() => setPromptLeave(false)}
                  />
                )}
              </>
            )}
          </UseStateProvider>
        </Box>
      </Menu>
    );
  }
);

type NativeRoomHeaderProps = {
  session: NativeSession;
  roomId: string;
  room: BackendRoom | undefined;
  title: string;
  nameOf: (userId: string) => string;
};

/**
 * The header of a room on the native session. It looks and works like the JS shell's
 * `RoomViewHeader`: avatar, name, member count, topic, call button, members toggle and the
 * "more options" menu (which holds Room Settings).
 */
export function NativeRoomHeader({ session, roomId, room, title, nameOf }: NativeRoomHeaderProps) {
  const { t } = useTranslation();
  const screenSize = useScreenSizeContext();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [peopleDrawer, setPeopleDrawer] = useSetting(settingsAtom, 'isPeopleDrawer');
  const avatarUrl = useNativeAvatarUrl(room?.avatarUrl, 96);
  const direct = Boolean(room?.isDirect);
  const joined = room?.joinedMembers ?? 0;
  const countLabel =
    !direct && joined > 0 ? `${millify(joined)} ${joined === 1 ? 'member' : 'members'}` : undefined;
  const topic = room?.topic ?? undefined;

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  return (
    <PageHeader
      className={classNames(ContainerColor({ variant: 'Surface' }), css.RoomHeader)}
      outlined={false}
      balance={screenSize === ScreenSize.Mobile}
    >
      <Box grow="Yes" gap="300" className={css.HeaderShrink}>
        {screenSize === ScreenSize.Mobile && (
          <BackRouteHandler>
            {(onBack) => (
              <Box shrink="No" alignItems="Center">
                <IconButton fill="None" onClick={onBack}>
                  <Icon src={Icons.ArrowLeft} />
                </IconButton>
              </Box>
            )}
          </BackRouteHandler>
        )}
        <Box grow="Yes" alignItems="Center" gap="300" className={css.HeaderShrink}>
          {screenSize !== ScreenSize.Mobile && (
            <div className={css.RoomBadge}>
              {avatarUrl ? (
                <div className={css.RoomBadgeAvatar}>
                  <RoomAvatar
                    roomId={roomId}
                    src={avatarUrl}
                    alt={title}
                    renderFallback={() => <RoomIcon size="200" />}
                  />
                </div>
              ) : (
                <RoomIcon size="200" filled />
              )}
            </div>
          )}
          <Box className={css.HeaderTitle} direction="Column">
            <Box alignItems="Baseline" gap="200" className={css.HeaderShrink}>
              <Text className={css.HeaderName} size="H5" truncate>
                {title}
              </Text>
              {countLabel && (
                <Text as="span" className={css.HeaderCount} size="T300" priority="300">
                  {`· ${countLabel}`}
                </Text>
              )}
            </Box>
            {topic && (
              <UseStateProvider initial={false}>
                {(viewTopic, setViewTopic) => (
                  <>
                    <Overlay open={viewTopic} backdrop={<OverlayBackdrop />}>
                      <OverlayCenter>
                        <FocusTrap
                          focusTrapOptions={{
                            initialFocus: false,
                            clickOutsideDeactivates: true,
                            onDeactivate: () => setViewTopic(false),
                            escapeDeactivates: stopPropagation,
                          }}
                        >
                          <RoomTopicViewer
                            name={title}
                            topic={topic}
                            requestClose={() => setViewTopic(false)}
                          />
                        </FocusTrap>
                      </OverlayCenter>
                    </Overlay>
                    <Text
                      as="button"
                      type="button"
                      onClick={() => setViewTopic(true)}
                      className={css.HeaderTopic}
                      size="T200"
                      priority="300"
                      truncate
                    >
                      {topic}
                    </Text>
                  </>
                )}
              </UseStateProvider>
            )}
          </Box>
        </Box>

        <Box className={css.HeaderActions} shrink="No" alignItems="Center">
          <NativeCallBar session={session} roomId={roomId} nameOf={nameOf} />
          {screenSize === ScreenSize.Desktop && (
            <TooltipProvider
              position="Bottom"
              offset={4}
              tooltip={
                <Tooltip>
                  <Text>
                    {peopleDrawer
                      ? t('room.viewHeader.hideMembers')
                      : t('room.viewHeader.showMembers')}
                  </Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <IconButton
                  className={css.SoftButton}
                  variant="Surface"
                  fill="Soft"
                  size="300"
                  radii="300"
                  ref={triggerRef}
                  onClick={() => setPeopleDrawer(!peopleDrawer)}
                  aria-label={t('room.viewHeader.members')}
                  aria-pressed={peopleDrawer}
                >
                  <Icon size="200" src={Icons.User} filled={peopleDrawer} />
                </IconButton>
              )}
            </TooltipProvider>
          )}
          <TooltipProvider
            position="Bottom"
            align="End"
            offset={4}
            tooltip={
              <Tooltip>
                <Text>{t('room.viewHeader.moreOptions')}</Text>
              </Tooltip>
            }
          >
            {(triggerRef) => (
              <IconButton
                className={css.SoftButton}
                variant="Surface"
                fill="Soft"
                size="300"
                radii="300"
                onClick={handleOpenMenu}
                ref={triggerRef}
                aria-label={t('room.viewHeader.moreOptions2')}
                aria-pressed={!!menuAnchor}
              >
                <Icon size="200" src={Icons.VerticalDots} filled={!!menuAnchor} />
              </IconButton>
            )}
          </TooltipProvider>
          <PopOut
            anchor={menuAnchor}
            position="Bottom"
            align="End"
            content={
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  returnFocusOnDeactivate: false,
                  onDeactivate: () => setMenuAnchor(undefined),
                  clickOutsideDeactivates: true,
                  isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                  isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                  escapeDeactivates: stopPropagation,
                }}
              >
                <NativeRoomMenu roomId={roomId} requestClose={() => setMenuAnchor(undefined)} />
              </FocusTrap>
            }
          />
          {screenSize !== ScreenSize.Mobile && <HeaderSearchField />}
        </Box>
      </Box>
    </PageHeader>
  );
}
