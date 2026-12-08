import React, { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Box, Button, Spinner, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { SplashScreen } from '../../../components/splash-screen';
import { MatrixSessionProvider } from '../../../hooks/useMatrixSession';
import { clientDefaultServer, useClientConfig } from '../../../hooks/useClientConfig';
import { getFallbackSession } from '../../../state/sessions';
import { diag } from '../../../plugins/diagnostics';
import { getNativeSession, leaveNativeBackend } from '../../../../client/nativeBackend';
import {
  NativeBootStep,
  planNativeBoot,
  readNativeIdentity,
  writeNativeIdentity,
  clearNativeIdentity,
} from '../../../../client/nativeBoot';
import { asNativeError } from '../../../../client/nativeBackendError';
import { NativeLoginForm, NativeLoginValues } from './NativeLoginForm';

type Phase =
  | { name: 'probing' }
  | { name: 'unavailable'; reason?: string }
  | { name: 'restoring' }
  | { name: 'restore_failed'; message: string; homeserver: string; userId: string }
  | { name: 'login'; homeserver: string; userId: string; keepJs: boolean; error?: string }
  | { name: 'ready' };

function Centered({ children }: { children: ReactNode }) {
  return (
    <SplashScreen>
      <Box
        direction="Column"
        grow="Yes"
        alignItems="Center"
        justifyContent="Center"
        gap="400"
        style={{ padding: config.space.S400 }}
      >
        {children}
      </Box>
    </SplashScreen>
  );
}

/**
 * Boots the app on the native session (opt-in "Rust backend", issue #317) in place of
 * `ClientRoot`: restores the stored native session or logs in as a new device, and provides it as
 * `useMatrixSession()` / `useNativeSession()`. The matrix-js-sdk client is never created, so there
 * is no `MatrixClientProvider` below: areas that need it show `NativeUnavailable`.
 */
export function NativeClientRoot({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const clientConfig = useClientConfig();
  const session = getNativeSession();
  const [phase, setPhase] = useState<Phase>({ name: 'probing' });
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  const loginPhase = useCallback(
    (step: Extract<NativeBootStep, { screen: 'login' }>, error?: string): Phase => ({
      name: 'login',
      homeserver: step.homeserver ?? clientDefaultServer(clientConfig),
      userId: step.userId ?? '',
      keepJs: step.keepJs,
      error,
    }),
    [clientConfig]
  );

  const restore = useCallback(
    async (homeserver: string, userId: string) => {
      setPhase({ name: 'restoring' });
      try {
        const identity = await session.restore(homeserver, userId);
        writeNativeIdentity(window.localStorage, identity);
        setPhase({ name: 'ready' });
      } catch (err) {
        setPhase({
          name: 'restore_failed',
          message: asNativeError(err).message,
          homeserver,
          userId,
        });
      }
    },
    [session]
  );

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    diag('backend: rust (opt-in)');
    session.probe().then((support) => {
      const js = getFallbackSession();
      const step = planNativeBoot({
        available: support.available,
        reason: support.reason,
        stored: readNativeIdentity(window.localStorage),
        js: js ? { userId: js.userId, baseUrl: js.baseUrl } : undefined,
      });
      if (step.screen === 'unavailable') {
        diag(`backend: rust unavailable (${step.reason ?? 'unknown'})`);
        setPhase({ name: 'unavailable', reason: step.reason });
      } else if (step.screen === 'restore') {
        restore(step.homeserver, step.userId);
      } else {
        setPhase(loginPhase(step));
      }
    });
  }, [session, restore, loginPhase]);

  // The session ended under a running app (logout, revoked token): the stored identity is dead.
  useEffect(
    () =>
      session.subscribe((event) => {
        if (event.type !== 'state' || event.state !== 'signed_out') return;
        clearNativeIdentity(window.localStorage);
        setPhase(
          loginPhase({
            screen: 'login',
            homeserver: session.identity()?.homeserver,
            userId: session.identity()?.userId,
            keepJs: false,
          })
        );
      }),
    [session, loginPhase]
  );

  const login = async (values: NativeLoginValues) => {
    setBusy(true);
    try {
      const identity = await session.login(
        values.homeserver,
        values.user,
        values.password,
        'Diddy'
      );
      writeNativeIdentity(window.localStorage, identity);
      setPhase({ name: 'ready' });
    } catch (err) {
      setPhase((prev) =>
        prev.name === 'login' ? { ...prev, error: asNativeError(err).message } : prev
      );
    } finally {
      setBusy(false);
    }
  };

  const back = (
    <Button variant="Secondary" fill="Soft" onClick={leaveNativeBackend}>
      <Text size="B400">{t('nativeBackend.switchBack')}</Text>
    </Button>
  );

  switch (phase.name) {
    case 'ready':
      return <MatrixSessionProvider value={session}>{children}</MatrixSessionProvider>;
    case 'login':
      return (
        <Centered>
          <NativeLoginForm
            homeserver={phase.homeserver}
            user={phase.userId}
            keepJs={phase.keepJs}
            error={phase.error}
            busy={busy}
            onSubmit={login}
            onUseStandard={leaveNativeBackend}
          />
        </Centered>
      );
    case 'unavailable':
      return (
        <Centered>
          <Text size="H3" align="Center">
            {t('nativeBackend.boot.unavailableTitle')}
          </Text>
          <Text align="Center" priority="400">
            {t('nativeBackend.boot.unavailableText', { reason: phase.reason ?? 'unknown' })}
          </Text>
          {back}
        </Centered>
      );
    case 'restore_failed':
      return (
        <Centered>
          <Text size="H3" align="Center">
            {t('nativeBackend.boot.restoreFailedTitle')}
          </Text>
          <Text align="Center" priority="400">
            {phase.message}
          </Text>
          <Box gap="200" wrap="Wrap" justifyContent="Center">
            <Button variant="Primary" onClick={() => restore(phase.homeserver, phase.userId)}>
              <Text size="B400">{t('nativeBackend.boot.retry')}</Text>
            </Button>
            <Button
              variant="Secondary"
              onClick={() =>
                setPhase(
                  loginPhase({
                    screen: 'login',
                    homeserver: phase.homeserver,
                    userId: phase.userId,
                    keepJs: false,
                  })
                )
              }
            >
              <Text size="B400">{t('nativeBackend.boot.loginAgain')}</Text>
            </Button>
            {back}
          </Box>
        </Centered>
      );
    default:
      return (
        <Centered>
          <Spinner variant="Secondary" size="600" />
          <Text>
            {phase.name === 'restoring'
              ? t('nativeBackend.boot.restoring')
              : t('nativeBackend.boot.probing')}
          </Text>
          {back}
        </Centered>
      );
  }
}
