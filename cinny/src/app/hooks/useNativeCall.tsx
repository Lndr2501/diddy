import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Box, Button, Text, color, config } from 'folds';
import { useAtomValue } from 'jotai';
import type { NativeSession } from '../../client/nativeSession';
import { nativeCallStatusOf } from '../../client/nativeCallStatus';
import { asNativeError } from '../../client/nativeBackendError';
import { roomDisplayName } from '../../client/nativeRoomListStore';
import { NativeCallEmbed } from '../plugins/call/NativeCallEmbed';
import { playCallSound } from '../plugins/call/callSounds';
import { ElementWidgetActions } from '../plugins/call/types';
import { canInvoke, invoke, isTauriMacShell } from '../plugins/tauri';
import {
  NativeCallMember,
  callParticipants,
  describeWarning,
} from '../plugins/call/nativeCallModel';
import { SoundboardHotkeysSync } from '../components/SoundboardHotkeysSync';
import { useCallPreferencesAtom } from '../state/hooks/callPreferences';
import { useRoomNavigate } from './useRoomNavigate';
import { isPushToTalkMode } from '../state/pushToTalk';
import { PushToTalkSync } from '../components/PushToTalkSync';
import { ThemeKind, useTheme } from './useTheme';
import { useNativeRoomListState } from './useNativeRoomList';

export type NativeCallStart = { video: boolean };

type NativeCallContextValue = {
  session: NativeSession;
  /** The call you are in, if any. */
  embed: NativeCallEmbed | undefined;
  /** Why the last start failed, or a key that was refused. */
  problem: string | undefined;
  dismissProblem: () => void;
  start: (roomId: string, options: NativeCallStart) => void;
  leave: () => void;
};

const NO_MEMBERS: readonly NativeCallMember[] = [];

const NativeCallContext = createContext<NativeCallContextValue | undefined>(undefined);

/** The call of the native session, or undefined outside the native layout. */
export const useNativeCall = (): NativeCallContextValue | undefined =>
  useContext(NativeCallContext);

/** The devices in the call of a room (live), read once from the room state. */
export function useNativeCallMembers(
  session: NativeSession | undefined,
  roomId: string
): readonly NativeCallMember[] {
  const status = useMemo(() => (session ? nativeCallStatusOf(session) : undefined), [session]);
  useEffect(() => {
    status?.ensure(roomId).catch(() => undefined);
  }, [status, roomId]);
  const subscribe = useCallback(
    (listener: () => void) => (status ? status.subscribe(listener) : () => undefined),
    [status]
  );
  const members = useSyncExternalStore(subscribe, () => status?.getMembers(roomId) ?? NO_MEMBERS);
  return members;
}

/** The people (not devices) in the call of a room. */
export const useNativeCallParticipants = (
  session: NativeSession | undefined,
  roomId: string
): string[] => {
  const members = useNativeCallMembers(session, roomId);
  return useMemo(() => callParticipants(members), [members]);
};

type NativeCallProviderProps = { session: NativeSession; children: ReactNode };

/**
 * Owns the call of the native session (issue #299): starts and ends the Element Call page and
 * keeps it in a floating window that stays while you move between rooms. There is no global call
 * atom here: the shared call code needs a `MatrixClient`, which the native path does not have.
 */
