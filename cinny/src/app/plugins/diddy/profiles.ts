/**
 * Reading and writing Diddy profiles and badges (see types.ts). All hooks re-render when the
 * underlying state events change.
 *
 * Trust model
 * -----------
 * Every member of the options room (Diddy user or not) may send the Diddy event types, so all
 * data read from it is hostile until proven otherwise. Protections, all applied in the READ path:
 *  1. Sender must currently be a JOINED member of that room. Banning/kicking a spammer makes all
 *     of their data disappear from every client at once.
 *  2. Content larger than 4096 characters (JSON) is ignored; message-mode events are dropped at
 *     ingest so the cache stays small.
 *  3. Per sender: at most 25 badge definitions and 200 badge awards given (newest win); at most
 *     300 custom definitions overall (newest first, but awarded ones are never dropped).
 *  4. Events dated more than 24h in the future are ignored.
 *  5. Message-mode cache: max 2000 entries per room (300 per sender, oldest evicted), only events
 *     of options rooms are cached, backfill runs once per room and session (max 3 tries on error).
 *  6. Content is sanitized by whitelist (sanitize.ts): unknown keys are dropped, values validated.
 *  7. Identity comes from the event sender, never from content: profiles are only valid from the
 *     user they belong to, award givers and badge creators are the real senders, and global badge
 *     ids cannot be redefined.
 * Encrypted options rooms: events arrive as m.room.encrypted and are ingested only after they were
 * decrypted (client Decrypted event / explicit decryptEventIfNeeded); the same event may be seen
 * several times, ingest is idempotent (newest timestamp per key wins).
 * Moderators: see canModerateOptionsRoom() (optionsRoom.ts) and getOptionsRoomSenderStats().
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import {
  ClientEvent,
  Direction,
  Filter,
  MatrixClient,
  MatrixEvent,
  MatrixEventEvent,
  EventType,
  Room,
  RoomEvent,
  RoomStateEvent,
} from 'matrix-js-sdk';
import {
  awardStateKey,
  BadgeAward,
  BadgeDef,
  BADGE_AWARD_EVENT,
  BADGE_DEF_EVENT,
  DiddyProfile,
  GLOBAL_BADGES,
  MAX_SHOWN_BADGES,
  OPTIONS_MARKER_EVENT,
  parseAwardStateKey,
  PROFILE_EVENT,
} from './types';
import {
  attachRoomListSync,
  getOptionsRooms,
  getPrimaryOptionsRoom,
  isLightOptionsRoom,
  isOptionsRoom,
  LIGHT_ROOMS_EVENT,
} from './optionsRoom';
import { sanitizeBadgeDef, sanitizeProfile } from './sanitize';
import { pickNewestProfile, StoredProfile, staleProfileRooms } from './profilePick';
import { backupContent, OWN_PROFILE_EVENT, parseBackup } from './ownProfileBackup';
import { stampClientVersion } from './clientVersion';
import { usePreviewOverride } from './previewOverride';
import { APP_VERSION } from '../../appInfo';
import { getShareVersion } from '../../state/versionShare';
import { keepSame } from '../../utils/sameJson';
import { ReAnnouncer } from './reannounce';
import { RecentOwnData, RECENT_WINDOW_EVENTS } from './recentOwn';
import { makeBadgeId, pickDefinition, resolveAwards } from './trust';
import { diag } from '../diagnostics';
import { badgeStateOpenToMembers, hardenBadgePowerLevels } from './badgePower';
import { StoredEvent, takeUntil } from './backfillDelta';
import { loadRoomHistory, RoomHistory, saveRoomHistory } from './backfillCache';

// --- change tracking ---------------------------------------------------------------------------

const DIDDY_EVENTS = new Set([PROFILE_EVENT, BADGE_DEF_EVENT, BADGE_AWARD_EVENT]);
let version = 0;
const listeners = new Set<() => void>();
let attachedTo: MatrixClient | undefined;
let scheduled = false;

const notify = () => {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    version += 1;
    listeners.forEach((l) => l());
  });
};

// --- message mode cache --------------------------------------------------------------------------
// In rooms where the user may not write state events, Diddy data is sent as normal events carrying
// the would-be state key in content['app.diddy.key']. They are collected here.

const KEY_FIELD = 'app.diddy.key';

// --- abuse limits --------------------------------------------------------------------------------
const MAX_CONTENT_CHARS = 4096;
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;
const MAX_KEY_LENGTH = 300;
const MAX_DEFS_PER_SENDER = 25;
const MAX_AWARDS_PER_SENDER = 200;
const MAX_CUSTOM_DEFS = 300;
const MAX_CACHE_PER_ROOM = 2000;
const CACHE_TRIM_TARGET = 1800;
const MAX_CACHE_PER_SENDER = 300;
const MAX_BACKFILL_TRIES = 3;

const sizeVerdicts = new WeakMap<object, boolean>();
/** True when the JSON of the content is not larger than MAX_CONTENT_CHARS (cached per object). */
const isSmallContent = (content: object): boolean => {
  const known = sizeVerdicts.get(content);
  if (known !== undefined) return known;
  let ok = false;
  try {
    ok = JSON.stringify(content).length <= MAX_CONTENT_CHARS;
  } catch {
    ok = false;
  }
  sizeVerdicts.set(content, ok);
  return ok;
};

const isPlausibleTs = (ts: number): boolean =>
  Number.isFinite(ts) && ts <= Date.now() + MAX_FUTURE_MS;
/** `sender` is the authenticated event sender (never trust names written inside the content). */
type Candidate = { content: Record<string, unknown>; ts: number; sender?: string };
/**
 * roomId -> event type -> key -> sender -> newest content of that sender. Every sender keeps their
 * own slot, so a member can never overwrite or hide what somebody else sent for the same key.
 */
const messageData = new Map<string, Map<string, Map<string, Map<string, Candidate>>>>();
const forEachMessage = (
  roomId: string,
  type: string,
  fn: (key: string, c: Candidate) => void
): void => {
  messageData
    .get(roomId)
    ?.get(type)
    ?.forEach((bySender, key) => bySender.forEach((c) => fn(key, c)));
};
const backfilled = new Set<string>();
const backfillTries = new Map<string, number>();
const membersRequested = new Set<string>();
/** Rooms whose message-mode history was read (or could not be read after every retry). */
const scannedRooms = new Set<string>();

/** Keeps the cache of one room small: per-sender quota first, then the oldest entries go. */
const trimRoomCache = (roomId: string) => {
  const byType = messageData.get(roomId);
  if (!byType) return;
  type Entry = { type: string; key: string; c: Candidate };
  const entries: Entry[] = [];
  byType.forEach((byKey, type) =>
    byKey.forEach((bySender, key) => bySender.forEach((c) => entries.push({ type, key, c })))
  );
  if (entries.length <= MAX_CACHE_PER_ROOM) return;
  const drop = (e: Entry) => {
    const bySender = byType.get(e.type)?.get(e.key);
    bySender?.delete(e.c.sender ?? '');
    if (bySender?.size === 0) byType.get(e.type)?.delete(e.key);
  };
  entries.sort((a, b) => b.c.ts - a.c.ts);
  const perSender = new Map<string, number>();
  const kept: Entry[] = [];
  entries.forEach((e) => {
    const sender = e.c.sender ?? '';
    const n = (perSender.get(sender) ?? 0) + 1;
    perSender.set(sender, n);
    if (n > MAX_CACHE_PER_SENDER) drop(e);
    else kept.push(e);
  });
  if (kept.length > MAX_CACHE_PER_ROOM) kept.slice(CACHE_TRIM_TARGET).forEach(drop);
};

const ENCRYPTED_TYPE = 'm.room.encrypted';

// --- diagnostics counters ------------------------------------------------------------------------
type DropReason = 'tooLarge' | 'future' | 'noKey' | 'badSender' | 'undecrypted';
const MAX_DROP_IDS = 5000;
/** roomId -> reason -> ids of dropped events (a set, so seeing an event twice counts once) */
const droppedIds = new Map<string, Map<DropReason, Set<string>>>();
/** roomId -> ids of our own events that could not be decrypted yet (they may hold a newer profile). */
const undecryptedOwn = new Map<string, Set<string>>();
const noteDrop = (roomId: string, reason: DropReason, event: MatrixEvent) => {
  const id = event.getId();
  if (!id) return;
  if (reason === 'undecrypted' && event.getSender() === attachedTo?.getUserId()) {
    let own = undecryptedOwn.get(roomId);
    if (!own) {
      own = new Set();
      undecryptedOwn.set(roomId, own);
    }
    if (own.size < MAX_DROP_IDS) own.add(id);
  }
  let byReason = droppedIds.get(roomId);
  if (!byReason) {
    byReason = new Map();
    droppedIds.set(roomId, byReason);
  }
  let ids = byReason.get(reason);
  if (!ids) {
    ids = new Set();
    byReason.set(reason, ids);
  }
  if (ids.size < MAX_DROP_IDS) ids.add(id);
};
const clearDrop = (roomId: string, reason: DropReason, event: MatrixEvent) => {
  const id = event.getId();
  if (id) droppedIds.get(roomId)?.get(reason)?.delete(id);
  if (id && reason === 'undecrypted') undecryptedOwn.get(roomId)?.delete(id);
};

