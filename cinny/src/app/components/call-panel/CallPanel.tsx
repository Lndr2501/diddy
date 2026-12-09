import React, {
  MutableRefObject,
  ReactNode,
  RefCallback,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  Box,
  config,
  Icon,
  IconButton,
  Icons,
  Menu,
  MenuItem,
  PopOut,
  RectCords,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  toRem,
} from 'folds';
import { useTranslation } from 'react-i18next';
import * as css from './CallPanel.css';
import { CallEmbed, useCallControlState, useScreenShareAudio } from '../../plugins/call';
import type { NativeCallEmbed } from '../../plugins/call/NativeCallEmbed';
import { callEmbedAtom } from '../../state/callEmbed';
import { callPanelCountAtom } from '../../state/callPanel';
import { useCallJoined } from '../../hooks/useCallEmbed';
import { useCallLatency } from '../../hooks/useCallLatency';
import { useCallMembers, useCallSession } from '../../hooks/useCall';
import { useNativeCall, useNativeCallMembers } from '../../hooks/useNativeCall';
import { useNativeRoomListState } from '../../hooks/useNativeRoomList';
import { roomDisplayName } from '../../../client/nativeRoomListStore';
import type { NativeSession } from '../../../client/nativeSession';
import { useRoomName } from '../../hooks/useRoomMeta';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useSelectedRoom } from '../../hooks/router/useSelectedRoom';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { AsyncStatus, useAsyncCallback, ignoreRejection } from '../../hooks/useAsyncCallback';
import { SoundboardMenu } from '../../features/call/Soundboard';
import { MyInstantsImport } from '../../features/call/MyInstantsImport';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { E2eeKeys, watchE2eeKeys } from '../../plugins/call/e2eeWatch';
import { callEncryption, callEncryptionLabel } from '../../plugins/call/callEncryption';

/** Latency (ms) to the call server -> number of lit bars (3 = good). */
const barsFor = (ms: number): number => {
  if (ms < 100) return 3;
  if (ms < 250) return 2;
  return 1;
};

/** Signal bars and the real round-trip time to the call server; dimmed until a value exists. */
function SignalBars({ latency }: { latency?: number }) {
  const { t } = useTranslation();
  const lit = latency === undefined ? 0 : barsFor(latency);
  const label =
    latency === undefined
      ? t('call.panel.measuringPing')
      : t('call.panel.pingLatencyMs', { latency });
  const color = lit === 1 ? 'var(--diddy-warning, #e0a030)' : undefined;
  return (
    <span
      className={css.CallPanelSignal}
      style={{ alignItems: 'center', ...(color ? { color } : {}) }}
      role="img"
      aria-label={label}
      title={label}
    >
      <svg width={toRem(20)} height={toRem(20)} viewBox="0 0 20 20" aria-hidden>
        <rect
          x="3"
          y="12"
          width="3.2"
          height="5"
          rx="1.2"
          fill="currentColor"
          opacity={lit >= 1 ? 1 : 0.3}
        />
        <rect
          x="8.4"
          y="8"
          width="3.2"
          height="9"
          rx="1.2"
          fill="currentColor"
          opacity={lit >= 2 ? 1 : 0.3}
        />
        <rect
          x="13.8"
          y="3"
          width="3.2"
          height="14"
          rx="1.2"
          fill="currentColor"
          opacity={lit >= 3 ? 1 : 0.3}
        />
      </svg>
      {latency !== undefined && (
        <span style={{ fontSize: toRem(11), lineHeight: toRem(20), marginLeft: toRem(4) }}>
          {t('call.panel.latencyMs', { latency })}
        </span>
      )}
    </span>
  );
}

