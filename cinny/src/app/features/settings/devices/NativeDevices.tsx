import React, { FormEventHandler, useCallback, useState } from 'react';
import { Badge, Box, Button, Spinner, Text, color, config } from 'folds';
import { useTranslation } from 'react-i18next';
import type { NativeSession } from '../../../../client/nativeSession';
import { NativeOtherDevices } from './NativeOtherDevices';
import { NativeCurrentDevice } from './NativeCurrentDevice';
import { LocalBackup } from './LocalBackup';
import { requestOwnVerification } from '../../../../client/nativeVerification';
import { formatNativeError } from '../../../../client/nativeErrorText';
import { useNativeEncryptionState } from '../../../hooks/useNativeAccountData';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { InsetGroup, InsetItem, InsetRow, InsetSection, SettingsPage } from '../inset-list';
import { PasswordInput } from '../../../components/password-input';
import { CutoutCard } from '../../../components/cutout-card';
import { copyToClipboard } from '../../../utils/dom';
import { BreakWord } from '../../../styles/Text.css';
import type { BackendBootstrapResult, BackendPasswordAuth, BackendUiaInfo } from '../../../../client/rustBackend';

type NativeDevicesProps = {
  session: NativeSession;
  requestClose: () => void;
};

/**
 * Devices, encryption and key-recovery status on the native Rust backend:
 * displays `backend_encryption_state`, supports recovery unlock (`backend_recover`),
 * enabling recovery (`backend_enable_recovery`) and bootstrapping cross-signing
 * (`backend_bootstrap_cross_signing`), with clear notes for unsupported legacy items.
 */
