import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Room } from 'matrix-js-sdk';
import { usePowerLevels } from '../../hooks/usePowerLevels';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { ImagePackContent } from './ImagePackContent';
import { ImagePack, PackAddress, PackContent } from '../../plugins/custom-emoji';
import { StateEvent } from '../../../types/matrix/room';
import { useRoomImagePack } from '../../hooks/useImagePacks';
import { randomStr } from '../../utils/common';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { useRoomCreators } from '../../hooks/useRoomCreators';
import {
  canEditNativeRoomPack,
  loadNativeRoomPack,
  saveNativeRoomPack,
} from '../../../client/nativeImagePacks';
import type { NativeSession } from '../../../client/nativeSession';

type NativeRoomImagePackProps = {
  session: NativeSession;
  roomId: string;
  stateKey: string;
};

export function NativeRoomImagePack({ session, roomId, stateKey }: NativeRoomImagePackProps) {
  const userId = session.identity()?.userId ?? '';
  const [content, setContent] = useState<PackContent>({});
  const [canEdit, setCanEdit] = useState(false);
  const [rev, setRev] = useState(0);

  useEffect(() => {
    let active = true;
    Promise.all([
      loadNativeRoomPack(session, roomId, stateKey),
      canEditNativeRoomPack(session, roomId, userId),
    ])
      .then(([source, editable]) => {
        if (!active) return;
        setContent((source?.content as PackContent) ?? {});
        setCanEdit(editable);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [session, roomId, stateKey, userId, rev]);

  const imagePack = useMemo(
    () =>
      new ImagePack(
        stateKey === '' ? roomId : `${roomId}|${stateKey}`,
        content,
        new PackAddress(roomId, stateKey)
      ),
    [roomId, stateKey, content]
  );

  const handleUpdate = useCallback(
    async (packContent: PackContent) => {
      await saveNativeRoomPack(
        session,
        roomId,
        stateKey,
        packContent as unknown as Record<string, unknown>
      );
      setContent(packContent);
      setRev((n) => n + 1);
    },
    [session, roomId, stateKey]
  );

  return <ImagePackContent imagePack={imagePack} canEdit={canEdit} onUpdate={handleUpdate} />;
}

type RoomImagePackProps = {
  room: Room;
  stateKey: string;
};

export function RoomImagePack({ room, stateKey }: RoomImagePackProps) {
  const mx = useMatrixClient();
  const userId = mx.getUserId() ?? '';
  const powerLevels = usePowerLevels(room);
  const creators = useRoomCreators(room);

  const permissions = useRoomPermissions(creators, powerLevels);
  const canEditImagePack = permissions.stateEvent(StateEvent.PoniesRoomEmotes, userId);

  const fallbackPack = useMemo(() => {
    const fakePackId = randomStr(4);
    return new ImagePack(
      fakePackId,
      {},
      {
        roomId: room.roomId,
        stateKey,
      }
    );
  }, [room.roomId, stateKey]);
  const imagePack = useRoomImagePack(room, stateKey) ?? fallbackPack;

  const handleUpdate = useCallback(
    async (packContent: PackContent) => {
      const { address } = imagePack;
      if (!address) return;

      await mx.sendStateEvent(
        address.roomId,
        StateEvent.PoniesRoomEmotes as never,
        packContent as never,
        address.stateKey
      );
    },
    [mx, imagePack]
  );

  return (
    <ImagePackContent imagePack={imagePack} canEdit={canEditImagePack} onUpdate={handleUpdate} />
  );
}
