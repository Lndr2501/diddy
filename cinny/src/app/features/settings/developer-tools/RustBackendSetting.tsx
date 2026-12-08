import React, { useEffect, useState } from 'react';
import { Button, Switch, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { InsetRow } from '../inset-list';
import {
  getNativeOptIn,
  getNativeSession,
  isNativeBackend,
  restartApp,
  setNativeOptIn,
} from '../../../../client/nativeBackend';

/**
 * "Rust backend (experimental)": runs Matrix through the native sidecar (matrix-rust-sdk) instead of
 * matrix-js-sdk. Only where the desktop shell has the sidecar; read at start, so a change shows the
 * restart hint (nativeBoot.ts).
 */
export function RustBackendSetting() {
  const { t } = useTranslation();
  const [enabled, setEnabled] = useState(getNativeOptIn);
  const [available, setAvailable] = useState(isNativeBackend);
  useEffect(() => {
    let mounted = true;
    getNativeSession().probe().then((support) => {
      if (mounted) setAvailable(support.available);
    });
    return () => {
      mounted = false;
    };
  }, []);
  if (!available) return null;

  const change = (value: boolean) => {
    setNativeOptIn(value);
    setEnabled(value);
  };
  const pending = enabled !== isNativeBackend();

  return (
    <InsetRow
      title={t('nativeBackend.setting.title')}
      description={
        pending
          ? `${t('nativeBackend.setting.description')} ${t('nativeBackend.setting.restartHint')}`
          : t('nativeBackend.setting.description')
      }
      after={
        <>
          {pending && (
            <Button variant="Secondary" fill="Soft" size="300" onClick={restartApp}>
              <Text size="B300">{t('nativeBackend.setting.restartNow')}</Text>
            </Button>
          )}
          <Switch variant="Primary" value={enabled} onChange={change} />
        </>
      }
    />
  );
}