/** Own entries among the newest events of each room (no re-send on every app start). */
const recentOwn = new RecentOwnData();
/** Options rooms checked for an older copy of your profile this session (see healOwnProfile). */
const healedRooms = new Set<string>();
/** The account data copy of your profile was checked this session (see healOwnProfile). */
let backupHealed = false;
let healTimer: number | undefined;

/** `recent`: the event is among the newest RECENT_WINDOW_EVENTS of the room (live or first page). */
const ingestEvent = (event: MatrixEvent, roomId: string | undefined, recent = true): boolean => {
  const type = event.getType();
  if (!roomId || event.isState()) return false;
  if (type === ENCRYPTED_TYPE) {
    // not decrypted (yet): handled again once the Decrypted event fires
    noteDrop(roomId, 'undecrypted', event);
    return false;
  }
  clearDrop(roomId, 'undecrypted', event);
  if (!DIDDY_EVENTS.has(type)) return false;
  const raw = event.getContent() as Record<string, unknown> | undefined;
  const key = raw?.[KEY_FIELD];
  if (typeof key !== 'string' || !key || key.length > MAX_KEY_LENGTH) {
    noteDrop(roomId, 'noKey', event);
    return false;
  }
  // oversized / far-future events are dropped immediately so they never enter the cache
  if (!raw || !isSmallContent(raw)) {
    noteDrop(roomId, 'tooLarge', event);
    return false;
  }
  if (!isPlausibleTs(event.getTs())) {
    noteDrop(roomId, 'future', event);
    return false;
  }
  const sender = event.getSender();
  if (!sender) {
    noteDrop(roomId, 'badSender', event);
    return false;
  }
  if (
    (type === PROFILE_EVENT && key !== sender) ||
    (type === BADGE_AWARD_EVENT && !parseAwardStateKey(key))
  ) {
    noteDrop(roomId, 'badSender', event);
    return false;
  }
  if (recent && sender === attachedTo?.getUserId())
    recentOwn.noteRecent(roomId, type, key, event.getTs());
  const content = { ...raw };
  delete content[KEY_FIELD];
  const ts = event.getTs();
  let byType = messageData.get(roomId);
  if (!byType) {
    byType = new Map();
    messageData.set(roomId, byType);
  }
  let byKey = byType.get(type);
  if (!byKey) {
    byKey = new Map();
    byType.set(type, byKey);
  }
  let bySender = byKey.get(key);
  if (!bySender) {
    bySender = new Map();
    byKey.set(key, bySender);
  }
  const existing = bySender.get(sender);
  if (existing && existing.ts >= ts) return false;
  bySender.set(sender, { content, ts, sender });
  trimRoomCache(roomId);
  if (type === PROFILE_EVENT)
    diag(`diddy: profile ingested user=${key} source=message room=${roomId}`);
  return true;
};

const loggedDecryptFailures = new Set<string>();
const pendingDecrypt = new WeakSet<MatrixEvent>();

const logDecryptFailure = (event: MatrixEvent, roomId: string) => {
  const id = event.getId();
  if (!id || loggedDecryptFailures.has(id) || loggedDecryptFailures.size > MAX_DROP_IDS) return;
  loggedDecryptFailures.add(id);
  diag(`diddy: decrypt failure room=${roomId} event=${id} sender=${event.getSender() ?? '?'}`);
};

/** Decrypts an encrypted event of an options room and ingests it afterwards (once per event object). */
const decryptAndIngest = (mx: MatrixClient, event: MatrixEvent, roomId: string) => {
  noteDrop(roomId, 'undecrypted', event);
  if (pendingDecrypt.has(event)) return;
  pendingDecrypt.add(event);
  mx.decryptEventIfNeeded(event)
    .catch(() => {})
    .then(() => {
      pendingDecrypt.delete(event);
      if (event.getType() === ENCRYPTED_TYPE) {
        // still encrypted (no keys yet): the client emits Decrypted again when keys arrive
        if (!event.isBeingDecrypted()) logDecryptFailure(event, roomId);
        return;
      }
      if (ingestEvent(event, roomId)) notify();
    });
};

const ingestRoomTimeline = (mx: MatrixClient, room: Room): boolean => {
  let changed = false;
  room
    .getLiveTimeline()
    .getEvents()
    .forEach((event) => {
      if (event.getType() === ENCRYPTED_TYPE) decryptAndIngest(mx, event, room.roomId);
      else if (ingestEvent(event, room.roomId)) changed = true;
    });
  return changed;
};

/** Runs `fn` over all items with at most `limit` running at the same time. */
const runLimited = async <T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> => {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      await fn(items[next - 1]).catch(() => {});
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
};

type BackfillResult = {
  fetched: number;
  ingested: number;
  /** newest event of the room seen now (where the next start stops reading) */
  newestId?: string;
  /** the Diddy events read now, clear, for the stored history */
  diddy: StoredEvent[];
};

/** The clear event as stored for the next start, if it is a Diddy event. */
const toStored = (e: MatrixEvent, depth: number): StoredEvent | undefined => {
  const id = e.getId();
  const sender = e.getSender();
  if (!id || !sender || !DIDDY_EVENTS.has(e.getType()) || e.isState()) return undefined;
  return {
    event_id: id,
    type: e.getType(),
    sender,
    origin_server_ts: e.getTs(),
    content: e.getContent() as Record<string, unknown>,
    depth,
  };
};

/** Unencrypted room: the server filters by event type. Stops at the history read last time. */
const backfillFiltered = async (
  mx: MatrixClient,
  room: Room,
  stopId?: string
): Promise<BackfillResult> => {
  const filter = Filter.fromJson(mx.getUserId(), '', {
    room: { timeline: { types: [PROFILE_EVENT, BADGE_DEF_EVENT, BADGE_AWARD_EVENT] } },
  });
  const res = await mx.createMessagesRequest(room.roomId, null, 300, Direction.Backward, filter);
  const mapper = mx.getEventMapper();
  const { events: fresh } = takeUntil(res.chunk, stopId);
  let ingested = 0;
  const diddy: StoredEvent[] = [];
  // the server returns only Diddy events here, so the newest ones are counted among those
  fresh.forEach((raw, i) => {
    const event = mapper(raw);
    if (ingestEvent(event, room.roomId, i < RECENT_WINDOW_EVENTS)) ingested += 1;
    const stored = toStored(event, i);
    if (stored) diddy.push(stored);
  });
  return { fetched: fresh.length, ingested, newestId: res.chunk[0]?.event_id ?? stopId, diddy };
};

/**
 * Encrypted room: type filtering is impossible, fetch the last 300 events (2 pages) and decrypt,
 * or only those newer than the history read last time.
 */
const backfillEncrypted = async (
  mx: MatrixClient,
  room: Room,
  stopId?: string
): Promise<BackfillResult> => {
  const mapper = mx.getEventMapper();
  let from: string | null = null;
  let fetched = 0;
  let ingested = 0;
  let newestId: string | undefined;
  const diddy: StoredEvent[] = [];
  for (let page = 0; page < 2; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = (await mx.createMessagesRequest(
      room.roomId,
      from,
      RECENT_WINDOW_EVENTS,
      Direction.Backward
    )) as unknown as {
      chunk: (Parameters<typeof mapper>[0] & { event_id?: string })[];
      end?: string;
    };
    if (page === 0) newestId = res.chunk[0]?.event_id ?? stopId;
    const { events: fresh, reached } = takeUntil(res.chunk, stopId);
    const pageStart = fetched;
    const events = fresh.map((raw) => mapper(raw)).filter((e) => !e.isState());
    fetched += events.length;
    const recent = page === 0;
    // eslint-disable-next-line no-await-in-loop
    await runLimited(events, 20, async (e) => {
      await mx.decryptEventIfNeeded(e).catch(() => {});
      if (e.getType() === ENCRYPTED_TYPE) logDecryptFailure(e, room.roomId);
      if (ingestEvent(e, room.roomId, recent)) ingested += 1;
      const stored = toStored(e, pageStart + events.indexOf(e));
      if (stored) diddy.push(stored);
    });
    if (reached || !res.end || res.chunk.length === 0) break;
    from = res.end;
  }
  return { fetched, ingested, newestId, diddy };
};

/** Reads back what was stored at the last start (counted as older history until the delta is known). */
const ingestStored = (
  mx: MatrixClient,
  roomId: string,
  history: RoomHistory | undefined
): number => {
  if (!history) return 0;
  const mapper = mx.getEventMapper();
  let ingested = 0;
  history.events.forEach((raw) => {
    if (ingestEvent(mapper({ ...raw, room_id: roomId }), roomId, false)) ingested += 1;
  });
  return ingested;
};

