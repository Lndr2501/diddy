import React, {
  ChangeEventHandler,
  MouseEventHandler,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Avatar,
  Badge,
  Box,
  Button,
  Chip,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  MenuItem,
  PopOut,
  RectCords,
  Scroll,
  Spinner,
  Text,
  Tooltip,
  TooltipProvider,
  color,
  config,
  toRem,
} from 'folds';
import { useVirtualizer } from '@tanstack/react-virtual';
import classNames from 'classnames';
import { RoomMember } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import * as css from './MembersDrawer.css';
import type { NativeSession } from '../../../client/nativeSession';
import type { BackendRoomMember } from '../../../client/rustBackend';
import { creatorsFromMembers } from '../../../client/nativeRoomSettings';
import { formatNativeError } from '../../../client/nativeErrorText';
import { useNativeRoomMembers, useNativeRoomSnapshot } from '../../hooks/useNativeRoomSettings';
import { useNativeMediaUrl } from '../../hooks/useNativeMediaUrl';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { getMxIdLocalPart, getMxIdServer } from '../../utils/matrix';
import { millify } from '../../plugins/millify';
import { useSetSetting, useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';
import { UseStateProvider } from '../../components/UseStateProvider';
import { MembershipFilterMenu } from '../../components/MembershipFilterMenu';
import { MemberSortMenu } from '../../components/MemberSortMenu';
import { MembershipFilterFn, useMembershipFilter, useMembershipFilterMenu } from '../../hooks/useMemberFilter';
import { useMemberSortMenu } from '../../hooks/useMemberSort';
import { UserAvatar } from '../../components/user-avatar';
import { ContainerColor } from '../../styles/ContainerColor.css';
import { useOpenUserRoomProfile, useUserRoomProfileState } from '../../state/hooks/userRoomProfile';
import { NativeInviteUserPrompt } from '../../components/invite-user-prompt';
import { Page, PageContent, PageHeader } from '../../components/page';
import { ServerBadge } from '../../components/server-badge';
import { CutoutCard } from '../../components/cutout-card';
import { BreakWord } from '../../styles/Text.css';
import { getMouseEventCords } from '../../utils/dom';

const ADMIN_POWER_LEVEL = 100;
const MODERATOR_POWER_LEVEL = 50;

export const nativeMemberDisplayName = (member: BackendRoomMember): string =>
  member.displayName?.trim() || getMxIdLocalPart(member.userId) || member.userId;

export const nativeMemberNumericPower = (member: BackendRoomMember): number =>
  member.powerLevel === 'infinite' ? Number.MAX_SAFE_INTEGER : member.powerLevel;

export const nativeMemberPowerGroupLabel = (
  member: BackendRoomMember,
  tags?: Record<string, { name: string }>
): string => {
  if (member.powerLevel === 'infinite') return 'Founder';
  const tag = tags?.[String(member.powerLevel)];
  if (tag?.name) return tag.name;
  if (member.powerLevel >= ADMIN_POWER_LEVEL) return 'Admin';
  if (member.powerLevel >= MODERATOR_POWER_LEVEL) return 'Moderator';
  if (member.powerLevel > 0) return `Power ${member.powerLevel}`;
  return 'Member';
};

type MemberListEntry =
  | { kind: 'label'; label: string; count: number }
  | { kind: 'member'; member: BackendRoomMember };

const filterByMembership = (
  member: BackendRoomMember,
  filterFn: MembershipFilterFn
): boolean => {
  // Reuse Cinny's membership filter menu by passing a minimal adapter shape.
  const stub = { membership: member.membership } as unknown as RoomMember;
  return filterFn(stub);
};

export const buildNativeMemberListEntries = (
  members: readonly BackendRoomMember[],
  filterFn: MembershipFilterFn,
  sortIndex: number,
  searchQuery: string,
  tags?: Record<string, { name: string }>
): MemberListEntry[] => {
  const query = searchQuery.trim().toLowerCase();
  const filtered = members.filter((member) => {
    if (!filterByMembership(member, filterFn)) return false;
    if (!query) return true;
    return (
      member.userId.toLowerCase().includes(query) ||
      nativeMemberDisplayName(member).toLowerCase().includes(query)
    );
  });

  const sorted = [...filtered].sort((a, b) => {
    const powerDiff = nativeMemberNumericPower(b) - nativeMemberNumericPower(a);
    if (powerDiff !== 0) return powerDiff;
    const nameA = nativeMemberDisplayName(a).toLowerCase();
    const nameB = nativeMemberDisplayName(b).toLowerCase();
    const cmp = nameA.localeCompare(nameB);
    // sortIndex 1 is Z-A in MemberSortMenu; 0 is A-Z.
    return sortIndex === 1 ? -cmp : cmp;
  });

  const entries: MemberListEntry[] = [];
  let currentLabel: { kind: 'label'; label: string; count: number } | undefined;
  sorted.forEach((member) => {
    const label = nativeMemberPowerGroupLabel(member, tags);
    if (!currentLabel || currentLabel.label !== label) {
      currentLabel = { kind: 'label', label, count: 0 };
      entries.push(currentLabel);
    }
    currentLabel.count += 1;
    entries.push({ kind: 'member', member });
  });
  return entries;
};

type NativeMemberRowProps = {
  session: NativeSession;
  member: BackendRoomMember;
  pressed: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
  showServerBadge?: boolean;
};

function NativeMemberRow({
  session,
  member,
  pressed,
  onClick,
  showServerBadge,
}: NativeMemberRowProps) {
  const { t } = useTranslation();
  const name = nativeMemberDisplayName(member);
  const avatarUrl = useNativeMediaUrl(session, member.avatarUrl, {
    width: 100,
    height: 100,
    method: 'crop',
  });
  const isAdmin =
    member.powerLevel === 'infinite' ||
    (typeof member.powerLevel === 'number' && member.powerLevel >= ADMIN_POWER_LEVEL);
  const server = showServerBadge ? getMxIdServer(member.userId) : undefined;

  return (
    <MenuItem
      className={css.MemberRow}
      style={{ padding: `0 ${config.space.S200}` }}
      aria-pressed={pressed}
      data-user-id={member.userId}
      variant="Surface"
      radii="400"
      onClick={onClick}
      before={
        <Avatar size="200" radii="Pill">
          <UserAvatar
            surface="members"
            userId={member.userId}
            src={avatarUrl}
            alt={name}
            renderFallback={() => <Icon size="50" src={Icons.User} filled />}
          />
        </Avatar>
      }
      after={
        <Box shrink="No" alignItems="Center" gap="100">
          {member.powerLevel !== 0 && (
            <Badge size="300" variant="Secondary" fill="Soft" radii="Pill">
              <Text size="L400">
                {member.powerLevel === 'infinite' ? '∞' : String(member.powerLevel)}
              </Text>
            </Badge>
          )}
          {isAdmin && (
            <Icon
              className={css.AdminIcon}
              size="100"
              src={Icons.ShieldUser}
              filled
              aria-label={t('room.membersDrawer.admin')}
            />
          )}
          {server && <ServerBadge server={server} fill="None" />}
        </Box>
      }
    >
      <Box grow="Yes" direction="Column" style={{ minWidth: 0 }}>
        <Text size="T400" truncate>
          {name}
        </Text>
        <Text size="T200" priority="300" truncate>
          {member.userId}
        </Text>
      </Box>
    </MenuItem>
  );
}

type NativeMembersDrawerProps = {
  roomId: string;
  session: NativeSession;
  onClose?: () => void;
};

/**
 * Member list panel for the native Rust backend: reads `backend_room_members`
 * (including power levels), supports search/filter/sort, invite (`backend_invite`),
 * and clicking any member to inspect or change power levels in `NativeUserRoomProfile`.
 */
export function NativeMembersDrawer({ roomId, session, onClose }: NativeMembersDrawerProps) {
  const { t } = useTranslation();
  const setPeopleDrawer = useSetSetting(settingsAtom, 'isPeopleDrawer');
  const scrollRef = useRef<HTMLDivElement>(null);
  const { snapshot, refresh: refreshRoom } = useNativeRoomSnapshot(session, roomId);
  const { members, loading, error, refresh: refreshMembers } = useNativeRoomMembers(session, roomId);

  const creators = useMemo(() => {
    const combined = new Set<string>(snapshot?.creators ?? []);
    creatorsFromMembers(members).forEach((id) => combined.add(id));
    return combined;
  }, [snapshot?.creators, members]);

  const powerLevels = useMemo(
    () => snapshot?.powerLevels ?? {},
    [snapshot?.powerLevels]
  );
  const permissions = useRoomPermissions(creators, powerLevels);
  const myUserId = session.identity()?.userId ?? '';
  const canInvite = myUserId ? permissions.action('invite', myUserId) : false;

  const [invitePrompt, setInvitePrompt] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [membershipFilterIndex, setMembershipFilterIndex] = useState(0);
  const [sortFilterIndex, setSortFilterIndex] = useSetting(settingsAtom, 'memberSortFilterIndex');
  const membershipFilterMenu = useMembershipFilterMenu();
  const sortFilterMenu = useMemberSortMenu();
  const membershipFilter = useMembershipFilter(membershipFilterIndex, membershipFilterMenu);

  const openUserRoomProfile = useOpenUserRoomProfile();
  const openProfileUserId = useUserRoomProfileState()?.userId;

  const joinedCount = useMemo(
    () => members.filter((m) => m.membership === 'join').length || snapshot?.joinedMembers || 0,
    [members, snapshot?.joinedMembers]
  );

  const entries = useMemo(
    () =>
      buildNativeMemberListEntries(
        members,
        membershipFilter.filterFn,
        sortFilterIndex,
        searchQuery,
        snapshot?.powerLevelTags
      ),
    [members, membershipFilter.filterFn, sortFilterIndex, searchQuery, snapshot?.powerLevelTags]
  );

  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 40,
    overscan: 10,
  });

  const handleSearchChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    setSearchQuery(evt.currentTarget.value);
  };

  const handleMemberClick: MouseEventHandler<HTMLButtonElement> = useCallback(
    (evt) => {
      const userId = evt.currentTarget.getAttribute('data-user-id');
      if (!userId) return;
      openUserRoomProfile(roomId, undefined, userId, evt.currentTarget.getBoundingClientRect(), 'Left');
    },
    [openUserRoomProfile, roomId]
  );

  const handleClose = () => {
    if (onClose) onClose();
    else setPeopleDrawer(false);
  };

  return (
    <Box
      className={classNames(css.MembersDrawer, ContainerColor({ variant: 'Surface' }))}
      shrink="No"
      direction="Column"
    >
      {invitePrompt && (
        <NativeInviteUserPrompt
          roomId={roomId}
          session={session}
          requestClose={() => setInvitePrompt(false)}
          onInvited={() => {
            refreshMembers();
            refreshRoom();
          }}
        />
      )}
      <Header className={css.MembersDrawerHeader} variant="Surface" size="600">
        <Box grow="Yes" alignItems="Center" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text
              className={css.MembersDrawerTitle}
              title={t('room.membersDrawer.joinedmembercountMembers', {
                joinedMemberCount: joinedCount,
              })}
              size="H5"
              truncate
            >
              {t('room.membersDrawer.members')}{' '}
              <span className={css.MembersDrawerCount}>{millify(joinedCount)}</span>
            </Text>
          </Box>
          <Box shrink="No" alignItems="Center" gap="100">
            <UseStateProvider initial={undefined}>
              {(anchor: RectCords | undefined, setAnchor) => (
                <PopOut
                  anchor={anchor}
                  position="Bottom"
                  align="End"
                  offset={4}
                  content={
                    <MembershipFilterMenu
                      selected={membershipFilterIndex}
                      onSelect={setMembershipFilterIndex}
                      requestClose={() => setAnchor(undefined)}
                    />
                  }
                >
                  <IconButton
                    variant="Surface"
                    fill="None"
                    radii="400"
                    aria-label={t('room.membersDrawer.showName', { name: membershipFilter.name })}
                    title={t('room.membersDrawer.showName', { name: membershipFilter.name })}
                    aria-pressed={!!anchor || membershipFilterIndex !== 0}
                    onClick={((evt) =>
                      setAnchor(
                        evt.currentTarget.getBoundingClientRect()
                      )) as MouseEventHandler<HTMLButtonElement>}
                  >
                    <Icon size="100" src={Icons.Filter} />
                  </IconButton>
                </PopOut>
              )}
            </UseStateProvider>
            <UseStateProvider initial={undefined}>
              {(anchor: RectCords | undefined, setAnchor) => (
                <PopOut
                  anchor={anchor}
                  position="Bottom"
                  align="End"
                  offset={4}
                  content={
                    <MemberSortMenu
                      selected={sortFilterIndex}
                      onSelect={setSortFilterIndex}
                      requestClose={() => setAnchor(undefined)}
                    />
                  }
                >
                  <IconButton
                    variant="Surface"
                    fill="None"
                    radii="400"
                    aria-label={t('room.membersDrawer.sortName', {
                      name: sortFilterMenu[sortFilterIndex]?.name ?? '',
                    })}
                    title={t('room.membersDrawer.sortName', {
                      name: sortFilterMenu[sortFilterIndex]?.name ?? '',
                    })}
                    aria-pressed={!!anchor}
                    onClick={((evt) =>
                      setAnchor(
                        evt.currentTarget.getBoundingClientRect()
                      )) as MouseEventHandler<HTMLButtonElement>}
                  >
                    <Icon size="100" src={Icons.Sort} />
                  </IconButton>
                </PopOut>
              )}
            </UseStateProvider>
            {canInvite && (
              <IconButton
                variant="Surface"
                fill="None"
                radii="400"
                aria-label={t('room.membersDrawer.invite')}
                title={t('room.membersDrawer.invite')}
                aria-pressed={invitePrompt}
                onClick={() => setInvitePrompt(true)}
              >
                <Icon size="100" src={Icons.UserPlus} />
              </IconButton>
            )}
            <TooltipProvider
              position="Bottom"
              align="End"
              offset={4}
              tooltip={
                <Tooltip>
                  <Text>{t('room.membersDrawer.close')}</Text>
                </Tooltip>
              }
            >
              {(triggerRef) => (
                <IconButton
                  ref={triggerRef}
                  variant="Surface"
                  fill="None"
                  radii="400"
                  onClick={handleClose}
                >
                  <Icon src={Icons.Cross} />
                </IconButton>
              )}
            </TooltipProvider>
          </Box>
        </Box>
      </Header>

      <Box className={css.MemberDrawerContentBase} grow="Yes">
        <Scroll ref={scrollRef} variant="Surface" size="300" visibility="Hover" hideTrack>
          <Box className={css.MemberDrawerContent} direction="Column" gap="200">
            <Box className={css.DrawerGroup} direction="Column" gap="200">
              <Input
                value={searchQuery}
                onChange={handleSearchChange}
                style={{ paddingRight: config.space.S200 }}
                placeholder={t('room.membersDrawer.typeName')}
                variant="SurfaceVariant"
                size="400"
                radii="400"
                before={<Icon size="50" src={Icons.Search} />}
                after={
                  searchQuery && (
                    <IconButton
                      size="300"
                      radii="300"
                      variant="SurfaceVariant"
                      fill="None"
                      onClick={() => setSearchQuery('')}
                      aria-label="Clear search"
                    >
                      <Icon size="50" src={Icons.Cross} />
                    </IconButton>
                  )
                }
              />
            </Box>

            {error !== undefined && (
              <CutoutCard style={{ padding: config.space.S200 }} variant="Critical">
                <Box direction="Column" gap="100">
                  <Text size="T200" className={BreakWord} style={{ color: color.Critical.Main }}>
                    {formatNativeError(error)}
                  </Text>
                  <Button size="300" variant="Secondary" fill="Soft" onClick={refreshMembers}>
                    <Text size="B300">Retry</Text>
                  </Button>
                </Box>
              </CutoutCard>
            )}

            {loading && members.length === 0 && (
              <Box justifyContent="Center" style={{ padding: config.space.S300 }}>
                <Spinner />
              </Box>
            )}

            {!loading && error === undefined && entries.length === 0 && (
              <Text style={{ padding: config.space.S300 }} align="Center">
                {t('room.membersDrawer.noNameMembers', { name: membershipFilter.name })}
              </Text>
            )}

            <Box className={css.MembersGroup} direction="Column" gap="100">
              <div
                style={{
                  position: 'relative',
                  height: virtualizer.getTotalSize(),
                }}
              >
                {virtualizer.getVirtualItems().map((vItem) => {
                  const entry = entries[vItem.index];
                  if (entry.kind === 'label') {
                    return (
                      <Text
                        style={{ transform: `translateY(${vItem.start}px)` }}
                        data-index={vItem.index}
                        ref={virtualizer.measureElement}
                        key={`${roomId}-label-${vItem.index}`}
                        className={classNames(css.MembersGroupLabel, css.DrawerVirtualItem)}
                        size="L400"
                      >
                        {`${entry.label} — ${entry.count}`}
                      </Text>
                    );
                  }
                  return (
                    <div
                      style={{ transform: `translateY(${vItem.start}px)` }}
                      className={css.DrawerVirtualItem}
                      data-index={vItem.index}
                      key={`${roomId}-${entry.member.userId}`}
                      ref={virtualizer.measureElement}
                    >
                      <NativeMemberRow
                        session={session}
                        member={entry.member}
                        pressed={openProfileUserId === entry.member.userId}
                        onClick={handleMemberClick}
                      />
                    </div>
                  );
                })}
              </div>
            </Box>
          </Box>
        </Scroll>
      </Box>
    </Box>
  );
}

