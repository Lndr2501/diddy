import React, { FormEventHandler, MouseEventHandler, useCallback, useMemo, useState } from 'react';
import {
  Avatar,
  Badge,
  Box,
  Button,
  Chip,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Menu,
  MenuItem,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  PopOut,
  RectCords,
  Scroll,
  Spinner,
  Text,
  TextArea,
  color,
  config,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import { HistoryVisibility, JoinRule } from 'matrix-js-sdk';
import produce from 'immer';
import type { NativeSession } from '../../../client/nativeSession';
import {
  NativeRoomSnapshot,
  enableNativeRoomEncryption,
  updateNativePowerLevels,
  updateNativeRoomHistoryVisibility,
  updateNativeRoomJoinRule,
  updateNativeRoomProfile,
  uploadNativeRoomAvatar,
} from '../../../client/nativeRoomSettings';
import { NATIVE_UNSUPPORTED_NOTES } from '../../../client/nativeAccountData';
import { formatNativeError } from '../../../client/nativeErrorText';
import { useNativeRoomSnapshot } from '../../hooks/useNativeRoomSettings';
import { useNativeMediaUrl } from '../../hooks/useNativeMediaUrl';
import { useRoomPermissions, RoomPermissionsAPI } from '../../hooks/useRoomPermissions';
import {
  IPowerLevels,
  PermissionLocation,
  applyPermissionPower,
  getPermissionPower,
} from '../../hooks/usePowerLevels';
import { PowerLevelTags, getPowerLevelTag, getPowers } from '../../hooks/usePowerLevelTags';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useAlive } from '../../hooks/useAlive';
import { useFilePicker } from '../../hooks/useFilePicker';
import { useObjectURL } from '../../hooks/useObjectURL';
import {
  RoomNotificationMode,
  getRoomNotificationModeIcon,
  useRoomNotificationPreference,
  useRoomsNotificationPreferencesContext,
  useSetRoomNotificationPreference,
} from '../../hooks/useRoomsNotificationPreferences';
import { SettingsLayout, SettingsNavItem } from '../common-settings/SettingsLayout';
import { SequenceCard } from '../../components/sequence-card';
import { SequenceCardStyle } from './styles.css';
import { SettingTile } from '../../components/setting-tile';
import { Page, PageContent, PageHeader } from '../../components/page';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import {
  ExtendedJoinRules,
  JoinRulesSwitcher,
  useJoinRuleIcons,
  useRoomJoinRuleLabel,
} from '../../components/JoinRulesSwitcher';
import { PowerColorBadge, PowerSwitcher } from '../../components/power';
import { CutoutCard } from '../../components/cutout-card';
import { NativeMembersPage } from '../room/NativeMembersDrawer';
import { NativeMediaFiles } from './media-files/NativeMediaFiles';
import {
  NativeRoomAddressesSection,
  NativeRoomPublishSection,
  NativeRoomUpgradeSection,
} from './NativeRoomAddresses';
import { PermissionGroup } from '../common-settings/permissions';
import { usePermissionGroups } from './permissions/usePermissionItems';
import { RoomSettingsPage } from '../../state/roomSettings';
import { StateEvent } from '../../../types/matrix/room';
import { knockSupported } from '../../utils/matrix';
import { stopPropagation } from '../../utils/keyboard';
import { BreakWord, LineClamp3 } from '../../styles/Text.css';
import * as sheetCss from '../../components/sheet/Sheet.css';

const DEFAULT_POWER_TAGS: PowerLevelTags = {
  100: { name: 'Admin' },
  50: { name: 'Moderator' },
  0: { name: 'Member' },
};

const USER_DEFAULT_LOCATION: PermissionLocation = { user: true };

const buildPowerLevelTags = (snapshot: NativeRoomSnapshot): PowerLevelTags => {
  const tags: PowerLevelTags = { ...DEFAULT_POWER_TAGS };
  if (snapshot.powerLevelTags) {
    Object.entries(snapshot.powerLevelTags).forEach(([key, tag]) => {
      const level = Number.parseInt(key, 10);
      if (Number.isSafeInteger(level) && tag?.name) {
        tags[level] = tag;
      }
    });
  }
  return tags;
};

const NOTIFICATION_MODE_LABELS: Record<RoomNotificationMode, string> = {
  [RoomNotificationMode.Unset]: 'Default',
  [RoomNotificationMode.AllMessages]: 'All Messages',
  [RoomNotificationMode.SpecialMessages]: 'Mentions & Keywords',
  [RoomNotificationMode.Mute]: 'Mute',
};

const NOTIFICATION_MODES: RoomNotificationMode[] = [
  RoomNotificationMode.Unset,
  RoomNotificationMode.AllMessages,
  RoomNotificationMode.SpecialMessages,
  RoomNotificationMode.Mute,
];