/**
 * Own stored events that are still among the newest RECENT_WINDOW_EVENTS of the room now that
 * `newer` events arrived above them: they count as recent, like after a full read, so coming online
 * does not send them again.
 */
const noteStoredRecent = (roomId: string, history: RoomHistory | undefined, newer: number) => {
  const me = attachedTo?.getUserId();
  if (!history || !me) return;
  history.events.forEach((e) => {
    if (e.sender !== me || e.depth === undefined || e.depth + newer >= RECENT_WINDOW_EVENTS) return;
    const key = e.content[KEY_FIELD];
    if (typeof key === 'string') recentOwn.noteRecent(roomId, e.type, key, e.origin_server_ts);
  });
};

const backfillRoom = (mx: MatrixClient, room: Room) => {
  if (backfilled.has(room.roomId)) return;
  backfilled.add(room.roomId);
  backfillTries.set(room.roomId, (backfillTries.get(room.roomId) ?? 0) + 1);
  const encrypted = mx.isRoomEncrypted(room.roomId);
  const userId = mx.getUserId() ?? '';
  let stored: RoomHistory | undefined;
  loadRoomHistory(userId, room.roomId)
    .catch(() => undefined)
    .then((history) => {
      stored = history;
      if (ingestStored(mx, room.roomId, history) > 0) notify();
      const stopId = history?.newestId;
      return encrypted ? backfillEncrypted(mx, room, stopId) : backfillFiltered(mx, room, stopId);
    })
    .then(({ fetched, ingested, newestId, diddy }) => {
      noteStoredRecent(room.roomId, stored, fetched);
      saveRoomHistory(userId, room.roomId, stored, newestId, diddy, fetched).catch(() => undefined);
      recentOwn.markScanned(room.roomId);
      scannedRooms.add(room.roomId);
      diag(
        `diddy: backfill done room=${
          room.roomId
        } encrypted=${encrypted} fetched=${fetched} ingested=${ingested} stored=${
          stored?.events.length ?? 0
        }`
      );
      // also without new data: waiting profile writes may go ahead now
      notify();
      // eslint-disable-next-line no-use-before-define
      scheduleHeal();
    })
    .catch((e) => {
      diag(
        `diddy: backfill failed room=${room.roomId} encrypted=${encrypted}: ${
          e instanceof Error ? e.message : String(e)
        }`
      );
      // retry on a later sync, but never more than MAX_BACKFILL_TRIES times per session
      if ((backfillTries.get(room.roomId) ?? 0) < MAX_BACKFILL_TRIES)
        backfilled.delete(room.roomId);
      else {
        // nothing more to learn this session; do not block profile writes forever
        scannedRooms.add(room.roomId);
        notify();
        // eslint-disable-next-line no-use-before-define
        scheduleHeal();
      }
    });
};

/**
 * True when Diddy data of this room can be written as state events: the room is marked, NOT
 * encrypted (state events are never encrypted, so they would expose the data to the server), and
 * we really may write them. Everything else uses message mode, which needs no admin rights and is
 * end-to-end encrypted in encrypted rooms.
 */
const stateTransport = (room: Room, eventType: string = PROFILE_EVENT): boolean => {
  const mx = attachedTo;
  if (!mx || !room.currentState.getStateEvents(OPTIONS_MARKER_EVENT, '')) return false;
  if (mx.isRoomEncrypted(room.roomId) || stateWritesRejected.has(room.roomId)) return false;
  return room.currentState.maySendStateEvent(eventType, mx.getSafeUserId());
};
const roomMode = (room: Room): 'state' | 'message' | 'both' => {
  const marker = !!room.currentState.getStateEvents(OPTIONS_MARKER_EVENT, '');
  const light = isLightOptionsRoom(room);
  if (marker && light) return 'both';
  if (light) return 'message';
  return stateTransport(room) ? 'state' : 'message';
};
const announcedRooms = new Set<string>();

/**
 * Whether badge data in this room travels (also) as messages: in message-mode rooms, and in
 * state-mode rooms where members may not write badge state (#168). Then the timeline has to be
 * read and our own badges re-sent to members who join later.
 */
const badgesAsMessages = (room: Room): boolean => {
  if (roomMode(room) !== 'state') return true;
  const pl = room.currentState.getStateEvents(EventType.RoomPowerLevels, '')?.getContent() ?? {};
  return !badgeStateOpenToMembers(pl);
};

/** Rooms whose badge power levels were checked this session. */
const badgePowerChecked = new Set<string>();

/**
 * Older options rooms let every member write badge state, so anyone could replace or empty other
 * people's badges (#168). A client that may change the room's power levels limits it to admins once.
 */
const hardenBadgePower = (mx: MatrixClient, room: Room) => {
  if (badgePowerChecked.has(room.roomId)) return;
  if (!room.currentState.getStateEvents(OPTIONS_MARKER_EVENT, '')) return;
  const event = room.currentState.getStateEvents(EventType.RoomPowerLevels, '');
  if (!event) return;
  badgePowerChecked.add(room.roomId);
  const next = hardenBadgePowerLevels(event.getContent() ?? {});
  if (!next || !room.currentState.maySendStateEvent(EventType.RoomPowerLevels, mx.getSafeUserId()))
    return;
  mx.sendStateEvent(room.roomId, EventType.RoomPowerLevels as never, next as never, '')
    .then(() => diag(`diddy: badge state limited to admins room=${room.roomId}`))
    .catch((e) =>
      diag(
        `diddy: could not limit badge state room=${room.roomId}: ${
          e instanceof Error ? e.message : String(e)
        }`
      )
    );
};

// --- profiles for members who join later -------------------------------------------------------
// Timeline events of a message-mode options room are invisible to anyone who joins afterwards, so
// the profile is sent again when we join and whenever other members join. State-mode rooms need
// none of this: Matrix delivers their state to every new member automatically.
const announceableRoom = (
  roomId: string,
  kind: 'profile' | 'badges'
): { mx: MatrixClient; room: Room } | undefined => {
  const mx = attachedTo;
  const room = mx?.getRoom(roomId);
  if (!mx || !room || !isOptionsRoom(room) || room.getMyMembership() !== 'join') return undefined;
  // data we write as state reaches every member by itself
  if (kind === 'profile' && roomMode(room) === 'state') return undefined;
  if (kind === 'badges' && stateTransport(room, BADGE_DEF_EVENT)) return undefined;
  return { mx, room };
};

/** Timestamp of the newest join of another member (Infinity when unknown: then nothing is skipped). */
const lastOtherJoinTs = (room: Room, me: string): number => {
  let newest = 0;
  room.getJoinedMembers().forEach((m) => {
    if (m.userId === me) return;
    const ts = m.events.member?.getTs();
    newest = Math.max(newest, ts ?? Infinity);
  });
  return newest;
};

const announceProfile = async (roomId: string): Promise<void> => {
  const onlineOnly = recentOwn.takeOnlineOnly(roomId, 'profile');
  const target = announceableRoom(roomId, 'profile');
  if (!target) return;
  const { mx, room } = target;
  const me = mx.getSafeUserId();
  const profile = readProfile(mx, me);
  if (!profile) return;
  if (onlineOnly && recentOwn.isRecent(roomId, PROFILE_EVENT, me, lastOtherJoinTs(room, me))) {
    diag(`diddy: profile re-announce skipped room=${roomId} reason=recent`);
    return;
  }
  try {
    await writeDiddyData(mx, room, PROFILE_EVENT, profile, me);
    diag(`diddy: profile re-announced room=${roomId}`);
  } catch (e) {
    diag(
      `diddy: profile re-announce failed room=${roomId}: ${
        e instanceof Error ? e.message : String(e)
      }`
    );
  }
};

const announcer = new ReAnnouncer(
  {
    now: () => Date.now(),
    start: (run, ms) => window.setTimeout(run, ms) as unknown as number,
    stop: (timer) => window.clearTimeout(timer),
  },
  (roomId) => {
    void announceProfile(roomId);
  }
);

// Badge definitions and awards are bound to their real sender (see collectCustomBadges /
// collectAwards), so a client can only send again what it created or gave itself. At most
// MAX_DEFS_PER_SENDER + MAX_AWARDS_PER_SENDER events, one after the other, and at most every
// BADGE_ANNOUNCE_MIN_INTERVAL_MS per room.
const BADGE_ANNOUNCE_DEBOUNCE_MS = 60 * 1000;
const BADGE_ANNOUNCE_MIN_INTERVAL_MS = 15 * 60 * 1000;
const BADGE_SEND_GAP_MS = 300;
const badgeAnnouncing = new Set<string>();

type OwnEntry = { type: string; key: string; content: Record<string, unknown>; ts: number };

