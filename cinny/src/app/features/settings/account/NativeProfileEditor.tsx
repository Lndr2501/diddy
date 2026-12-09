import React, { FormEventHandler, useCallback, useEffect, useState } from 'react';
import { Avatar, Box, Button, Icon, IconButton, Icons, Input, Spinner, Text, color, config } from 'folds';
import { useTranslation } from 'react-i18next';
import { InsetGroup, InsetRow, InsetSection } from '../inset-list';
import { RemoveAvatarAlert } from './RemoveAvatarAlert';
import { UserAvatar } from '../../../components/user-avatar';
import { useAlive } from '../../../hooks/useAlive';
import { useFilePicker } from '../../../hooks/useFilePicker';
import { useNativeAvatarUrl } from '../../../hooks/useNativeRoomList';
import { AVATAR_ACCEPT } from '../../../plugins/diddy/avatar';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { nameInitials } from '../../../utils/common';
import {
  displayNameProblem,
  getNativeProfile,
  removeNativeProfileAvatar,
  setNativeDisplayName,
  uploadNativeProfileAvatar,
} from '../../../../client/nativeDirectory';
import { formatNativeError } from '../../../../client/nativeErrorText';
import type { NativeSession } from '../../../../client/nativeSession';
import type { BackendProfile } from '../../../../client/rustBackend';

type Profile = Pick<BackendProfile, 'displayName' | 'avatarUrl'>;

