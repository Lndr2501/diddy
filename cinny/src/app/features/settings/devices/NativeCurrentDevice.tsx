import React, { FormEventHandler, useEffect, useState } from 'react';
import { Box, Button, Chip, Icon, IconButton, Icons, Input, Spinner, Text, color, config } from 'folds';
import { useTranslation } from 'react-i18next';
import type { NativeSession } from '../../../../client/nativeSession';
import { formatNativeError } from '../../../../client/nativeErrorText';
import type { BackendDevice } from '../../../../client/rustBackend';
import { SettingTile } from '../../../components/setting-tile';
import { InsetGroup, InsetItem, InsetRow } from '../inset-list';
import { BreakWord } from '../../../styles/Text.css';
import { DeviceActiveTime, DeviceLogoutBtn } from './DeviceTile';

type NativeCurrentDeviceProps = {
  session: NativeSession;
};

/**
 * "This device" on the native backend: the same tile as the JS shell (name, last activity, the
 * expandable device ID and IP, rename and logout) from `backend_devices` (the entry with
 * `isCurrent`).
 */
export function NativeCurrentDevice({ session }: NativeCurrentDeviceProps) {
  const { t } = useTranslation();
  const identity = session.identity();
  const [device, setDevice] = useState<BackendDevice>();
  const [loadError, setLoadError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const [details, setDetails] = useState(false);
  const [name, setName] = useState<string>();
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<unknown>();

  useEffect(() => {
    let cancelled = false;
    session
      .call<BackendDevice[]>('backend_devices')
      .then((list) => {
        if (cancelled) return;
        setDevice(list.find((d) => d.isCurrent || d.deviceId === identity?.deviceId));
        setLoadError(undefined);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [session, identity?.deviceId, revision]);

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (name === undefined || renaming || !device) return;
    setRenaming(true);
    setRenameError(undefined);
    session
      .call('backend_rename_device', { deviceId: device.deviceId, displayName: name.trim() })
      .then(() => {
        setName(undefined);
        setRevision((v) => v + 1);
      })
      .catch((err) => setRenameError(err))
      .finally(() => setRenaming(false));
  };

  let fallbackDescription = 'No active native session.';
  if (loadError !== undefined) {
    fallbackDescription = formatNativeError(loadError, 'Could not load this device.');
  } else if (identity) {
    fallbackDescription = `${identity.userId} · ${identity.homeserver}`;
  }

  // the list could not be read: keep the identity row so the section is never empty
  if (!device) {
    return (
      <InsetGroup>
        <InsetRow
          title={identity?.deviceId ?? 'Unknown device'}
          description={fallbackDescription}
          after={<DeviceLogoutBtn />}
        />
      </InsetGroup>
    );
  }

  return (
    <InsetGroup>
      <InsetItem>
        <SettingTile
          before={
            <IconButton
              variant="Secondary"
              radii="300"
              aria-label={details ? 'Hide details' : 'Show details'}
              aria-expanded={details}
              onClick={() => setDetails(!details)}
            >
              <Icon size="50" src={details ? Icons.ChevronBottom : Icons.ChevronRight} />
            </IconButton>
          }
          after={
            name === undefined && (
              <Box shrink="No" alignItems="Center" gap="200">
                <DeviceLogoutBtn />
                <Chip variant="Secondary" radii="Pill" onClick={() => setName(device.displayName ?? '')}>
                  <Text size="B300">{t('settings.deviceTile.edit')}</Text>
                </Chip>
              </Box>
            )
          }
        >
          <Text size="T300">{device.displayName ?? device.deviceId}</Text>
          <Box direction="Column">
            {typeof device.lastSeenTs === 'number' && <DeviceActiveTime ts={device.lastSeenTs} />}
            {details && (
              <>
                <Text className={BreakWord} size="T200" priority="300">
                  {t('settings.deviceTile.deviceId')} <i>{device.deviceId}</i>
                </Text>
                {device.lastSeenIp && (
                  <Text className={BreakWord} size="T200" priority="300">
                    {t('settings.deviceTile.ipAddress')} <i>{device.lastSeenIp}</i>
                  </Text>
                )}
              </>
            )}
          </Box>
        </SettingTile>
        {name !== undefined && (
          <form onSubmit={handleSubmit} style={{ padding: config.space.S300 }}>
            <Box direction="Column" gap="200">
              <Input
                value={name}
                onChange={(evt) => setName(evt.currentTarget.value)}
                placeholder={device.deviceId}
                aria-label={t('settings.deviceTile.edit')}
                size="400"
                autoFocus
              />
              {renameError !== undefined ? (
                <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                  {formatNativeError(renameError)}
                </Text>
              ) : (
                <Text size="T200">{t('settings.deviceTile.deviceNamesAreVisible')}</Text>
              )}
              <Box gap="200" justifyContent="End">
                <Button
                  type="button"
                  size="300"
                  variant="Secondary"
                  fill="None"
                  radii="300"
                  onClick={() => setName(undefined)}
                >
                  <Text size="B300">{t('settings.otherDevices.cancel')}</Text>
                </Button>
                <Button
                  type="submit"
                  size="300"
                  variant="Primary"
                  radii="300"
                  disabled={renaming}
                  before={renaming && <Spinner size="100" variant="Primary" fill="Solid" />}
                >
                  <Text size="B300">{t('settings.deviceTile.save')}</Text>
                </Button>
              </Box>
            </Box>
          </form>
        )}
      </InsetItem>
    </InsetGroup>
  );
}
