import React, { useMemo } from 'react';
import { Avatar, AvatarFallback, AvatarImage, Button, Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useUserImagePack } from '../../../hooks/useImagePacks';
import { ImagePack, ImageUsage, PackContent } from '../../../plugins/custom-emoji';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { useAccountData } from '../../../hooks/useAccountData';
import { useMxcUrl } from '../../../plugins/diddy/media';
import { USER_PACK_TYPE } from '../../../../client/nativeImagePacks';
import type { NativeSession } from '../../../../client/nativeSession';
import { InsetGroup, InsetRow, InsetSection } from '../inset-list';
import * as sheetCss from '../../../components/sheet/Sheet.css';

type UserPackProps = {
  onViewPack: (imagePack: ImagePack) => void;
};

function UserPackView({
  userPack,
  userId,
  onViewPack,
}: {
  userPack: ImagePack | undefined;
  userId: string;
  onViewPack: (imagePack: ImagePack) => void;
}) {
  const { t } = useTranslation();
  const avatarMxc = userPack?.getAvatarUrl(ImageUsage.Emoticon);
  const avatarUrl = useMxcUrl(avatarMxc);

  const handleView = () => {
    if (userPack) {
      onViewPack(userPack);
    } else {
      const defaultPack = new ImagePack(userId, {}, undefined);
      onViewPack(defaultPack);
    }
  };

  return (
    <InsetSection title={t('settings.userPack.defaultPack')}>
      <InsetGroup>
        <InsetRow
          title={userPack?.meta.name ?? t('settings.userPack.unknown')}
          description={userPack?.meta.attribution}
          before={
            <Avatar size="300" radii="300">
              {avatarUrl ? (
                <AvatarImage style={{ objectFit: 'contain' }} src={avatarUrl} />
              ) : (
                <AvatarFallback>
                  <Icon size="400" src={Icons.Sticker} filled />
                </AvatarFallback>
              )}
            </Avatar>
          }
          after={
            <Button
              className={sheetCss.Pill}
              variant="Secondary"
              fill="Soft"
              size="300"
              radii="Pill"
              onClick={handleView}
            >
              <Text size="B300">{t('settings.userPack.view')}</Text>
            </Button>
          }
        />
      </InsetGroup>
    </InsetSection>
  );
}

function NativeUserPack({
  session,
  onViewPack,
}: UserPackProps & { session: NativeSession }) {
  const userId = session.identity()?.userId ?? '';
  const event = useAccountData(USER_PACK_TYPE);
  const content = event?.getContent<PackContent>();
  const userPack = useMemo(
    () => (content ? new ImagePack(userId, content, undefined) : undefined),
    [userId, content]
  );
  return <UserPackView userPack={userPack} userId={userId} onViewPack={onViewPack} />;
}

function JsUserPack({ onViewPack }: UserPackProps) {
  const mx = useMatrixClient();
  const userPack = useUserImagePack();
  return <UserPackView userPack={userPack} userId={mx.getUserId() ?? ''} onViewPack={onViewPack} />;
}

export function UserPack({ onViewPack }: UserPackProps) {
  const nativeSession = useNativeSession();
  if (nativeSession) return <NativeUserPack session={nativeSession} onViewPack={onViewPack} />;
  return <JsUserPack onViewPack={onViewPack} />;
}
