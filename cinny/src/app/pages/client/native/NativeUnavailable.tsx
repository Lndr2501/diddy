import React from 'react';
import { Box, Button, Icon, Icons, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { Page, PageHero, PageHeroSection } from '../../../components/page';
import { leaveNativeBackend } from '../../../../client/nativeBackend';

type NativeUnavailableProps = {
  /** The already translated name of the area ("Rooms", "Explore", ...). */
  area: string;
};

/**
 * What an area shows that still needs the matrix-js-sdk client. Routes and panels of the native
 * shell render it until their native version lands (nativeRoutes.tsx); the way back is one click.
 */
export function NativeUnavailable({ area }: NativeUnavailableProps) {
  const { t } = useTranslation();
  return (
    <Page>
      <Box
        grow="Yes"
        style={{ padding: config.space.S400 }}
        alignItems="Center"
        justifyContent="Center"
      >
        <PageHeroSection>
          <PageHero
            icon={<Icon size="600" src={Icons.Info} />}
            title={t('nativeBackend.unavailable.title', { area })}
            subTitle={t('nativeBackend.unavailable.text')}
          >
            <Button variant="Primary" onClick={leaveNativeBackend}>
              <Text size="B400">{t('nativeBackend.switchBack')}</Text>
            </Button>
          </PageHero>
        </PageHeroSection>
      </Box>
    </Page>
  );
}
