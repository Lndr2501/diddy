import React, { FormEventHandler, useEffect, useRef, useState } from 'react';
import { Box, Button, Input, Spinner, Text, color, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { PasswordInput } from '../../../components/password-input';
import { invoke, isElectronShell } from '../../../plugins/tauri';
import type { NativeSession } from '../../../../client/nativeSession';
import type { BackendLoginFlows } from '../../../../client/rustBackend';

export type NativeLoginValues = { homeserver: string; user: string; password: string };

type NativeLoginFormProps = {
  session: NativeSession;
  homeserver: string;
  user: string;
  /** The JS session of this account stays untouched next to the new native device. */
  keepJs: boolean;
  reauth?: boolean;
  error?: string;
  busy: boolean;
  onSubmit: (values: NativeLoginValues) => void;
  onSsoLogin: (homeserver: string, token: string) => Promise<void>;
  onUseStandard: () => void;
};

export function NativeLoginForm({
  session,
  homeserver,
  user,
  keepJs,
  reauth = false,
  error,
  busy,
  onSubmit,
  onSsoLogin,
  onUseStandard,
}: NativeLoginFormProps) {
  const { t } = useTranslation();
  const [server, setServer] = useState(homeserver);
  const [name, setName] = useState(user);
  const [password, setPassword] = useState('');
  const [discovery, setDiscovery] = useState<{ server: string; flows?: BackendLoginFlows }>();
  const [sso, setSso] = useState<'waiting' | 'failed'>();
  const browserAttempt = useRef<object>();
  const canDiscover = isElectronShell() && session.capabilities.sso;
  const serverName = server.trim();
  const currentDiscovery = discovery?.server === serverName ? discovery : undefined;
  const flows = currentDiscovery?.flows;
  const hasPassword = !flows || flows.flows.includes('m.login.password');
  const hasSso = flows?.flows.includes('m.login.sso') && flows.flows.includes('m.login.token');
  const waiting = sso === 'waiting';

  useEffect(() => {
    if (!canDiscover || !serverName) return undefined;
    let active = true;
    const timer = window.setTimeout(() => {
      session.loginFlows(serverName).then(
        (result) => {
          if (active) setDiscovery({ server: serverName, flows: result });
        },
        () => {
          if (active) setDiscovery({ server: serverName });
        }
      );
    }, 350);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [canDiscover, serverName, session]);

  useEffect(
    () => () => {
      if (!browserAttempt.current) return;
      browserAttempt.current = undefined;
      invoke('native_sso_cancel').catch(() => undefined);
    },
    []
  );

  const startSso = async (result: BackendLoginFlows, provider?: string) => {
    if (busy || browserAttempt.current) return;
    const attempt = {};
    browserAttempt.current = attempt;
    setPassword('');
    setSso('waiting');
    let token: string | null;
    try {
      token = await invoke<string | null>('native_sso_start', {
        homeserver: result.homeserver,
        provider,
      });
    } catch {
      if (browserAttempt.current === attempt) {
        browserAttempt.current = undefined;
        setSso('failed');
      }
      return;
    }
    if (browserAttempt.current !== attempt) return;
    browserAttempt.current = undefined;
    setSso(undefined);
    if (token) await onSsoLogin(result.homeserver, token);
  };

  const cancelSso = () => {
    // Keep the attempt active until the desktop shell confirms its listener has closed.
    invoke('native_sso_cancel').catch(() => undefined);
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (
      busy ||
      browserAttempt.current ||
      !hasPassword ||
      !serverName ||
      !name.trim() ||
      !password
    ) {
      return;
    }
    setPassword('');
    setSso(undefined);
    onSubmit({ homeserver: flows?.homeserver ?? serverName, user: name.trim(), password });
  };

  return (
    <Box
      as="form"
      direction="Column"
      gap="400"
      style={{ width: '100%', maxWidth: 420, padding: config.space.S400 }}
      onSubmit={handleSubmit}
    >
      <Text size="H3">{t('nativeBackend.login.title')}</Text>
      <Text priority="400">
        {t(reauth ? 'nativeBackend.login.reauth' : keepJs ? 'nativeBackend.login.newDevice' : 'nativeBackend.login.hint')}
      </Text>
      <Box direction="Column" gap="100">
        <Text as="label" htmlFor="native-homeserver" size="L400">
          {t('nativeBackend.login.homeserver')}
        </Text>
        <Input
          id="native-homeserver"
          name="homeserver"
          value={server}
          onChange={(evt) => setServer(evt.currentTarget.value)}
          readOnly={reauth}
          variant="Background"
          size="500"
          disabled={busy || waiting}
          required
        />
      </Box>
      {canDiscover && serverName && !waiting && !busy && (
        <Text size="T300" priority="400" role="status">
          {!currentDiscovery && t('nativeBackend.login.checking')}
          {currentDiscovery && !flows && t('nativeBackend.login.discoveryFailed')}
          {flows && !hasSso && !hasPassword && t('nativeBackend.login.unsupported')}
        </Text>
      )}
      {hasPassword && (
        <>
          <Box direction="Column" gap="100">
            <Text as="label" htmlFor="native-username" size="L400">
              {t('nativeBackend.login.username')}
            </Text>
            <Input
              id="native-username"
              name="username"
              value={name}
              onChange={(evt) => setName(evt.currentTarget.value)}
              readOnly={reauth}
              variant="Background"
              size="500"
              autoComplete="username"
              disabled={busy || waiting}
              required
            />
          </Box>
          <Box direction="Column" gap="100">
            <Text as="label" htmlFor="native-password" size="L400">
              {t('nativeBackend.login.password')}
            </Text>
            <PasswordInput
              id="native-password"
              name="password"
              value={password}
              onChange={(evt) => setPassword(evt.currentTarget.value)}
              variant="Background"
              size="500"
              autoComplete="off"
              disabled={busy || waiting}
              required
            />
          </Box>
          <Button type="submit" variant="Primary" size="500" disabled={busy || waiting}>
            <Text size="B500">{t('nativeBackend.login.submit')}</Text>
          </Button>
        </>
      )}
      {flows && hasSso && !waiting && !busy && (
        <Box direction="Column" gap="200">
          {(flows.identityProviders.length ? flows.identityProviders : [undefined]).map(
            (provider) => (
              <Button
                key={provider?.id ?? ''}
                type="button"
                variant="Secondary"
                fill="Soft"
                size="500"
                onClick={() => startSso(flows, provider?.id)}
              >
                <Text size="B500">
                  {provider
                    ? t('auth.sSOLogin.continueWithName', { name: provider.name })
                    : t('auth.sSOLogin.continueWithSso')}
                </Text>
              </Button>
            )
          )}
        </Box>
      )}
      {(busy || waiting) && (
        <Box gap="200" alignItems="Center" role="status">
          <Spinner variant="Secondary" size="300" />
          <Text size="T300">
            {t(waiting ? 'nativeBackend.login.browserWaiting' : 'nativeBackend.login.working')}
          </Text>
        </Box>
      )}
      {waiting && (
        <Button type="button" variant="Secondary" fill="Soft" onClick={cancelSso}>
          <Text size="B400">{t('nativeBackend.login.cancelSso')}</Text>
        </Button>
      )}
      {!waiting && (sso === 'failed' || error) && (
        <Text size="T300" role="alert" style={{ color: color.Critical.Main }}>
          {sso === 'failed' ? t('nativeBackend.login.browserFailed') : error}
        </Text>
      )}
      <Button
        type="button"
        variant="Secondary"
        fill="Soft"
        size="400"
        disabled={busy || waiting}
        onClick={onUseStandard}
      >
        <Text size="B400">{t('nativeBackend.switchBack')}</Text>
      </Button>
    </Box>
  );
}
