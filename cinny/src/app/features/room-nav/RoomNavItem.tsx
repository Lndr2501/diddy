import React, { MouseEventHandler, ReactNode, forwardRef, memo, useState } from 'react';
import { Room } from 'matrix-js-sdk';
import {
  Avatar,
  Box,
  Icon,
  IconButton,
  Icons,
  Text,
  Menu,
  MenuItem,
  config,
  PopOut,
  toRem,
  Line,
  RectCords,
  Badge,
  Spinner,
} from 'folds';
import { useFocusWithin, useHover } from 'react-aria';
import FocusTrap from 'focus-trap-react';
import { useAtom, useAtomValue } from 'jotai';
import { NavItem, NavItemContent, NavItemOptions, NavLink } from '../../components/nav';
import { UnreadBadge, UnreadBadgeCenter } from '../../components/unread-badge';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { getDirectRoomAvatarUrl, getRoomAvatarUrl, getStateEvent } from '../../utils/room';
import { nameInitials } from '../../utils/common';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useRoomUnread } from '../../state/hooks/unread';
import { roomToUnreadAtom } from '../../state/room/roomToUnread';
import { favouriteRoomsAtom } from '../../state/room/favouriteRooms';
import { getPowersLevelFromMatrixEvent, usePowerLevels } from '../../hooks/usePowerLevels';
import { copyToClipboard } from '../../utils/dom';
import { markAsRead } from '../../utils/notifications';
import { UseStateProvider } from '../../components/UseStateProvider';
import { LeaveRoomPrompt } from '../../components/leave-room-prompt';
import { useRoomTypingMember } from '../../hooks/useRoomTypingMembers';
import { TypingIndicator } from '../../components/typing-indicator';
import { stopPropagation } from '../../utils/keyboard';
import { getMatrixToRoom } from '../../plugins/matrix-to';
import { getCanonicalAliasOrRoomId, isRoomAlias } from '../../utils/matrix';
import { getViaServers } from '../../plugins/via-servers';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { useSpaceOptionally } from '../../hooks/useSpace';
import {
  getRoomNotificationModeIcon,
  RoomNotificationMode,
} from '../../hooks/useRoomsNotificationPreferences';
import { RoomNotificationModeSwitcher } from '../../components/RoomNotificationSwitcher';
import { getRoomCreatorsForRoomId, useRoomCreators } from '../../hooks/useRoomCreators';
import { getRoomPermissionsAPI, useRoomPermissions } from '../../hooks/useRoomPermissions';
import { InviteUserPrompt } from '../../components/invite-user-prompt';
import { useRoomName } from '../../hooks/useRoomMeta';
import { useCallMembers, useCallSession } from '../../hooks/useCall';
import { useCallEmbed, useCallStart } from '../../hooks/useCallEmbed';
import { useSwitchCall } from '../../components/call-switch/useSwitchCall';
import { callChatAtom } from '../../state/callEmbed';
import { useCallPreferencesAtom } from '../../state/hooks/callPreferences';
import { useAutoDiscoveryInfo } from '../../hooks/useAutoDiscoveryInfo';
import { livekitSupport } from '../../hooks/useLivekitSupport';
import { RoomTag, StateEvent } from '../../../types/matrix/room';
import { webRTCSupported } from '../../utils/rtc';
import { CallMemberList } from './CallMemberList';
import { ShownPresence, usePresenceState } from '../../hooks/usePresenceState';
import { AvatarPresence, PresenceBadge } from '../../components/presence';
import { useDiddyProfile } from '../../plugins/diddy/profiles';
import {
  NameplateBackdrop,
  NameplateHost,
  NameplateText,
  hasNameplate,
  nameplateSurfaceStyle,
  useNameplateAnimation,
} from '../../components/diddy/Nameplate';
import { SIDE_TONE } from '../../components/sidebar/diddyTokens';
import { useTranslation } from 'react-i18next';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { useNativeCallMembers } from '../../hooks/useNativeCall';
import {
  useNativeAvatarUrl,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../hooks/useNativeRoomList';
import { canonicalAliasOrRoomId } from '../../../client/nativeRoomListStore';

type RoomNavItemMenuProps = {
  room: Room;
  requestClose: () => void;
  notificationMode?: RoomNotificationMode;
};
const RoomNavItemMenu = forwardRef<HTMLDivElement, RoomNavItemMenuProps>(
  ({ room, requestClose, notificationMode }, ref) => {
    const { t } = useTranslation();
    const mx = useMatrixClient();
    const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
    const unread = useRoomUnread(room.roomId, roomToUnreadAtom);
    const powerLevels = usePowerLevels(room);
    const creators = useRoomCreators(room);

    const permissions = useRoomPermissions(creators, powerLevels);
    const canInvite = permissions.action('invite', mx.getSafeUserId());
    const openRoomSettings = useOpenRoomSettings();
    const space = useSpaceOptionally();
    const favouriteRooms = useAtomValue(favouriteRoomsAtom);
    const favourite = favouriteRooms.has(room.roomId);

    const [invitePrompt, setInvitePrompt] = useState(false);

    const handleMarkAsRead = () => {
      markAsRead(mx, room.roomId, hideActivity);
      requestClose();
    };

    const handleInvite = () => {
      setInvitePrompt(true);
    };

    const handleCopyLink = () => {
      const roomIdOrAlias = getCanonicalAliasOrRoomId(mx, room.roomId);
      const viaServers = isRoomAlias(roomIdOrAlias) ? undefined : getViaServers(room);
      copyToClipboard(getMatrixToRoom(roomIdOrAlias, viaServers));
      requestClose();
    };

    const handleRoomSettings = () => {
      openRoomSettings(room.roomId, space?.roomId);
      requestClose();
    };

    const handleToggleFavourite = () => {
      const promise = favourite
        ? mx.deleteRoomTag(room.roomId, RoomTag.Favourite)
        : mx.setRoomTag(room.roomId, RoomTag.Favourite, {});
      promise.catch(() => undefined);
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
            onClick={handleToggleFavourite}
            size="300"
            after={<Icon size="100" src={Icons.Star} filled={favourite} />}
            radii="300"
            aria-pressed={favourite}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {favourite ? t('nav.navItem.removeFromFavourites') : t('nav.navItem.addToFavourites')}
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleMarkAsRead}
            size="300"
            after={<Icon size="100" src={Icons.CheckTwice} />}
            radii="300"
            disabled={!unread}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('nav.navItem.markAsRead')}
            </Text>
          </MenuItem>
          <RoomNotificationModeSwitcher roomId={room.roomId} value={notificationMode}>
            {(handleOpen, opened, changing) => (
              <MenuItem
                size="300"
                after={
                  changing ? (
                    <Spinner size="100" variant="Secondary" />
                  ) : (
                    <Icon size="100" src={getRoomNotificationModeIcon(notificationMode)} />
                  )
                }
                radii="300"
                aria-pressed={opened}
                onClick={handleOpen}
              >
                <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                  {t('nav.navItem.notifications')}
                </Text>
              </MenuItem>
            )}
          </RoomNotificationModeSwitcher>
        </Box>
        <Line variant="Surface" size="300" />
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <MenuItem
            onClick={handleInvite}
            variant="Primary"
            fill="None"
            size="300"
            after={<Icon size="100" src={Icons.UserPlus} />}
            radii="300"
            aria-pressed={invitePrompt}
            disabled={!canInvite}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('nav.navItem.invite')}
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleCopyLink}
            size="300"
            after={<Icon size="100" src={Icons.Link} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('nav.navItem.copyLink')}
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleRoomSettings}
            size="300"
            after={<Icon size="100" src={Icons.Setting} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('nav.navItem.roomSettings')}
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
                    {t('nav.navItem.leaveRoom')}
                  </Text>
                </MenuItem>
                {promptLeave && (
                  <LeaveRoomPrompt
                    roomId={room.roomId}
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

function CallChatToggle() {
  const { t } = useTranslation();
  const [chat, setChat] = useAtom(callChatAtom);

  return (
    <IconButton
      onClick={() => setChat(!chat)}
      aria-pressed={chat}
      aria-label={t('nav.navItem.toggleChat')}
      variant="Background"
      fill="None"
      size="300"
      radii="300"
    >
      <Icon size="50" src={Icons.Message} filled={chat} />
    </IconButton>
  );
}

type NavRowFaceProps = {
  name: string;
  /** the other user's online state on a 1:1 DM avatar (#72) */
  presence?: ShownPresence;
  unread?: boolean;
  /** the row has a nameplate behind it (#78): the name gets the readable text treatment */
  withNameplate?: boolean;
  /** what goes into the 32px avatar */
  avatar: ReactNode;
  /** badges after the name */
  children?: ReactNode;
};
/**
 * The visible part of a room list row: avatar with presence and the name. Also drawn by the
 * profile editor's DM preview with the draft (#105).
 */
export function NavRowFace({
  name,
  presence,
  unread,
  withNameplate,
  avatar,
  children,
}: NavRowFaceProps) {
  return (
    <Box as="span" grow="Yes" alignItems="Center" gap="200">
      <AvatarPresence
        as="span"
        ringColor={SIDE_TONE}
        badge={
          presence && <PresenceBadge state={presence.state} message={presence.message} size="200" />
        }
      >
        <Avatar size="200" radii="400">
          {avatar}
        </Avatar>
      </AvatarPresence>
      <Box as="span" grow="Yes" className={withNameplate ? NameplateText : undefined}>
        <Text priority={unread ? '500' : '300'} as="span" size="Inherit" truncate>
          {name}
        </Text>
      </Box>
      {children}
    </Box>
  );
}

/** A room / DM picture in a list row, initials while it has none. */
export function NavRowRoomAvatar({
  roomId,
  name,
  src,
}: {
  roomId: string;
  name: string;
  src?: string;
}) {
  return (
    <RoomAvatar
      roomId={roomId}
      src={src}
      alt={name}
      renderFallback={() => (
        <Text as="span" size="H6">
          {nameInitials(name)}
        </Text>
      )}
    />
  );
}

type RoomNavItemProps = {
  room: Room;
  selected: boolean;
  linkPath: string;
  notificationMode?: RoomNotificationMode;
  showAvatar?: boolean;
  direct?: boolean;
};
function RoomNavItemView({
  room,
  selected,
  showAvatar,
  direct,
  notificationMode,
  linkPath,
}: RoomNavItemProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const [hover, setHover] = useState(false);
  const { hoverProps } = useHover({ onHoverChange: setHover });
  const { focusWithinProps } = useFocusWithin({ onFocusWithinChange: setHover });
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const unread = useRoomUnread(room.roomId, roomToUnreadAtom);
  const typingMember = useRoomTypingMember(room.roomId).filter(
    (receipt) => receipt.userId !== mx.getUserId()
  );

  const roomName = useRoomName(room);
  // a 1:1 DM shows the other user's presence on its avatar (#72); group DMs have none
  const dmUserId = direct && showAvatar ? room.getAvatarFallbackMember()?.userId : undefined;
  const dmPresence = usePresenceState(dmUserId);
  // ...and the other user's Diddy nameplate behind the row (#78)
  const dmNameplate = useDiddyProfile(mx, dmUserId)?.nameplate;
  const withNameplate = !!dmUserId && hasNameplate(dmNameplate);
  const animateNameplate = useNameplateAnimation();

  const handleContextMenu: MouseEventHandler<HTMLElement> = (evt) => {
    evt.preventDefault();
    setMenuAnchor({
      x: evt.clientX,
      y: evt.clientY,
      width: 0,
      height: 0,
    });
  };

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  const optionsVisible = hover || !!menuAnchor;
  const callSession = useCallSession(room);
  const callMembers = useCallMembers(callSession);
  const startCall = useCallStart(direct);
  const { requestSwitch, prompt: switchPrompt } = useSwitchCall();
  const callEmbed = useCallEmbed();
  const callPref = useAtomValue(useCallPreferencesAtom());
  const autoDiscoveryInfo = useAutoDiscoveryInfo();

  const handleStartCall: MouseEventHandler<HTMLAnchorElement> = (evt) => {
    const powerLevelsEvent = getStateEvent(room, StateEvent.RoomPowerLevels);
    const powerLevels = getPowersLevelFromMatrixEvent(powerLevelsEvent);
    const creators = getRoomCreatorsForRoomId(mx, room.roomId);
    const permissions = getRoomPermissionsAPI(creators, powerLevels);

    const hasCallPermission = permissions.stateEvent(
      StateEvent.GroupCallMemberPrefix,
      mx.getSafeUserId()
    );

    // Do not join if missing permissions or no livekit support or no webRTC support
    if (!hasCallPermission || !livekitSupport(autoDiscoveryInfo) || !webRTCSupported()) {
      return;
    }

    // Already in this room's call: nothing to start
    if (callEmbed?.roomId === room.roomId) {
      return;
    }
    // Start call in second click; in another call this asks to leave it first
    if (selected) {
      evt.preventDefault();
      requestSwitch({
        action: direct ? 'call' : 'join',
        targetName: roomName,
        start: () => startCall(room, callPref),
      });
    }
  };

  return (
    <>
      <NavItem
        variant="Background"
        radii="400"
        highlight={unread !== undefined}
        aria-selected={selected}
        data-hover={!!menuAnchor}
        onContextMenu={handleContextMenu}
        className={withNameplate ? NameplateHost : undefined}
        style={withNameplate ? nameplateSurfaceStyle(SIDE_TONE) : undefined}
        {...hoverProps}
        {...focusWithinProps}
      >
        {withNameplate && <NameplateBackdrop plate={dmNameplate} animate={animateNameplate} />}
        <NavLink to={linkPath} onClick={room.isCallRoom() ? handleStartCall : undefined}>
          <NavItemContent>
            <NavRowFace
              name={roomName}
              presence={dmPresence}
              unread={!!unread}
              withNameplate={withNameplate}
              avatar={
                showAvatar ? (
                  <NavRowRoomAvatar
                    roomId={room.roomId}
                    name={roomName}
                    src={
                      direct
                        ? getDirectRoomAvatarUrl(mx, room, 96, useAuthentication)
                        : getRoomAvatarUrl(mx, room, 96, useAuthentication)
                    }
                  />
                ) : (
                  <RoomIcon
                    style={{
                      opacity: unread ? config.opacity.P500 : config.opacity.P300,
                    }}
                    filled={selected}
                    size="100"
                    joinRule={room.getJoinRule()}
                    roomType={room.getType()}
                  />
                )
              }
            >
              {!optionsVisible && !unread && !selected && typingMember.length > 0 && (
                <Badge size="300" variant="Secondary" fill="Soft" radii="Pill" outlined>
                  <TypingIndicator size="300" disableAnimation />
                </Badge>
              )}
              {!optionsVisible && unread && (
                <UnreadBadgeCenter>
                  <UnreadBadge highlight={unread.highlight > 0} count={unread.total} />
                </UnreadBadgeCenter>
              )}
              {!optionsVisible && notificationMode !== RoomNotificationMode.Unset && (
                <Icon
                  size="50"
                  src={getRoomNotificationModeIcon(notificationMode)}
                  aria-label={notificationMode}
                />
              )}
              {callMembers.length > 0 && (
                <Badge variant="Critical" fill="Solid" size="400">
                  <Text as="span" size="L400" truncate>
                    {t('nav.navItem.countLive', { count: callMembers.length })}
                  </Text>
                </Badge>
              )}
            </NavRowFace>
          </NavItemContent>
        </NavLink>
        {optionsVisible && (
          <NavItemOptions>
            {selected && (callEmbed?.roomId === room.roomId || room.isCallRoom()) && (
              <CallChatToggle />
            )}
            <PopOut
              id={`menu-${room.roomId}`}
              aria-expanded={!!menuAnchor}
              anchor={menuAnchor}
              offset={menuAnchor?.width === 0 ? 0 : undefined}
              alignOffset={menuAnchor?.width === 0 ? 0 : -5}
              position="Bottom"
              align={menuAnchor?.width === 0 ? 'Start' : 'End'}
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
                  <RoomNavItemMenu
                    room={room}
                    requestClose={() => setMenuAnchor(undefined)}
                    notificationMode={notificationMode}
                  />
                </FocusTrap>
              }
            >
              <IconButton
                onClick={handleOpenMenu}
                aria-pressed={!!menuAnchor}
                aria-controls={`menu-${room.roomId}`}
                aria-label={t('nav.navItem.moreOptions')}
                variant="Background"
                fill="None"
                size="300"
                radii="300"
              >
                <Icon size="50" src={Icons.VerticalDots} />
              </IconButton>
            </PopOut>
          </NavItemOptions>
        )}
      </NavItem>
      <CallMemberList room={room} members={callMembers} />
      {switchPrompt}
    </>
  );
}

type NativeRoomNavItemMenuProps = {
  room: Room;
  requestClose: () => void;
};
const NativeRoomNavItemMenu = forwardRef<HTMLDivElement, NativeRoomNavItemMenuProps>(
  ({ room, requestClose }, ref) => {
    const { t } = useTranslation();
    const store = useNativeRoomListStore();
    const nativeState = useNativeRoomListState();
    const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
    const unread = useRoomUnread(room.roomId, roomToUnreadAtom);
    const favouriteRooms = useAtomValue(favouriteRoomsAtom);
    const favourite = favouriteRooms.has(room.roomId);
    const [invitePrompt, setInvitePrompt] = useState(false);

    const handleMarkAsRead = () => {
      store?.markAsRead(room.roomId, hideActivity).catch(() => undefined);
      requestClose();
    };

    const handleInvite = () => {
      setInvitePrompt(true);
    };

    const handleCopyLink = () => {
      const roomIdOrAlias = nativeState
        ? canonicalAliasOrRoomId(nativeState.roomsById, room.roomId)
        : room.roomId;
      copyToClipboard(getMatrixToRoom(roomIdOrAlias));
      requestClose();
    };

    const handleToggleFavourite = () => {
      store?.toggleFavourite(room.roomId).catch(() => undefined);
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
            onClick={handleToggleFavourite}
            size="300"
            after={<Icon size="100" src={Icons.Star} filled={favourite} />}
            radii="300"
            aria-pressed={favourite}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {favourite ? t('nav.navItem.removeFromFavourites') : t('nav.navItem.addToFavourites')}
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleMarkAsRead}
            size="300"
            after={<Icon size="100" src={Icons.CheckTwice} />}
            radii="300"
            disabled={!unread}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('nav.navItem.markAsRead')}
            </Text>
          </MenuItem>
        </Box>
        <Line variant="Surface" size="300" />
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          <MenuItem
            onClick={handleInvite}
            variant="Primary"
            fill="None"
            size="300"
            after={<Icon size="100" src={Icons.UserPlus} />}
            radii="300"
            aria-pressed={invitePrompt}
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('nav.navItem.invite')}
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleCopyLink}
            size="300"
            after={<Icon size="100" src={Icons.Link} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('nav.navItem.copyLink')}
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
                    {t('nav.navItem.leaveRoom')}
                  </Text>
                </MenuItem>
                {promptLeave && (
                  <LeaveRoomPrompt
                    roomId={room.roomId}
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

function NativeRoomNavItemView({
  room,
  selected,
  showAvatar,
  notificationMode,
  linkPath,
}: RoomNavItemProps) {
  const { t } = useTranslation();
  const nativeSession = useNativeSession();
  const myUserId = nativeSession?.identity()?.userId;
  const [hover, setHover] = useState(false);
  const { hoverProps } = useHover({ onHoverChange: setHover });
  const { focusWithinProps } = useFocusWithin({ onFocusWithinChange: setHover });
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const unread = useRoomUnread(room.roomId, roomToUnreadAtom);
  const typingMember = useRoomTypingMember(room.roomId).filter(
    (receipt) => receipt.userId !== myUserId
  );
  const roomName = room.name;
  const callMembers = useNativeCallMembers(nativeSession, room.roomId);
  const avatarSrc = useNativeAvatarUrl(showAvatar ? room.getMxcAvatarUrl() : undefined, 96);

  const handleContextMenu: MouseEventHandler<HTMLElement> = (evt) => {
    evt.preventDefault();
    setMenuAnchor({
      x: evt.clientX,
      y: evt.clientY,
      width: 0,
      height: 0,
    });
  };

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  const optionsVisible = hover || !!menuAnchor;

  return (
    <NavItem
      variant="Background"
      radii="400"
      highlight={unread !== undefined}
      aria-selected={selected}
      data-hover={!!menuAnchor}
      onContextMenu={handleContextMenu}
      {...hoverProps}
      {...focusWithinProps}
    >
      <NavLink to={linkPath}>
        <NavItemContent>
          <NavRowFace
            name={roomName}
            unread={!!unread}
            avatar={
              showAvatar ? (
                <NavRowRoomAvatar roomId={room.roomId} name={roomName} src={avatarSrc} />
              ) : (
                <RoomIcon
                  style={{
                    opacity: unread ? config.opacity.P500 : config.opacity.P300,
                  }}
                  filled={selected}
                  size="100"
                  joinRule={room.getJoinRule()}
                  roomType={room.getType()}
                />
              )
            }
          >
            {!optionsVisible && !unread && !selected && typingMember.length > 0 && (
              <Badge size="300" variant="Secondary" fill="Soft" radii="Pill" outlined>
                <TypingIndicator size="300" disableAnimation />
              </Badge>
            )}
            {!optionsVisible && unread && (
              <UnreadBadgeCenter>
                <UnreadBadge highlight={unread.highlight > 0} count={unread.total} />
              </UnreadBadgeCenter>
            )}
            {!optionsVisible && notificationMode && notificationMode !== RoomNotificationMode.Unset && (
              <Icon
                size="50"
                src={getRoomNotificationModeIcon(notificationMode)}
                aria-label={notificationMode}
              />
            )}
            {callMembers.length > 0 && (
              <Badge variant="Critical" fill="Solid" size="400">
                <Text as="span" size="L400" truncate>
                  {t('nav.navItem.countLive', { count: callMembers.length })}
                </Text>
              </Badge>
            )}
          </NavRowFace>
        </NavItemContent>
      </NavLink>
      {optionsVisible && (
        <NavItemOptions>
          <PopOut
            id={`menu-${room.roomId}`}
            aria-expanded={!!menuAnchor}
            anchor={menuAnchor}
            offset={menuAnchor?.width === 0 ? 0 : undefined}
            alignOffset={menuAnchor?.width === 0 ? 0 : -5}
            position="Bottom"
            align={menuAnchor?.width === 0 ? 'Start' : 'End'}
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
                <NativeRoomNavItemMenu
                  room={room}
                  requestClose={() => setMenuAnchor(undefined)}
                />
              </FocusTrap>
            }
          >
            <IconButton
              onClick={handleOpenMenu}
              aria-pressed={!!menuAnchor}
              aria-controls={`menu-${room.roomId}`}
              aria-label={t('nav.navItem.moreOptions')}
              variant="Background"
              fill="None"
              size="300"
              radii="300"
            >
              <Icon size="50" src={Icons.VerticalDots} />
            </IconButton>
          </PopOut>
        </NavItemOptions>
      )}
    </NavItem>
  );
}

function RoomNavItemSwitch(props: RoomNavItemProps) {
  const nativeSession = useNativeSession();
  if (nativeSession) {
    return <NativeRoomNavItemView {...props} />;
  }
  return <RoomNavItemView {...props} />;
}

/**
 * Memoized: the room lists re-render when rooms move or become unread, and every row ran all its
 * hooks again. A row's own state (unread, typing, call) comes from its own subscriptions.
 */
export const RoomNavItem = memo(RoomNavItemSwitch);