export function NativeCallProvider({ session, children }: NativeCallProviderProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [embed, setEmbed] = useState<NativeCallEmbed>();
  const [joined, setJoined] = useState(false);
  const [problem, setProblem] = useState<string>();
  const theme = useTheme();
  const callPref = useAtomValue(useCallPreferencesAtom());
  const rooms = useNativeRoomListState();
  const { navigateRoom } = useRoomNavigate();
  const embedRef = useRef<NativeCallEmbed>();
  embedRef.current = embed;

  const leave = useCallback(() => {
    const { current } = embedRef;
    embedRef.current = undefined;
    setEmbed(undefined);
    setJoined(false);
    // lets the call page send its leave event before it goes
    current?.disposeAfterLeave();
  }, []);

  const start = useCallback(
    (roomId: string, options: NativeCallStart) => {
      const container = hostRef.current;
      if (!container) return;
      setProblem(undefined);
      setJoined(false);
      embedRef.current?.disposeAfterLeave();
      try {
        const room = rooms?.roomsById[roomId];
        const created = NativeCallEmbed.create(session, {
          roomId,
          dm: !!room?.isDirect || !!rooms?.directRoomIds.has(roomId),
          encrypted: !!room?.encrypted,
          themeKind: theme.kind === ThemeKind.Dark ? 'dark' : 'light',
          container,
          video: options.video,
          microphone: callPref.microphone && !isPushToTalkMode(),
          sound: callPref.sound,
        });
        embedRef.current = created;
        setEmbed(created);
      } catch (err) {
        embedRef.current = undefined;
        setEmbed(undefined);
        setJoined(false);
        setProblem(asNativeError(err).message || 'The call could not be started.');
      }
    },
    [session, rooms, theme.kind, callPref.microphone, callPref.sound]
  );

  // Linux/Electron shell: keep window awake while in a call so audio is not throttled.
  const inCall = !!embed;
  useEffect(() => {
    if (!canInvoke() || isTauriMacShell()) return;
    invoke('set_in_call', { active: inCall }).catch(() => undefined);
  }, [inCall]);

  // Hang up from the call page, or the call ended under it: back to no call.
  useEffect(() => {
    if (!embed) return undefined;
    let joinSoundPlayed = false;
    const offs = [
      embed.listenAction(ElementWidgetActions.JoinCall, () => {
        setJoined(true);
        if (joinSoundPlayed) return;
        joinSoundPlayed = true;
        playCallSound('callJoined');
      }),
      embed.listenAction(ElementWidgetActions.HangupCall, leave),
      embed.listenAction(ElementWidgetActions.Close, leave),
      embed.onWarning((warning) => setProblem(describeWarning(warning))),
      embed.onDispose(() => {
        if (embedRef.current === embed) {
          embedRef.current = undefined;
          setEmbed(undefined);
          setJoined(false);
        }
      }),
    ];
    return () => offs.forEach((off) => off());
  }, [embed, leave]);

  // Join / leave sounds for other participants in the active call.
  const activeCallParticipants = useNativeCallParticipants(
    embed ? session : undefined,
    embed?.roomId ?? ''
  );
  const participantJoinedAtRef = useRef(0);
  const knownParticipantsRef = useRef<Set<string> | undefined>();
  useEffect(() => {
    if (!embed || !joined) {
      knownParticipantsRef.current = undefined;
      return;
    }
    const ownId = session.identity()?.userId;
    const ids = new Set(activeCallParticipants.filter((id) => id !== ownId));
    const before = knownParticipantsRef.current;
    if (!before) {
      knownParticipantsRef.current = ids;
      participantJoinedAtRef.current = Date.now();
      return;
    }
    knownParticipantsRef.current = ids;
    if (Date.now() - participantJoinedAtRef.current < 4000) return;
    if ([...ids].some((id) => !before.has(id))) playCallSound('userJoin');
    else if ([...before].some((id) => !ids.has(id))) playCallSound('userLeave');
  }, [embed, joined, activeCallParticipants, session]);

  useEffect(() => {
    embed?.setTheme(theme.kind === ThemeKind.Dark ? 'dark' : 'light');
  }, [embed, theme.kind]);

  // The session ends or is replaced: the call goes with it, without a leave grace.
  useEffect(
    () => () => {
      embedRef.current?.dispose();
      embedRef.current = undefined;
    },
    [session]
  );

  const value = useMemo<NativeCallContextValue>(
    () => ({
      session,
      embed,
      problem,
      dismissProblem: () => setProblem(undefined),
      start,
      leave,
    }),
    [session, embed, problem, start, leave]
  );

  const room = embed ? rooms?.roomsById[embed.roomId] : undefined;
  const title = room ? roomDisplayName(room) : embed?.roomId;
  return (
    <NativeCallContext.Provider value={value}>
      <SoundboardHotkeysSync joined={joined} />
      <PushToTalkSync />
      {children}
      <div
        data-native-call-window
        style={{
          position: 'fixed',
          right: config.space.S400,
          bottom: config.space.S400,
          width: 'min(32rem, calc(100vw - 2rem))',
          height: 'min(26rem, calc(100vh - 6rem))',
          zIndex: 50,
          display: embed ? 'flex' : 'none',
          flexDirection: 'column',
          background: color.Background.Container,
          border: `${config.borderWidth.B300} solid ${color.Background.ContainerLine}`,
          borderRadius: config.radii.R400,
          overflow: 'hidden',
          boxShadow: config.shadow.E200 as string | undefined,
        }}
      >
        <Box
          shrink="No"
          alignItems="Center"
          gap="200"
          style={{ padding: `${config.space.S100} ${config.space.S200}` }}
        >
          <Button
            size="300"
            variant="Secondary"
            fill="None"
            onClick={() => {
              if (embed) navigateRoom(embed.roomId);
            }}
            style={{ flexGrow: 1, minWidth: 0, justifyContent: 'flex-start' }}
          >
            <Text size="L400" truncate>
              {title}
              {activeCallParticipants.length > 0 ? ` (${activeCallParticipants.length})` : ''}
            </Text>
          </Button>
          <Button size="300" variant="Critical" fill="Soft" onClick={leave}>
            <Text size="B300">Leave</Text>
          </Button>
        </Box>
        <div ref={hostRef} style={{ flexGrow: 1, minHeight: 0, position: 'relative' }} />
      </div>
    </NativeCallContext.Provider>
  );
}

/** Why a call cannot be used, for the buttons; `undefined` when it can. */
export const nativeCallUnavailable = (
  session: NativeSession | undefined,
  rtcSupported: boolean
): string | undefined => {
  if (!session) return 'Calls need the Rust backend session.';
  if (!session.capabilities.calls) return 'Calls are not available with this backend.';
  if (!rtcSupported) return 'This device does not support WebRTC.';
  return undefined;
};
