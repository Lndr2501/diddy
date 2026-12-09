import React, { MouseEventHandler, useCallback, useEffect, useRef, useState } from 'react';
import FocusTrap from 'focus-trap-react';
import {
  Box,
  IconButton,
  Icon,
  Icons,
  PopOut,
  Menu,
  MenuItem,
  Text,
  RectCords,
  config,
  Line,
  Spinner,
  toRem,
} from 'folds';
import { AsyncStatus, useAsyncCallback, ignoreRejection } from '../../../hooks/useAsyncCallback';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { LeaveSpacePrompt } from '../../../components/leave-space-prompt';
import { LeaveRoomPrompt } from '../../../components/leave-room-prompt';
import { stopPropagation } from '../../../utils/keyboard';
import { useOpenRoomSettings } from '../../../state/hooks/roomSettings';
import { useOpenSpaceSettings } from '../../../state/hooks/spaceSettings';
import { NativeInviteUserPrompt } from '../../../components/invite-user-prompt';
import * as sheetCss from '../../../components/sheet/Sheet.css';
import { useNativeRoomListStore } from '../../../hooks/useNativeRoomList';
import type { NativeSession } from '../../../../client/nativeSession';
import type { NativeHierarchyItem } from '../../../../client/nativeRoomListStore';
import {
  removeNativeSpaceChild,
  toggleNativeSpaceChildSuggested,
} from '../../../../client/nativeSpaceLobby';

type NativeHierarchyItemWithParent = NativeHierarchyItem & {
  parentId: string;
};

function NativeSuggestMenuItem({
  session,
  item,
  requestClose,
}: {
  session: NativeSession;
  item: NativeHierarchyItemWithParent;
  requestClose: () => void;
}) {
  const store = useNativeRoomListStore();
  const { roomId, parentId, content } = item;

  const [toggleState, handleToggleSuggested] = useAsyncCallback(
    useCallback(async () => {
      await toggleNativeSpaceChildSuggested(session, parentId, roomId, content);
      await store?.refresh({ rooms: false, spaceIds: [parentId] });
    }, [session, store, parentId, roomId, content])
  );

  useEffect(() => {
    if (toggleState.status === AsyncStatus.Success) {
      requestClose();
    }
  }, [requestClose, toggleState]);

  return (
    <MenuItem
      className={sheetCss.MenuRow}
      onClick={ignoreRejection(handleToggleSuggested)}
      size="300"
      radii="300"
      before={toggleState.status === AsyncStatus.Loading && <Spinner size="100" />}
      disabled={toggleState.status === AsyncStatus.Loading}
    >
      <Text as="span" size="T300" truncate>
        {content.suggested ? 'Unset Suggested' : 'Set Suggested'}
      </Text>
    </MenuItem>
  );
}

function NativeRemoveMenuItem({
  session,
  item,
  requestClose,
}: {
  session: NativeSession;
  item: NativeHierarchyItemWithParent;
  requestClose: () => void;
}) {
  const store = useNativeRoomListStore();
  const { roomId, parentId } = item;

  const [removeState, handleRemove] = useAsyncCallback(
    useCallback(async () => {
      await removeNativeSpaceChild(session, parentId, roomId);
      await store?.refresh({ rooms: false, spaceIds: [parentId] });
    }, [session, store, parentId, roomId])
  );

  useEffect(() => {
    if (removeState.status === AsyncStatus.Success) {
      requestClose();
    }
  }, [requestClose, removeState]);

  return (
    <MenuItem
      className={sheetCss.MenuRow}
      onClick={ignoreRejection(handleRemove)}
      variant="Critical"
      fill="None"
      size="300"
      radii="300"
      before={
        removeState.status === AsyncStatus.Loading && (
          <Spinner variant="Critical" fill="Soft" size="100" />
        )
      }
      disabled={removeState.status === AsyncStatus.Loading}
    >
      <Text as="span" size="T300" truncate>
        Remove
      </Text>
    </MenuItem>
  );
}

type NativeHierarchyItemMenuProps = {
  session: NativeSession;
  item: NativeHierarchyItemWithParent;
  joined: boolean;
  canInvite: boolean;
  canEditChild: boolean;
  pinned?: boolean;
  onTogglePin?: (roomId: string) => void;
};

