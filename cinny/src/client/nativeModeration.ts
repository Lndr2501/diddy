/**
 * Member moderation and message deletion on the native session (Rust sidecar): kick, ban,
 * unban and the rules that decide which of them the UI offers. Pure TypeScript.
 *
 * The homeserver has the last word: a refusal comes back as a typed `forbidden`
 * `NativeBackendError` (see `isForbiddenNativeError`), whatever the offered buttons were.
 */
import { asNativeError } from './nativeBackendError';

export type NativeModerationSession = {
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
};

export type NativeModerationAction = 'kick' | 'ban' | 'unban';

/** A blank reason is no reason. */
const reasonArg = (reason?: string): { reason?: string } => {
  const trimmed = reason?.trim();
  return trimmed ? { reason: trimmed } : {};
};

/** Removes a member from the room (`backend_kick`); they can join again. */
export const kickNativeMember = async (
  session: NativeModerationSession,
  roomId: string,
  userId: string,
  reason?: string
): Promise<void> => {
  try {
    await session.call<void>('backend_kick', { roomId, userId, ...reasonArg(reason) });
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Removes a member and keeps them out (`backend_ban`). */
export const banNativeMember = async (
  session: NativeModerationSession,
  roomId: string,
  userId: string,
  reason?: string
): Promise<void> => {
  try {
    await session.call<void>('backend_ban', { roomId, userId, ...reasonArg(reason) });
  } catch (err) {
    throw asNativeError(err);
  }
};

/** Lifts a ban (`backend_unban`). */
export const unbanNativeMember = async (
  session: NativeModerationSession,
  roomId: string,
  userId: string,
  reason?: string
): Promise<void> => {
  try {
    await session.call<void>('backend_unban', { roomId, userId, ...reasonArg(reason) });
  } catch (err) {
    throw asNativeError(err);
  }
};

export const runNativeModeration = (
  action: NativeModerationAction,
  session: NativeModerationSession,
  roomId: string,
  userId: string,
  reason?: string
): Promise<void> => {
  if (action === 'kick') return kickNativeMember(session, roomId, userId, reason);
  if (action === 'ban') return banNativeMember(session, roomId, userId, reason);
  return unbanNativeMember(session, roomId, userId, reason);
};

export type ModerationFacts = {
  /** The target is the signed-in user. */
  isSelf: boolean;
  /** Membership of the target: `join`, `invite`, `leave`, `ban`, `knock`. */
  membership?: string;
  /** The target is a room creator (infinite power). */
  targetIsCreator: boolean;
  /** The signed-in user outranks the target (strictly more power). */
  hasMorePower: boolean;
  canKick: boolean;
  canBan: boolean;
};

export type ModerationOptions = { kick: boolean; ban: boolean; unban: boolean };

/**
 * Which of kick, ban and unban the profile offers. Matrix lets a user act on a member only
 * with the room's `kick` / `ban` power level and strictly more power than the target; a
 * creator cannot be moderated and nobody moderates themselves (leave the room instead).
 * Kicking needs someone in the room (joined, invited or knocking); a ban also works on someone
 * who left; unban needs a ban and, like any removal of someone else, the kick level too.
 */
export const moderationOptions = (facts: ModerationFacts): ModerationOptions => {
  const none = { kick: false, ban: false, unban: false };
  if (facts.isSelf || facts.targetIsCreator || !facts.hasMorePower) return none;
  const { membership } = facts;
  const present = membership === 'join' || membership === 'invite' || membership === 'knock';
  return {
    kick: facts.canKick && present,
    ban: facts.canBan && membership !== 'ban',
    unban: facts.canBan && facts.canKick && membership === 'ban',
  };
};

/**
 * Whether the delete button shows on a message. Anyone can redact their own message; other
 * people's need the room's `redact` power level (the server decides in the end).
 */
export const canDeleteNativeMessage = (mine: boolean, canRedactOthers: boolean): boolean =>
  mine || canRedactOthers;
