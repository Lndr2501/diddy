import React, { MouseEventHandler, useState } from 'react';
import FocusTrap from 'focus-trap-react';
import {
  Box,
  Button,
  Icon,
  IconButton,
  Icons,
  PopOut,
  RectCords,
  Text,
  Tooltip,
  TooltipProvider,
  color,
  config,
} from 'folds';
import { useTranslation } from 'react-i18next';
import * as headerCss from '../RoomViewHeader.css';
import { CallMenu } from '../RoomViewHeader';
import { stopPropagation } from '../../../utils/keyboard';
import type { NativeSession } from '../../../../client/nativeSession';
import {
  nativeCallUnavailable,
  useNativeCall,
  useNativeCallParticipants,
} from '../../../hooks/useNativeCall';
import { NATIVE_CALL_LIMITS_TEXT } from '../../../plugins/call/nativeCallModel';
import { webRTCSupported } from '../../../utils/rtc';

type NativeCallBarProps = {
  session: NativeSession;
  roomId: string;
  nameOf: (userId: string) => string;
};

/**
 * Call controls of a room on the native session (issue #299): who is in the call (room state and
 * live MatrixRTC events), join with voice or video, leave, and why a call cannot start. Lives in
 * the room header of `NativeRoomView`.
 */
export function NativeCallBar({ session, roomId, nameOf }: NativeCallBarProps) {
  const { t } = useTranslation();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const handleOpenMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuAnchor(evt.currentTarget.getBoundingClientRect());
  };
  const call = useNativeCall();
  const people = useNativeCallParticipants(session, roomId);
  const unavailable = nativeCallUnavailable(session, webRTCSupported());
  const inThisCall = call?.embed?.roomId === roomId;
  const inOtherCall = !!call?.embed && !inThisCall;
  const ongoing = people.length > 0;

  if (!call) return null;
  const names = people.map(nameOf);
  const shown =
    names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ');

  return (
    <Box shrink="No" alignItems="Center" gap="200">
      {ongoing && (
        <Box alignItems="Center" gap="100" title={names.join(', ')}>
          <Icon size="100" src={Icons.Phone} style={{ color: color.Success.Main }} />
          <Text size="T200" priority="300" truncate>
            {shown}
          </Text>
        </Box>
      )}
      {inThisCall ? (
        <Button
          size="300"
          variant="Critical"
          fill="Soft"
          onClick={call.leave}
          title={NATIVE_CALL_LIMITS_TEXT}
        >
          <Text size="B300">Leave call</Text>
        </Button>
      ) : (
        <>
          <TooltipProvider
            position="Bottom"
            offset={4}
            tooltip={
              <Tooltip>
                <Text>
                  {unavailable ??
                    (inOtherCall ? t('room.viewHeader.youReInAnother') : t('room.viewHeader.call'))}
                </Text>
              </Tooltip>
            }
          >
            {(triggerRef) => (
              <IconButton
                className={headerCss.SoftButton}
                variant="Surface"
                fill="Soft"
                size="300"
                radii="300"
                ref={triggerRef}
                onClick={handleOpenMenu}
                onContextMenu={(evt: React.MouseEvent<HTMLButtonElement>) => {
                  evt.preventDefault();
                  if (!unavailable) call.start(roomId, { video: true });
                }}
                disabled={!!unavailable}
                aria-label={t('room.viewHeader.call')}
                aria-pressed={!!menuAnchor}
              >
                <Icon size="200" src={Icons.VideoCamera} filled={!!menuAnchor} />
              </IconButton>
            )}
          </TooltipProvider>
          <PopOut
            anchor={menuAnchor}
            position="Bottom"
            align="Center"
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
                <CallMenu
                  onVideoCall={() => call.start(roomId, { video: true })}
                  onVoiceCall={() => call.start(roomId, { video: false })}
                  requestClose={() => setMenuAnchor(undefined)}
                />
              </FocusTrap>
            }
          />
        </>
      )}
      {call.problem && (
        <Box
          alignItems="Center"
          gap="100"
          role="alert"
          style={{ color: color.Critical.Main, padding: `0 ${config.space.S100}` }}
        >
          <Text size="T200">{call.problem}</Text>
          <Button size="300" variant="Secondary" fill="None" onClick={call.dismissProblem}>
            <Text size="B300">Dismiss</Text>
          </Button>
        </Box>
      )}
    </Box>
  );
}