export function NativeHierarchyItemMenu({
  session,
  item,
  joined,
  canInvite,
  canEditChild,
  pinned,
  onTogglePin,
}: NativeHierarchyItemMenuProps) {
  const openRoomSettings = useOpenRoomSettings();
  const openSpaceSettings = useOpenSpaceSettings();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const [invitePrompt, setInvitePrompt] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };

  const handleRequestClose = useCallback(() => setMenuAnchor(undefined), []);

  if (!joined && !canEditChild) {
    return null;
  }

  return (
    <Box gap="200" alignItems="Center" shrink="No">
      <IconButton
        onClick={handleOpenMenu}
        size="300"
        variant="SurfaceVariant"
        fill="None"
        radii="300"
        aria-label="Room options"
        aria-pressed={!!menuAnchor}
      >
        <Icon size="50" src={Icons.VerticalDots} />
      </IconButton>
      {menuAnchor && (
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
              <Menu
                ref={menuRef}
                className={sheetCss.MenuMaterial}
                style={{ maxWidth: toRem(160), width: '100vw' }}
                tabIndex={-1}
              >
                {joined && (
                  <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                    {onTogglePin && (
                      <MenuItem
                        className={sheetCss.MenuRow}
                        size="300"
                        radii="300"
                        onClick={() => {
                          onTogglePin(item.roomId);
                          handleRequestClose();
                        }}
                      >
                        <Text as="span" size="T300" truncate>
                          {pinned ? 'Unpin from Sidebar' : 'Pin to Sidebar'}
                        </Text>
                      </MenuItem>
                    )}
                    <MenuItem
                      className={sheetCss.MenuRow}
                      onClick={() => setInvitePrompt(true)}
                      size="300"
                      radii="300"
                      variant="Primary"
                      fill="None"
                      aria-pressed={invitePrompt}
                      disabled={!canInvite}
                    >
                      <Text as="span" size="T300" truncate>
                        Invite
                      </Text>
                    </MenuItem>
                    {invitePrompt && (
                      <NativeInviteUserPrompt
                        roomId={item.roomId}
                        session={session}
                        requestClose={() => {
                          setInvitePrompt(false);
                          handleRequestClose();
                        }}
                      />
                    )}
                    <MenuItem
                      className={sheetCss.MenuRow}
                      onClick={() => {
                        if ('space' in item) {
                          openSpaceSettings(item.roomId, item.parentId);
                        } else {
                          openRoomSettings(item.roomId);
                        }
                        handleRequestClose();
                      }}
                      size="300"
                      radii="300"
                    >
                      <Text as="span" size="T300" truncate>
                        Settings
                      </Text>
                    </MenuItem>
                    <UseStateProvider initial={false}>
                      {(promptLeave, setPromptLeave) => (
                        <>
                          <MenuItem
                            className={sheetCss.MenuRow}
                            onClick={() => setPromptLeave(true)}
                            variant="Critical"
                            fill="None"
                            size="300"
                            after={<Icon size="100" src={Icons.ArrowGoLeft} />}
                            radii="300"
                            aria-pressed={promptLeave}
                          >
                            <Text style={{ flexGrow: 1 }} as="span" size="T300" truncate>
                              Leave
                            </Text>
                          </MenuItem>
                          {promptLeave &&
                            ('space' in item ? (
                              <LeaveSpacePrompt
                                roomId={item.roomId}
                                onDone={handleRequestClose}
                                onCancel={() => setPromptLeave(false)}
                              />
                            ) : (
                              <LeaveRoomPrompt
                                roomId={item.roomId}
                                onDone={handleRequestClose}
                                onCancel={() => setPromptLeave(false)}
                              />
                            ))}
                        </>
                      )}
                    </UseStateProvider>
                  </Box>
                )}
                {joined && canEditChild && (
                  <Line size="300" variant="Surface" direction="Horizontal" />
                )}
                {canEditChild && (
                  <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                    <NativeSuggestMenuItem
                      session={session}
                      item={item}
                      requestClose={handleRequestClose}
                    />
                    <NativeRemoveMenuItem
                      session={session}
                      item={item}
                      requestClose={handleRequestClose}
                    />
                  </Box>
                )}
              </Menu>
            </FocusTrap>
          }
        />
      )}
    </Box>
  );
}