type NativeMembersPageProps = {
  roomId: string;
  session: NativeSession;
  requestClose: () => void;
};

/** Full-page Members tab used inside Room Settings on the native backend. */
export function NativeMembersPage({ roomId, session, requestClose }: NativeMembersPageProps) {
  const { snapshot, refresh: refreshRoom } = useNativeRoomSnapshot(session, roomId);
  const { members, loading, error, refresh: refreshMembers } = useNativeRoomMembers(session, roomId);
  const [invitePrompt, setInvitePrompt] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [membershipFilterIndex, setMembershipFilterIndex] = useState(0);
  const [sortFilterIndex, setSortFilterIndex] = useSetting(settingsAtom, 'memberSortFilterIndex');
  const membershipFilterMenu = useMembershipFilterMenu();
  const sortFilterMenu = useMemberSortMenu();
  const membershipFilter = useMembershipFilter(membershipFilterIndex, membershipFilterMenu);

  const openProfile = useOpenUserRoomProfile();
  const openProfileUserId = useUserRoomProfileState()?.userId;

  const creators = useMemo(() => {
    const combined = new Set<string>(snapshot?.creators ?? []);
    creatorsFromMembers(members).forEach((id) => combined.add(id));
    return combined;
  }, [snapshot?.creators, members]);

  const permissions = useRoomPermissions(creators, snapshot?.powerLevels ?? {});
  const myUserId = session.identity()?.userId ?? '';
  const canInvite = myUserId ? permissions.action('invite', myUserId) : false;

  const joinedCount = useMemo(
    () => members.filter((m) => m.membership === 'join').length || snapshot?.joinedMembers || 0,
    [members, snapshot?.joinedMembers]
  );

  const entries = useMemo(
    () =>
      buildNativeMemberListEntries(
        members,
        membershipFilter.filterFn,
        sortFilterIndex,
        searchQuery,
        snapshot?.powerLevelTags
      ),
    [members, membershipFilter.filterFn, sortFilterIndex, searchQuery, snapshot?.powerLevelTags]
  );

  const handleMemberClick: MouseEventHandler<HTMLButtonElement> = (evt) => {
    const userId = evt.currentTarget.getAttribute('data-user-id');
    if (userId) {
      openProfile(roomId, undefined, userId, getMouseEventCords(evt.nativeEvent));
    }
  };

  return (
    <Page>
      {invitePrompt && (
        <NativeInviteUserPrompt
          roomId={roomId}
          session={session}
          requestClose={() => setInvitePrompt(false)}
          onInvited={() => {
            refreshMembers();
            refreshRoom();
          }}
        />
      )}
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              {joinedCount} Members
            </Text>
          </Box>
          <Box shrink="No" alignItems="Center" gap="200">
            {canInvite && (
              <Button
                size="300"
                variant="Primary"
                radii="300"
                before={<Icon size="100" src={Icons.UserPlus} />}
                onClick={() => setInvitePrompt(true)}
              >
                <Text size="B300">Invite</Text>
              </Button>
            )}
            <IconButton onClick={requestClose} variant="Surface">
              <Icon src={Icons.Cross} />
            </IconButton>
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes" style={{ position: 'relative' }}>
        <Scroll hideTrack visibility="Hover">
          <PageContent>
            <Box direction="Column" gap="300">
              <Input
                value={searchQuery}
                onChange={(evt) => setSearchQuery(evt.currentTarget.value)}
                before={<Icon size="200" src={Icons.Search} />}
                variant="SurfaceVariant"
                size="500"
                placeholder="Search"
                outlined
              />
              <Box alignItems="Center" justifyContent="End" gap="200">
                <UseStateProvider initial={undefined}>
                  {(anchor: RectCords | undefined, setAnchor) => (
                    <PopOut
                      anchor={anchor}
                      position="Bottom"
                      align="Start"
                      offset={4}
                      content={
                        <MembershipFilterMenu
                          selected={membershipFilterIndex}
                          onSelect={setMembershipFilterIndex}
                          requestClose={() => setAnchor(undefined)}
                        />
                      }
                    >
                      <Chip
                        onClick={((evt) =>
                          setAnchor(
                            evt.currentTarget.getBoundingClientRect()
                          )) as MouseEventHandler<HTMLButtonElement>}
                        variant="SurfaceVariant"
                        size="400"
                        radii="300"
                        before={<Icon src={Icons.Filter} size="50" />}
                      >
                        <Text size="T200">{membershipFilter.name}</Text>
                      </Chip>
                    </PopOut>
                  )}
                </UseStateProvider>
                <UseStateProvider initial={undefined}>
                  {(anchor: RectCords | undefined, setAnchor) => (
                    <PopOut
                      anchor={anchor}
                      position="Bottom"
                      align="End"
                      offset={4}
                      content={
                        <MemberSortMenu
                          selected={sortFilterIndex}
                          onSelect={setSortFilterIndex}
                          requestClose={() => setAnchor(undefined)}
                        />
                      }
                    >
                      <Chip
                        onClick={((evt) =>
                          setAnchor(
                            evt.currentTarget.getBoundingClientRect()
                          )) as MouseEventHandler<HTMLButtonElement>}
                        variant="SurfaceVariant"
                        size="400"
                        radii="300"
                        after={<Icon src={Icons.Sort} size="50" />}
                      >
                        <Text size="T200">{sortFilterMenu[sortFilterIndex]?.name ?? ''}</Text>
                      </Chip>
                    </PopOut>
                  )}
                </UseStateProvider>
              </Box>

              {error !== undefined && (
                <CutoutCard style={{ padding: config.space.S300 }} variant="Critical">
                  <Box direction="Column" gap="200">
                    <Text size="T200" className={BreakWord} style={{ color: color.Critical.Main }}>
                      {formatNativeError(error)}
                    </Text>
                    <Box>
                      <Button size="300" variant="Secondary" fill="Soft" onClick={refreshMembers}>
                        <Text size="B300">Retry</Text>
                      </Button>
                    </Box>
                  </Box>
                </CutoutCard>
              )}

              {loading && members.length === 0 && (
                <Box justifyContent="Center" style={{ padding: config.space.S400 }}>
                  <Spinner />
                </Box>
              )}

              {!loading && error === undefined && entries.length === 0 && (
                <Text style={{ padding: config.space.S300 }} align="Center">
                  {`No "${membershipFilter.name}" Members`}
                </Text>
              )}

              <Box direction="Column" gap="100">
                {entries.map((entry, idx) =>
                  entry.kind === 'label' ? (
                    <div
                      key={`label-${entry.label}`}
                      style={{ paddingTop: idx === 0 ? 0 : toRem(16) }}
                    >
                      <Text size="L400">{`${entry.label} — ${entry.count}`}</Text>
                    </div>
                  ) : (
                    <NativeMemberRow
                      key={entry.member.userId}
                      session={session}
                      member={entry.member}
                      pressed={openProfileUserId === entry.member.userId}
                      onClick={handleMemberClick}
                      showServerBadge
                    />
                  )
                )}
              </Box>
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