function NativeRoomNotificationSetting({ roomId }: { roomId: string }) {
  const preferences = useRoomsNotificationPreferencesContext();
  const currentMode = useRoomNotificationPreference(preferences, roomId);
  const { modeState, setMode } = useSetRoomNotificationPreference(roomId);
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();
  const changing = modeState.status === AsyncStatus.Loading;

  const handleSelect = (mode: RoomNotificationMode) => {
    setMenuAnchor(undefined);
    if (changing || mode === currentMode) return;
    setMode(mode, currentMode).catch(() => undefined);
  };

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title="Notifications"
        description="Choose how you are notified for messages in this room."
        after={
          <PopOut
            anchor={menuAnchor}
            position="Bottom"
            align="End"
            content={
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  onDeactivate: () => setMenuAnchor(undefined),
                  clickOutsideDeactivates: true,
                  escapeDeactivates: stopPropagation,
                }}
              >
                <Menu className={sheetCss.MenuMaterial} style={{ padding: config.space.S100 }}>
                  {NOTIFICATION_MODES.map((mode) => (
                    <MenuItem
                      key={mode}
                      className={sheetCss.MenuRow}
                      size="300"
                      radii="300"
                      variant="Surface"
                      aria-pressed={mode === currentMode}
                      disabled={changing}
                      onClick={() => handleSelect(mode)}
                      before={
                        <Icon
                          size="100"
                          src={getRoomNotificationModeIcon(mode)}
                          filled={mode === currentMode}
                        />
                      }
                    >
                      <Text size="T300">{NOTIFICATION_MODE_LABELS[mode]}</Text>
                    </MenuItem>
                  ))}
                </Menu>
              </FocusTrap>
            }
          >
            <Button
              variant="Secondary"
              fill="Soft"
              size="300"
              radii="300"
              outlined
              disabled={changing}
              onClick={((evt) =>
                setMenuAnchor(
                  evt.currentTarget.getBoundingClientRect()
                )) as MouseEventHandler<HTMLButtonElement>}
              before={<Icon size="100" src={getRoomNotificationModeIcon(currentMode)} />}
              after={
                changing ? (
                  <Spinner size="100" variant="Secondary" />
                ) : (
                  <Icon size="100" src={Icons.ChevronBottom} />
                )
              }
            >
              <Text size="B300">{NOTIFICATION_MODE_LABELS[currentMode]}</Text>
            </Button>
          </PopOut>
        }
      >
        {modeState.status === AsyncStatus.Error && (
          <Text style={{ color: color.Critical.Main }} size="T200" className={BreakWord}>
            {formatNativeError(modeState.error)}
          </Text>
        )}
      </SettingTile>
    </SequenceCard>
  );
}

export type NativeRoomProfileSectionProps = {
  session: NativeSession;
  snapshot: NativeRoomSnapshot;
  permissions: RoomPermissionsAPI;
  myUserId: string;
  onUpdated: () => void;
};

