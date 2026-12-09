import React, { useCallback, useMemo } from 'react';
import { ImagePackContent } from './ImagePackContent';
import { ImagePack, PackContent } from '../../plugins/custom-emoji';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { useAccountData } from '../../hooks/useAccountData';
import { AccountDataEvent } from '../../../types/matrix/accountData';
import { useUserImagePack } from '../../hooks/useImagePacks';
import { saveNativeUserPack, USER_PACK_TYPE } from '../../../client/nativeImagePacks';
import { getNativeAccountNotifier } from '../../../client/nativeAccountData';
import type { NativeSession } from '../../../client/nativeSession';

function NativeUserImagePack({ session }: { session: NativeSession }) {
  const userId = session.identity()?.userId ?? '';
  const event = useAccountData(USER_PACK_TYPE);
  const content = event?.getContent<PackContent>();

  const imagePack = useMemo(
    () => new ImagePack(userId, content ?? {}, undefined),
    [userId, content]
  );

  const handleUpdate = useCallback(
    async (packContent: PackContent) => {
      await saveNativeUserPack(session, packContent as unknown as Record<string, unknown>);
      getNativeAccountNotifier(session).emitAccountData(USER_PACK_TYPE);
    },
    [session]
  );

  return <ImagePackContent imagePack={imagePack} canEdit onUpdate={handleUpdate} />;
}

function JsUserImagePack() {
  const mx = useMatrixClient();

  const defaultPack = useMemo(() => new ImagePack(mx.getUserId() ?? '', {}, undefined), [mx]);
  const imagePack = useUserImagePack();

  const handleUpdate = useCallback(
    async (packContent: PackContent) => {
      await mx.setAccountData(AccountDataEvent.PoniesUserEmotes as never, packContent as never);
    },
    [mx]
  );

  return <ImagePackContent imagePack={imagePack ?? defaultPack} canEdit onUpdate={handleUpdate} />;
}

export function UserImagePack() {
  const nativeSession = useNativeSession();
  if (nativeSession) return <NativeUserImagePack session={nativeSession} />;
  return <JsUserImagePack />;
}
