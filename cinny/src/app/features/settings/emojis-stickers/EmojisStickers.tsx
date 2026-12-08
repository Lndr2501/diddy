import React, { useState } from 'react';
import { GlobalPacks } from './GlobalPacks';
import { UserPack } from './UserPack';
import { ImagePack } from '../../../plugins/custom-emoji';
import { ImagePackView } from '../../../components/image-pack-view';
import { InsetGroup, InsetRow, InsetSection, SettingsPage } from '../inset-list';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { useTranslation } from 'react-i18next';

type EmojisStickersProps = {
  requestClose: () => void;
};
export function EmojisStickers({ requestClose }: EmojisStickersProps) {
  const { t } = useTranslation();
  const nativeSession = useNativeSession();
  const [imagePack, setImagePack] = useState<ImagePack>();

  if (nativeSession) {
    return (
      <SettingsPage title={t('settings.emojisStickers.emojisStickers')} requestClose={requestClose}>
        <InsetSection title={t('settings.emojisStickers.emojisStickers')}>
          <InsetGroup>
            <InsetRow description="Custom emoji and sticker packs are not yet supported on the native backend." />
          </InsetGroup>
        </InsetSection>
      </SettingsPage>
    );
  }

  const handleImagePackViewClose = () => {
    setImagePack(undefined);
  };

  if (imagePack) {
    return <ImagePackView address={imagePack.address} requestClose={handleImagePackViewClose} />;
  }

  return (
    <SettingsPage title={t('settings.emojisStickers.emojisStickers')} requestClose={requestClose}>
      <UserPack onViewPack={setImagePack} />
      <GlobalPacks onViewPack={setImagePack} />
    </SettingsPage>
  );
}