type CallEncryptionBadgeProps = {
  callEmbed: Pick<CallEmbed, 'iframe' | 'encrypted'>;
  members: ReadonlyArray<{ sender?: string; deviceId?: string }>;
  ownUserId: string;
  ownDeviceId: string;
};
/** The call's lock: end-to-end encrypted or not, and whether everyone's media key has arrived. */
function CallEncryptionBadge({
  callEmbed,
  members,
  ownUserId,
  ownDeviceId,
}: CallEncryptionBadgeProps) {
  const [keys, setKeys] = useState<E2eeKeys>({ livekit: false, keyed: new Set() });
  useEffect(() => {
    const win = callEmbed.iframe.contentWindow;
    if (!win || !callEmbed.encrypted) return undefined;
    return watchE2eeKeys(win, setKeys);
  }, [callEmbed]);
  const state = callEncryption({
    encrypted: callEmbed.encrypted,
    members,
    ownUserId,
    ownDeviceId,
    livekit: keys.livekit,
    keyed: keys.keyed,
  });
  const label = callEncryptionLabel(state);
  return (
    <span
      className={css.CallPanelEncryption}
      data-state={state.kind}
      role="img"
      aria-label={label}
      title={label}
    >
      <Icon size="100" src={state.kind === 'off' ? Icons.Warning : Icons.Lock} filled />
    </span>
  );
}

type WithTooltipProps = {
  label: string;
  children: (anchorRef: RefCallback<HTMLElement | SVGElement>) => ReactNode;
};
function WithTooltip({ label, children }: WithTooltipProps) {
  return (
    <TooltipProvider
      position="Top"
      delay={500}
      tooltip={
        <Tooltip>
          <Text size="T200">{label}</Text>
        </Tooltip>
      }
    >
      {(anchorRef) => children(anchorRef)}
    </TooltipProvider>
  );
}

/** Closes a pop-out on a click outside of it (or its trigger) and on Escape. */
const useDismiss = (open: boolean, close: () => void, ...refs: React.RefObject<HTMLElement>[]) => {
  const refsRef = useRef(refs);
  refsRef.current = refs;
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (evt: PointerEvent) => {
      const target = evt.target as Node | null;
      if (!target) return;
      if (refsRef.current.some((r) => r.current?.contains(target))) return;
      close();
    };
    const onKeyDown = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, close]);
};

/** Points our own ref and the tooltip anchor at the same button. */
const bindRefs =
  (
    own: MutableRefObject<HTMLButtonElement | null>,
    anchorRef: RefCallback<HTMLElement | SVGElement>
  ) =>
  (el: HTMLButtonElement | null) => {
    // eslint-disable-next-line no-param-reassign
    own.current = el;
    // Typed as a callback, but folds actually hands out a ref object.
    const tooltipRef = anchorRef as unknown as
      | RefCallback<HTMLElement>
      | MutableRefObject<HTMLElement | null>;
    if (typeof tooltipRef === 'function') tooltipRef(el);
    // eslint-disable-next-line no-param-reassign
    else tooltipRef.current = el;
  };

type CallPanelEmbedLike = Pick<CallEmbed, 'iframe' | 'encrypted' | 'control' | 'hangup'>;

