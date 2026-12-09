import React, { FormEventHandler, useCallback, useEffect, useState } from 'react';
import { Box, Button, Chip, Icon, Icons, Input, Spinner, Text, color, config, Menu } from 'folds';
import { useTranslation } from 'react-i18next';
import type { NativeSession } from '../../../../client/nativeSession';
import { formatNativeError } from '../../../../client/nativeErrorText';
import type {
  BackendDeleteDevicesResult,
  BackendDevice,
  BackendPasswordAuth,
  BackendUiaInfo,
} from '../../../../client/rustBackend';
import { SettingTile } from '../../../components/setting-tile';
import { PasswordInput } from '../../../components/password-input';
import { InsetGroup, InsetItem, InsetRow, InsetSection } from '../inset-list';
import { BreakWord } from '../../../styles/Text.css';
import { DeviceActiveTime, DeviceDeleteBtn } from './DeviceTile';
import { passwordStepOffered, sortOtherDevices } from '../../../../client/nativeDevices';

type NativeOtherDevicesProps = {
  session: NativeSession;
};

/**
 * The other sessions of the account on the native backend (`backend_devices`): rename them and
 * sign out selected ones with the password challenge from `backend_delete_devices`, like the JS
 * shell does through matrix-js-sdk.
 */
export function NativeOtherDevices({ session }: NativeOtherDevicesProps) {
  const { t } = useTranslation();
  const [devices, setDevices] = useState<BackendDevice[]>();
  const [loadError, setLoadError] = useState<unknown>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((v) => v + 1), []);

  const [editing, setEditing] = useState<{ deviceId: string; name: string }>();
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<unknown>();

  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<unknown>();
  const [uia, setUia] = useState<BackendUiaInfo>();
  const [password, setPassword] = useState('');

  useEffect(() => {
    let cancelled = false;
    session
      .call<BackendDevice[]>('backend_devices')
      .then((list) => {
        if (cancelled) return;
        setDevices(list);
        setLoadError(undefined);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [session, revision]);

  const others = devices ? sortOtherDevices(devices) : [];

  const toggleSelected = (deviceId: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(deviceId)) next.delete(deviceId);
      else next.add(deviceId);
      return next;
    });
    setUia(undefined);
    setDeleteError(undefined);
  };

  const cancelDelete = () => {
    setSelected(new Set());
    setUia(undefined);
    setPassword('');
    setDeleteError(undefined);
  };

  const runDelete = async (auth?: BackendPasswordAuth) => {
    if (deleting || selected.size === 0) return;
    setDeleting(true);
    setDeleteError(undefined);
    try {
      const deviceIds = Array.from(selected);
      const result = await session.call<BackendDeleteDevicesResult>(
        'backend_delete_devices',
        auth ? { deviceIds, auth } : { deviceIds }
      );
      setPassword('');
      if (result.deleted) {
        setSelected(new Set());
        setUia(undefined);
        refresh();
      } else {
        setUia(result.uia);
      }
    } catch (err) {
      setDeleteError(err);
    } finally {
      setDeleting(false);
    }
  };

  const handleDeleteSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (uia && passwordStepOffered(uia)) {
      if (!password) return;
      runDelete({ password, session: uia.session ?? undefined }).catch(() => undefined);
      return;
    }
    runDelete().catch(() => undefined);
  };

  const handleRenameSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (!editing || renaming) return;
    const name = editing.name.trim();
    setRenaming(true);
    setRenameError(undefined);
    session
      .call('backend_rename_device', { deviceId: editing.deviceId, displayName: name })
      .then(() => {
        setEditing(undefined);
        refresh();
      })
      .catch((err) => setRenameError(err))
      .finally(() => setRenaming(false));
  };

  const needsPassword = passwordStepOffered(uia);

  return (
    <>
      <InsetSection title={t('settings.devices.otherDevices')}>
        <InsetGroup>
          {loadError !== undefined && (
            <InsetRow
              description={formatNativeError(loadError, 'Could not load the other sessions.')}
            />
          )}
          {devices === undefined && loadError === undefined && (
            <InsetRow description={<Spinner size="100" />} />
          )}
          {devices !== undefined && others.length === 0 && (
            <InsetRow description="No other sessions are signed in to this account." />
          )}
          {others.map((device) => {
            const isSelected = selected.has(device.deviceId);
            const isEditing = editing?.deviceId === device.deviceId;
            return (
              <InsetItem
                key={device.deviceId}
                variant={isSelected ? 'Critical' : 'Default'}
              >
                <SettingTile
                  before={
                    <Chip
                      variant={isSelected ? 'Critical' : 'Secondary'}
                      radii="300"
                      onClick={() => toggleSelected(device.deviceId)}
                      disabled={deleting}
                      aria-pressed={isSelected}
                      aria-label={`${isSelected ? 'Keep' : 'Select to sign out'} ${device.displayName ?? device.deviceId}`}
                    >
                      <Icon size="50" src={isSelected ? Icons.Cross : Icons.Check} />
                    </Chip>
                  }
                  title={device.displayName ?? device.deviceId}
                  description={
                    <Box direction="Column">
                      <Text className={BreakWord} size="T200" priority="300">
                        {device.deviceId}
                        {device.verified ? ' · verified' : ' · not verified'}
                        {device.lastSeenIp ? ` · ${device.lastSeenIp}` : ''}
                      </Text>
                      {typeof device.lastSeenTs === 'number' && (
                        <DeviceActiveTime ts={device.lastSeenTs} />
                      )}
                    </Box>
                  }
                  after={
                    !isEditing && (
                      <Box shrink="No" alignItems="Center" gap="200">
                        <DeviceDeleteBtn
                          deviceId={device.deviceId}
                          deleted={isSelected}
                          onDeleteToggle={toggleSelected}
                          disabled={deleting}
                        />
                        {!isSelected && (
                          <Chip
                            variant="Secondary"
                            radii="Pill"
                            disabled={renaming}
                            onClick={() => {
                              setRenameError(undefined);
                              setEditing({
                                deviceId: device.deviceId,
                                name: device.displayName ?? '',
                              });
                            }}
                          >
                            <Text size="B300">{t('settings.deviceTile.edit')}</Text>
                          </Chip>
                        )}
                      </Box>
                    )
                  }
                />
                {isEditing && (
                  <form onSubmit={handleRenameSubmit} style={{ padding: config.space.S300 }}>
                    <Box direction="Column" gap="200">
                      <Input
                        value={editing.name}
                        onChange={(evt) =>
                          setEditing({ deviceId: device.deviceId, name: evt.currentTarget.value })
                        }
                        placeholder={device.deviceId}
                        aria-label={t('settings.deviceTile.edit')}
                        size="400"
                        autoFocus
                      />
                      {renameError !== undefined && (
                        <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                          {formatNativeError(renameError)}
                        </Text>
                      )}
                      <Box gap="200" justifyContent="End">
                        <Button
                          type="button"
                          size="300"
                          variant="Secondary"
                          fill="None"
                          radii="300"
                          onClick={() => setEditing(undefined)}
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
            );
          })}
        </InsetGroup>
      </InsetSection>
      {selected.size > 0 && (
        <form onSubmit={handleDeleteSubmit}>
          <Menu
            style={{
              position: 'sticky',
              padding: config.space.S200,
              paddingLeft: config.space.S400,
              bottom: config.space.S400,
              left: config.space.S400,
              right: 0,
              zIndex: 1,
            }}
            variant="Critical"
          >
            <Box alignItems="Center" gap="400">
              <Box grow="Yes" direction="Column" gap="200">
                {deleteError !== undefined ? (
                  <Text size="T200">
                    <b>{formatNativeError(deleteError, 'Signing out failed.')}</b>
                  </Text>
                ) : (
                  <Text size="T200">
                    <b>
                      {t('settings.otherDevices.logoutFromSelectedDevices', { size: selected.size })}
                    </b>
                  </Text>
                )}
                {uia?.errcode && (
                  <Text size="T200" style={{ color: color.Critical.Main }}>
                    {uia.error ?? 'The password was not accepted.'}
                  </Text>
                )}
                {uia && needsPassword && (
                  <PasswordInput
                    size="400"
                    value={password}
                    onChange={(evt) => setPassword(evt.currentTarget.value)}
                    placeholder="Password"
                    aria-label="Password"
                    autoComplete="current-password"
                  />
                )}
                {uia && !needsPassword && (
                  <Text size="T200">{t('settings.otherDevices.authenticationStepsToPerform')}</Text>
                )}
              </Box>
              <Box shrink="No" gap="200">
                <Button
                  type="button"
                  size="300"
                  variant="Critical"
                  fill="None"
                  radii="300"
                  disabled={deleting}
                  onClick={cancelDelete}
                >
                  <Text size="B300">{t('settings.otherDevices.cancel')}</Text>
                </Button>
                <Button
                  type="submit"
                  size="300"
                  variant="Critical"
                  radii="300"
                  disabled={deleting || (needsPassword && !password)}
                  before={deleting && <Spinner variant="Critical" fill="Solid" size="100" />}
                >
                  <Text size="B300">{t('settings.otherDevices.logout')}</Text>
                </Button>
              </Box>
            </Box>
          </Menu>
        </form>
      )}
    </>
  );
}
