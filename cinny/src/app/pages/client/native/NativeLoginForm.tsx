import React, { FormEventHandler, useState } from 'react';
import { Box, Button, Input, Spinner, Text, color, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { PasswordInput } from '../../../components/password-input';

export type NativeLoginValues = { homeserver: string; user: string; password: string };

type NativeLoginFormProps = {
  homeserver: string;
  user: string;
  /** The JS session of this account stays untouched next to the new native device. */
  keepJs: boolean;
  error?: string;
  busy: boolean;
  onSubmit: (values: NativeLoginValues) => void;
  onUseStandard: () => void;
};

/** Password login of the native session (a new device; single sign-on is not wired up yet). */
export function NativeLoginForm({
  homeserver,
  user,
  keepJs,
  error,
  busy,
  onSubmit,
  onUseStandard,
}: NativeLoginFormProps) {
  const { t } = useTranslation();
  const [server, setServer] = useState(homeserver);
  const [name, setName] = useState(user);
  const [password, setPassword] = useState('');

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (busy || !server.trim() || !name.trim() || !password) return;
    onSubmit({ homeserver: server.trim(), user: name.trim(), password });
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
        {keepJs ? t('nativeBackend.login.newDevice') : t('nativeBackend.login.hint')}
      </Text>
      <Box direction="Column" gap="100">
        <Text size="L400">{t('nativeBackend.login.homeserver')}</Text>
        <Input
          name="homeserver"
          value={server}
          onChange={(evt) => setServer(evt.currentTarget.value)}
          variant="Background"
          size="500"
          required
        />
      </Box>
      <Box direction="Column" gap="100">
        <Text size="L400">{t('nativeBackend.login.username')}</Text>
        <Input
          name="username"
          value={name}
          onChange={(evt) => setName(evt.currentTarget.value)}
          variant="Background"
          size="500"
          required
        />
      </Box>
      <Box direction="Column" gap="100">
        <Text size="L400">{t('nativeBackend.login.password')}</Text>
        <PasswordInput
          name="password"
          value={password}
          onChange={(evt) => setPassword(evt.currentTarget.value)}
          variant="Background"
          size="500"
          required
        />
      </Box>
      {error && (
        <Text size="T300" style={{ color: color.Critical.Main }}>
          {error}
        </Text>
      )}
      <Box direction="Column" gap="200">
        <Button
          type="submit"
          variant="Primary"
          size="500"
          disabled={busy}
          before={busy ? <Spinner variant="Primary" fill="Solid" size="300" /> : undefined}
        >
          <Text size="B500">
            {busy ? t('nativeBackend.login.working') : t('nativeBackend.login.submit')}
          </Text>
        </Button>
        <Button type="button" variant="Secondary" fill="Soft" size="400" onClick={onUseStandard}>
          <Text size="B400">{t('nativeBackend.switchBack')}</Text>
        </Button>
      </Box>
    </Box>
  );
}