export function NativeRoomProfileSection({
  session,
  snapshot,
  permissions,
  myUserId,
  onUpdated,
}: NativeRoomProfileSectionProps) {
  const alive = useAlive();
  const [edit, setEdit] = useState(false);
  const [draftAvatarMxc, setDraftAvatarMxc] = useState<string | undefined>(snapshot.avatarUrl);
  const [pickedFile, setPickedFile] = useState<File>();
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [uploadError, setUploadError] = useState<string>();

  const currentAvatarUrl = useNativeMediaUrl(session, snapshot.avatarUrl, {
    width: 96,
    height: 96,
    method: 'crop',
  });
  const draftAvatarUrl = useNativeMediaUrl(session, draftAvatarMxc, {
    width: 96,
    height: 96,
    method: 'crop',
  });
  const previewFileUrl = useObjectURL(pickedFile);

  const canEditAvatar = permissions.stateEvent(StateEvent.RoomAvatar, myUserId);
  const canEditName = permissions.stateEvent(StateEvent.RoomName, myUserId);
  const canEditTopic = permissions.stateEvent(StateEvent.RoomTopic, myUserId);
  const canEdit = canEditAvatar || canEditName || canEditTopic;

  const handlePickFile = useCallback(
    async (file: File | undefined) => {
      if (!file) return;
      setPickedFile(file);
      setUploadError(undefined);
      setUploadingAvatar(true);
      try {
        const mxc = await uploadNativeRoomAvatar(session, file);
        if (alive()) setDraftAvatarMxc(mxc);
      } catch (err) {
        if (alive()) {
          setUploadError(formatNativeError(err));
          setPickedFile(undefined);
        }
      } finally {
        if (alive()) setUploadingAvatar(false);
      }
    },
    [session, alive]
  );
  const pickFile = useFilePicker(handlePickFile, false);

  const [submitState, submit] = useAsyncCallback<
    void,
    unknown,
    [{ name?: string; topic?: string; avatarUrl?: string | null }]
  >(
    useCallback(
      async (changes) => {
        await updateNativeRoomProfile(session, snapshot.roomId, changes);
        onUpdated();
      },
      [session, snapshot.roomId, onUpdated]
    )
  );
  const submitting = submitState.status === AsyncStatus.Loading;

  const openEdit = () => {
    setDraftAvatarMxc(snapshot.avatarUrl);
    setPickedFile(undefined);
    setUploadError(undefined);
    setEdit(true);
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (submitting || uploadingAvatar) return;
    const form = evt.currentTarget;
    const nameInput = form.elements.namedItem('nameInput') as HTMLInputElement | null;
    const topicTextArea = form.elements.namedItem('topicTextArea') as HTMLTextAreaElement | null;
    if (!nameInput || !topicTextArea) return;

    const nextName = nameInput.value.trim();
    const nextTopic = topicTextArea.value.trim();
    const avatarChanged = draftAvatarMxc !== snapshot.avatarUrl;
    const nameChanged = nextName !== snapshot.name;
    const topicChanged = nextTopic !== snapshot.topic;

    if (!avatarChanged && !nameChanged && !topicChanged) {
      setEdit(false);
      return;
    }

    submit({
      avatarUrl: avatarChanged ? draftAvatarMxc ?? null : undefined,
      name: nameChanged ? nextName : undefined,
      topic: topicChanged ? nextTopic : undefined,
    })
      .then(() => {
        if (alive()) setEdit(false);
      })
      .catch(() => undefined);
  };

  const roomType = snapshot.isSpace ? 'm.space' : undefined;
  const joinRule = (snapshot.joinRule as JoinRule) || JoinRule.Invite;

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Profile</Text>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        {edit ? (
          <Box as="form" onSubmit={handleSubmit} direction="Column" gap="400">
            <Box gap="400">
              <Box grow="Yes" direction="Column" gap="100">
                <Text size="L400">Avatar</Text>
                <Box gap="200" wrap="Wrap" alignItems="Center">
                  <Button
                    type="button"
                    size="300"
                    variant="Secondary"
                    fill="Soft"
                    radii="300"
                    disabled={
                      !canEditAvatar || !session.capabilities.media || uploadingAvatar || submitting
                    }
                    before={uploadingAvatar && <Spinner size="100" variant="Secondary" />}
                    onClick={() => pickFile('image/*')}
                  >
                    <Text size="B300">{uploadingAvatar ? 'Uploading…' : 'Upload'}</Text>
                  </Button>
                  {!draftAvatarMxc && snapshot.avatarUrl && (
                    <Button
                      type="button"
                      size="300"
                      variant="Success"
                      fill="None"
                      radii="300"
                      disabled={!canEditAvatar || submitting}
                      onClick={() => {
                        setDraftAvatarMxc(snapshot.avatarUrl);
                        setPickedFile(undefined);
                      }}
                    >
                      <Text size="B300">Reset</Text>
                    </Button>
                  )}
                  {draftAvatarMxc && (
                    <Button
                      type="button"
                      size="300"
                      variant="Critical"
                      fill="None"
                      radii="300"
                      disabled={!canEditAvatar || submitting}
                      onClick={() => {
                        setDraftAvatarMxc(undefined);
                        setPickedFile(undefined);
                      }}
                    >
                      <Text size="B300">Remove</Text>
                    </Button>
                  )}
                </Box>
                {!session.capabilities.media && (
                  <Text size="T200" priority="300">
                    {NATIVE_UNSUPPORTED_NOTES.roomAvatarUpload}
                  </Text>
                )}
                {uploadError && (
                  <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                    {uploadError}
                  </Text>
                )}
              </Box>
              <Box shrink="No">
                <Avatar size="500" radii="300">
                  <RoomAvatar
                    roomId={snapshot.roomId}
                    src={previewFileUrl ?? draftAvatarUrl}
                    alt={snapshot.name}
                    renderFallback={() => (
                      <RoomIcon roomType={roomType} size="400" joinRule={joinRule} filled />
                    )}
                  />
                </Avatar>
              </Box>
            </Box>
            <Box direction="Column" gap="100">
              <Text size="L400">Name</Text>
              <Input
                name="nameInput"
                defaultValue={snapshot.name}
                variant="Secondary"
                radii="300"
                readOnly={!canEditName || submitting}
              />
            </Box>
            <Box direction="Column" gap="100">
              <Text size="L400">Topic</Text>
              <TextArea
                name="topicTextArea"
                defaultValue={snapshot.topic}
                variant="Secondary"
                radii="300"
                readOnly={!canEditTopic || submitting}
              />
            </Box>
            {submitState.status === AsyncStatus.Error && (
              <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                {formatNativeError(submitState.error)}
              </Text>
            )}
            <Box gap="300">
              <Button
                type="submit"
                variant="Success"
                size="300"
                radii="300"
                disabled={uploadingAvatar || submitting}
                before={submitting && <Spinner size="100" variant="Success" fill="Solid" />}
              >
                <Text size="B300">Save</Text>
              </Button>
              <Button
                type="button"
                onClick={() => setEdit(false)}
                variant="Secondary"
                fill="Soft"
                size="300"
                radii="300"
              >
                <Text size="B300">Cancel</Text>
              </Button>
            </Box>
          </Box>
        ) : (
          <Box gap="400">
            <Box grow="Yes" direction="Column" gap="300">
              <Box direction="Column" gap="100">
                <Text className={BreakWord} size="H5">
                  {snapshot.name || 'Unnamed room'}
                </Text>
                {snapshot.topic && (
                  <Text className={`${BreakWord} ${LineClamp3}`} size="T200">
                    {snapshot.topic}
                  </Text>
                )}
              </Box>
              {canEdit && (
                <Box gap="200">
                  <Chip
                    variant="Secondary"
                    fill="Soft"
                    radii="300"
                    before={<Icon size="50" src={Icons.Pencil} />}
                    onClick={openEdit}
                    outlined
                  >
                    <Text size="B300">Edit</Text>
                  </Chip>
                </Box>
              )}
            </Box>
            <Box shrink="No">
              <Avatar size="500" radii="300">
                <RoomAvatar
                  roomId={snapshot.roomId}
                  src={currentAvatarUrl}
                  alt={snapshot.name}
                  renderFallback={() => (
                    <RoomIcon roomType={roomType} size="400" joinRule={joinRule} filled />
                  )}
                />
              </Avatar>
            </Box>
          </Box>
        )}
      </SequenceCard>
    </Box>
  );
}

