/**
 * What Diddy's call UI needs on the native session (issue #299) without any matrix-js-sdk object:
 * who is in a call (from the MatrixRTC membership state events), the Element Call intent and
 * widget URL, and which widget capabilities the native path may grant. Imports only `./types`,
 * so the unit tests load it directly (cinny/tests/nativeCall.test.cjs).
 */
import type { RtcWarning } from '../../../client/nativeRtcTransport';
import { ElementCallIntent } from './types';

/** The MatrixRTC membership state event the bundled Element Call reads and writes. */
export const CALL_MEMBER_EVENT = 'org.matrix.msc3401.call.member';

/** Without an `expires`, a membership counts for as long as the legacy default (4 hours). */
export const DEFAULT_MEMBERSHIP_LIFETIME_MS = 4 * 60 * 60 * 1000;

/**
 * Widget capabilities the native path never grants. Delayed events (MSC4140) and file transfer
 * have no sidecar command yet; a capability that is not granted makes Element Call take its
 * fallback (a membership that ends with the page's own leave event, no upload/download), where a
 * granted one would fail at the first use.
 */
export const NATIVE_UNSUPPORTED_CAPABILITIES: readonly string[] = Object.freeze([
  'org.matrix.msc4157.send.delayed_event',
  'org.matrix.msc4157.update_delayed_event',
  'org.matrix.msc4039.upload_file',
  'org.matrix.msc4039.download_file',
]);

export const nativeCallCapabilities = (requestable: ReadonlySet<string>): Set<string> =>
  new Set([...requestable].filter((cap) => !NATIVE_UNSUPPORTED_CAPABILITIES.includes(cap)));

