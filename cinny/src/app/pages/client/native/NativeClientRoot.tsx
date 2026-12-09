import React, { ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Provider as JotaiProvider } from 'jotai';
import { Box, Button, Spinner, Text, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { SplashScreen } from '../../../components/splash-screen';
import { AuthRouteThemeManager } from '../../ThemeManager';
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
import { NativeClientLayout } from './NativeClientLayout';
import type { SessionIdentity } from '../../../../client/matrixSession';

type Phase =
  | { name: 'probing' }
  | { name: 'unavailable'; reason?: string }
  | { name: 'restoring' }
  | { name: 'restore_failed'; message: string; homeserver: string; userId: string }
  | {
      name: 'login';
      homeserver: string;
      userId: string;
      keepJs: boolean;
      reauth?: boolean;
      error?: string;
    }
  | { name: 'ready'; freshLogin: boolean };

/*
 * The native shell has no `ClientRoot`/`Router.tsx`, so it must provide the theme itself: body
 * classes plus the `useTheme()` context that the timeline, composer, plugins and calls read.
 * Each branch below sits inside the Jotai store whose settings it reads (the ready branch inside
 * the per-session store), so a theme change in the settings reaches the theme manager.
 */
function Centered({ children }: { children: ReactNode }) {
  return (
    <AuthRouteThemeManager>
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
    </AuthRouteThemeManager>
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
  const subscribe = useCallback((notify: () => void) => session.subscribe(notify), [session]);
  const currentSession = useSyncExternalStore(
    subscribe,
    () => session.activeGeneration() ?? session.getState()
  );
  const [phase, setPhase] = useState<Phase>({ name: 'probing' });
  const [busy, setBusy] = useState(false);
  const started = useRef(false);
  const busyRef = useRef(false);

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
        if (session.getState() !== 'reauth_required' && session.getState() !== 'signed_out') {
          writeNativeIdentity(window.localStorage, identity);
          setPhase({ name: 'ready', freshLogin: false });
        }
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
      } else if (step.screen === 'reauthenticate') {
        setPhase({
          name: 'login',
          homeserver: step.homeserver,
          userId: step.userId,
          keepJs: false,
          reauth: true,
        });
      } else {
        setPhase(loginPhase(step));
      }
    });
  }, [session, restore, loginPhase]);

  // A soft logout leaves the saved identity in place for same-device authentication.
  useEffect(
    () =>
      session.subscribe((event) => {
        if (event.type === 'stopped' && event.reason === 'soft_logout') {
          const identity = session.identity();
          if (identity) {
            writeNativeIdentity(window.localStorage, { ...identity, reauth: true });
            setPhase({ name: 'login', ...identity, keepJs: false, reauth: true });
          }
          return;
        }
        if (event.type !== 'state' || event.state !== 'signed_out' || busyRef.current) return;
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

  const completeLogin = async (startLogin: () => Promise<SessionIdentity>, reauth = false) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setPhase((prev) => (prev.name === 'login' ? { ...prev, error: undefined } : prev));
    try {
      const identity = await startLogin();
      const state = session.getState();
      if (state === 'signed_out') {
        clearNativeIdentity(window.localStorage);
        setPhase((prev) => (prev.name === 'login' ? { ...prev, error: t('nativeBackend.login.rejected') } : prev));
      } else if (state !== 'reauth_required') {
        writeNativeIdentity(window.localStorage, identity);
        setPhase({ name: 'ready', freshLogin: !reauth });
      }
    } catch (err) {
      const error = t(
        asNativeError(err).code === 'auth_failed'
          ? 'nativeBackend.login.rejected'
          : 'nativeBackend.login.failed'
      );
      setPhase((prev) => (prev.name === 'login' ? { ...prev, error } : prev));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const login = ({ homeserver, user, password }: NativeLoginValues) =>
    phase.name === 'login' && phase.reauth
      ? completeLogin(() => session.reauthenticate(phase.homeserver, phase.userId, { password }), true)
      : completeLogin(() => session.login(homeserver, user, password, 'Diddy'));

  const back = (
    <Button variant="Secondary" fill="Soft" onClick={leaveNativeBackend}>
      <Text size="B400">{t('nativeBackend.switchBack')}</Text>
    </Button>
  );

  switch (phase.name) {
    case 'ready': {
      if (typeof currentSession !== 'number') {
        const identity = session.identity();
        return (
          <Centered>
            {currentSession === 'starting' ? (
              <>
                <Spinner variant="Secondary" size="600" />
                <Text>{t('nativeBackend.boot.restoring')}</Text>
              </>
            ) : (
              <Text>{t('nativeBackend.boot.restoreFailedTitle')}</Text>
            )}
            {identity && currentSession !== 'starting' && (
              <Button variant="Primary" onClick={() => restore(identity.homeserver, identity.userId)}>
                <Text size="B400">{t('nativeBackend.boot.retry')}</Text>
              </Button>
            )}
            {back}
          </Centered>
        );
      }
      return (
        <MatrixSessionProvider value={session}>
          <JotaiProvider key={currentSession}>
            <AuthRouteThemeManager>
              <NativeClientLayout freshLogin={phase.freshLogin}>{children}</NativeClientLayout>
            </AuthRouteThemeManager>
          </JotaiProvider>
        </MatrixSessionProvider>
      );
    }
    case 'login':
      return (
        <Centered>
          <NativeLoginForm
            key={phase.reauth ? 'reauth' : 'login'}
            session={session}
            homeserver={phase.homeserver}
            user={phase.userId}
            keepJs={phase.keepJs}
            reauth={phase.reauth}
            error={phase.error}
            busy={busy}
            onSubmit={login}
            onSsoLogin={(homeserver, token) =>
              phase.reauth
                ? completeLogin(() => session.reauthenticate(phase.homeserver, phase.userId, { token }), true)
                : completeLogin(() => session.loginWithToken(homeserver, token, 'Diddy'))
            }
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