export function NativeRoomJoinRulesSection({
  session,
  snapshot,
  permissions,
  myUserId,
  onUpdated,
}: NativeRoomProfileSectionProps) {
  const canEdit = permissions.stateEvent(StateEvent.RoomJoinRules, myUserId);
  const allowKnock = knockSupported(snapshot.roomVersion);
  const joinRules: ExtendedJoinRules[] = useMemo(() => {
    const list: ExtendedJoinRules[] = [JoinRule.Invite];
    if (allowKnock) list.push(JoinRule.Knock);
    list.push(JoinRule.Public);
    return list;
  }, [allowKnock]);

  const icons = useJoinRuleIcons(snapshot.isSpace ? 'm.space' : undefined);
  const labels = useRoomJoinRuleLabel();
  const [submitState, submit] = useAsyncCallback<string, unknown, [ExtendedJoinRules]>(
    useCallback(
      async (rule) => {
        const eventId = await updateNativeRoomJoinRule(session, snapshot.roomId, rule);
        onUpdated();
        return eventId;
      },
      [session, snapshot.roomId, onUpdated]
    )
  );
  const submitting = submitState.status === AsyncStatus.Loading;

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title={snapshot.isSpace ? 'Space Access' : 'Room Access'}
        description={
          snapshot.isSpace
            ? 'Change how people can join the space.'
            : 'Change how people can join the room.'
        }
        after={
          <JoinRulesSwitcher
            icons={icons}
            labels={labels}
            rules={joinRules}
            value={(snapshot.joinRule as ExtendedJoinRules) || JoinRule.Invite}
            onChange={(rule) => {
              submit(rule).catch(() => undefined);
            }}
            disabled={!canEdit || submitting}
            changing={submitting}
          />
        }
      >
        {submitState.status === AsyncStatus.Error && (
          <Text style={{ color: color.Critical.Main }} size="T200" className={BreakWord}>
            {formatNativeError(submitState.error)}
          </Text>
        )}
      </SettingTile>
    </SequenceCard>
  );
}

const VISIBILITY_LABELS: Record<HistoryVisibility, string> = {
  [HistoryVisibility.Invited]: 'After Invite',
  [HistoryVisibility.Joined]: 'After Join',
  [HistoryVisibility.Shared]: 'All Messages',
  [HistoryVisibility.WorldReadable]: 'All Messages (Guests)',
};

const VISIBILITY_OPTIONS: HistoryVisibility[] = [
  HistoryVisibility.Shared,
  HistoryVisibility.Invited,
  HistoryVisibility.Joined,
  HistoryVisibility.WorldReadable,
];

function NativeRoomHistoryVisibilitySection({
  session,
  snapshot,
  permissions,
  myUserId,
  onUpdated,
}: NativeRoomProfileSectionProps) {
  const canEdit = permissions.stateEvent(StateEvent.RoomHistoryVisibility, myUserId);
  const current = (snapshot.historyVisibility as HistoryVisibility) || HistoryVisibility.Shared;
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();

  const [submitState, submit] = useAsyncCallback<string, unknown, [HistoryVisibility]>(
    useCallback(
      async (visibility) => {
        const eventId = await updateNativeRoomHistoryVisibility(session, snapshot.roomId, visibility);
        onUpdated();
        return eventId;
      },
      [session, snapshot.roomId, onUpdated]
    )
  );
  const submitting = submitState.status === AsyncStatus.Loading;

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title="Message History Visibility"
        description="Changes to history visibility apply only to future messages."
        after={
          <PopOut
            anchor={menuAnchor}
            position="Bottom"
            align="End"
            content={
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  onDeactivate: () => setMenuAnchor(undefined),
                  clickOutsideDeactivates: true,
                  escapeDeactivates: stopPropagation,
                }}
              >
                <Menu style={{ padding: config.space.S100 }}>
                  {VISIBILITY_OPTIONS.map((vis) => (
                    <MenuItem
                      key={vis}
                      size="300"
                      radii="300"
                      aria-pressed={vis === current}
                      onClick={() => {
                        setMenuAnchor(undefined);
                        submit(vis).catch(() => undefined);
                      }}
                    >
                      <Text as="span" size="T300" truncate>
                        {VISIBILITY_LABELS[vis]}
                      </Text>
                    </MenuItem>
                  ))}
                </Menu>
              </FocusTrap>
            }
          >
            <Button
              variant="Secondary"
              fill="Soft"
              size="300"
              radii="300"
              outlined
              disabled={!canEdit || submitting}
              onClick={((evt) =>
                setMenuAnchor(
                  evt.currentTarget.getBoundingClientRect()
                )) as MouseEventHandler<HTMLButtonElement>}
              after={
                submitting ? (
                  <Spinner size="100" variant="Secondary" />
                ) : (
                  <Icon size="100" src={Icons.ChevronBottom} />
                )
              }
            >
              <Text size="B300">{VISIBILITY_LABELS[current] ?? current}</Text>
            </Button>
          </PopOut>
        }
      >
        {submitState.status === AsyncStatus.Error && (
          <Text style={{ color: color.Critical.Main }} size="T200" className={BreakWord}>
            {formatNativeError(submitState.error)}
          </Text>
        )}
      </SettingTile>
    </SequenceCard>
  );
}