/** Our own definitions and awards in a room that new members would not receive as state. */
const ownBadgeEntries = (room: Room, me: string): OwnEntry[] => {
  // only our own state version counts: someone else's newer state in that slot does not carry
  // our data to new members
  const notInState = (type: string, key: string, ts: number): boolean => {
    const st = room.currentState.getStateEvents(type, key);
    return !st || st.getSender() !== me || st.getTs() < ts;
  };
  // A deletion (empty content) sent as a message must be repeated while an older state version
  // of that slot exists, otherwise the old version comes back once the deletion leaves the history
  // that clients read (members can no longer overwrite badge state, #168).
  const olderStateExists = (type: string, key: string, ts: number): boolean => {
    const st = room.currentState.getStateEvents(type, key);
    return !!st && st.getTs() < ts && Object.keys(st.getContent() ?? {}).length > 0;
  };
  const isDeletion = (c: Candidate) => Object.keys(c.content).length === 0;
  const defs: OwnEntry[] = [];
  dataKeys(room, BADGE_DEF_EVENT).forEach((key) => {
    if (key.length > 64 || GLOBAL_BADGES.some((g) => g.id === key)) return;
    const data = readData(room, BADGE_DEF_EVENT, key, me);
    if (!data) return;
    if (isDeletion(data)) {
      if (olderStateExists(BADGE_DEF_EVENT, key, data.ts))
        defs.push({ type: BADGE_DEF_EVENT, key, content: {}, ts: data.ts });
      return;
    }
    if (!sanitizeBadgeDef(data.content, key)) return;
    if (notInState(BADGE_DEF_EVENT, key, data.ts))
      defs.push({ type: BADGE_DEF_EVENT, key, content: data.content, ts: data.ts });
  });
  const awards: OwnEntry[] = [];
  dataKeys(room, BADGE_AWARD_EVENT).forEach((key) => {
    const parsed = parseAwardStateKey(key);
    if (!parsed) return;
    const newestOwn = readData(room, BADGE_AWARD_EVENT, key, me);
    if (newestOwn && isDeletion(newestOwn)) {
      // our revocation (as giver) or removal (as recipient)
      if (olderStateExists(BADGE_AWARD_EVENT, key, newestOwn.ts))
        awards.push({ type: BADGE_AWARD_EVENT, key, content: {}, ts: newestOwn.ts });
      return;
    }
    // only an award that is still in force (not removed by the recipient) is handed on
    const mine = resolveAwards(parsed.userId, readCandidates(room, BADGE_AWARD_EVENT, key)).some(
      (r) => r.by === me
    );
    const data = mine ? newestOwn : undefined;
    if (data && notInState(BADGE_AWARD_EVENT, key, data.ts))
      awards.push({ type: BADGE_AWARD_EVENT, key, content: data.content, ts: data.ts });
  });
  const newest = (list: OwnEntry[], max: number) => list.sort((a, b) => b.ts - a.ts).slice(0, max);
  return [...newest(defs, MAX_DEFS_PER_SENDER), ...newest(awards, MAX_AWARDS_PER_SENDER)];
};

const announceBadges = async (roomId: string): Promise<void> => {
  const onlineOnly = recentOwn.takeOnlineOnly(roomId, 'badges');
  const target = announceableRoom(roomId, 'badges');
  if (!target || badgeAnnouncing.has(roomId)) return;
  const { mx, room } = target;
  const me = mx.getSafeUserId();
  const all = ownBadgeEntries(room, me);
  const lastJoin = onlineOnly ? lastOtherJoinTs(room, me) : 0;
  const entries = onlineOnly
    ? all.filter((e) => !recentOwn.isRecent(roomId, e.type, e.key, lastJoin))
    : all;
  if (onlineOnly && entries.length < all.length)
    diag(
      `diddy: badge re-announce skipped room=${roomId} recent=${all.length - entries.length}/${
        all.length
      }`
    );
  if (entries.length === 0) return;
  badgeAnnouncing.add(roomId);
  let sent = 0;
  try {
    for (let i = 0; i < entries.length; i += 1) {
      // stop when the client was replaced or we left the room meanwhile
      if (attachedTo !== mx || room.getMyMembership() !== 'join') break;
      const entry = entries[i];
      // eslint-disable-next-line no-await-in-loop
      await writeDiddyData(mx, room, entry.type, entry.content, entry.key);
      sent += 1;
      // eslint-disable-next-line no-await-in-loop
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, BADGE_SEND_GAP_MS);
      });
    }
    diag(`diddy: badges re-announced room=${roomId} sent=${sent}/${entries.length}`);
  } catch (e) {
    diag(
      `diddy: badge re-announce failed room=${roomId} sent=${sent}/${entries.length}: ${
        e instanceof Error ? e.message : String(e)
      }`
    );
  } finally {
    badgeAnnouncing.delete(roomId);
  }
};

const badgeAnnouncer = new ReAnnouncer(
  {
    now: () => Date.now(),
    start: (run, ms) => window.setTimeout(run, ms) as unknown as number,
    stop: (timer) => window.clearTimeout(timer),
  },
  (roomId) => {
    void announceBadges(roomId);
  },
  { debounceMs: BADGE_ANNOUNCE_DEBOUNCE_MS, minIntervalMs: BADGE_ANNOUNCE_MIN_INTERVAL_MS }
);

/**
 * True when our own join of this room is fresh (a real join, not an app start). The SDK also reports
 * `join` for every known room while it starts, so the age of the membership event decides.
 */
const FRESH_JOIN_MS = 10 * 60 * 1000;
const joinedRecently = (mx: MatrixClient, room: Room): boolean => {
  const ts = room.currentState.getStateEvents(EventType.RoomMember, mx.getSafeUserId())?.getTs();
  return ts !== undefined && Date.now() - ts < FRESH_JOIN_MS;
};

/** Queues the profile and the badge data of this client for a message-mode room. */
const scheduleAnnounce = (roomId: string, opts: { force?: boolean; joinTs?: number } = {}) => {
  announcer.schedule(roomId, opts);
  badgeAnnouncer.schedule(roomId, opts);
};

const syncRooms = (mx: MatrixClient) => {
  let changed = false;
  getOptionsRooms(mx).forEach((room) => {
    if (!announcedRooms.has(room.roomId)) {
      announcedRooms.add(room.roomId);
      diag(
        `diddy: options room added room=${room.roomId} mode=${roomMode(
          room
        )} encrypted=${mx.isRoomEncrypted(room.roomId)}`
      );
      // coming online in a message-mode room: tell the members what is already known here
      if (badgesAsMessages(room)) {
        if (!joinedRecently(mx, room)) recentOwn.comingOnline(room.roomId);
        scheduleAnnounce(room.roomId, { force: true });
      }
    }
    // senders are checked against the member list, which is lazy loaded: fetch it once per room
    if (!membersRequested.has(room.roomId)) {
      membersRequested.add(room.roomId);
      room
        .loadMembersIfNeeded()
        .then(() => notify())
        .catch(() => {});
    }
    hardenBadgePower(mx, room);
    if (ingestRoomTimeline(mx, room)) changed = true;
    if (badgesAsMessages(room)) backfillRoom(mx, room);
  });
  if (changed) notify();
  // eslint-disable-next-line no-use-before-define
  scheduleHeal();
};