type CallPanelCardProps = {
  callEmbed: CallPanelEmbedLike;
  roomId: string;
  roomName: string;
  members: ReadonlyArray<{ sender?: string; deviceId?: string; userId?: string }>;
  ownUserId: string;
  ownDeviceId: string;
  onHangup: () => Promise<unknown>;
};
function CallPanelCard({
  callEmbed,
  roomId,
  roomName,
  members,
  ownUserId,
  ownDeviceId,
  onHangup,
}: CallPanelCardProps) {
  const { t } = useTranslation();
  const latency = useCallLatency(callEmbed);
  // One person with two devices is still one participant.
  const participantCount = useMemo(
    () => new Set(members.map((m) => m.userId ?? m.sender).filter(Boolean)).size,
    [members]
  );
  // Mute and deafen live in the user panel right below (issue #94), so this row only carries
  // controls that have no other home: screen share, camera, soundboard, more, leave.
  const { video, screenshare } = useCallControlState(callEmbed.control);
  const streamAudio = useScreenShareAudio();
  const { navigateRoom } = useRoomNavigate();
  const selectedRoom = useSelectedRoom();
  const inCallRoom = selectedRoom === roomId;

  // Tell the desktop call bar that the sidebar now carries the controls.
  const setPanelCount = useSetAtom(callPanelCountAtom);
  useEffect(() => {
    setPanelCount((c) => c + 1);
    return () => setPanelCount((c) => c - 1);
  }, [setPanelCount]);

  const [videoState, toggleVideo] = useAsyncCallback(
    useCallback(() => callEmbed.control.toggleVideo(), [callEmbed])
  );
  const [hangupState, hangup] = useAsyncCallback(onHangup);
  const exiting =
    hangupState.status === AsyncStatus.Loading || hangupState.status === AsyncStatus.Success;

  const openCallRoom = () => navigateRoom(roomId);

  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const soundboardButtonRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const soundboardRef = useRef<HTMLDivElement>(null);
  const [moreCords, setMoreCords] = useState<RectCords>();
  const [soundboardCords, setSoundboardCords] = useState<RectCords>();
  const [importing, setImporting] = useState(false);
  const closeMore = useCallback(() => setMoreCords(undefined), []);
  const closeSoundboard = useCallback(() => setSoundboardCords(undefined), []);
  useDismiss(moreCords !== undefined, closeMore, moreMenuRef, moreButtonRef);
  useDismiss(soundboardCords !== undefined, closeSoundboard, soundboardRef, soundboardButtonRef);

  const showStreamAudio = screenshare && streamAudio.available && streamAudio.active;
  // The menu only holds what has no button of its own; with nothing in it the button goes away.
  const hasMore = showStreamAudio || !inCallRoom;
  useEffect(() => {
    if (!hasMore) setMoreCords(undefined);
  }, [hasMore]);

  const handleMore = () => {
    setSoundboardCords(undefined);
    if (moreCords) {
      setMoreCords(undefined);
      return;
    }
    const rect = moreButtonRef.current?.getBoundingClientRect();
    if (rect) setMoreCords(rect);
  };
  const handleSoundboard = () => {
    setMoreCords(undefined);
    if (soundboardCords) {
      setSoundboardCords(undefined);
      return;
    }
    const rect = soundboardButtonRef.current?.getBoundingClientRect();
    if (rect) setSoundboardCords(rect);
  };

  const handleScreenshare = () => {
    // Synchronous on purpose: the call needs this click as the user gesture for capture.
    callEmbed.control.toggleScreenshare();
  };

  const screenshareLabel = screenshare
    ? t('call.panel.stopScreenShare')
    : t('call.panel.shareScreen');
  const videoLabel = video ? t('call.panel.stopCamera') : t('call.panel.startCamera');
  const peopleLabel = `${participantCount} ${
    participantCount === 1 ? 'participant' : 'participants'
  }`;

  const moreMenu = (
    <div ref={moreMenuRef}>
      <Menu style={{ minWidth: toRem(200) }}>
        <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
          {showStreamAudio && (
            <MenuItem
              size="300"
              radii="300"
              variant={streamAudio.enabled ? 'Success' : 'Critical'}
              fill="Soft"
              aria-pressed={streamAudio.enabled}
              before={
                <Icon
                  size="100"
                  src={streamAudio.enabled ? Icons.VolumeHigh : Icons.VolumeMute}
                  filled
                />
              }
              onClick={() => streamAudio.toggle()}
            >
              <Text size="B300" truncate>
                {streamAudio.enabled
                  ? t('call.panel.muteStreamSound')
                  : t('call.panel.shareStreamSound')}
              </Text>
            </MenuItem>
          )}
          {!inCallRoom && (
            <MenuItem
              size="300"
              radii="300"
              variant="Surface"
              fill="None"
              before={<Icon size="100" src={Icons.ArrowGoRight} />}
              onClick={() => {
                setMoreCords(undefined);
                openCallRoom();
              }}
            >
              <Text size="B300" truncate>
                {t('call.panel.goToCallRoom')}
              </Text>
            </MenuItem>
          )}
        </Box>
      </Menu>
    </div>
  );

  return (
    <section className={css.CallPanel} aria-label={t('call.panel.voiceChat')}>
      {importing && <MyInstantsImport onClose={() => setImporting(false)} />}
      <div className={css.CallPanelHeader}>
        <SignalBars latency={latency} />
        <button
          type="button"
          className={css.CallPanelTitleButton}
          onClick={openCallRoom}
          aria-label={t('call.panel.inVoiceChatOpen', { roomName })}
          title={t('call.panel.openRoom', { roomName })}
        >
          <Text size="T300" priority="500" truncate>
            <b>{t('call.panel.inVoiceChat')}</b>
          </Text>
          <Text size="T200" priority="300" truncate>
            {t('call.panel.connectedTo', { roomName })}
          </Text>
        </button>
        <CallEncryptionBadge
          callEmbed={callEmbed}
          members={members}
          ownUserId={ownUserId}
          ownDeviceId={ownDeviceId}
        />
        <span
          className={css.CallPanelCount}
          role="img"
          aria-label={peopleLabel}
          title={peopleLabel}
        >
          <Icon size="100" src={Icons.User} filled />
          <Text as="span" size="T300" priority="500">
            {participantCount}
          </Text>
        </span>
      </div>
      <div className={css.CallPanelButtons} role="group" aria-label={t('call.panel.callControls')}>
        <WithTooltip label={screenshareLabel}>
          {(anchorRef) => (
            <IconButton
              ref={anchorRef}
              className={css.CallPanelButton}
              variant={screenshare ? 'Success' : 'SurfaceVariant'}
              data-quiet={!screenshare}
              fill="Soft"
              size="300"
              radii="400"
              aria-label={screenshareLabel}
              aria-pressed={screenshare}
              onClick={handleScreenshare}
            >
              <Icon size="100" src={Icons.ScreenShare} filled={screenshare} />
            </IconButton>
          )}
        </WithTooltip>
        <WithTooltip label={videoLabel}>
          {(anchorRef) => (
            <IconButton
              ref={anchorRef}
              className={css.CallPanelButton}
              variant={video ? 'Success' : 'SurfaceVariant'}
              data-quiet={!video}
              fill="Soft"
              size="300"
              radii="400"
              aria-label={videoLabel}
              aria-pressed={video}
              disabled={videoState.status === AsyncStatus.Loading}
              onClick={ignoreRejection(toggleVideo)}
            >
              <Icon
                size="100"
                src={video ? Icons.VideoCamera : Icons.VideoCameraMute}
                filled={video}
              />
            </IconButton>
          )}
        </WithTooltip>
        <PopOut
          anchor={soundboardCords}
          position="Top"
          align="Center"
          content={
            <div ref={soundboardRef}>
              <SoundboardMenu
                onClose={closeSoundboard}
                onImport={() => {
                  setSoundboardCords(undefined);
                  setImporting(true);
                }}
              />
            </div>
          }
        >
          <WithTooltip label={t('call.panel.soundboard')}>
            {(anchorRef) => (
              <IconButton
                ref={bindRefs(soundboardButtonRef, anchorRef)}
                className={css.CallPanelButton}
                variant="SurfaceVariant"
                data-quiet
                fill="Soft"
                size="300"
                radii="400"
                aria-label={t('call.panel.soundboard')}
                aria-haspopup="menu"
                aria-expanded={soundboardCords !== undefined}
                onClick={handleSoundboard}
              >
                <Icon size="100" src={Icons.Play} />
              </IconButton>
            )}
          </WithTooltip>
        </PopOut>
        {hasMore && (
          <PopOut anchor={moreCords} position="Top" align="Center" content={moreMenu}>
            <WithTooltip label={t('call.panel.moreCallOptions')}>
              {(anchorRef) => (
                <IconButton
                  ref={bindRefs(moreButtonRef, anchorRef)}
                  className={css.CallPanelButton}
                  variant="SurfaceVariant"
                  data-quiet
                  fill="Soft"
                  size="300"
                  radii="400"
                  aria-label={t('call.panel.moreCallOptions')}
                  aria-haspopup="menu"
                  aria-expanded={moreCords !== undefined}
                  onClick={handleMore}
                >
                  <Icon size="100" src={Icons.HorizontalDots} />
                </IconButton>
              )}
            </WithTooltip>
          </PopOut>
        )}
        <WithTooltip label={t('call.panel.leaveCall')}>
          {(anchorRef) => (
            <IconButton
              ref={anchorRef}
              className={`${css.CallPanelButton} ${css.CallPanelHangup}`}
              variant="Critical"
              fill="Soft"
              size="300"
              radii="400"
              aria-label={t('call.panel.leaveCall')}
              disabled={exiting}
              onClick={ignoreRejection(hangup)}
            >
              {exiting ? (
                <Spinner variant="Critical" fill="Solid" size="100" />
              ) : (
                <Icon size="100" src={Icons.PhoneDown} filled />
              )}
            </IconButton>
          )}
        </WithTooltip>
      </div>
    </section>
  );
}

