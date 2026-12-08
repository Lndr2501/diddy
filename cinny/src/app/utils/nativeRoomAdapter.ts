import { JoinRule, MatrixEvent, Room } from 'matrix-js-sdk';
import type { BackendInvite, BackendRoom } from '../../client/rustBackend';
import {
  inviteDisplayName,
  NativeSpaceChild,
  roomDisplayName,
} from '../../client/nativeRoomListStore';
import { Membership, RoomTag, RoomType, StateEvent } from '../../types/matrix/room';

type SyntheticStateEvent = {
  getType: () => string;
  getStateKey: () => string;
  getRoomId: () => string;
  getContent: <T = Record<string, unknown>>() => T;
  getTs: () => number;
  getSender: () => string | undefined;
};

const makeStateEvent = (
  roomId: string,
  type: string,
  stateKey: string,
  content: Record<string, unknown>,
  ts = 0
): MatrixEvent => {
  const event: SyntheticStateEvent = {
    getType: () => type,
    getStateKey: () => stateKey,
    getRoomId: () => roomId,
    getContent: <T = Record<string, unknown>>() => content as T,
    getTs: () => ts,
    getSender: () => undefined,
  };
  return event as unknown as MatrixEvent;
};

export type NativeRoomAdapterOptions = {
  spaceChildren?: readonly NativeSpaceChild[];
  isFavourite?: boolean;
  activityTs?: number;
  membership?: Membership;
  joinRule?: JoinRule;
  roomType?: string;
};

/**
 * Thin `matrix-js-sdk` `Room` adapter backed by a native `BackendRoom` summary.
 * Only used on the native path when passing a room into shared Cinny components
 * (`RoomNavItem`, `RoomProvider`, `SpaceProvider`, `SpaceTabs`, `InviteUserPrompt`).
 */
export const createNativeRoomAdapter = (
  summary: BackendRoom,
  opts: NativeRoomAdapterOptions = {}
): Room => {
  const name = roomDisplayName(summary);
  const membership = opts.membership ?? Membership.Join;
  const isSpaceRoom = Boolean(summary.isSpace);
  const roomType = isSpaceRoom ? RoomType.Space : opts.roomType;
  const joinRule = opts.joinRule ?? (summary.canonicalAlias ? JoinRule.Public : JoinRule.Invite);

  const stateByType = new Map<string, MatrixEvent[]>();
  const putState = (type: string, event: MatrixEvent) => {
    const list = stateByType.get(type);
    if (list) list.push(event);
    else stateByType.set(type, [event]);
  };

  putState(
    StateEvent.RoomCreate,
    makeStateEvent(summary.roomId, StateEvent.RoomCreate, '', roomType ? { type: roomType } : {})
  );
  if (summary.name) {
    putState(
      StateEvent.RoomName,
      makeStateEvent(summary.roomId, StateEvent.RoomName, '', { name: summary.name })
    );
  }
  if (summary.topic) {
    putState(
      StateEvent.RoomTopic,
      makeStateEvent(summary.roomId, StateEvent.RoomTopic, '', { topic: summary.topic })
    );
  }
  if (summary.avatarUrl) {
    putState(
      StateEvent.RoomAvatar,
      makeStateEvent(summary.roomId, StateEvent.RoomAvatar, '', { url: summary.avatarUrl })
    );
  }
  if (summary.encrypted) {
    putState(
      StateEvent.RoomEncryption,
      makeStateEvent(summary.roomId, StateEvent.RoomEncryption, '', {
        algorithm: 'm.megolm.v1.aes-sha2',
      })
    );
  }
  putState(
    StateEvent.RoomJoinRules,
    makeStateEvent(summary.roomId, StateEvent.RoomJoinRules, '', { join_rule: joinRule })
  );
  if (opts.spaceChildren?.length) {
    opts.spaceChildren.forEach((child) => {
      putState(
        StateEvent.SpaceChild,
        makeStateEvent(
          summary.roomId,
          StateEvent.SpaceChild,
          child.roomId,
          {
            via: child.via,
            ...(child.order !== undefined ? { order: child.order } : {}),
            ...(child.suggested !== undefined ? { suggested: child.suggested } : {}),
            ...(child.autoJoin !== undefined ? { auto_join: child.autoJoin } : {}),
          },
          child.ts
        )
      );
    });
  }

  const roomState = {
    getStateEvents(eventType: string, stateKey?: string) {
      const events = stateByType.get(eventType) ?? [];
      if (stateKey === undefined) return events;
      return events.find((ev) => ev.getStateKey() === stateKey) ?? null;
    },
    getMembers: () => [],
  };

  const liveTimeline = {
    getState: () => roomState,
    getEvents: () => [],
  };

  const adapter = {
    roomId: summary.roomId,
    name,
    tags: opts.isFavourite ? { [RoomTag.Favourite]: {} } : {},
    isSpaceRoom: () => isSpaceRoom,
    isCallRoom: () => roomType === RoomType.Call,
    getType: () => roomType,
    getJoinRule: () => joinRule,
    getCanonicalAlias: () => summary.canonicalAlias ?? null,
    getMyMembership: () => membership,
    getJoinedMemberCount: () => summary.joinedMembers ?? 0,
    getJoinedMembers: () => [],
    getMembers: () => [],
    getMember: () => null,
    hasMembershipState: () => false,
    hasEncryptionStateEvent: () => Boolean(summary.encrypted),
    getLastActiveTimestamp: () => opts.activityTs ?? Number.MIN_SAFE_INTEGER,
    getAvatarFallbackMember: () => null,
    getMxcAvatarUrl: () => summary.avatarUrl ?? null,
    getAvatarUrl: () => null,
    getLiveTimeline: () => liveTimeline,
    getUnreadNotificationCount: () => 0,
    getEventReadUpTo: () => null,
    on: () => adapter,
    off: () => adapter,
    addListener: () => adapter,
    removeListener: () => adapter,
    emit: () => false,
  };

  return adapter as unknown as Room;
};

/** Thin `Room` adapter for a pending native `BackendInvite`. */
export const createNativeInviteRoomAdapter = (invite: BackendInvite): Room =>
  createNativeRoomAdapter(
    {
      roomId: invite.roomId,
      name: inviteDisplayName(invite),
      displayName: invite.displayName,
      topic: null,
      encrypted: false,
      avatarUrl: invite.avatarUrl,
      isDirect: invite.isDirect,
      isSpace: false,
    },
    { membership: Membership.Invite }
  );