const attach = (mx: MatrixClient) => {
  if (attachedTo === mx) return;
  if (attachedTo) {
    attachedTo.off(RoomStateEvent.Events, onStateEvent);
    attachedTo.off(RoomEvent.Timeline, onTimelineEvent);
    attachedTo.off(MatrixEventEvent.Decrypted, onDecrypted);
    attachedTo.off(ClientEvent.Room, onRoomChange);
    attachedTo.off(RoomEvent.MyMembership, onMyMembership);
    attachedTo.off(ClientEvent.AccountData, onAccountData);
    window.removeEventListener(LIGHT_ROOMS_EVENT, onLightRoomsChange);
    announcer.close();
    badgeAnnouncer.close();
    recentOwn.clear();
    stateWritesRejected.clear();
    badgePowerChecked.clear();
    scannedRooms.clear();
    healedRooms.clear();
    backupHealed = false;
    undecryptedOwn.clear();
    window.clearTimeout(healTimer);
  }
  attachedTo = mx;
  attachRoomListSync(mx);
  mx.on(RoomStateEvent.Events, onStateEvent);
  mx.on(RoomEvent.Timeline, onTimelineEvent);
  mx.on(MatrixEventEvent.Decrypted, onDecrypted);
  mx.on(ClientEvent.Room, onRoomChange);
  mx.on(RoomEvent.MyMembership, onMyMembership);
  mx.on(ClientEvent.AccountData, onAccountData);
  window.addEventListener(LIGHT_ROOMS_EVENT, onLightRoomsChange);
  syncRooms(mx);
};
function onStateEvent(event: MatrixEvent) {
  const type = event.getType();
  if (DIDDY_EVENTS.has(type)) {
    if (type === PROFILE_EVENT)
      diag(
        `diddy: profile ingested user=${event.getStateKey() ?? '?'} source=state room=${
          event.getRoomId() ?? '?'
        }`
      );
    notify();
  }
  // a new marker event turns a room into an options room: read what is already in its timeline
  if (type === OPTIONS_MARKER_EVENT && attachedTo) syncRooms(attachedTo);
  // joins / leaves / bans in an options room change whose data is trusted
  if (type === EventType.RoomMember && attachedTo) {
    const roomId = event.getRoomId();
    const room = roomId ? attachedTo.getRoom(roomId) : null;
    if (roomId && room && isOptionsRoom(room)) {
      notify();
      // a member who joins later cannot read the old events: answer the join with our own profile
      const membership = (event.getContent() as { membership?: string } | undefined)?.membership;
      // a name or avatar change is a join -> join member event too; only a real join counts
      const before = (event.getPrevContent() as { membership?: string } | undefined)?.membership;
      if (
        membership === 'join' &&
        before !== 'join' &&
        event.getStateKey() &&
        event.getStateKey() !== attachedTo.getSafeUserId() &&
        badgesAsMessages(room)
      ) {
        recentOwn.needEverything(roomId);
        scheduleAnnounce(roomId, { joinTs: event.getTs() });
      }
    }
  }
}
function onTimelineEvent(event: MatrixEvent, room: Room | undefined) {
  // only options rooms are cached: other rooms could otherwise fill the memory
  if (!room) return;
  const type = event.getType();
  if (!(DIDDY_EVENTS.has(type) || type === ENCRYPTED_TYPE) || !isOptionsRoom(room)) return;
  if (type === ENCRYPTED_TYPE) {
    // encrypted room: ingest after decryption (also covered by onDecrypted)
    if (attachedTo) decryptAndIngest(attachedTo, event, room.roomId);
    return;
  }
  if (ingestEvent(event, room.roomId)) notify();
}
/** Fires (also later, when keys arrive) after an event was decrypted; ingest is idempotent. */
function onDecrypted(event: MatrixEvent) {
  const roomId = event.getRoomId();
  const room = roomId && attachedTo ? attachedTo.getRoom(roomId) : null;
  if (!room || !roomId || !isOptionsRoom(room)) return;
  if (event.getType() === ENCRYPTED_TYPE) {
    if (event.isDecryptionFailure()) logDecryptFailure(event, roomId);
    return;
  }
  if (ingestEvent(event, roomId)) notify();
}
function onRoomChange() {
  if (attachedTo) syncRooms(attachedTo);
  notify();
}
function onMyMembership(room: Room, membership: string) {
  if (membership === 'join' && isOptionsRoom(room) && badgesAsMessages(room)) {
    if (attachedTo && joinedRecently(attachedTo, room)) recentOwn.needEverything(room.roomId);
    scheduleAnnounce(room.roomId, { force: true });
  } else if (membership === 'leave' || membership === 'ban' || membership === 'forget') {
    announcer.forget(room.roomId);
    badgeAnnouncer.forget(room.roomId);
    recentOwn.forget(room.roomId);
    // a later rejoin reads what was sent meanwhile
    backfilled.delete(room.roomId);
    backfillTries.delete(room.roomId);
    membersRequested.delete(room.roomId);
    scannedRooms.delete(room.roomId);
    healedRooms.delete(room.roomId);
    undecryptedOwn.delete(room.roomId);
  }
  onRoomChange();
}
function onLightRoomsChange() {
  if (attachedTo) syncRooms(attachedTo);
  notify();
}
/** Another device saved your profile into the account data (ownProfileBackup.ts). */
function onAccountData(event: MatrixEvent) {
  if (event.getType() !== OWN_PROFILE_EVENT) return;
  notify();
  // eslint-disable-next-line no-use-before-define
  scheduleHeal();
}

/** Newest of the state event content and the message-mode content for one key. */
const isAcceptable = (room: Room, c: Candidate): boolean =>
  !!c.sender &&
  room.getMember(c.sender)?.membership === 'join' &&
  isPlausibleTs(c.ts) &&
  isSmallContent(c.content);

/** Candidates that pass the trust checks (joined sender, size, timestamp), every sender's own. */
const readCandidates = (room: Room, type: string, key: string): Candidate[] => {
  const state = room.currentState.getStateEvents(type, key);
  const all: Candidate[] = [];
  if (state)
    all.push({
      content: (state.getContent() ?? {}) as Record<string, unknown>,
      ts: state.getTs(),
      sender: state.getSender() ?? undefined,
    });
  messageData
    .get(room.roomId)
    ?.get(type)
    ?.get(key)
    ?.forEach((c) => all.push(c));
  return all.filter((c) => isAcceptable(room, c));
};

/** Newest accepted version of a key, optionally only from one sender. */
const readData = (
  room: Room,
  type: string,
  key: string,
  onlySender?: string
): Candidate | undefined =>
  readCandidates(room, type, key)
    .filter((c) => onlySender === undefined || c.sender === onlySender)
    .sort((a, b) => b.ts - a.ts)[0];

/** All keys of a type that exist in either source of a room. */
const dataKeys = (room: Room, type: string): string[] => {
  const keys = new Set<string>();
  room.currentState.getStateEvents(type).forEach((event) => {
    const key = event.getStateKey();
    if (key) keys.add(key);
  });
  forEachMessage(room.roomId, type, (key) => keys.add(key));
  return Array.from(keys);
};

/** Rooms that refused state writes during this session, so they are not tried again every time. */
const stateWritesRejected = new Set<string>();

/**
 * Writes Diddy data. An unencrypted room marked as the options room, where we may write state,
 * keeps its data in state events, which every member receives when they join. In every other case
 * (encrypted room, no permission, message-mode room) it is sent as a normal event carrying the key
 * in content['app.diddy.key'], encrypted like any message when the room is encrypted.
 */
export const writeDiddyData = async (
  mx: MatrixClient,
  room: Room,
  eventType: string,
  content: object,
  key: string
): Promise<void> => {
  // every reader drops larger events (isSmallContent); the server would accept them, so the
  // write would look fine and then vanish. Measured with the key field of message mode.
  const size = JSON.stringify({ ...content, [KEY_FIELD]: key }).length;
  if (size > MAX_CONTENT_CHARS)
    throw new Error(
      `Too much data to save (${size} of ${MAX_CONTENT_CHARS} characters). Shorten links or texts.`
    );
  if (stateTransport(room, eventType)) {
    try {
      await mx.sendStateEvent(room.roomId, eventType as never, content as never, key);
      return;
    } catch (e) {
      // only "not allowed to write state here" falls back to a normal event
      if ((e as { errcode?: string } | null)?.errcode !== 'M_FORBIDDEN') throw e;
      stateWritesRejected.add(room.roomId);
      diag(`diddy: state writes refused in room=${room.roomId}, using message mode`);
    }
  }
  try {
    await mx.sendEvent(room.roomId, eventType as never, { ...content, [KEY_FIELD]: key } as never);
  } catch (e) {
    if (mx.isRoomEncrypted(room.roomId)) {
      throw new Error(
        `Could not send encrypted profile data: ${e instanceof Error ? e.message : String(e)}`
      );
    }
    throw e;
  }
};

/**
 * Writes the same data into several options rooms. Members of each room only read that room, so
 * a profile or badge written into one room alone never reached people who share another options
 * room with you (another server). Succeeds when at least one room took it; the rooms that did are
 * returned. Throws the first error when none did.
 */
const writeToRooms = async (
  mx: MatrixClient,
  rooms: Room[],
  eventType: string,
  content: object,
  key: string
): Promise<Room[]> => {
  if (rooms.length === 0) throw new Error('No Diddy Options room found.');
  const results = await Promise.allSettled(
    rooms.map((room) => writeDiddyData(mx, room, eventType, content, key))
  );
  const written = rooms.filter((_, i) => results[i].status === 'fulfilled');
  results.forEach((r, i) => {
    if (r.status === 'rejected')
      diag(
        `diddy: write failed type=${eventType} room=${rooms[i].roomId}: ${
          r.reason instanceof Error ? r.reason.message : String(r.reason)
        }`
      );
  });
  if (written.length === 0) {
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    throw failed?.reason ?? new Error('Could not save.');
  }
  return written;
};

// module-level, so React keeps one subscription per view instead of renewing it on every render
const subscribeDiddy = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getDiddyVersion = (): number => version;

const useDiddyVersion = (mx: MatrixClient): number => {
  attach(mx);
  return useSyncExternalStore(subscribeDiddy, getDiddyVersion);
};

// --- profiles ----------------------------------------------------------------------------------

/** Your own profile as saved in your account data (ownProfileBackup.ts). */
const readOwnBackup = (mx: MatrixClient): StoredProfile | undefined => {
  const stored = parseBackup(mx.getAccountData(OWN_PROFILE_EVENT as never)?.getContent(), Date.now());
  return stored && isSmallContent(stored.content as object) ? stored : undefined;
};

