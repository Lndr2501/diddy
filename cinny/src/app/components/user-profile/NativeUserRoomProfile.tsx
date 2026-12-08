import React, { MouseEventHandler, useCallback, useMemo, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  Chip,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Line,
  Menu,
  MenuItem,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  PopOut,
  RectCords,
  Spinner,
  Text,
  color,
  config,
  toRem,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import { isKeyHotkey } from 'is-hotkey';
import { useTranslation } from 'react-i18next';
import type { NativeSession } from '../../../client/nativeSession';
import {
  creatorsFromMembers,
  inviteNativeMember,
  setNativeMemberPowerLevel,
} from '../../../client/nativeRoomSettings';
import { setNativeIgnoredUsers } from '../../../client/nativeAccountData';
import { moderationOptions } from '../../../client/nativeModeration';
import { formatNativeError } from '../../../client/nativeErrorText';
import { useNativeRoomMembers, useNativeRoomSnapshot } from '../../hooks/useNativeRoomSettings';
import { useNativeMediaUrl } from '../../hooks/useNativeMediaUrl';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { useMemberPowerCompare } from '../../hooks/useMemberPowerCompare';
import { useGetMemberPowerLevel } from '../../hooks/usePowerLevels';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { getMxIdLocalPart, getMxIdServer } from '../../utils/matrix';
import { stopPropagation } from '../../utils/keyboard';
import { StateEvent } from '../../../types/matrix/room';
import { useOpenRoomSettings } from '../../state/hooks/roomSettings';
import { RoomSettingsPage } from '../../state/roomSettings';
import { useOpenLargeUserProfile } from '../../state/hooks/userRoomProfile';
import { NativeModerationActions } from './NativeModerationActions';
import { ProfileCardView } from './ProfileCardView';
import { IgnoredUserAlert, ShareChip } from './UserChips';
import { PowerColorBadge } from '../power';
import { CutoutCard } from '../cutout-card';
import { SettingTile } from '../setting-tile';
import { BreakWord } from '../../styles/Text.css';

type PowerOption = { level: number; name: string; color?: string };

const DEFAULT_POWER_OPTIONS: PowerOption[] = [
  { level: 100, name: 'Admin' },
  { level: 50, name: 'Moderator' },
  { level: 0, name: 'Member' },
];

type ConfirmPowerDialogProps = {
  title: string;
  body: string;
  buttonLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
};

function ConfirmPowerDialog({
  title,
  body,
  buttonLabel,
  onCancel,
  onConfirm,
}: ConfirmPowerDialogProps) {
  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: onCancel,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog variant="Surface">
            <Header
              style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
              variant="Surface"
              size="500"
            >
              <Box grow="Yes">
                <Text size="H4">{title}</Text>
              </Box>
              <IconButton size="300" onClick={onCancel} radii="400">
                <Icon src={Icons.Cross} />
              </IconButton>
            </Header>
            <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column" gap="400">
              <Text priority="400">{body}</Text>
              <Button type="button" variant="Warning" onClick={onConfirm}>
                <Text size="B400">{buttonLabel}</Text>
              </Button>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

type NativeUserRoomProfileProps = {
  roomId: string;
  userId: string;
  session: NativeSession;
  large?: boolean;
};

/**
 * Member profile popover / modal on the native backend: displays power level,
 * supports power-level changes (`m.room.power_levels`), invites (`backend_invite`),
 * blocking (`m.ignored_user_list`), and kick / ban / unban
 * (`backend_kick`, `backend_ban`, `backend_unban`).
 */
export function NativeUserRoomProfile({
  roomId,
  userId,
  session,
  large,
}: NativeUserRoomProfileProps) {
  const { t } = useTranslation();
  const { snapshot, refresh: refreshRoom } = useNativeRoomSnapshot(session, roomId);
  const { members, refresh: refreshMembers } = useNativeRoomMembers(session, roomId);
  const ignoredUsers = useIgnoredUsers();
  const ignored = ignoredUsers.includes(userId);
  const openRoomSettings = useOpenRoomSettings();
  const openLargeProfile = useOpenLargeUserProfile();

  const member = useMemo(() => members.find((m) => m.userId === userId), [members, userId]);
  const myUserId = session.identity()?.userId ?? '';
  const notMe = userId !== myUserId;

  const creators = useMemo(() => {
    const combined = new Set<string>(snapshot?.creators ?? []);
    creatorsFromMembers(members).forEach((id) => combined.add(id));
    return combined;
  }, [snapshot?.creators, members]);

  const powerLevels = useMemo(() => snapshot?.powerLevels ?? {}, [snapshot?.powerLevels]);
  const permissions = useRoomPermissions(creators, powerLevels);
  const getMemberPowerLevel = useGetMemberPowerLevel(powerLevels);
  const { hasMorePower } = useMemberPowerCompare(creators, powerLevels);

  const isCreator = creators.has(userId) || member?.powerLevel === 'infinite';
  const currentPower =
    member && typeof member.powerLevel === 'number'
      ? member.powerLevel
      : getMemberPowerLevel(userId);
  const myPower = getMemberPowerLevel(myUserId);
  const canChangePower =
    !isCreator &&
    permissions.stateEvent(StateEvent.RoomPowerLevels, myUserId) &&
    (myUserId === userId || hasMorePower(myUserId, userId));
  const canInvite = permissions.action('invite', myUserId);
  const moderation = moderationOptions({
    isSelf: !notMe,
    membership: member?.membership,
    targetIsCreator: isCreator,
    hasMorePower: hasMorePower(myUserId, userId),
    canKick: permissions.action('kick', myUserId),
    canBan: permissions.action('ban', myUserId),
  });

  const powerOptions: PowerOption[] = useMemo(() => {
    const map = new Map<number, PowerOption>();
    DEFAULT_POWER_OPTIONS.forEach((opt) => map.set(opt.level, opt));
    if (snapshot?.powerLevelTags) {
      Object.entries(snapshot.powerLevelTags).forEach(([k, v]) => {
        const level = Number.parseInt(k, 10);
        if (Number.isSafeInteger(level) && v?.name) {
          map.set(level, { level, name: v.name, color: v.color });
        }
      });
    }
    if (!map.has(currentPower)) {
      map.set(currentPower, { level: currentPower, name: `Power ${currentPower}` });
    }
    return Array.from(map.values()).sort((a, b) => b.level - a.level);
  }, [snapshot?.powerLevelTags, currentPower]);

  const activePowerOption =
    powerOptions.find((opt) => opt.level === currentPower) ?? {
      level: currentPower,
      name: `Power ${currentPower}`,
    };

  const displayName = member?.displayName ?? getMxIdLocalPart(userId) ?? userId;
  const server = getMxIdServer(userId);
  const avatarUrl = useNativeMediaUrl(session, member?.avatarUrl, {
    width: 128,
    height: 128,
    method: 'crop',
  });

  const [powerMenuCords, setPowerMenuCords] = useState<RectCords>();
  const [selfDemoteLevel, setSelfDemoteLevel] = useState<number>();
  const [sharedPowerLevel, setSharedPowerLevel] = useState<number>();

  const [powerState, changePower] = useAsyncCallback<string, unknown, [number]>(
    useCallback(
      async (level: number) => {
        const eventId = await setNativeMemberPowerLevel(session, roomId, userId, level);
        refreshRoom();
        refreshMembers();
        return eventId;
      },
      [session, roomId, userId, refreshRoom, refreshMembers]
    )
  );
  const changingPower = powerState.status === AsyncStatus.Loading;

  const handleSelectPower = (level: number) => {
    setPowerMenuCords(undefined);
    if (!canChangePower || level === currentPower) return;
    if (userId === myUserId) {
      setSelfDemoteLevel(level);
      return;
    }
    if (!creators.has(myUserId) && level === myPower) {
      setSharedPowerLevel(level);
      return;
    }
    changePower(level).catch(() => undefined);
  };

  const [inviteState, inviteBack] = useAsyncCallback<void, unknown, []>(
    useCallback(async () => {
      await inviteNativeMember(session, roomId, userId);
      refreshMembers();
    }, [session, roomId, userId, refreshMembers])
  );
  const inviting = inviteState.status === AsyncStatus.Loading;

  const [ignoreState, toggleIgnore] = useAsyncCallback<void, unknown, []>(
    useCallback(async () => {
      const next = ignored
        ? ignoredUsers.filter((id) => id !== userId)
        : [...ignoredUsers, userId];
      await setNativeIgnoredUsers(session, next);
    }, [session, ignored, ignoredUsers, userId])
  );
  const togglingIgnore = ignoreState.status === AsyncStatus.Loading;

  const openPowerMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setPowerMenuCords(evt.currentTarget.getBoundingClientRect());
  };

  const membershipLabel = member?.membership
    ? member.membership.charAt(0).toUpperCase() + member.membership.slice(1)
    : undefined;

  let powerChipBefore = <PowerColorBadge color={activePowerOption.color} />;
  if (powerMenuCords) {
    powerChipBefore = <Icon size="50" src={Icons.ChevronBottom} />;
  } else if (changingPower) {
    powerChipBefore = <Spinner size="50" variant="Secondary" fill="Soft" />;
  }

  return (
    <ProfileCardView
      userId={userId}
      displayName={displayName}
      avatarUrl={avatarUrl}
      profile={undefined}
      layout={large ? 'expanded' : 'compact'}
      large={large}
      onAvatarClick={large ? undefined : () => openLargeProfile(roomId, userId)}
      meta={
        <>
          <ShareChip userId={userId} />
          {server && (
            <Chip variant="SurfaceVariant" radii="Pill" disabled>
              <Text size="B300" truncate>
                {server}
              </Text>
            </Chip>
          )}
          {membershipLabel && (
            <Badge size="400" variant="Secondary" fill="Soft" radii="Pill">
              <Text size="L400">{membershipLabel}</Text>
            </Badge>
          )}
          {isCreator ? (
            <Chip variant="Success" outlined radii="Pill" disabled>
              <Text size="B300" truncate>
                Founder
              </Text>
            </Chip>
          ) : (
            <PopOut
              anchor={powerMenuCords}
              position="Bottom"
              align="Start"
              offset={4}
              content={
                <FocusTrap
                  focusTrapOptions={{
                    initialFocus: false,
                    onDeactivate: () => setPowerMenuCords(undefined),
                    clickOutsideDeactivates: true,
                    escapeDeactivates: stopPropagation,
                    isKeyForward: (evt: KeyboardEvent) => isKeyHotkey('arrowdown', evt),
                    isKeyBackward: (evt: KeyboardEvent) => isKeyHotkey('arrowup', evt),
                  }}
                >
                  <Menu>
                    <Box
                      direction="Column"
                      gap="100"
                      style={{ padding: config.space.S100, maxWidth: toRem(220) }}
                    >
                      {powerState.status === AsyncStatus.Error && (
                        <CutoutCard style={{ padding: config.space.S200 }} variant="Critical">
                          <Text className={BreakWord} size="T200">
                            {formatNativeError(powerState.error)}
                          </Text>
                        </CutoutCard>
                      )}
                      {powerOptions.map((opt) => {
                        const selected = opt.level === currentPower;
                        const canAssign = creators.has(myUserId) || opt.level <= myPower;
                        return (
                          <MenuItem
                            key={opt.level}
                            variant={selected ? 'Primary' : 'Surface'}
                            fill="None"
                            size="300"
                            radii="400"
                            aria-disabled={changingPower || !canChangePower || !canAssign}
                            aria-pressed={selected}
                            before={<PowerColorBadge color={opt.color} />}
                            onClick={
                              canChangePower && canAssign
                                ? () => handleSelectPower(opt.level)
                                : undefined
                            }
                          >
                            <Text size="B300">{`${opt.name} (${opt.level})`}</Text>
                          </MenuItem>
                        );
                      })}
                    </Box>
                    <Line size="300" />
                    <div style={{ padding: config.space.S100 }}>
                      <MenuItem
                        variant="Surface"
                        fill="None"
                        size="300"
                        radii="400"
                        onClick={() => {
                          setPowerMenuCords(undefined);
                          openRoomSettings(roomId, undefined, RoomSettingsPage.PermissionsPage);
                        }}
                      >
                        <Text size="B300">{t('profile.powerChip.managePowers')}</Text>
                      </MenuItem>
                    </div>
                  </Menu>
                </FocusTrap>
              }
            >
              <Chip
                variant={powerState.status === AsyncStatus.Error ? 'Critical' : 'SurfaceVariant'}
                radii="Pill"
                before={powerChipBefore}
                onClick={openPowerMenu}
                aria-pressed={!!powerMenuCords}
              >
                <Text size="B300" truncate>
                  {`${activePowerOption.name} (${currentPower})`}
                </Text>
              </Chip>
            </PopOut>
          )}
        </>
      }
    >
      {powerState.status === AsyncStatus.Error && (
        <CutoutCard style={{ padding: config.space.S200 }} variant="Critical">
          <Text className={BreakWord} size="T200" style={{ color: color.Critical.Main }}>
            {formatNativeError(powerState.error)}
          </Text>
        </CutoutCard>
      )}
      {inviteState.status === AsyncStatus.Error && (
        <CutoutCard style={{ padding: config.space.S200 }} variant="Critical">
          <Text className={BreakWord} size="T200" style={{ color: color.Critical.Main }}>
            {formatNativeError(inviteState.error)}
          </Text>
        </CutoutCard>
      )}
      {ignoreState.status === AsyncStatus.Error && (
        <CutoutCard style={{ padding: config.space.S200 }} variant="Critical">
          <Text className={BreakWord} size="T200" style={{ color: color.Critical.Main }}>
            {formatNativeError(ignoreState.error)}
          </Text>
        </CutoutCard>
      )}
      {ignored && <IgnoredUserAlert />}
      {notMe && (
        <CutoutCard style={{ padding: config.space.S200 }} variant="SurfaceVariant">
          <SettingTile>
            <Box direction="Column" gap="200">
              <Box gap="200" wrap="Wrap">
                {canInvite && member?.membership === 'leave' && (
                  <Button
                    size="300"
                    variant="Primary"
                    radii="300"
                    disabled={inviting}
                    before={inviting && <Spinner size="100" variant="Primary" fill="Solid" />}
                    onClick={() => inviteBack().catch(() => undefined)}
                  >
                    <Text size="B300">{t('profile.chips.inviteToRoom')}</Text>
                  </Button>
                )}
                <Button
                  size="300"
                  variant="Critical"
                  fill="Soft"
                  radii="300"
                  disabled={togglingIgnore}
                  before={togglingIgnore && <Spinner size="100" variant="Critical" />}
                  onClick={() => toggleIgnore().catch(() => undefined)}
                >
                  <Text size="B300">
                    {ignored ? t('profile.chips.unblockUser') : t('profile.chips.blockUser')}
                  </Text>
                </Button>
                <NativeModerationActions
                  session={session}
                  roomId={roomId}
                  userId={userId}
                  options={moderation}
                  onDone={refreshMembers}
                />
              </Box>
            </Box>
          </SettingTile>
        </CutoutCard>
      )}
      {typeof selfDemoteLevel === 'number' && (
        <ConfirmPowerDialog
          title={t('profile.powerChip.selfDemotion')}
          body={t('profile.powerChip.youAreAboutTo')}
          buttonLabel={t('profile.powerChip.demote')}
          onCancel={() => setSelfDemoteLevel(undefined)}
          onConfirm={() => {
            const level = selfDemoteLevel;
            setSelfDemoteLevel(undefined);
            changePower(level).catch(() => undefined);
          }}
        />
      )}
      {typeof sharedPowerLevel === 'number' && (
        <ConfirmPowerDialog
          title={t('profile.powerChip.sharedPower')}
          body={t('profile.powerChip.youArePromotingThe')}
          buttonLabel={t('profile.powerChip.promote')}
          onCancel={() => setSharedPowerLevel(undefined)}
          onConfirm={() => {
            const level = sharedPowerLevel;
            setSharedPowerLevel(undefined);
            changePower(level).catch(() => undefined);
          }}
        />
      )}
    </ProfileCardView>
  );
}
