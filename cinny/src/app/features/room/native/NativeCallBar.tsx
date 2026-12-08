import React from 'react';
import { Box, Button, Icon, Icons, Text, color, config } from 'folds';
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
          <Button
            size="300"
            variant={ongoing ? 'Success' : 'Secondary'}
            fill="Soft"
            disabled={!!unavailable}
            title={unavailable ?? (inOtherCall ? 'Leaves the call you are in' : undefined)}
            before={<Icon size="100" src={Icons.Phone} />}
            onClick={() => call.start(roomId, { video: false })}
          >
            <Text size="B300">{ongoing ? 'Join call' : 'Voice call'}</Text>
          </Button>
          <Button
            size="300"
            variant="Secondary"
            fill="Soft"
            disabled={!!unavailable}
            title={unavailable}
            before={<Icon size="100" src={Icons.VideoCamera} />}
            onClick={() => call.start(roomId, { video: true })}
          >
            <Text size="B300">{ongoing ? 'Join with video' : 'Video call'}</Text>
          </Button>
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