export const readProfile = (mx: MatrixClient, userId: string): DiddyProfile | undefined => {
  // a profile only counts when it was written by the user it belongs to; the newest one of all
  // options rooms wins, so devices that see different rooms still agree (#207)
  const candidates: (StoredProfile | undefined)[] = getOptionsRooms(mx).map((room) =>
    readData(room, PROFILE_EVENT, userId, userId)
  );
  // your own profile also lives in your account data, also without any options room
  if (userId === mx.getUserId()) candidates.push(readOwnBackup(mx));
  return pickNewestProfile(candidates, sanitizeProfile);
};

/**
 * readProfile for drawing, kept per data version: every message header reads its sender's profile
 * when it mounts, and each read filtered and sorted all rooms (most of the time spent scrolling a
 * busy chat). Writes keep using readProfile, which always looks at the rooms as they are now.
 *
 * Across versions a user's profile keeps its object when the data did not change: one user
 * changing their status does not hand every other name on screen a new profile object, so views
 * reading it through useSyncExternalStore do not draw again.
 */
type ProfileCache = {
  v: number;
  byUser: Map<string, DiddyProfile | undefined>;
  /** last non-empty profile handed out for actively subscribed users (for keeping the reference) */
  shown: Map<string, DiddyProfile>;
  /** active useDiddyProfile subscription counts per user */
  active: Map<string, number>;
};
const profileCaches = new WeakMap<MatrixClient, ProfileCache>();
const getProfileCache = (mx: MatrixClient): ProfileCache => {
  let cache = profileCaches.get(mx);
  if (!cache) {
    cache = { v: version, byUser: new Map(), shown: new Map(), active: new Map() };
    profileCaches.set(mx, cache);
  } else if (cache.v !== version) {
    cache.v = version;
    cache.byUser = new Map();
    const { active, shown } = cache;
    shown.forEach((_, id) => {
      if (!active.has(id)) shown.delete(id);
    });
  }
  return cache;
};
export const readProfileForView = (mx: MatrixClient, userId: string): DiddyProfile | undefined => {
  const cache = getProfileCache(mx);
  if (cache.byUser.has(userId)) return cache.byUser.get(userId);
  const profile = keepSame(cache.shown.get(userId), readProfile(mx, userId));
  cache.byUser.set(userId, profile);
  if (cache.active.has(userId)) {
    if (profile !== undefined) cache.shown.set(userId, profile);
    else cache.shown.delete(userId);
  }
  return profile;
};

const subscribeProfileUser = (
  mx: MatrixClient,
  userId: string | undefined,
  listener: () => void
): (() => void) => {
  listeners.add(listener);
  if (!userId) {
    return () => {
      listeners.delete(listener);
    };
  }
  // capture a snapshot handed out during render before getProfileCache rotates byUser
  const rendered = profileCaches.get(mx)?.byUser.get(userId);
  const cache = getProfileCache(mx);
  cache.active.set(userId, (cache.active.get(userId) ?? 0) + 1);
  if (rendered !== undefined && !cache.shown.has(userId)) {
    cache.shown.set(userId, rendered);
  }
  return () => {
    listeners.delete(listener);
    const next = (cache.active.get(userId) ?? 1) - 1;
    if (next <= 0) {
      cache.active.delete(userId);
      cache.shown.delete(userId);
    } else {
      cache.active.set(userId, next);
    }
  };
};

/** The customization of a user, or undefined if they have none / are not on Diddy. */
export const useDiddyProfile = (
  mx: MatrixClient | undefined,
  userId: string | undefined
): DiddyProfile | undefined => {
  if (mx) attach(mx);
  const subscribe = useCallback(
    (listener: () => void) => (mx ? subscribeProfileUser(mx, userId, listener) : () => undefined),
    [mx, userId]
  );
  // the snapshot is the user's own (stable) profile object: views of other users do not re-render
  const stored = useSyncExternalStore(subscribe, () =>
    mx && userId ? readProfileForView(mx, userId) : undefined
  );
  // the profile editor's previews show the unsaved draft here (#105)
  const override = usePreviewOverride(userId);
  return override ? override.profile : stored;
};

/**
 * Whether your own stored profile is fully known. Profiles in message-mode (and encrypted) options
 * rooms only arrive with the history read after the first sync; writing before that would
 * replace the real profile with an empty one for everyone.
 */
export const ownProfileKnown = (mx: MatrixClient): boolean =>
  mx.isInitialSyncComplete() &&
  getOptionsRooms(mx).every((room) => roomMode(room) === 'state' || scannedRooms.has(room.roomId));

/** Re-renders when ownProfileKnown changes. */
export const useOwnProfileKnown = (mx: MatrixClient): boolean => {
  const v = useDiddyVersion(mx);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => ownProfileKnown(mx), [mx, v]);
};

const PROFILE_LOADING = 'Your Diddy profile is still loading. Try again in a moment.';

const waitForOwnProfile = (mx: MatrixClient, timeoutMs: number): Promise<boolean> =>
  new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      if (ownProfileKnown(mx)) resolve(true);
      else if (Date.now() - started >= timeoutMs) resolve(false);
      else window.setTimeout(check, 500);
    };
    check();
  });

