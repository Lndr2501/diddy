import React, { ReactNode } from 'react';
import { Box, Button, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { TitleBar, useHasCustomTitleBar } from '../../../components/titlebar';
import * as titleBarCss from '../../../components/titlebar/TitleBar.css';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { leaveNativeBackend } from '../../../../client/nativeBackend';

function NativeBar() {
  const { t } = useTranslation();
  const session = useNativeSession();
  const userId = session?.identity()?.userId;
  return (
    <Box
      shrink="No"
      alignItems="Center"
      gap="300"
      style={{ padding: `${config.space.S200} ${config.space.S300}` }}
    >
      <Text size="L400">{t('nativeBackend.bar.badge')}</Text>
      {userId && (
        <Text size="T200" priority="300">
          {t('nativeBackend.bar.signedInAs', { userId })}
        </Text>
      )}
      <Box grow="Yes" />
      <Button variant="Secondary" fill="Soft" size="300" onClick={leaveNativeBackend}>
        <Text size="B300">{t('nativeBackend.switchBack')}</Text>
      </Button>
      <Button
        variant="Secondary"
        fill="Soft"
        size="300"
        onClick={() => {
          session?.logout().catch(() => undefined);
        }}
      >
        <Text size="B300">{t('nativeBackend.bar.logout')}</Text>
      </Button>
    </Box>
  );
}

/** The shell around the native routes: a bar with the way back, and the routed area below. */
export function NativeClientLayout({ children }: { children: ReactNode }) {
  const hasTitleBar = useHasCustomTitleBar();
  const content = (
    <Box grow="Yes" direction="Column">
      <NativeBar />
      <Box grow="Yes">{children}</Box>
    </Box>
  );
  if (!hasTitleBar) return <Box grow="Yes">{content}</Box>;
  return (
    <Box grow="Yes" direction="Column">
      <TitleBar />
      <Box grow="Yes" className={titleBarCss.ClientLayoutContent}>
        {content}
      </Box>
    </Box>
  );
}
