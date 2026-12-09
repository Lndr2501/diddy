import React from 'react';
import { Box, IconButton, Text, Icon, Icons, Scroll, Chip } from 'folds';
import { PackAddress } from '../../plugins/custom-emoji';
import { Page, PageHeader, PageContent } from '../page';
import { useMatrixClientOptional } from '../../hooks/useMatrixClient';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { NativeRoomImagePack, RoomImagePack } from './RoomImagePack';
import { UserImagePack } from './UserImagePack';

type ImagePackViewProps = {
  address: PackAddress | undefined;
  requestClose: () => void;
};
export function ImagePackView({ address, requestClose }: ImagePackViewProps) {
  const nativeSession = useNativeSession();
  const mx = useMatrixClientOptional();
  const room = !nativeSession && address ? mx?.getRoom(address.roomId) : undefined;

  let body: React.ReactNode = <UserImagePack />;
  if (nativeSession && address) {
    body = (
      <NativeRoomImagePack
        session={nativeSession}
        roomId={address.roomId}
        stateKey={address.stateKey}
      />
    );
  } else if (room && address) {
    body = <RoomImagePack room={room} stateKey={address.stateKey} />;
  }

  return (
    <Page>
      <PageHeader outlined={false} balance>
        <Box alignItems="Center" grow="Yes" gap="200">
          <Box alignItems="Inherit" grow="Yes" gap="200">
            <Chip
              size="500"
              radii="Pill"
              onClick={requestClose}
              before={<Icon size="100" src={Icons.ArrowLeft} />}
            >
              <Text size="T300">Emojis & Stickers</Text>
            </Chip>
          </Box>
          <Box shrink="No">
            <IconButton onClick={requestClose} variant="Surface">
              <Icon src={Icons.Cross} />
            </IconButton>
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent>{body}</PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