/** The own display name and picture on the native session: read from the server, saved through the sidecar. */
export function NativeProfileEditor({ session }: { session: NativeSession }) {
  const { t } = useTranslation();
  const alive = useAlive();
  const userId = session.identity()?.userId ?? '';
  const [profile, setProfile] = useState<Profile>();
  const [loadError, setLoadError] = useState<string>();
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [nameError, setNameError] = useState<string>();
  const [uploading, setUploading] = useState(false);
  const [pictureError, setPictureError] = useState<string>();
  const [alertRemove, setAlertRemove] = useState(false);

  const fallbackName = getMxIdLocalPart(userId) ?? userId;
  const shownName = profile?.displayName ?? fallbackName;
  const avatarSrc = useNativeAvatarUrl(profile?.avatarUrl, 96);

  useEffect(() => {
    let current = true;
    if (!userId) return undefined;
    getNativeProfile(session, userId)
      .then((answer) => {
        if (!current) return;
        setProfile(answer);
        setName(answer.displayName ?? '');
      })
      .catch((err: unknown) => {
        if (current) setLoadError(formatNativeError(err));
      });
    return () => {
      current = false;
    };
  }, [session, userId]);

  const hasChanges = profile !== undefined && name.trim() !== (profile.displayName ?? '');
  const problem = displayNameProblem(name);

  const handleSubmit: FormEventHandler<HTMLFormElement> = async (evt) => {
    evt.preventDefault();
    if (saving || !hasChanges) return;
    if (problem) {
      setNameError(
        problem === 'empty' ? t('nativeBackend.profile.nameEmpty') : t('nativeBackend.profile.nameTooLong')
      );
      return;
    }
    setSaving(true);
    setSaved(false);
    setNameError(undefined);
    try {
      const next = await setNativeDisplayName(session, name);
      if (!alive()) return;
      setProfile((prev) => ({ avatarUrl: prev?.avatarUrl ?? null, displayName: next }));
      setName(next);
      setSaved(true);
    } catch (err) {
      if (alive()) setNameError(formatNativeError(err));
    } finally {
      if (alive()) setSaving(false);
    }
  };

  const handleFile = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      setUploading(true);
      setPictureError(undefined);
      try {
        const avatarUrl = await uploadNativeProfileAvatar(session, file);
        if (alive()) setProfile((prev) => ({ displayName: prev?.displayName ?? null, avatarUrl }));
      } catch (err) {
        if (alive()) setPictureError(formatNativeError(err));
      } finally {
        if (alive()) setUploading(false);
      }
    },
    [session, alive]
  );
  const pickFile = useFilePicker(handleFile, false);

  const handleRemove = async () => {
    setAlertRemove(false);
    setUploading(true);
    setPictureError(undefined);
    try {
      await removeNativeProfileAvatar(session);
      if (alive()) setProfile((prev) => ({ displayName: prev?.displayName ?? null, avatarUrl: null }));
    } catch (err) {
      if (alive()) setPictureError(formatNativeError(err));
    } finally {
      if (alive()) setUploading(false);
    }
  };

  return (
    <InsetSection title={t('settings.profile.profile')}>
      <InsetGroup>
        <InsetRow
          before={
            <Avatar size="500" radii="Pill">
              <UserAvatar
                surface="account"
                userId={userId}
                src={avatarSrc}
                renderFallback={() => <Text size="H4">{nameInitials(shownName)}</Text>}
              />
            </Avatar>
          }
          title={t('settings.profile.profilePicture')}
          description={shownName}
          after={
            !uploading && profile && (
              <>
                {profile.avatarUrl && (
                  <Button
                    size="300"
                    variant="Critical"
                    fill="None"
                    radii="300"
                    onClick={() => setAlertRemove(true)}
                  >
                    <Text size="B300">{t('settings.profile.remove')}</Text>
                  </Button>
                )}
                <Button
                  onClick={() => pickFile(AVATAR_ACCEPT)}
                  size="300"
                  variant="Secondary"
                  fill="Soft"
                  radii="300"
                >
                  <Text size="B300">{t('settings.profile.upload')}</Text>
                </Button>
              </>
            )
          }
        >
          {uploading && (
            <Box gap="200" alignItems="Center">
              <Spinner size="100" variant="Secondary" />
              <Text size="T200">{t('settings.profile.uploadingPicture')}</Text>
            </Box>
          )}
          {pictureError && (
            <Text size="T200" style={{ color: color.Critical.Main }}>
              {pictureError}
            </Text>
          )}
          {loadError && (
            <Text size="T200" style={{ color: color.Critical.Main }}>
              {t('nativeBackend.profile.loadFailed', { message: loadError })}
            </Text>
          )}
          {!uploading && !pictureError && !loadError && (
            <Text size="T200" priority="300">
              {t('settings.profile.pngJpgGifWebp')}
            </Text>
          )}
          <RemoveAvatarAlert
            open={alertRemove}
            onClose={() => setAlertRemove(false)}
            onConfirm={handleRemove}
          />
        </InsetRow>
        <InsetRow
          title={t('settings.profile.displayName')}
          description={t('settings.profile.shownToOthersInstead')}
        >
          <Box direction="Column" grow="Yes" gap="100">
            <Box as="form" onSubmit={handleSubmit} gap="200" aria-disabled={saving}>
              <Box grow="Yes" direction="Column">
                <Input
                  required
                  name="displayNameInput"
                  value={name}
                  placeholder={fallbackName}
                  onChange={(evt) => {
                    setName(evt.currentTarget.value);
                    setSaved(false);
                    setNameError(undefined);
                  }}
                  variant="Secondary"
                  radii="300"
                  style={{ paddingRight: config.space.S200 }}
                  readOnly={saving || !profile}
                  after={
                    hasChanges &&
                    !saving && (
                      <IconButton
                        type="reset"
                        onClick={() => {
                          setName(profile?.displayName ?? '');
                          setNameError(undefined);
                        }}
                        size="300"
                        radii="300"
                        variant="Secondary"
                      >
                        <Icon src={Icons.Cross} size="100" />
                      </IconButton>
                    )
                  }
                />
              </Box>
              <Button
                size="400"
                variant={hasChanges ? 'Success' : 'Secondary'}
                fill={hasChanges ? 'Solid' : 'Soft'}
                outlined
                radii="300"
                disabled={!hasChanges || saving}
                type="submit"
              >
                {saving && <Spinner variant="Success" fill="Solid" size="300" />}
                <Text size="B400">{t('settings.profile.save')}</Text>
              </Button>
            </Box>
            {nameError && (
              <Text size="T200" style={{ color: color.Critical.Main }}>
                {nameError}
              </Text>
            )}
            {saved && !nameError && (
              <Text size="T200" style={{ color: color.Success.Main }}>
                {t('nativeBackend.profile.saved')}
              </Text>
            )}
          </Box>
        </InsetRow>
      </InsetGroup>
    </InsetSection>
  );
}