function NativeRoomEncryptionSection({
  session,
  snapshot,
  permissions,
  myUserId,
  onUpdated,
}: NativeRoomProfileSectionProps) {
  const canEnable = permissions.stateEvent(StateEvent.RoomEncryption, myUserId);
  const [prompt, setPrompt] = useState(false);

  const [enableState, enable] = useAsyncCallback<string, unknown, []>(
    useCallback(async () => {
      const eventId = await enableNativeRoomEncryption(session, snapshot.roomId);
      onUpdated();
      return eventId;
    }, [session, snapshot.roomId, onUpdated])
  );
  const enabling = enableState.status === AsyncStatus.Loading;

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title="Room Encryption"
        description={
          snapshot.encrypted
            ? 'Messages in this room are protected by end-to-end encryption.'
            : 'Once enabled, encryption cannot be disabled!'
        }
        after={
          snapshot.encrypted ? (
            <Badge size="500" variant="Success" fill="Solid" radii="300">
              <Text size="L400">Enabled</Text>
            </Badge>
          ) : (
            <Button
              className={sheetCss.Pill}
              size="300"
              variant="Primary"
              fill="Solid"
              radii="300"
              disabled={!canEnable || enabling}
              onClick={() => setPrompt(true)}
              before={enabling && <Spinner size="100" variant="Primary" fill="Solid" />}
            >
              <Text size="B300">Enable</Text>
            </Button>
          )
        }
      >
        {enableState.status === AsyncStatus.Error && (
          <Text style={{ color: color.Critical.Main }} size="T200" className={BreakWord}>
            {formatNativeError(enableState.error)}
          </Text>
        )}
        {prompt && (
          <Overlay open backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
            <OverlayCenter>
              <FocusTrap
                focusTrapOptions={{
                  initialFocus: false,
                  onDeactivate: () => setPrompt(false),
                  clickOutsideDeactivates: true,
                  escapeDeactivates: stopPropagation,
                }}
              >
                <Dialog className={sheetCss.Sheet} variant="Surface">
                  <Header
                    className={sheetCss.SheetHeader}
                    style={{
                      padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
                      borderBottomWidth: config.borderWidth.B300,
                    }}
                    variant="Surface"
                    size="500"
                  >
                    <Box grow="Yes">
                      <Text className={sheetCss.SheetTitle} size="H4">
                        Enable Encryption
                      </Text>
                    </Box>
                    <IconButton size="300" onClick={() => setPrompt(false)} radii="300">
                      <Icon src={Icons.Cross} />
                    </IconButton>
                  </Header>
                  <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
                    <Text priority="400">
                      Are you sure? Once enabled, encryption cannot be disabled!
                    </Text>
                    <Button
                      className={sheetCss.Pill}
                      type="button"
                      variant="Primary"
                      onClick={() => {
                        setPrompt(false);
                        enable().catch(() => undefined);
                      }}
                    >
                      <Text size="B400">Enable E2E Encryption</Text>
                    </Button>
                  </Box>
                </Dialog>
              </FocusTrap>
            </OverlayCenter>
          </Overlay>
        )}
      </SettingTile>
    </SequenceCard>
  );
}

export type NativePermissionsPageProps = {
  session: NativeSession;
  snapshot: NativeRoomSnapshot;
  permissions: RoomPermissionsAPI;
  myUserId: string;
  onUpdated: () => void;
  requestClose: () => void;
  permissionGroups?: PermissionGroup[];
};

