import React, { MouseEventHandler, forwardRef, useRef, useState } from 'react';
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
import { useOpenRoomSettings } from '../../../state/hooks/roomSettings';
import { NativeInviteUserPrompt } from '../../../components/invite-user-prompt';
import { useNativeAvatarUrl } from '../../../hooks/useNativeRoomList';
import type { NativeSession } from '../../../../client/nativeSession';
import type { BackendRoom } from '../../../../client/rustBackend';
import { roomDisplayName } from '../../../../client/nativeRoomListStore';

type NativeLobbyMenuProps = {
  session: NativeSession;
  spaceId: string;
  canInvite: boolean;
  requestClose: () => void;
};

const NativeLobbyMenu = forwardRef<HTMLDivElement, NativeLobbyMenuProps>(
  ({ session, spaceId, canInvite, requestClose }, ref) => {
    const openRoomSettings = useOpenRoomSettings();
    const [invitePrompt, setInvitePrompt] = useState(false);

    const handleInvite = () => {
      setInvitePrompt(true);
    };

    const handleSpaceSettings = () => {
      openRoomSettings(spaceId);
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
        </Box>
      </Box>
    </PageHeader>
  );
}
