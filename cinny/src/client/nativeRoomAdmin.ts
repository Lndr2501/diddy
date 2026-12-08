import type { ICreateRoomOpts } from 'matrix-js-sdk';
import { asNativeError } from './nativeBackendError';
import { backendRoomState, backendSendState } from './rustBackend';

type PowerLevels = NonNullable<ICreateRoomOpts['power_level_content_override']>;

/** Update one user in the current synced power-level event, preserving the other settings. */
export const backendSetPowerLevel = async (
  roomId: string,
  userId: string,
  level: number
): Promise<string> => {
  if (!Number.isSafeInteger(level)) throw new Error('Power level must be a safe integer');
  try {
    const [event] = await backendRoomState(roomId, 'm.room.power_levels', '');
    const content = event?.content;
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
      throw new Error('Current room power levels are unavailable');
    }
    const powerLevels = content as PowerLevels;
    return await backendSendState(roomId, 'm.room.power_levels', '', {
      ...powerLevels,
      users: { ...powerLevels.users, [userId]: level },
    });
  } catch (error) {
    throw asNativeError(error);
  }
};

/** Send each supplied field as its own state event. An empty string clears the field. */
export const backendSetRoomNameTopic = async (
  roomId: string,
  name?: string,
  topic?: string
): Promise<void> => {
  try {
    if (name !== undefined) await backendSendState(roomId, 'm.room.name', '', { name });
    if (topic !== undefined) await backendSendState(roomId, 'm.room.topic', '', { topic });
  } catch (error) {
    throw asNativeError(error);
  }
};