/** Saves the profile into your account data; false (and a log line) when the server refused. */
const writeOwnBackup = async (mx: MatrixClient, content: object): Promise<boolean> => {
  try {
    await mx.setAccountData(
      OWN_PROFILE_EVENT as never,
      backupContent(content as Record<string, unknown>, Date.now()) as never
    );
    return true;
  } catch (e) {
    diag(`diddy: could not save the profile to the account: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
};

export const setMyProfile = async (mx: MatrixClient, profile: DiddyProfile): Promise<void> => {
  if (!ownProfileKnown(mx)) throw new Error(PROFILE_LOADING);
  const rooms = getOptionsRooms(mx);
  // every write carries this client's version (#75), or none when you do not share it
  const stamped = stampClientVersion(profile, getShareVersion() ? APP_VERSION : undefined);
  // your account data first: every device of yours reads it, also without an options room
  const backup = writeOwnBackup(mx, stamped);
  if (rooms.length === 0) {
    if (!(await backup)) throw new Error('Could not save your profile. Try again in a moment.');
    backupHealed = true;
    return;
  }
  // into every options room: people of each of your servers read only their own room
  const written = await writeToRooms(mx, rooms, PROFILE_EVENT, stamped, mx.getSafeUserId());
  if (await backup) backupHealed = true;
  // the write itself is the announcement: joins before it are already covered
  written.forEach((room) => {
    announcer.markSent(room.roomId);
    healedRooms.add(room.roomId);
  });
};

// --- rooms with an older copy of your own profile ----------------------------------------------
// Before profiles went into every options room, a profile change reached only the first room. The
// other rooms (other servers, rooms another device used) kept an old copy, and message-mode rooms
// skipped re-sending because "a profile of yours is recent there". Once per room and session the
// newest profile is copied into rooms whose copy differs.

let healing = false;
const HEAL_DELAY_MS = 8000;

const healOwnProfile = async (mx: MatrixClient): Promise<void> => {
  if (healing || attachedTo !== mx || !ownProfileKnown(mx)) return;
  const rooms = getOptionsRooms(mx);
  if (rooms.length === 0) return;
  if (backupHealed && rooms.every((room) => healedRooms.has(room.roomId))) return;
  // one of our own events is still encrypted: it could be the newest profile, never overwrite it
  if (rooms.some((room) => (undecryptedOwn.get(room.roomId)?.size ?? 0) > 0)) return;
  const me = mx.getSafeUserId();
  // the rooms, then the account data copy (index rooms.length)
  const candidates: (StoredProfile | undefined)[] = [
    ...rooms.map((room) => readData(room, PROFILE_EVENT, me, me)),
    readOwnBackup(mx),
  ];
  const backupIndex = rooms.length;
  const { newest, stale } = staleProfileRooms(candidates, sanitizeProfile);
  if (newest === undefined) return;
  const source = candidates[newest];
  rooms.forEach((room, i) => {
    if (!stale.includes(i)) healedRooms.add(room.roomId);
  });
  const backupStale = stale.includes(backupIndex) && !backupHealed;
  backupHealed = true;
  const targets = stale
    .filter((i) => i < backupIndex)
    .map((i) => rooms[i])
    .filter((room) => !healedRooms.has(room.roomId));
  if (!source || (targets.length === 0 && !backupStale)) return;
  healing = true;
  try {
    if (backupStale && (await writeOwnBackup(mx, source.content as object))) {
      diag('diddy: own profile copied into the account data');
    }
    if (targets.length > 0) {
      targets.forEach((room) => healedRooms.add(room.roomId));
      const written = await writeToRooms(mx, targets, PROFILE_EVENT, source.content as object, me);
      written.forEach((room) => announcer.markSent(room.roomId));
      diag(`diddy: own profile copied into ${written.length} options room(s) with an older copy`);
    }
  } catch (e) {
    diag(`diddy: could not copy the own profile: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    healing = false;
  }
};

function scheduleHeal() {
  const mx = attachedTo;
  if (!mx) return;
  window.clearTimeout(healTimer);
  healTimer = window.setTimeout(() => {
    void healOwnProfile(mx);
  }, HEAL_DELAY_MS);
}

/** Updates parts of your profile, keeping everything else. */
export const patchMyProfile = async (
  mx: MatrixClient,
  patch: Partial<DiddyProfile>
): Promise<void> => {
  // the patch is applied to the stored profile, so that must be known first
  if (!(await waitForOwnProfile(mx, 20000))) throw new Error(PROFILE_LOADING);
  const current = readProfile(mx, mx.getSafeUserId()) ?? { v: 1 as const };
  await setMyProfile(mx, { ...current, ...patch, v: 1 });
};

// --- badges ------------------------------------------------------------------------------------

export type AwardedBadge = BadgeDef & { award: BadgeAward };

type AwardRec = { badgeId: string; userId: string; by: string; at: number; ts: number };
type Derived = {
  v: number;
  /** trusted awards (per-sender cap applied), by receiving user */
  awardsByUser: Map<string, AwardRec[]>;
  defs: BadgeDef[];
  /** global + custom definitions, the same array while nothing changed */
  allDefs: BadgeDef[];
  /** awarded badges per user for this version (filled on read) */
  awardedByUser: Map<string, AwardedBadge[]>;
};
type BadgeCache = {
  derived?: Derived;
  /** last non-empty awarded list handed out for actively subscribed users */
  shown: Map<string, AwardedBadge[]>;
  /** active useUserBadges subscription counts per user */
  active: Map<string, number>;
};
const badgeCaches = new WeakMap<MatrixClient, BadgeCache>();
const NO_BADGES: AwardedBadge[] = [];

const getBadgeCache = (mx: MatrixClient): BadgeCache => {
  let cache = badgeCaches.get(mx);
  if (!cache) {
    cache = { shown: new Map(), active: new Map() };
    badgeCaches.set(mx, cache);
  }
  return cache;
};


/** Newest `max` items per sender. */
const capPerSender = <T extends { ts: number }>(
  items: T[],
  senderOf: (t: T) => string,
  max: number
): T[] => {
  const groups = new Map<string, T[]>();
  items.forEach((item) => {
    const sender = senderOf(item);
    const list = groups.get(sender);
    if (list) list.push(item);
    else groups.set(sender, [item]);
  });
  const out: T[] = [];
  groups.forEach((list) => {
    out.push(...list.sort((x, y) => y.ts - x.ts).slice(0, max));
  });
  return out;
};

const collectAwards = (mx: MatrixClient): AwardRec[] => {
  const all: AwardRec[] = [];
  getOptionsRooms(mx).forEach((room) => {
    dataKeys(room, BADGE_AWARD_EVENT).forEach((stateKey) => {
      const key = parseAwardStateKey(stateKey);
      if (!key) return;
      // one award per giver (the real event sender); the giver or the recipient can remove it
      resolveAwards(key.userId, readCandidates(room, BADGE_AWARD_EVENT, stateKey)).forEach((r) => {
        all.push({ badgeId: key.badgeId, userId: key.userId, by: r.by, at: r.at, ts: r.ts });
      });
    });
  });
  return capPerSender(all, (r) => r.by, MAX_AWARDS_PER_SENDER);
};

type DefRec = { def: BadgeDef; ts: number; sender: string };

const collectCustomBadges = (mx: MatrixClient, awardedIds: Set<string>): BadgeDef[] => {
  // all known versions of every definition, from every options room
  const all = new Map<string, Candidate[]>();
  getOptionsRooms(mx).forEach((room) => {
    dataKeys(room, BADGE_DEF_EVENT).forEach((id) => {
      if (id.length > 64) return;
      const list = all.get(id) ?? [];
      list.push(...readCandidates(room, BADGE_DEF_EVENT, id));
      all.set(id, list);
    });
  });
  const recs: DefRec[] = [];
  all.forEach((candidates, id) => {
    // global badges ship with the app: custom events can never redefine them
    if (GLOBAL_BADGES.some((g) => g.id === id)) return;
    // ids with a creator tag can only be defined by that creator; older ids: first writer wins
    const chosen = pickDefinition(
      id,
      candidates,
      (c) =>
        !!sanitizeBadgeDef(c.content, id) &&
        (c.content.createdBy === undefined || c.content.createdBy === c.sender)
    );
    const def = chosen && sanitizeBadgeDef(chosen.content, id);
    if (chosen && def && chosen.sender)
      recs.push({
        def: { ...def, createdBy: chosen.sender },
        ts: chosen.ts,
        sender: chosen.sender,
      });
  });
  const capped = capPerSender(recs, (r) => r.sender, MAX_DEFS_PER_SENDER).sort(
    (a, b) => b.ts - a.ts
  );
  // overall cap, newest first; definitions that are awarded to someone are never dropped
  let slots = MAX_CUSTOM_DEFS - capped.filter((r) => awardedIds.has(r.def.id)).length;
  return capped
    .filter((r) => {
      if (awardedIds.has(r.def.id)) return true;
      if (slots <= 0) return false;
      slots -= 1;
      return true;
    })
    .map((r) => r.def);
};

/** Trusted, size-limited view of the options rooms for one data version (cached per client). */
const getDerived = (mx: MatrixClient): Derived => {
  const cache = getBadgeCache(mx);
  if (cache.derived && cache.derived.v === version) return cache.derived;
  const awards = collectAwards(mx);
  const awardsByUser = new Map<string, AwardRec[]>();
  awards.forEach((r) => {
    const list = awardsByUser.get(r.userId);
    if (list) list.push(r);
    else awardsByUser.set(r.userId, [r]);
  });
  const defs = collectCustomBadges(mx, new Set(awards.map((r) => r.badgeId)));
  const before = cache.derived;
  cache.derived = {
    v: version,
    awardsByUser,
    defs,
    allDefs: keepSame(before?.allDefs, [...GLOBAL_BADGES, ...defs]),
    awardedByUser: new Map(),
  };
  cache.shown.forEach((_, id) => {
    if (!cache.active.has(id)) cache.shown.delete(id);
  });
  return cache.derived;
};

/** Global + custom badge definitions. */
export const useBadgeDefs = (mx: MatrixClient): BadgeDef[] => {
  attach(mx);
  return useSyncExternalStore(subscribeDiddy, () => getDerived(mx).allDefs);
};


const readAwards = (mx: MatrixClient, userId: string, defs: BadgeDef[]): AwardedBadge[] => {
  const byId = new Map(defs.map((d) => [d.id, d]));
  const result = new Map<string, AwardedBadge & { ts: number }>();
  (getDerived(mx).awardsByUser.get(userId) ?? []).forEach((r) => {
    const def = byId.get(r.badgeId);
    const existing = result.get(r.badgeId);
    if (def && (!existing || r.ts > existing.ts)) {
      result.set(def.id, { ...def, award: { by: r.by, at: r.at }, ts: r.ts });
    }
  });
  return Array.from(result.values()).map(({ ts, ...badge }) => badge);
};

/** readAwards for drawing: cached per data version, the same array while subscribed badges stay. */
const readAwardsForView = (mx: MatrixClient, userId: string): AwardedBadge[] => {
  const cache = getBadgeCache(mx);
  const d = getDerived(mx);
  const cached = d.awardedByUser.get(userId);
  if (cached) return cached;
  const read = readAwards(mx, userId, d.allDefs);
  const awarded = keepSame(cache.shown.get(userId), read.length > 0 ? read : NO_BADGES);
  d.awardedByUser.set(userId, awarded);
  if (cache.active.has(userId)) {
    if (awarded.length > 0) cache.shown.set(userId, awarded);
    else cache.shown.delete(userId);
  }
  return awarded;
};

const subscribeBadgeUser = (
  mx: MatrixClient,
  userId: string | undefined,
  listener: () => void
): (() => void) => {
  listeners.add(listener);
  if (!userId) {
    return () => {
      listeners.delete(listener);
    };
  }
  const cache = getBadgeCache(mx);
  const rendered = cache.derived?.awardedByUser.get(userId);
  cache.active.set(userId, (cache.active.get(userId) ?? 0) + 1);
  if (rendered && rendered.length > 0 && !cache.shown.has(userId)) {
    cache.shown.set(userId, rendered);
  }
  return () => {
    listeners.delete(listener);
    const next = (cache.active.get(userId) ?? 1) - 1;
    if (next <= 0) {
      cache.active.delete(userId);
      cache.shown.delete(userId);
    } else {
      cache.active.set(userId, next);
    }
  };
};

/** All badges a user has been given. */
export const useUserBadges = (mx: MatrixClient, userId: string | undefined): AwardedBadge[] => {
  attach(mx);
  const subscribe = useCallback(
    (listener: () => void) => subscribeBadgeUser(mx, userId, listener),
    [mx, userId]
  );
  return useSyncExternalStore(subscribe, () =>
    userId ? readAwardsForView(mx, userId) : NO_BADGES
  );
};

/** The badges the user chose to show next to their name (only ones they really have). */
export const useShownBadges = (mx: MatrixClient, userId: string | undefined): AwardedBadge[] => {
  const profile = useDiddyProfile(mx, userId);
  const owned = useUserBadges(mx, userId);
  return useMemo(() => {
    const ids = profile?.shownBadges ?? [];
    return ids
      .map((id) => owned.find((b) => b.id === id))
      .filter((b): b is AwardedBadge => !!b)
      .slice(0, MAX_SHOWN_BADGES);
  }, [profile, owned]);
};

export const createCustomBadge = async (
  mx: MatrixClient,
  def: Omit<BadgeDef, 'id' | 'createdBy' | 'global'>
): Promise<string> => {
  const id = makeBadgeId(mx.getSafeUserId(), Date.now(), Math.random().toString(36).slice(2, 6));
  // into every options room, so the badge can be given to people of any of your servers
  const written = await writeToRooms(
    mx,
    getOptionsRooms(mx),
    BADGE_DEF_EVENT,
    { ...def, createdBy: mx.getSafeUserId() },
    id
  );
  written.forEach((room) => badgeAnnouncer.markSent(room.roomId));
  return id;
};

/** Options rooms in which `userId` is a joined member (where their badges are read). */
const roomsOfMember = (mx: MatrixClient, userId: string): Room[] =>
  getOptionsRooms(mx).filter((room) => room.getMember(userId)?.membership === 'join');

/** Rooms that hold any version of this key (where a removal has to go). */
const roomsWithKey = (mx: MatrixClient, type: string, key: string): Room[] =>
  getOptionsRooms(mx).filter(
    (room) =>
      !!room.currentState.getStateEvents(type, key) ||
      (messageData.get(room.roomId)?.get(type)?.get(key)?.size ?? 0) > 0
  );

/** Deletes a custom badge from the library. Only its creator can (empty definition = deleted). */
export const deleteBadgeDef = async (mx: MatrixClient, badge: BadgeDef): Promise<void> => {
  const room = getPrimaryOptionsRoom(mx);
  if (!room) throw new Error('No Diddy Options room found.');
  if (badge.global || badge.createdBy !== mx.getSafeUserId())
    throw new Error('Only the creator can delete this badge.');
  const rooms = roomsWithKey(mx, BADGE_DEF_EVENT, badge.id);
  const written = await writeToRooms(mx, rooms.length > 0 ? rooms : [room], BADGE_DEF_EVENT, {}, badge.id);
  written.forEach((r) => badgeAnnouncer.markSent(r.roomId));
};

export const awardBadge = async (
  mx: MatrixClient,
  badgeId: string,
  userId: string
): Promise<void> => {
  const room = getPrimaryOptionsRoom(mx);
  if (!room) throw new Error('No Diddy Options room found.');
  const me = mx.getSafeUserId();
  // the award goes where the person is a member: their friends there read only that room
  const memberRooms = roomsOfMember(mx, userId);
  const targets = memberRooms.length > 0 ? memberRooms : [room];
  // a custom badge of ours that a target room does not know yet: its definition goes along
  const global = GLOBAL_BADGES.some((g) => g.id === badgeId);
  if (!global) {
    const def = getOptionsRooms(mx)
      .map((r) => readData(r, BADGE_DEF_EVENT, badgeId, me))
      .filter((c): c is Candidate => !!c && Object.keys(c.content).length > 0)
      .sort((a, b) => b.ts - a.ts)[0];
    const missing = def
      ? targets.filter((r) => !readCandidates(r, BADGE_DEF_EVENT, badgeId).length)
      : [];
    if (def && missing.length > 0)
      await writeToRooms(mx, missing, BADGE_DEF_EVENT, def.content, badgeId).catch(() => []);
  }
  const content: BadgeAward = { by: me, at: Date.now() };
  const written = await writeToRooms(mx, targets, BADGE_AWARD_EVENT, content, awardStateKey(badgeId, userId));
  written.forEach((r) => badgeAnnouncer.markSent(r.roomId));
};

export const revokeBadge = async (
  mx: MatrixClient,
  badgeId: string,
  userId: string
): Promise<void> => {
  const room = getPrimaryOptionsRoom(mx);
  if (!room) throw new Error('No Diddy Options room found.');
  const key = awardStateKey(badgeId, userId);
  // removed everywhere the award was ever written
  const rooms = roomsWithKey(mx, BADGE_AWARD_EVENT, key);
  await writeToRooms(mx, rooms.length > 0 ? rooms : [room], BADGE_AWARD_EVENT, {}, key);
};

// --- moderation --------------------------------------------------------------------------------

export type OptionsRoomSenderStats = {
  userId: string;
  profiles: number;
  defs: number;
  awards: number;
};

/**
 * Raw (unsanitized, unfiltered) number of Diddy events per sender across all options rooms, loaded
 * state events plus the message-mode cache, busiest first. Includes senders who already left or
 * were banned. Meant for a moderator list; pure, no UI.
 */
export const getOptionsRoomSenderStats = (mx: MatrixClient): OptionsRoomSenderStats[] => {
  const stats = new Map<string, OptionsRoomSenderStats>();
  const bump = (sender: string | undefined, field: 'profiles' | 'defs' | 'awards') => {
    if (!sender) return;
    let entry = stats.get(sender);
    if (!entry) {
      entry = { userId: sender, profiles: 0, defs: 0, awards: 0 };
      stats.set(sender, entry);
    }
    entry[field] += 1;
  };
  const fields: [string, 'profiles' | 'defs' | 'awards'][] = [
    [PROFILE_EVENT, 'profiles'],
    [BADGE_DEF_EVENT, 'defs'],
    [BADGE_AWARD_EVENT, 'awards'],
  ];
  getOptionsRooms(mx).forEach((room) => {
    fields.forEach(([type, field]) => {
      room.currentState
        .getStateEvents(type)
        .forEach((event) => bump(event.getSender() ?? undefined, field));
      forEachMessage(room.roomId, type, (_, c) => bump(c.sender, field));
    });
  });
  return Array.from(stats.values()).sort(
    (a, b) => b.profiles + b.defs + b.awards - (a.profiles + a.defs + a.awards)
  );
};

// --- debugging -----------------------------------------------------------------------------------

export type DiddyDebugRoom = {
  roomId: string;
  name: string;
  mode: 'state' | 'message' | 'both';
  encrypted: boolean;
  joinedMembers: number;
  stateEvents: number;
  messageEvents: number;
  profilesAccepted: number;
  dropped: Record<string, number>;
};

/** Per options room: what was seen, what was accepted and why events were dropped. */
export const getDiddyDebugInfo = (mx: MatrixClient): { rooms: DiddyDebugRoom[] } => ({
  rooms: getOptionsRooms(mx).map((room) => {
    const dropped: Record<string, number> = {
      nonMember: 0,
      tooLarge: 0,
      future: 0,
      noKey: 0,
      badSender: 0,
      undecrypted: 0,
    };
    droppedIds.get(room.roomId)?.forEach((ids, reason) => {
      dropped[reason] += ids.size;
    });
    let stateEvents = 0;
    let messageEvents = 0;
    let profilesAccepted = 0;
    // stored candidates that fail the read-path checks (counted on demand to keep reads cheap)
    const check = (c: Candidate) => {
      if (!c.sender || room.getMember(c.sender)?.membership !== 'join') dropped.nonMember += 1;
      else if (!isSmallContent(c.content)) dropped.tooLarge += 1;
      else if (!isPlausibleTs(c.ts)) dropped.future += 1;
    };
    DIDDY_EVENTS.forEach((type) => {
      room.currentState.getStateEvents(type).forEach((event) => {
        stateEvents += 1;
        check({
          content: (event.getContent() ?? {}) as Record<string, unknown>,
          ts: event.getTs(),
          sender: event.getSender() ?? undefined,
        });
      });
      forEachMessage(room.roomId, type, (_, c) => {
        messageEvents += 1;
        check(c);
      });
    });
    dataKeys(room, PROFILE_EVENT).forEach((userId) => {
      const data = readData(room, PROFILE_EVENT, userId, userId);
      if (data && sanitizeProfile(data.content)) profilesAccepted += 1;
    });
    return {
      roomId: room.roomId,
      name: room.name,
      mode: roomMode(room),
      encrypted: mx.isRoomEncrypted(room.roomId),
      joinedMembers: room.getJoinedMemberCount(),
      stateEvents,
      messageEvents,
      profilesAccepted,
      dropped,
    };
  }),
});
