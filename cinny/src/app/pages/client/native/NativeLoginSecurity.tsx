import React, { FormEvent, useEffect, useRef, useState } from 'react';
import { Box, Button, Spinner, Text, color, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { recoveryStep } from '../../../../client/nativeMigration';
import type { NativeSession } from '../../../../client/nativeSession';
import { Modal500 } from '../../../components/Modal500';
import { PasswordInput } from '../../../components/password-input';
import { useNativeEncryptionState } from '../../../hooks/useNativeAccountData';
import { BreakWord } from '../../../styles/Text.css';

type RecoveryAction = 'recover' | 'enable';

export function NativeLoginSecurity({
  session,
  freshLogin,
}: {
  session: NativeSession;
  freshLogin: boolean;
}) {
  const { t } = useTranslation();
  const {
    data: encryption,
    loading,
    error: stateError,
    refresh,
  } = useNativeEncryptionState(session);
  const [dialog, setDialog] = useState<RecoveryAction | null>();
  const [generatedKey, setGeneratedKey] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const submitting = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const step = encryption ? recoveryStep(encryption) : 'wait';
  const action =
    dialog === undefined && freshLogin && step === 'enter_recovery_key' ? 'recover' : dialog;

  // The SDK starts up in an unknown recovery state. Allow chat immediately, and check again after
  // initialization even if the account received no room keys or relevant sync events.
  useEffect(() => {
    if (step !== 'wait' || loading || stateError || !encryption) return undefined;
    const timer = window.setTimeout(refresh, 5000);
    return () => window.clearTimeout(timer);
  }, [step, loading, stateError, encryption, refresh]);

  const close = () => {
    if (submitting.current || generatedKey) return;
    setDialog(null);
    setFailed(false);
  };
  const submit = async (operation: RecoveryAction) => {
    if (submitting.current) return;
    const input = inputRef.current;
    const key = input?.value ?? '';
    if (operation === 'recover' && !key.trim()) return;
    if (input) input.value = '';
    // Keep an automatically opened dialog mounted while backend state changes under the request.
    setDialog(operation);
    submitting.current = true;
    setBusy(true);
    setFailed(false);
    try {
      if (operation === 'recover') {
        await session.recover(key);
        setDialog(null);
      } else {
        setGeneratedKey(await session.enableRecovery());
      }
    } catch {
      setFailed(true);
      refresh();
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  if (!action) return null;

  return (
    <Modal500 requestClose={close}>
      <Box
        as="form"
        direction="Column"
        gap="300"
        role="dialog"
        aria-modal="true"
        aria-labelledby="native-recovery-title"
        style={{ padding: config.space.S400 }}
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          if (!generatedKey) submit(action);
        }}
      >
        <Text id="native-recovery-title" size="H4">
          {t(
            action === 'recover'
              ? 'nativeBackend.recovery.restore'
              : 'nativeBackend.recovery.enable'
          )}
        </Text>
        {generatedKey ? (
          <>
            <Text>{t('nativeBackend.recovery.saveKey')}</Text>
            <Text className={BreakWord} style={{ userSelect: 'text' }}>
              {generatedKey}
            </Text>
            <Button
              type="button"
              variant="Primary"
              onClick={() => {
                setGeneratedKey(undefined);
                setDialog(null);
              }}
            >
              <Text size="B400">{t('nativeBackend.recovery.keySaved')}</Text>
            </Button>
          </>
        ) : (
          <>
            <Text>
              {t(
                action === 'recover'
                  ? 'nativeBackend.recovery.restoreHelp'
                  : 'nativeBackend.recovery.enableHelp'
              )}
            </Text>
            {action === 'recover' && (
              <PasswordInput
                ref={inputRef}
                size="500"
                aria-label={t('nativeBackend.recovery.keyLabel')}
                autoComplete="off"
                disabled={busy}
                required
              />
            )}
            {failed && (
              <Text role="alert" style={{ color: color.Critical.Main }}>
                {t(
                  action === 'recover'
                    ? 'nativeBackend.recovery.restoreFailed'
                    : 'nativeBackend.recovery.enableFailed'
                )}
              </Text>
            )}
            {busy && (
              <Box gap="200" alignItems="Center" role="status">
                <Spinner size="300" variant="Secondary" />
                <Text size="T300">
                  {t(
                    action === 'recover'
                      ? 'nativeBackend.recovery.restoring'
                      : 'nativeBackend.recovery.enabling'
                  )}
                </Text>
              </Box>
            )}
            <Box gap="200" wrap="Wrap" justifyContent="End">
              <Button type="button" variant="Secondary" fill="Soft" disabled={busy} onClick={close}>
                <Text size="B400">{t('nativeBackend.recovery.skip')}</Text>
              </Button>
              <Button type="submit" variant="Primary" disabled={busy}>
                <Text size="B400">
                  {t(
                    action === 'recover'
                      ? 'nativeBackend.recovery.restore'
                      : 'nativeBackend.recovery.enable'
                  )}
                </Text>
              </Button>
            </Box>
          </>
        )}
      </Box>
    </Modal500>
  );
}
