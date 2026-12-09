import React, {
  MouseEventHandler,
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  Box,
  Icon,
  IconButton,
  Icons,
  Line,
  Menu,
  MenuItem,
  PopOut,
  RectCords,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  config,
  toRem,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import { PageHeader } from '../../../components/page';
import { useSetSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { RoomAvatar } from '../../../components/room-avatar';
import { nameInitials } from '../../../utils/common';
import * as css from '../LobbyHeader.css';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { LeaveSpacePrompt } from '../../../components/leave-space-prompt';
import { stopPropagation } from '../../../utils/keyboard';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { BackRouteHandler } from '../../../components/BackRouteHandler';
import { useOpenSpaceSettings } from '../../../state/hooks/spaceSettings';
import { NativeInviteUserPrompt } from '../../../components/invite-user-prompt';
import { HeaderSearchField } from '../../../components/top-actions/HeaderActions';
import { ignoreRejection } from '../../../hooks/useAsyncCallback';
import {
  useNativeAvatarUrl,
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import { useNativeSpaceAutoJoin } from '../../../hooks/useNativeSpaceAutoJoin';
import type { NativeSession } from '../../../../client/nativeSession';
import type { BackendRoom } from '../../../../client/rustBackend';
import { roomDisplayName } from '../../../../client/nativeRoomListStore';
import { joinAllNativeSpaceRooms } from '../../../../client/nativeSpaceJoin';
import { asNativeError } from '../../../../client/nativeBackendError';

type JoinState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'done'; text: string }
  | { status: 'error'; text: string };

/** "Join All Rooms" and "Auto-Join Rooms" entries of the lobby menu (native twin of SpaceJoinMenuItems). */
function NativeSpaceJoinMenuItems({
  session,
  spaceId,
}: {
  session: NativeSession;
  spaceId: string;
}) {
  const store = useNativeRoomListStore();
  const roomListState = useNativeRoomListState();
  const roomsById = roomListState?.roomsById;
  const [autoJoin, setAutoJoin] = useNativeSpaceAutoJoin(spaceId);
  const [state, setState] = useState<JoinState>({ status: 'idle' });

  useEffect(() => {
    if (state.status !== 'done' && state.status !== 'error') return undefined;
    const timer = window.setTimeout(() => setState({ status: 'idle' }), 4000);
    return () => window.clearTimeout(timer);
  }, [state]);

  const handleJoinAll = useCallback(async () => {
    if (!store) {
      setState({ status: 'error', text: 'Could not load rooms' });
      return;
    }
    setState({ status: 'loading' });
    try {
      const result = await joinAllNativeSpaceRooms(session, store, spaceId, (roomId) =>
        Boolean(roomsById?.[roomId])
      );
      if (result.alreadyJoined) {
        setState({ status: 'done', text: 'Already in all rooms' });
      } else if (result.failed.length > 0) {
        setState({
          status: 'done',
          text: `Joined ${result.joined.length}, ${result.failed.length} failed`,
        });
      } else {
        setState({ status: 'done', text: `Joined ${result.joined.length} rooms` });
      }
    } catch (err) {
      // An older sidecar has no hierarchy command: say which one is missing instead of a generic error
      const missingCommand = asNativeError(err).code === 'not_installed';
      setState({
        status: 'error',
        text: missingCommand ? 'Needs backend_space_hierarchy' : 'Could not load rooms',
      });
    }
  }, [session, store, spaceId, roomsById]);

  let label = 'Join All Rooms';
  if (state.status === 'loading') label = 'Joining…';
  if (state.status === 'done') label = state.text;
  if (state.status === 'error') label = state.text;

  return (
    <>
      <MenuItem
        onClick={ignoreRejection(handleJoinAll)}
        size="300"
        radii="300"
        disabled={state.status === 'loading'}
        after={
          state.status === 'loading' ? (
            <Spinner size="100" variant="Secondary" />
          ) : (
            <Icon size="100" src={Icons.Plus} />
          )
        }
      >
        <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
          {label}
        </Text>
      </MenuItem>
      <MenuItem
        onClick={() => setAutoJoin(!autoJoin)}
        size="300"
        radii="300"
        aria-pressed={autoJoin}
        after={autoJoin ? <Icon size="100" src={Icons.Check} /> : undefined}
      >
        <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
          Auto-Join Rooms
        </Text>
      </MenuItem>
    </>
  );
}

type NativeLobbyMenuProps = {
  session: NativeSession;
  spaceId: string;
  canInvite: boolean;
  requestClose: () => void;
};

const NativeLobbyMenu = forwardRef<HTMLDivElement, NativeLobbyMenuProps>(
  ({ session, spaceId, canInvite, requestClose }, ref) => {
    const openSpaceSettings = useOpenSpaceSettings();
    const [invitePrompt, setInvitePrompt] = useState(false);

    const handleInvite = () => {
      setInvitePrompt(true);
    };

    const handleSpaceSettings = () => {
      openSpaceSettings(spaceId);
      requestClose();
    };

    return (
      <Menu ref={ref} style={{ maxWidth: toRem(200), width: '100vw' }} tabIndex={-1}>
        {invitePrompt && (
          <NativeInviteUserPrompt
            roomId={spaceId}
            session={session}
            requestClose={() => {
              setInvitePrompt(false);
              requestClose();
            }}
          />
        )}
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
              Invite
            </Text>
          </MenuItem>
          <MenuItem
            onClick={handleSpaceSettings}
            size="300"
            after={<Icon size="100" src={Icons.Setting} />}
            radii="300"
          >
            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
              Space Settings
            </Text>
          </MenuItem>
          <NativeSpaceJoinMenuItems session={session} spaceId={spaceId} />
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
                    Leave Space
                  </Text>
                </MenuItem>
                {promptLeave && (
                  <LeaveSpacePrompt
                    roomId={spaceId}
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

type NativeLobbyHeaderProps = {
  session: NativeSession;
  space: BackendRoom;
  showProfile?: boolean;
  canInvite: boolean;
};

export function NativeLobbyHeader({
  session,
  space,
  showProfile,
  canInvite,
}: NativeLobbyHeaderProps) {
  const setPeopleDrawer = useSetSetting(settingsAtom, 'isPeopleDrawer');
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const menuRef = useRef<HTMLDivElement>(null);
  const screenSize = useScreenSizeContext();

  const name = roomDisplayName(space);
  const avatarUrl = useNativeAvatarUrl(space.avatarUrl, 96);

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  return (
    <PageHeader className={showProfile ? undefined : css.Header} outlined={false} balance>
      <Box grow="Yes" alignItems="Center" gap="200">
        {screenSize === ScreenSize.Mobile ? (
          <>
            <Box shrink="No">
              <BackRouteHandler>
                {(onBack) => (
                  <IconButton fill="None" onClick={onBack}>
                    <Icon src={Icons.ArrowLeft} />
                  </IconButton>
                )}
              </BackRouteHandler>
            </Box>
            <Box grow="Yes" justifyContent="Center">
              {showProfile && (
                <Text size="H3" truncate>
                  {name}
                </Text>
              )}
            </Box>
          </>
        ) : (
          <Box grow="Yes" alignItems="Center" gap="300">
            {showProfile && (
              <>
                <div className={css.SpaceBadge}>
                  {avatarUrl ? (
                    <div className={css.SpaceBadgeAvatar}>
                      <RoomAvatar
                        roomId={space.roomId}
                        src={avatarUrl}
                        alt={name}
                        renderFallback={() => <Text size="H6">{nameInitials(name)}</Text>}
                      />
                    </div>
                  ) : (
                    <Text size="H6">
                      <b>{nameInitials(name)}</b>
                    </Text>
                  )}
                </div>
                <Text className={css.HeaderTitle} size="H4" truncate>
                  <b>{name}</b>
                </Text>
              </>
            )}
          </Box>
        )}
        <Box
          className={css.HeaderActions}
          shrink="No"
          alignItems="Center"
          grow="No"
          basis={screenSize === ScreenSize.Mobile ? 'Yes' : 'No'}
          justifyContent="End"
        >
          {screenSize !== ScreenSize.Mobile && (
            <TooltipProvider
              position="Bottom"
              offset={4}
              tooltip={
                <Tooltip>
                  <Text>Members</Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <IconButton
                  className={css.SoftButton}
                  variant="Surface"
                  fill="Soft"
                  radii="400"
                  ref={triggerRef}
                  aria-label="Members"
                  onClick={() => setPeopleDrawer((drawer) => !drawer)}
                >
                  <Icon size="400" src={Icons.User} />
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
                <Text>More Options</Text>
              </Tooltip>
            }
          >
            {(triggerRef) => (
              <IconButton
                className={css.SoftButton}
                variant="Surface"
                fill="Soft"
                radii="400"
                onClick={handleOpenMenu}
                ref={triggerRef}
                aria-label="More Options"
                aria-pressed={!!menuAnchor}
              >
                <Icon size="400" src={Icons.VerticalDots} filled={!!menuAnchor} />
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
                  fallbackFocus: () => menuRef.current ?? document.body,
                  returnFocusOnDeactivate: false,
                  onDeactivate: () => setMenuAnchor(undefined),
                  clickOutsideDeactivates: true,
                  isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
                  isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
                  escapeDeactivates: stopPropagation,
                }}
              >
                <NativeLobbyMenu
                  ref={menuRef}
                  session={session}
                  spaceId={space.roomId}
                  canInvite={canInvite}
                  requestClose={() => setMenuAnchor(undefined)}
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