type ActiveCallPanelProps = {
  callEmbed: CallEmbed;
};
function ActiveCallPanel({ callEmbed }: ActiveCallPanelProps) {
  const mx = useMatrixClient();
  const { room } = callEmbed;
  const roomName = useRoomName(room);
  const callSession = useCallSession(room);
  const callMembers = useCallMembers(callSession);
  const handleHangup = useCallback(() => callEmbed.hangup(), [callEmbed]);

  return (
    <CallPanelCard
      callEmbed={callEmbed}
      roomId={room.roomId}
      roomName={roomName}
      members={callMembers}
      ownUserId={mx.getSafeUserId()}
      ownDeviceId={mx.getDeviceId() ?? ''}
      onHangup={handleHangup}
    />
  );
}

function JoinedCallPanel({ callEmbed }: ActiveCallPanelProps) {
  const joined = useCallJoined(callEmbed);
  if (!joined) return null;
  return <ActiveCallPanel callEmbed={callEmbed} />;
}

type NativeActiveCallPanelProps = {
  callEmbed: NativeCallEmbed;
  session: NativeSession;
  onLeave: () => void;
};
function NativeActiveCallPanel({ callEmbed, session, onLeave }: NativeActiveCallPanelProps) {
  const rooms = useNativeRoomListState();
  const room = rooms?.roomsById[callEmbed.roomId];
  const roomName = room ? roomDisplayName(room) : callEmbed.roomId;
  const nativeMembers = useNativeCallMembers(session, callEmbed.roomId);
  const members = useMemo(
    () =>
      nativeMembers.map((m) => ({
        userId: m.userId,
        sender: m.userId,
        deviceId: m.deviceId,
      })),
    [nativeMembers]
  );
  const identity = session.identity();
  const handleHangup = useCallback(async () => {
    callEmbed.hangup().catch(() => undefined);
    onLeave();
  }, [callEmbed, onLeave]);

  return (
    <CallPanelCard
      callEmbed={callEmbed}
      roomId={callEmbed.roomId}
      roomName={roomName}
      members={members}
      ownUserId={identity?.userId ?? ''}
      ownDeviceId={identity?.deviceId ?? ''}
      onHangup={handleHangup}
    />
  );
}

