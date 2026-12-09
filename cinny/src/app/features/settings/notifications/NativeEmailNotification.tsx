import React, { useEffect, useState } from 'react';
import { Box, Spinner, Switch, Text, color } from 'folds';
import { useTranslation } from 'react-i18next';
import { InsetRow } from '../inset-list';
import type { NativeSession } from '../../../../client/nativeSession';
import {
  EmailNotificationState,
  emailNotificationState,
  emailPusherRequest,
  listNativePushers,
  listNativeThreePids,
  setNativePusher,
} from '../../../../client/nativeThreePids';

type NativeEmailNotificationProps = {
  session: NativeSession;
};

/**
 * "Send notifications to your email" on the native backend: the same row and rule as the JS
 * shell's `EmailNotification`, reading the 3PIDs and pushers and setting the email pusher.
 */
export function NativeEmailNotification({ session }: NativeEmailNotificationProps) {
  const { t } = useTranslation();
  // undefined: loading, null: the account could not be read
  const [state, setState] = useState<EmailNotificationState | null>();
  const [revision, setRevision] = useState(0);
  const [optimistic, setOptimistic] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    Promise.all([listNativeThreePids(session), listNativePushers(session)])
      .then(([threepids, pushers]) => {
        if (!active) return;
        setState(emailNotificationState(threepids, pushers));
        setOptimistic(undefined);
      })
      .catch(() => {
        if (active) setState(null);
      });
    return () => {
      active = false;
    };
  }, [session, revision]);

  const loading = state === undefined || saving;
  const handleChange = (value: boolean) => {
    if (!state?.email) return;
    const { email } = state;
    setOptimistic(value);
    setSaving(true);
    setFailed(false);
    setNativePusher(session, emailPusherRequest(email, value))
      .then(() => setRevision((r) => r + 1))
      .catch(() => {
        setOptimistic(undefined);
        setFailed(true);
      })
      .finally(() => setSaving(false));
  };

  return (
    <InsetRow
      title={t('settings.systemNotification.emailNotification')}
      description={
        <>
          {state && !state.email && (
            <Text as="span" style={{ color: color.Critical.Main }} size="T200">
              {t('settings.systemNotification.yourAccountDoesNot')}
            </Text>
          )}
          {state?.email && (
            <>
              {t('settings.systemNotification.sendNotificationToYour')} {`("${state.email}")`}
            </>
          )}
          {state === null && (
            <Text as="span" style={{ color: color.Critical.Main }} size="T200">
              {t('settings.systemNotification.unexpectedError')}
            </Text>
          )}
          {failed && (
            <Text as="span" style={{ color: color.Critical.Main }} size="T200">
              {t('settings.systemNotification.failedToUpdatePlease')}
            </Text>
          )}
          {state === undefined && t('settings.systemNotification.sendNotificationToYour')}
        </>
      }
      after={
        <Box gap="200" alignItems="Center">
          {loading && <Spinner variant="Secondary" />}
          {state?.email && (
            <Switch
              variant="Primary"
              disabled={loading}
              value={optimistic ?? state.enabled}
              onChange={handleChange}
            />
          )}
        </Box>
      }
    />
  );
}