export function NativePermissionsPage({
  session,
  snapshot,
  permissions,
  myUserId,
  onUpdated,
  requestClose,
  permissionGroups: permissionGroupsProp,
}: NativePermissionsPageProps) {
  const alive = useAlive();
  const canEditPermissions = permissions.stateEvent(StateEvent.RoomPowerLevels, myUserId);
  const defaultPermissionGroups = usePermissionGroups();
  const permissionGroups = permissionGroupsProp ?? defaultPermissionGroups;
  const powerLevels = snapshot.powerLevels as IPowerLevels;
  const powerLevelTags = useMemo(() => buildPowerLevelTags(snapshot), [snapshot]);
  const maxPower = useMemo(() => Math.max(...getPowers(powerLevelTags)), [powerLevelTags]);

  const [pendingUpdates, setPendingUpdates] = useState<Map<PermissionLocation, number>>(
    () => new Map()
  );

  const handleChangePermission = (
    location: PermissionLocation,
    newPower: number,
    currentPower: number
  ) => {
    setPendingUpdates((prev) => {
      const next = new Map(prev);
      if (newPower === currentPower) next.delete(location);
      else next.set(location, newPower);
      return next;
    });
  };

  const [applyState, applyChanges] = useAsyncCallback<string, unknown, []>(
    useCallback(async () => {
      const editedPowerLevels = produce(powerLevels, (draft) => {
        permissionGroups.forEach((group) =>
          group.items.forEach((item) => {
            const current = getPermissionPower(powerLevels, item.location);
            applyPermissionPower(draft, item.location, current);
          })
        );
        pendingUpdates.forEach((level, location) => {
          applyPermissionPower(draft, location, level);
        });
        return draft;
      });
      const eventId = await updateNativePowerLevels(session, snapshot.roomId, editedPowerLevels);
      onUpdated();
      return eventId;
    }, [session, snapshot.roomId, powerLevels, permissionGroups, pendingUpdates, onUpdated])
  );

  const applying = applyState.status === AsyncStatus.Loading;
  const hasChanges = pendingUpdates.size > 0;

  const defaultPower = getPermissionPower(powerLevels, USER_DEFAULT_LOCATION);
  const defaultValue = pendingUpdates.get(USER_DEFAULT_LOCATION) ?? defaultPower;
  const defaultTag = getPowerLevelTag(powerLevelTags, defaultValue);
  const defaultChanged = defaultValue !== defaultPower;

  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              Permissions
            </Text>
          </Box>
          <Box shrink="No">
            <IconButton onClick={requestClose} variant="Surface">
              <Icon src={Icons.Cross} />
            </IconButton>
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent>
            <Box direction="Column" gap="700">
              {snapshot.creators.size > 0 && (
                <SequenceCard
                  variant="SurfaceVariant"
                  className={SequenceCardStyle}
                  direction="Column"
                  gap="200"
                >
                  <SettingTile
                    title="Founders"
                    description="Founding members have full room permissions."
                  />
                  <Box gap="200" wrap="Wrap">
                    {Array.from(snapshot.creators).map((creatorId) => (
                      <Chip key={creatorId} variant="Secondary" radii="300" disabled>
                        <Text size="T200">{creatorId}</Text>
                      </Chip>
                    ))}
                  </Box>
                </SequenceCard>
              )}

              <Box direction="Column" gap="100">
                <Text size="L400">Power Levels</Text>
                <SequenceCard
                  variant="SurfaceVariant"
                  className={SequenceCardStyle}
                  direction="Column"
                  gap="300"
                >
                  <SettingTile
                    title="Roles"
                    description="Configured power levels for this room."
                  />
                  <Box gap="200" wrap="Wrap">
                    {getPowers(powerLevelTags).map((level) => {
                      const tag = powerLevelTags[level];
                      return (
                        <Chip
                          key={level}
                          variant="Secondary"
                          radii="300"
                          before={<PowerColorBadge color={tag.color} />}
                          disabled
                        >
                          <Text size="T300">{`${tag.name} (${level})`}</Text>
                        </Chip>
                      );
                    })}
                  </Box>
                </SequenceCard>
              </Box>

              <Box direction="Column" gap="100">
                <Text size="L400">Users</Text>
                <SequenceCard
                  variant="SurfaceVariant"
                  className={SequenceCardStyle}
                  direction="Column"
                  gap="400"
                >
                  <SettingTile
                    title="Default Power"
                    description="Default power level for all users."
                    after={
                      <PowerSwitcher
                        powerLevelTags={powerLevelTags}
                        value={defaultValue}
                        onChange={(v) =>
                          handleChangePermission(USER_DEFAULT_LOCATION, v, defaultPower)
                        }
                      >
                        {(handleOpen, opened) => (
                          <Chip
                            variant={defaultChanged ? 'Success' : 'Secondary'}
                            outlined={defaultChanged}
                            fill="Soft"
                            radii="Pill"
                            aria-selected={opened}
                            disabled={!canEditPermissions || applying}
                            before={
                              canEditPermissions && (
                                <Icon
                                  size="50"
                                  src={opened ? Icons.ChevronTop : Icons.ChevronBottom}
                                />
                              )
                            }
                            onClick={handleOpen}
                          >
                            <Text size="B300" truncate>
                              {defaultTag.name}
                            </Text>
                          </Chip>
                        )}
                      </PowerSwitcher>
                    }
                  />
                </SequenceCard>
              </Box>

              {permissionGroups.map((group) => (
                <Box key={group.name} direction="Column" gap="100">
                  <Text size="L400">{group.name}</Text>
                  {group.items.map((item) => {
                    const current = getPermissionPower(powerLevels, item.location);
                    const value = pendingUpdates.get(item.location) ?? current;
                    const tag = getPowerLevelTag(powerLevelTags, value);
                    const changed = value !== current;

                    return (
                      <SequenceCard
                        key={item.name}
                        variant="SurfaceVariant"
                        className={SequenceCardStyle}
                        direction="Column"
                        gap="400"
                      >
                        <SettingTile
                          title={item.name}
                          description={item.description}
                          after={
                            <PowerSwitcher
                              powerLevelTags={powerLevelTags}
                              value={value}
                              onChange={(v) => handleChangePermission(item.location, v, current)}
                            >
                              {(handleOpen, opened) => (
                                <Chip
                                  variant={changed ? 'Success' : 'Secondary'}
                                  outlined={changed}
                                  fill="Soft"
                                  radii="Pill"
                                  aria-selected={opened}
                                  disabled={!canEditPermissions || applying}
                                  before={
                                    canEditPermissions && (
                                      <Icon
                                        size="50"
                                        src={opened ? Icons.ChevronTop : Icons.ChevronBottom}
                                      />
                                    )
                                  }
                                  onClick={handleOpen}
                                >
                                  <Text size="B300" truncate>
                                    {tag.name}
                                  </Text>
                                  {value < maxPower && <Text size="T200">& Above</Text>}
                                </Chip>
                              )}
                            </PowerSwitcher>
                          }
                        />
                      </SequenceCard>
                    );
                  })}
                </Box>
              ))}

              {hasChanges && (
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
                  variant={applyState.status === AsyncStatus.Error ? 'Critical' : 'Success'}
                >
                  <Box alignItems="Center" gap="400">
                    <Box grow="Yes" direction="Column">
                      {applyState.status === AsyncStatus.Error ? (
                        <Text size="T200" className={BreakWord}>
                          <b>{formatNativeError(applyState.error)}</b>
                        </Text>
                      ) : (
                        <Text size="T200">
                          <b>Unsaved permission changes. Apply when ready.</b>
                        </Text>
                      )}
                    </Box>
                    <Box shrink="No" gap="200">
                      <Button
                        size="300"
                        variant="Secondary"
                        fill="Soft"
                        radii="300"
                        disabled={applying}
                        onClick={() => setPendingUpdates(new Map())}
                      >
                        <Text size="B300">Reset</Text>
                      </Button>
                      <Button
                        size="300"
                        variant="Success"
                        radii="300"
                        disabled={applying}
                        before={applying && <Spinner variant="Success" fill="Solid" size="100" />}
                        onClick={() => {
                          applyChanges()
                            .then(() => {
                              if (alive()) setPendingUpdates(new Map());
                            })
                            .catch(() => undefined);
                        }}
                      >
                        <Text size="B300">Apply Changes</Text>
                      </Button>
                    </Box>
                  </Box>
                </Menu>
              )}
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}