export function NativeDevices({ session, requestClose }: NativeDevicesProps) {
  const { t } = useTranslation();
  const { data: enc, loading, error, refresh } = useNativeEncryptionState(session);

  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [enablePassphrase, setEnablePassphrase] = useState('');
  const [createdRecoveryKey, setCreatedRecoveryKey] = useState<string>();
  const [crossSigningPassword, setCrossSigningPassword] = useState('');
  const [crossSigningUia, setCrossSigningUia] = useState<BackendUiaInfo>();
  const [showRecoverForm, setShowRecoverForm] = useState(false);
  const [showEnableForm, setShowEnableForm] = useState(false);
  const [showBootstrapForm, setShowBootstrapForm] = useState(false);

  const [recoverState, runRecover] = useAsyncCallback<void, unknown, [string]>(
    useCallback(
      async (key: string) => {
        await session.recover(key);
        refresh();
      },
      [session, refresh]
    )
  );

  const [enableState, runEnable] = useAsyncCallback<string, unknown, [string | undefined]>(
    useCallback(
      async (passphrase?: string) => {
        const key = await session.enableRecovery(passphrase);
        refresh();
        return key;
      },
      [session, refresh]
    )
  );

  const [bootstrapState, runBootstrap] = useAsyncCallback<
    BackendBootstrapResult,
    unknown,
    [BackendPasswordAuth?]
  >(useCallback((auth?: BackendPasswordAuth) => session.bootstrapCrossSigning(auth), [session]));

  const [verifyState, runVerify] = useAsyncCallback<{ flowId: string }, unknown, []>(
    useCallback(() => requestOwnVerification(session), [session])
  );

  const recovering = recoverState.status === AsyncStatus.Loading;
  const enabling = enableState.status === AsyncStatus.Loading;
  const verifying = verifyState.status === AsyncStatus.Loading;
  const bootstrapping = bootstrapState.status === AsyncStatus.Loading;

  const handleRecoverSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const key = recoveryKeyInput.trim();
    if (!key || recovering) return;
    runRecover(key)
      .then(() => {
        setRecoveryKeyInput('');
        setShowRecoverForm(false);
      })
      .catch(() => undefined);
  };

  const handleEnableSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (enabling) return;
    const passphrase = enablePassphrase.trim() || undefined;
    runEnable(passphrase)
      .then((key) => {
        setCreatedRecoveryKey(key);
        setEnablePassphrase('');
        setShowEnableForm(false);
      })
      .catch(() => undefined);
  };

  const crossSigningSession = crossSigningUia?.session;
  const needsCrossSigningPassword = !!crossSigningSession &&
    crossSigningUia.flows.some((flow) => flow.stages?.length === 1 && flow.stages[0] === 'm.login.password');
  const handleBootstrapSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (bootstrapping || (needsCrossSigningPassword && !crossSigningPassword)) return;
    const auth = needsCrossSigningPassword
      ? { password: crossSigningPassword, session: crossSigningSession }
      : undefined;
    setCrossSigningPassword('');
    runBootstrap(auth)
      .then((result) => {
        if ('uia' in result) {
          setCrossSigningUia(result.uia);
          return;
        }
        setCrossSigningUia(undefined);
        setShowBootstrapForm(false);
        refresh();
      })
      .catch(() => undefined);
  };

  let backupServerText = 'Unknown';
  if (enc?.backupOnServer === true) backupServerText = 'Present on server';
  else if (enc?.backupOnServer === false) backupServerText = 'None on server';

  let crossSigningDesc = 'Cross-signing is not set up for this account.';
  let crossSigningVariant: 'Success' | 'Warning' | 'Secondary' = 'Secondary';
  let crossSigningLabel = 'Not set up';
  if (enc?.crossSigningComplete) {
    crossSigningDesc = 'Cross-signing keys are active and complete.';
    crossSigningVariant = 'Success';
    crossSigningLabel = 'Complete';
  } else if (enc?.crossSigning) {
    crossSigningDesc = 'Cross-signing is enabled, but some keys are missing on this device.';
    crossSigningVariant = 'Warning';
    crossSigningLabel = 'Incomplete';
  }

  let recoveryVariant: 'Success' | 'Warning' | 'Secondary' = 'Secondary';
  if (enc?.recovery === 'enabled') recoveryVariant = 'Success';
  else if (enc?.recovery === 'incomplete') recoveryVariant = 'Warning';

  return (
    <SettingsPage title={t('settings.devices.devices')} requestClose={requestClose}>
      <InsetSection title={t('settings.devices.security')}>
        <InsetGroup>
          <InsetRow
            title="Encryption & Recovery"
            description={
              session.capabilities.recovery
                ? 'Cross-signing, secret storage and key backup status from the native backend.'
                : 'Encryption recovery commands are not available on this backend.'
            }
            after={
              <Box gap="200" alignItems="Center">
                {enc && (
                  <Badge
                    variant={enc.deviceVerified ? 'Success' : 'Critical'}
                    fill="Solid"
                    size="500"
                  >
                    <Text size="L400">
                      {enc.deviceVerified
                        ? t('settings.verification.verified')
                        : t('settings.verification.unverified')}
                    </Text>
                  </Badge>
                )}
                <Button
                  size="300"
                  variant="Secondary"
                  fill="Soft"
                  radii="300"
                  disabled={loading}
                  before={loading && <Spinner size="100" variant="Secondary" />}
                  onClick={refresh}
                >
                  <Text size="B300">Refresh</Text>
                </Button>
              </Box>
            }
          >
            {error !== undefined && (
              <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                {formatNativeError(error)}
              </Text>
            )}
          </InsetRow>

          {enc && (
            <>
              {session.capabilities.verification && !enc.deviceVerified && (
                <InsetRow
                  title={t('nativeBackend.verification.title')}
                  description={t('nativeBackend.recovery.unverified')}
                  after={
                    <Button
                      size="300"
                      variant="Primary"
                      radii="300"
                      disabled={verifying}
                      before={verifying && <Spinner size="100" variant="Primary" fill="Solid" />}
                      onClick={() => runVerify().catch(() => undefined)}
                    >
                      <Text size="B300">
                        {verifying
                          ? t('nativeBackend.verification.requesting')
                          : t('nativeBackend.verification.request')}
                      </Text>
                    </Button>
                  }
                >
                  {verifyState.status === AsyncStatus.Error && (
                    <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                      {formatNativeError(
                        verifyState.error,
                        t('nativeBackend.verification.requestFailed')
                      )}
                    </Text>
                  )}
                </InsetRow>
              )}

              <InsetRow
                title="Cross-signing"
                description={crossSigningDesc}
                after={
                  <Box gap="200" alignItems="Center">
                    <Badge variant={crossSigningVariant} fill="Soft" size="400">
                      <Text size="L400">{crossSigningLabel}</Text>
                    </Badge>
                    {!enc.crossSigningComplete && session.capabilities.recovery && (
                      <Button
                        size="300"
                        variant="Secondary"
                        fill="Soft"
                        radii="300"
                        onClick={() => setShowBootstrapForm((v) => !v)}
                      >
                        <Text size="B300">Set up</Text>
                      </Button>
                    )}
                  </Box>
                }
              />

              {showBootstrapForm && (
                <InsetItem>
                  <Box as="form" onSubmit={handleBootstrapSubmit} direction="Column" gap="200">
                    <Text size="T200" priority="300">
                      {needsCrossSigningPassword
                        ? 'Enter your account password to continue.'
                        : 'Set up cross-signing for this account.'}
                    </Text>
                    <Box gap="200" alignItems="Center">
                      {needsCrossSigningPassword && (
                        <Box grow="Yes">
                          <PasswordInput
                            value={crossSigningPassword}
                            onChange={(evt) => setCrossSigningPassword(evt.currentTarget.value)}
                            placeholder="Account password"
                            size="400"
                            variant="Secondary"
                            radii="300"
                            readOnly={bootstrapping}
                            required
                          />
                        </Box>
                      )}
                      <Button
                        type="submit"
                        size="400"
                        variant="Primary"
                        radii="300"
                        disabled={bootstrapping || (needsCrossSigningPassword && !crossSigningPassword)}
                        before={bootstrapping && <Spinner size="100" variant="Primary" fill="Solid" />}
                      >
                        <Text size="B300">{needsCrossSigningPassword ? 'Continue' : 'Set up'}</Text>
                      </Button>
                    </Box>
                    {crossSigningUia && (
                      <Text size="T200" style={{ color: color.Critical.Main }}>
                        {needsCrossSigningPassword
                          ? crossSigningUia.error
                          : 'This sign-in method is unavailable for cross-signing.'}
                      </Text>
                    )}
                    {bootstrapState.status === AsyncStatus.Error && (
                      <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                        {formatNativeError(bootstrapState.error)}
                      </Text>
                    )}
                  </Box>
                </InsetItem>
              )}

              <InsetRow
                title="Key backup"
                description={`Server backup: ${backupServerText}`}
                after={
                  <Badge
                    variant={enc.backup === 'enabled' ? 'Success' : 'Secondary'}
                    fill="Soft"
                    size="400"
                  >
                    <Text size="L400">{enc.backup}</Text>
                  </Badge>
                }
              />

              <InsetRow
                title="Recovery (Secret Storage)"
                description="Unlock existing encrypted message history or enable a new recovery key."
                after={
                  <Box gap="200" alignItems="Center">
                    <Badge variant={recoveryVariant} fill="Soft" size="400">
                      <Text size="L400">{enc.recovery}</Text>
                    </Badge>
                    {session.capabilities.recovery && (
                      <>
                        <Button
                          size="300"
                          variant="Secondary"
                          fill="Soft"
                          radii="300"
                          onClick={() => {
                            setShowRecoverForm((v) => !v);
                            setShowEnableForm(false);
                          }}
                        >
                          <Text size="B300">Unlock</Text>
                        </Button>
                        {enc.recovery !== 'enabled' && (
                          <Button
                            size="300"
                            variant="Primary"
                            radii="300"
                            onClick={() => {
                              setShowEnableForm((v) => !v);
                              setShowRecoverForm(false);
                            }}
                          >
                            <Text size="B300">Enable</Text>
                          </Button>
                        )}
                      </>
                    )}
                  </Box>
                }
              />

              {showRecoverForm && (
                <InsetItem>
                  <Box as="form" onSubmit={handleRecoverSubmit} direction="Column" gap="200">
                    <Text size="T200" priority="300">
                      Enter your recovery key or recovery passphrase to unlock encrypted history.
                    </Text>
                    <Box gap="200" alignItems="Center">
                      <Box grow="Yes">
                        <PasswordInput
                          required
                          value={recoveryKeyInput}
                          onChange={(evt) => setRecoveryKeyInput(evt.currentTarget.value)}
                          placeholder="Recovery key or passphrase"
                          size="400"
                          variant="Secondary"
                          radii="300"
                          readOnly={recovering}
                        />
                      </Box>
                      <Button
                        type="submit"
                        size="400"
                        variant="Primary"
                        radii="300"
                        disabled={recovering || !recoveryKeyInput.trim()}
                        before={recovering && <Spinner size="100" variant="Primary" fill="Solid" />}
                      >
                        <Text size="B300">Unlock</Text>
                      </Button>
                    </Box>
                    {recoverState.status === AsyncStatus.Error && (
                      <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                        {formatNativeError(recoverState.error)}
                      </Text>
                    )}
                  </Box>
                </InsetItem>
              )}

              {showEnableForm && (
                <InsetItem>
                  <Box as="form" onSubmit={handleEnableSubmit} direction="Column" gap="200">
                    <Text size="T200" priority="300">
                      Optionally protect the new recovery key with a passphrase.
                    </Text>
                    <Box gap="200" alignItems="Center">
                      <Box grow="Yes">
                        <PasswordInput
                          value={enablePassphrase}
                          onChange={(evt) => setEnablePassphrase(evt.currentTarget.value)}
                          placeholder="Optional passphrase"
                          size="400"
                          variant="Secondary"
                          radii="300"
                          readOnly={enabling}
                        />
                      </Box>
                      <Button
                        type="submit"
                        size="400"
                        variant="Primary"
                        radii="300"
                        disabled={enabling}
                        before={enabling && <Spinner size="100" variant="Primary" fill="Solid" />}
                      >
                        <Text size="B300">Enable recovery</Text>
                      </Button>
                    </Box>
                    {enableState.status === AsyncStatus.Error && (
                      <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                        {formatNativeError(enableState.error)}
                      </Text>
                    )}
                  </Box>
                </InsetItem>
              )}

              {createdRecoveryKey && (
                <InsetItem>
                  <CutoutCard style={{ padding: config.space.S300 }} variant="Success">
                    <Box direction="Column" gap="200">
                      <Text size="L400">Save your new recovery key</Text>
                      <Text size="T200" className={BreakWord}>
                        <code>{createdRecoveryKey}</code>
                      </Text>
                      <Box gap="200">
                        <Button
                          size="300"
                          variant="Success"
                          radii="300"
                          onClick={() => copyToClipboard(createdRecoveryKey)}
                        >
                          <Text size="B300">Copy key</Text>
                        </Button>
                        <Button
                          size="300"
                          variant="Secondary"
                          fill="Soft"
                          radii="300"
                          onClick={() => setCreatedRecoveryKey(undefined)}
                        >
                          <Text size="B300">Done</Text>
                        </Button>
                      </Box>
                    </Box>
                  </CutoutCard>
                </InsetItem>
              )}
            </>
          )}
        </InsetGroup>
      </InsetSection>

      <InsetSection title={t('settings.devices.thisDevice')}>
        <NativeCurrentDevice session={session} />
      </InsetSection>

      <NativeOtherDevices session={session} />

      <LocalBackup />
    </SettingsPage>
  );
}
