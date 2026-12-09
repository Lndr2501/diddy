import React, { useCallback, useEffect, useState } from 'react';
import { Text, Chip, color } from 'folds';
import { useTranslation } from 'react-i18next';
import { InsetGroup, InsetRow, InsetSection } from '../inset-list';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import type { NativeSession } from '../../../../client/nativeSession';
import { formatNativeError } from '../../../../client/nativeErrorText';
import { emailAddressesOf, listNativeThreePids } from '../../../../client/nativeThreePids';

function JsContactInformation() {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const [threePIdsState, loadThreePIds] = useAsyncCallback(
    useCallback(() => mx.getThreePids(), [mx])
  );
  const threePIds =
    threePIdsState.status === AsyncStatus.Success ? threePIdsState.data.threepids : undefined;

  const emailIds = threePIds?.filter((id) => id.medium === 'email');

  useEffect(() => {
    loadThreePIds();
  }, [loadThreePIds]);

  return (
    <InsetSection title={t('settings.contactInfo.contactInformation')}>
      <InsetGroup>
        <InsetRow
          title={t('settings.contactInfo.emailAddress')}
          description={t('settings.contactInfo.emailAddressAttachedTo')}
          after={
            emailIds && emailIds.length > 0 ? (
              emailIds.map((email) => (
                <Chip key={email.address} as="span" variant="Secondary" radii="Pill">
                  <Text size="T200">{email.address}</Text>
                </Chip>
              ))
            ) : (
              <Text size="T200" priority="300">
                {threePIds ? t('settings.contactInfo.none') : ''}
              </Text>
            )
          }
        />
      </InsetGroup>
    </InsetSection>
  );
}

function EmailChips({ emails }: { emails: string[] | undefined }) {
  const { t } = useTranslation();
  if (emails && emails.length > 0) {
    return (
      <>
        {emails.map((address) => (
          <Chip key={address} as="span" variant="Secondary" radii="Pill">
            <Text size="T200">{address}</Text>
          </Chip>
        ))}
      </>
    );
  }
  return (
    <Text size="T200" priority="300">
      {emails ? t('settings.contactInfo.none') : ''}
    </Text>
  );
}

/** The email addresses of the account on the native backend (`backend_threepids`), read-only as in the JS shell. */
function NativeContactInformation({ session }: { session: NativeSession }) {
  const { t } = useTranslation();
  const [emails, setEmails] = useState<string[]>();
  const [loadError, setLoadError] = useState<unknown>();

  useEffect(() => {
    let active = true;
    listNativeThreePids(session)
      .then((threepids) => {
        if (active) setEmails(emailAddressesOf(threepids));
      })
      .catch((err) => {
        if (active) setLoadError(err);
      });
    return () => {
      active = false;
    };
  }, [session]);

  return (
    <InsetSection title={t('settings.contactInfo.contactInformation')}>
      <InsetGroup>
        <InsetRow
          title={t('settings.contactInfo.emailAddress')}
          description={t('settings.contactInfo.emailAddressAttachedTo')}
          after={
            loadError !== undefined ? (
              <Text size="T200" style={{ color: color.Critical.Main }}>
                {formatNativeError(loadError, 'The contact information could not be loaded.')}
              </Text>
            ) : (
              <EmailChips emails={emails} />
            )
          }
        />
      </InsetGroup>
    </InsetSection>
  );
}

export function ContactInformation() {
  const nativeSession = useNativeSession();

  if (nativeSession) return <NativeContactInformation session={nativeSession} />;
  return <JsContactInformation />;
}
