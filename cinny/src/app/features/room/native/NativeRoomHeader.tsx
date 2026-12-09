import React, { MouseEventHandler, forwardRef, useMemo, useState } from 'react';
import FocusTrap from 'focus-trap-react';
import classNames from 'classnames';
import {
  Badge,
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
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  config,
  toRem,
} from 'folds';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { JoinRule, Room } from 'matrix-js-sdk';
import type {
  BackendMessage,
  BackendRoom,
  BackendRoomMember,
} from '../../../../client/rustBackend';
import { canonicalAliasOrRoomId } from '../../../../client/nativeRoomListStore';
import {
  NativeRoomSnapshot,
  creatorsFromMembers,
} from '../../../../client/nativeRoomSettings';
import { viaServersFromNativeRoom } from '../../../../client/nativeHeaderHelpers';
import type { NativeSession } from '../../../../client/nativeSession';
import { RoomType, StateEvent } from '../../../../types/matrix/room';
import { PageHeader } from '../../../components/page';
import { RoomAvatar, RoomIcon } from '../../../components/room-avatar';
import { RoomTopicViewer } from '../../../components/room-topic-viewer';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { InviteUserPrompt } from '../../../components/invite-user-prompt';
import { LeaveRoomPrompt } from '../../../components/leave-room-prompt';
import { RoomNotificationModeSwitcher } from '../../../components/RoomNotificationSwitcher';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import { BackRouteHandler } from '../../../components/BackRouteHandler';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import {
  useNativeAvatarUrl,
  useNativeRoomAdapter,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import { useNativePinnedEvents } from '../../../hooks/useNativePinnedEvents';
import { useNativeCall, useNativeCallParticipants } from '../../../hooks/useNativeCall';
import { getRoomPermissionsAPI } from '../../../hooks/useRoomPermissions';
import { useRetentionText } from '../../../hooks/useRoomRetention';
import {
  getRoomNotificationMode,
  getRoomNotificationModeIcon,
  useRoomsNotificationPreferencesContext,
} from '../../../hooks/useRoomsNotificationPreferences';
import { useOpenRoomSettings } from '../../../state/hooks/roomSettings';
import { RoomSettingsPage } from '../../../state/roomSettings';
import { useRoomUnread } from '../../../state/hooks/unread';
import { roomToUnreadAtom } from '../../../state/room/roomToUnread';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { getHomeSearchPath, getSpaceSearchPath, withSearchParam } from '../../../pages/pathUtils';
import type { _SearchPathSearchParams } from '../../../pages/paths';
import { isRoomAlias } from '../../../utils/matrix';
import { copyToClipboard } from '../../../utils/dom';
import { stopPropagation } from '../../../utils/keyboard';
import { getMatrixToRoom } from '../../../plugins/matrix-to';
import { millify } from '../../../plugins/millify';
import { HeaderSearchField } from '../../../components/top-actions';
import * as css from '../RoomViewHeader.css';
import { NativeCallBar } from './NativeCallBar';
import { NativeRoomPinMenu } from './NativeRoomPinMenu';
import { NativeJumpToTime } from './NativeJumpToTime';

type NativeRoomMenuProps = {
  roomId: string;
  parentSpaceId?: string;
  canInvite: boolean;
  viaServers: string[];
  createTs: number;
  requestClose: () => void;
  /** Opens the message search for this room (omitted in encrypted rooms, like JS). */
  onSearch?: () => void;
  onResolveTimestamp?: (ts: number) => Promise<string>;
  onJumpToEvent?: (eventId: string) => void;
};

/** The "more options" menu of the room header, matching the JS shell (`RoomMenu`). */
const NativeRoomMenu = forwardRef<HTMLDivElement, NativeRoomMenuProps>(
  (
    {
      roomId,
      parentSpaceId,
      canInvite,
      viaServers,
      createTs,
      requestClose,
      onSearch,
      onResolveTimestamp,
      onJumpToEvent,
    },
    ref
  ) => {
    const { t } = useTranslation();
    const store = useNativeRoomListStore();
    const nativeState = useNativeRoomListState();
    const getRoom = useNativeRoomAdapter();
    const room: Room | undefined = getRoom(roomId);
    const [hideActivity] = useSetting(settingsAtom, 'hideActivity');
    const unread = useRoomUnread(roomId, roomToUnreadAtom);
    const notificationPreferences = useRoomsNotificationPreferencesContext();
    const notificationMode = getRoomNotificationMode(notificationPreferences, roomId);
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
      let servers: string[] | undefined;
      if (!isRoomAlias(roomIdOrAlias) && viaServers.length > 0) {
        servers = viaServers;
      }
      copyToClipboard(getMatrixToRoom(roomIdOrAlias, servers));
      requestClose();
    };
    const handleOpenSettings = () => {
      openSettings(roomId, parentSpaceId);
      requestClose();
    };
    const handleOpenMedia = () => {
      openSettings(roomId, parentSpaceId, RoomSettingsPage.MediaFilesPage);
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
          {onSearch && (
            <MenuItem
              onClick={() => {
                onSearch();
                requestClose();
              }}
              size="300"
              after={<Icon size="100" src={Icons.Search} />}
              radii="300"
            >
              <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                {t('room.viewHeader.searchMessages')}
              </Text>
            </MenuItem>
          )}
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
          <RoomNotificationModeSwitcher roomId={roomId} value={notificationMode}>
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
                  {t('room.viewHeader.notifications')}
                </Text>
              </MenuItem>
            )}
          </RoomNotificationModeSwitcher>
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
            disabled={!room || !canInvite}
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
          <MenuItem
            onClick={handleOpenMedia}
            size="300"
            after={<Icon size="100" src={Icons.Photo} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              {t('room.viewHeader.mediaFiles')}
            </Text>
          </MenuItem>
          {onResolveTimestamp && (
            <UseStateProvider initial={false}>
              {(promptJump, setPromptJump) => (
                <>
                  <MenuItem
                    onClick={() => setPromptJump(true)}
                    size="300"
                    after={<Icon size="100" src={Icons.RecentClock} />}
                    radii="300"
                    aria-pressed={promptJump}
                  >
                    <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                      {t('room.viewHeader.jumpToTime')}
                    </Text>
                  </MenuItem>
                  {promptJump && (
                    <NativeJumpToTime
                      createTs={createTs}
                      resolveEventAtTimestamp={onResolveTimestamp}
                      onSubmit={(eventId) => {
                        setPromptJump(false);
                        onJumpToEvent?.(eventId);
                        requestClose();
                      }}
                      onCancel={() => setPromptJump(false)}
                    />
                  )}
                </>
              )}
            </UseStateProvider>
          )}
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
  snapshot?: NativeRoomSnapshot;
  members?: readonly BackendRoomMember[];
  messages?: readonly BackendMessage[];
  title: string;
  nameOf: (userId: string) => string;
  avatarMxcOf?: (userId: string) => string | undefined;
  parentSpaceId?: string;
  /** Call-view header variant: shows call participant count and opens Members in Room Settings. */
  callView?: boolean;
  onJumpToEvent?: (eventId: string) => void;
  onResolveTimestamp?: (ts: number) => Promise<string>;
};

const NO_AVATAR = () => undefined;
const NO_MESSAGES: readonly BackendMessage[] = [];

/**
 * The header of a room on the native session. Matches the JS shell's `RoomViewHeader`:
 * avatar/icon, name, member/participant count, retention badge, topic, pinned messages menu,
 * call button, members toggle, and the "more options" menu (Search Messages, Mark as read,
 * Notifications, Invite, Copy link, Room Settings, Media & Files, Jump to Time, Leave).
 */
export function NativeRoomHeader({
  session,
  roomId,
  room,
  snapshot,
  members,
  messages = NO_MESSAGES,
  title,
  nameOf,
  avatarMxcOf = NO_AVATAR,
  parentSpaceId,
  callView,
  onJumpToEvent,
  onResolveTimestamp,
}: NativeRoomHeaderProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const screenSize = useScreenSizeContext();
  const nativeState = useNativeRoomListState();
  const openSettings = useOpenRoomSettings();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [pinMenuAnchor, setPinMenuAnchor] = useState<RectCords>();
  const [peopleDrawer, setPeopleDrawer] = useSetting(settingsAtom, 'isPeopleDrawer');

  const userId = session.identity()?.userId ?? '';
  const creators = useMemo(() => {
    const set = new Set<string>(snapshot?.creators ?? []);
    if (members) creatorsFromMembers(members).forEach((id) => set.add(id));
    return set;
  }, [snapshot?.creators, members]);
  const permissions = useMemo(
    () => getRoomPermissionsAPI(creators, snapshot?.powerLevels ?? {}),
    [creators, snapshot?.powerLevels]
  );
  const canInvite = snapshot ? permissions.action('invite', userId) : true;
  const canPinEvent = snapshot
    ? permissions.stateEvent(StateEvent.RoomPinnedEvents, userId)
    : false;
  const hasCallPermission = snapshot
    ? permissions.stateEvent(StateEvent.GroupCallMemberPrefix, userId)
    : true;

  const { pinnedEventIds, setPinnedEventIds } = useNativePinnedEvents(session, roomId);
  const call = useNativeCall();
  const callParticipants = useNativeCallParticipants(session, roomId);
  const inThisCall = call?.embed?.roomId === roomId;

  const avatarUrl = useNativeAvatarUrl(room?.avatarUrl ?? snapshot?.avatarUrl, 96);
  const direct = Boolean(room?.isDirect ?? snapshot?.isDirect);
  const encryptedRoom = Boolean(room?.encrypted || snapshot?.encrypted);
  const roomType = snapshot?.roomType ?? (room?.isSpace ? RoomType.Space : undefined);
  const isCallRoom = roomType === RoomType.Call;
  const joinRule = snapshot?.joinRule as JoinRule | undefined;
  const joined = room?.joinedMembers ?? snapshot?.joinedMembers ?? 0;
  const retentionLifetime = snapshot?.retentionLifetime;
  const retentionText = useRetentionText();
  const topic = room?.topic ?? (snapshot?.topic || undefined);

  let countLabel: string | undefined;
  if (isCallRoom || callView) {
    if (callParticipants.length > 0) {
      countLabel = `${callParticipants.length} ${
        callParticipants.length === 1 ? 'participant' : 'participants'
      }`;
    }
  } else if (!direct && joined > 0) {
    countLabel = `${millify(joined)} ${joined === 1 ? 'member' : 'members'}`;
  }

  const viaServers = useMemo(
    () => viaServersFromNativeRoom(creators, snapshot?.powerLevels, members),
    [creators, snapshot?.powerLevels, members]
  );

  const handleSearchClick = () => {
    const searchParams: _SearchPathSearchParams = {
      rooms: roomId,
    };
    const path = parentSpaceId
      ? getSpaceSearchPath(
          nativeState
            ? canonicalAliasOrRoomId(nativeState.roomsById, parentSpaceId)
            : parentSpaceId
        )
      : getHomeSearchPath();
    navigate(withSearchParam(path, searchParams));
  };

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  const handleOpenPinMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setPinMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  const handleMemberToggle = () => {
    if (callView) {
      openSettings(roomId, parentSpaceId, RoomSettingsPage.MembersPage);
      return;
    }
    setPeopleDrawer(!peopleDrawer);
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
                    renderFallback={() => (
                      <RoomIcon size="200" joinRule={joinRule} roomType={roomType} />
                    )}
                  />
                </div>
              ) : (
                (isCallRoom && <Icon size="200" src={Icons.Headphone} filled />) || (
                  <RoomIcon size="200" filled joinRule={joinRule} roomType={roomType} />
                )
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
              {retentionLifetime !== undefined && (
                <Text as="span" className={css.HeaderCount} size="T300" priority="300">
                  {`· ${t('room.retention.header', {
                    duration: retentionText(retentionLifetime),
                  })}`}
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
          {(pinnedEventIds.length > 0 || !!pinMenuAnchor) && (
            <TooltipProvider
              position="Bottom"
              offset={4}
              tooltip={
                <Tooltip>
                  <Text>{t('room.viewHeader.pinnedMessages')}</Text>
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
                  onClick={handleOpenPinMenu}
                  ref={triggerRef}
                  aria-label={t('room.viewHeader.pinnedMessages')}
                  aria-pressed={!!pinMenuAnchor}
                >
                  {pinnedEventIds.length > 0 && (
                    <Badge
                      style={{
                        position: 'absolute',
                        left: toRem(3),
                        top: toRem(3),
                      }}
                      variant="Secondary"
                      size="400"
                      fill="Solid"
                      radii="Pill"
                    >
                      <Text as="span" size="L400">
                        {pinnedEventIds.length}
                      </Text>
                    </Badge>
                  )}
                  <Icon size="200" src={Icons.Pin} filled={!!pinMenuAnchor} />
                </IconButton>
              )}
            </TooltipProvider>
          )}
          <PopOut
            anchor={pinMenuAnchor}
            position="Bottom"
            content={
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  returnFocusOnDeactivate: false,
                  onDeactivate: () => setPinMenuAnchor(undefined),
                  clickOutsideDeactivates: true,
                  isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                  isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                  escapeDeactivates: stopPropagation,
                }}
              >
                <NativeRoomPinMenu
                  session={session}
                  roomId={roomId}
                  pinnedEventIds={pinnedEventIds}
                  messages={messages}
                  canPinEvent={canPinEvent}
                  nameOf={nameOf}
                  avatarMxcOf={avatarMxcOf}
                  onOpen={(eventId) => onJumpToEvent?.(eventId)}
                  onUnpinned={setPinnedEventIds}
                  requestClose={() => setPinMenuAnchor(undefined)}
                />
              </FocusTrap>
            }
          />
          {(inThisCall || hasCallPermission) && (
            <NativeCallBar session={session} roomId={roomId} nameOf={nameOf} />
          )}
          {screenSize === ScreenSize.Desktop && (
            <TooltipProvider
              position="Bottom"
              offset={4}
              tooltip={
                <Tooltip>
                  {callView ? (
                    <Text>{t('room.viewHeader.members')}</Text>
                  ) : (
                    <Text>
                      {peopleDrawer
                        ? t('room.viewHeader.hideMembers')
                        : t('room.viewHeader.showMembers')}
                    </Text>
                  )}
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
                  onClick={handleMemberToggle}
                  aria-label={t('room.viewHeader.members')}
                  aria-pressed={!callView && peopleDrawer}
                >
                  <Icon size="200" src={Icons.User} filled={!callView && peopleDrawer} />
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
                <NativeRoomMenu
                  roomId={roomId}
                  parentSpaceId={parentSpaceId}
                  canInvite={canInvite}
                  viaServers={viaServers}
                  createTs={snapshot?.createTs ?? 0}
                  requestClose={() => setMenuAnchor(undefined)}
                  onSearch={encryptedRoom ? undefined : handleSearchClick}
                  onResolveTimestamp={onResolveTimestamp}
                  onJumpToEvent={onJumpToEvent}
                />
              </FocusTrap>
            }
          />
          {screenSize !== ScreenSize.Mobile && <HeaderSearchField />}
        </Box>
      </Box>
    </PageHeader>
  );
}