/** One device in a call. */
export type NativeCallMember = {
  /** State key of the membership event: unique per device and call. */
  stateKey: string;
  userId: string;
  deviceId: string;
  /** `member.id` of the membership, or `user:device` for senders without one. */
  memberId: string;
  /** When the membership started (ms). */
  startedAt: number;
  /** When it stops counting (ms). */
  expiresAt: number;
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** The application of a membership: `m.call` as a string (legacy) or `{ type: 'm.call' }`. */
const applicationOf = (content: Record<string, unknown>): string | undefined =>
  str(content.application) ?? str(record(content.application)?.type);

/**
 * The call membership a state event stands for, or undefined when it is none (an empty content is
 * the membership that ended, another application is not a call, a missing device cannot be
 * addressed) or has run out. Reads both shapes: the session membership with `device_id`/`expires`
 * and the one with `member.claimed_device_id`.
 */
export const parseCallMember = (
  event: Record<string, unknown>,
  now: number
): NativeCallMember | undefined => {
  const stateKey = typeof event.state_key === 'string' ? event.state_key : undefined;
  const content = record(event.content);
  if (stateKey === undefined || !content || Object.keys(content).length === 0) return undefined;
  if (applicationOf(content) !== 'm.call') return undefined;
  const member = record(content.member);
  const userId = str(member?.claimed_user_id) ?? str(event.sender);
  const deviceId = str(content.device_id) ?? str(member?.claimed_device_id);
  if (!userId || !deviceId) return undefined;
  const startedAt = finiteNumber(content.created_ts) ?? finiteNumber(event.origin_server_ts) ?? now;
  const lifetime = finiteNumber(content.expires) ?? DEFAULT_MEMBERSHIP_LIFETIME_MS;
  const expiresAt = startedAt + lifetime;
  if (expiresAt <= now) return undefined;
  return {
    stateKey,
    userId,
    deviceId,
    memberId: str(member?.id) ?? `${userId}:${deviceId}`,
    startedAt,
    expiresAt,
  };
};

/** The memberships of a list of state events (a room's `call.member` events), oldest first. */
export const parseCallMembers = (
  events: ReadonlyArray<Record<string, unknown>>,
  now: number
): NativeCallMember[] =>
  events
    .map((event) => parseCallMember(event, now))
    .filter((member): member is NativeCallMember => member !== undefined)
    .sort((a, b) => a.startedAt - b.startedAt || a.stateKey.localeCompare(b.stateKey));

/** The people in a call: each person once, however many devices they joined with. */
export const callParticipants = (members: readonly NativeCallMember[]): string[] => [
  ...new Set(members.map((member) => member.userId)),
];

/** Same choice as `CallEmbed.getIntent`: what Element Call does on load. */
export const nativeCallIntent = (
  dm: boolean,
  ongoing: boolean,
  video: boolean
): ElementCallIntent => {
  if (dm && ongoing) {
    return video ? ElementCallIntent.JoinExistingDM : ElementCallIntent.JoinExistingDMVoice;
  }
  if (dm) return video ? ElementCallIntent.StartCallDM : ElementCallIntent.StartCallDMVoice;
  if (ongoing) return video ? ElementCallIntent.JoinExisting : ElementCallIntent.JoinExistingVoice;
  return video ? ElementCallIntent.StartCall : ElementCallIntent.StartCallVoice;
};

export const isStartingIntent = (intent: ElementCallIntent): boolean =>
  intent === ElementCallIntent.StartCall ||
  intent === ElementCallIntent.StartCallVoice ||
  intent === ElementCallIntent.StartCallDM ||
  intent === ElementCallIntent.StartCallDMVoice;

export const isDmIntent = (intent: ElementCallIntent): boolean =>
  intent === ElementCallIntent.StartCallDM ||
  intent === ElementCallIntent.StartCallDMVoice ||
  intent === ElementCallIntent.JoinExistingDM ||
  intent === ElementCallIntent.JoinExistingDMVoice;

export type NativeCallWidgetOptions = {
  /** The page that hosts the widget (`window.location.origin`). */
  parentOrigin: string;
  /** Where the bundled Element Call page is served from (`.../public/element-call/index.html`). */
  pageUrl: string;
  /** The homeserver base URL of the session. */
  baseUrl: string;
  roomId: string;
  userId: string;
  deviceId: string;
  intent: ElementCallIntent;
  /** The room has an encryption state event: media is end-to-end encrypted per participant. */
  encrypted: boolean;
  theme: 'light' | 'dark';
  widgetId?: string;
};

/** The URL Element Call loads with: the same parameters as the JS path (`CallEmbed.getWidget`). */
export const nativeCallWidgetUrl = (options: NativeCallWidgetOptions): string => {
  const params = new URLSearchParams({
    widgetId: options.widgetId ?? 'call-embed',
    parentUrl: options.parentOrigin,
    baseUrl: options.baseUrl,
    roomId: options.roomId,
    userId: options.userId,
    deviceId: options.deviceId,
    intent: options.intent,
    skipLobby: 'true',
    confineToRoom: 'true',
    appPrompt: 'false',
    perParticipantE2EE: options.encrypted ? 'true' : 'false',
    lang: 'en-EN',
    theme: options.theme,
    header: 'none',
  });
  if (isStartingIntent(options.intent)) {
    params.append('sendNotificationType', isDmIntent(options.intent) ? 'ring' : 'notification');
  }
  const url = new URL(options.pageUrl);
  url.search = params.toString();
  return url.href;
};

/**
 * What the native call view says about Diddy's call extras that still need the matrix-js-sdk
 * client (ringing the other side, incoming-call alerts, companion devices, watch together, the
 * Diddy call panel with its soundboard hotkeys and push to talk).
 */
export const NATIVE_CALL_LIMITS_TEXT =
  'Ringing, incoming-call alerts, companion devices, watch together and push to talk are not yet available with the Rust backend.';

/** The text of a dropped message for the log and the call bar. */
export const describeWarning = (warning: RtcWarning): string => {
  switch (warning.kind) {
    case 'unencrypted_key':
      return `refused a media key from ${warning.sender}: it was not encrypted`;
    case 'key_device_mismatch':
      return `refused a media key from ${warning.sender}: it claims another device than it came from`;
    case 'key_wrong_room':
      return `refused a media key from ${warning.sender}: it is for another room`;
    case 'buffer_overflow':
      return `dropped ${warning.dropped} media key message(s) that arrived before the call page was ready`;
    default:
      return 'a media key was refused';
  }
};