function JoinedNativeCallPanel({ callEmbed, session, onLeave }: NativeActiveCallPanelProps) {
  const joined = useCallJoined(callEmbed);
  if (!joined) return null;
  return <NativeActiveCallPanel callEmbed={callEmbed} session={session} onLeave={onLeave} />;
}

// A fresh key per call, so the joined state of an earlier call never carries over.
const embedKeys = new WeakMap<object, number>();
let nextEmbedKey = 0;
const getEmbedKey = (embed: object): number => {
  let key = embedKeys.get(embed);
  if (key === undefined) {
    nextEmbedKey += 1;
    key = nextEmbedKey;
    embedKeys.set(embed, key);
  }
  return key;
};

/**
 * Sidebar card above the user panel while you are in a call (issue #31). Desktop only: there it
 * replaces the wide call bar at the bottom; smaller screens keep that bar.
 */
export function CallPanel() {
  const callEmbed = useAtomValue(callEmbedAtom);
  const nativeCall = useNativeCall();
  const screenSize = useScreenSizeContext();

  if (screenSize !== ScreenSize.Desktop) return null;
  if (nativeCall?.embed) {
    return (
      <JoinedNativeCallPanel
        key={getEmbedKey(nativeCall.embed)}
        callEmbed={nativeCall.embed}
        session={nativeCall.session}
        onLeave={nativeCall.leave}
      />
    );
  }
  if (!callEmbed) return null;
  return <JoinedCallPanel key={getEmbedKey(callEmbed)} callEmbed={callEmbed} />;
}