type NativeRoomSettingsProps = {
  roomId: string;
  session: NativeSession;
  initialPage?: RoomSettingsPage;
  requestClose: () => void;
};

const NATIVE_ROOM_SETTINGS_PAGES: SettingsNavItem<RoomSettingsPage>[] = [
  { page: RoomSettingsPage.GeneralPage, name: 'General', icon: Icons.Setting },
  { page: RoomSettingsPage.MembersPage, name: 'Members', icon: Icons.User },
  { page: RoomSettingsPage.MediaFilesPage, name: 'Media & Files', icon: Icons.Photo },
  { page: RoomSettingsPage.PermissionsPage, name: 'Permissions', icon: Icons.Lock },
];

/** Room settings dialog on the native Rust backend. */
export function NativeRoomSettings({
  roomId,
  session,
  initialPage,
  requestClose,
}: NativeRoomSettingsProps) {
  const screenSize = useScreenSizeContext();
  const { snapshot, loading, error, refresh } = useNativeRoomSnapshot(session, roomId);
  const avatarUrl = useNativeMediaUrl(session, snapshot?.avatarUrl, {
    width: 96,
    height: 96,
    method: 'crop',
  });

  const supportedPages = useMemo(
    () => new Set(NATIVE_ROOM_SETTINGS_PAGES.map((item) => item.page)),
    []
  );
  const [activePage, setActivePage] = useState<RoomSettingsPage | undefined>(() => {
    if (initialPage && supportedPages.has(initialPage)) return initialPage;
    return screenSize === ScreenSize.Mobile ? undefined : RoomSettingsPage.GeneralPage;
  });

  const myUserId = session.identity()?.userId ?? '';
  const creators = useMemo(() => snapshot?.creators ?? new Set<string>(), [snapshot?.creators]);
  const powerLevels = useMemo(
    () => (snapshot?.powerLevels ?? {}) as IPowerLevels,
    [snapshot?.powerLevels]
  );
  const permissions = useRoomPermissions(creators, powerLevels);

  const handlePageRequestClose = () => {
    if (screenSize === ScreenSize.Mobile) {
      setActivePage(undefined);
      return;
    }
    requestClose();
  };

  const roomName = snapshot?.name || roomId;
  const roomType = snapshot?.isSpace ? 'm.space' : undefined;
  const joinRule = (snapshot?.joinRule as JoinRule) || JoinRule.Invite;

  const renderGeneralBody = () => {
    if (loading && !snapshot) {
      return (
        <Box justifyContent="Center" style={{ padding: config.space.S500 }}>
          <Spinner />
        </Box>
      );
    }
    if (error !== undefined && !snapshot) {
      return (
        <CutoutCard style={{ padding: config.space.S400 }} variant="Critical">
          <Box direction="Column" gap="200">
            <Text size="T300" style={{ color: color.Critical.Main }} className={BreakWord}>
              {formatNativeError(error)}
            </Text>
            <Box>
              <Button size="300" variant="Secondary" fill="Soft" onClick={refresh}>
                <Text size="B300">Retry</Text>
              </Button>
            </Box>
          </Box>
        </CutoutCard>
      );
    }
    if (!snapshot) return null;
    return (
      <Box direction="Column" gap="700">
        <NativeRoomProfileSection
          session={session}
          snapshot={snapshot}
          permissions={permissions}
          myUserId={myUserId}
          onUpdated={refresh}
        />
        <Box direction="Column" gap="100">
          <Text size="L400">Notifications</Text>
          <NativeRoomNotificationSetting roomId={roomId} />
        </Box>
        <Box direction="Column" gap="100">
          <Text size="L400">Options</Text>
          <NativeRoomJoinRulesSection
            session={session}
            snapshot={snapshot}
            permissions={permissions}
            myUserId={myUserId}
            onUpdated={refresh}
          />
          <NativeRoomHistoryVisibilitySection
            session={session}
            snapshot={snapshot}
            permissions={permissions}
            myUserId={myUserId}
            onUpdated={refresh}
          />
          <NativeRoomEncryptionSection
            session={session}
            snapshot={snapshot}
            permissions={permissions}
            myUserId={myUserId}
            onUpdated={refresh}
          />
          <NativeRoomPublishSection
            session={session}
            snapshot={snapshot}
            permissions={permissions}
            myUserId={myUserId}
          />
        </Box>
        <Box direction="Column" gap="100">
          <Text size="L400">Addresses</Text>
          <NativeRoomAddressesSection
            session={session}
            snapshot={snapshot}
            permissions={permissions}
            myUserId={myUserId}
            onUpdated={refresh}
          />
        </Box>
        <Box direction="Column" gap="100">
          <Text size="L400">Advanced Options</Text>
          <NativeRoomUpgradeSection
            session={session}
            snapshot={snapshot}
            permissions={permissions}
            myUserId={myUserId}
            onUpdated={refresh}
            requestClose={requestClose}
          />
        </Box>
      </Box>
    );
  };

  return (
    <SettingsLayout
      label="Room settings"
      items={NATIVE_ROOM_SETTINGS_PAGES}
      activePage={activePage}
      onSelect={setActivePage}
      compact={screenSize === ScreenSize.Mobile}
      requestClose={requestClose}
      header={
        <Box grow="Yes" alignItems="Center" gap="300" style={{ minWidth: 0 }}>
          <Avatar size="300" radii="400">
            <RoomAvatar
              roomId={roomId}
              src={avatarUrl}
              alt={roomName}
              renderFallback={() => (
                <RoomIcon size="50" roomType={roomType} joinRule={joinRule} filled />
              )}
            />
          </Avatar>
          <Text size="T400" style={{ fontWeight: 600 }} truncate>
            {roomName}
          </Text>
        </Box>
      }
    >
      {activePage === RoomSettingsPage.GeneralPage && (
        <Page>
          <PageHeader outlined={false}>
            <Box grow="Yes" gap="200">
              <Box grow="Yes" alignItems="Center" gap="200">
                <Text size="H3" truncate>
                  General
                </Text>
              </Box>
              <Box shrink="No">
                <IconButton onClick={handlePageRequestClose} variant="Surface">
                  <Icon src={Icons.Cross} />
                </IconButton>
              </Box>
            </Box>
          </PageHeader>
          <Box grow="Yes">
            <Scroll hideTrack visibility="Hover">
              <PageContent>{renderGeneralBody()}</PageContent>
            </Scroll>
          </Box>
        </Page>
      )}
      {activePage === RoomSettingsPage.MembersPage && (
        <NativeMembersPage
          roomId={roomId}
          session={session}
          requestClose={handlePageRequestClose}
        />
      )}
      {activePage === RoomSettingsPage.MediaFilesPage && (
        <NativeMediaFiles
          roomId={roomId}
          session={session}
          requestClose={handlePageRequestClose}
        />
      )}
      {activePage === RoomSettingsPage.PermissionsPage && snapshot && (
        <NativePermissionsPage
          session={session}
          snapshot={snapshot}
          permissions={permissions}
          myUserId={myUserId}
          onUpdated={refresh}
          requestClose={handlePageRequestClose}
        />
      )}
    </SettingsLayout>
  );
}
