import React, { useMemo, useState } from 'react';
import {
  Avatar,
  Box,
  Button,
  Icon,
  IconButton,
  Icons,
  Scroll,
  Spinner,
  Text,
  color,
  config,
} from 'folds';
import { JoinRule } from 'matrix-js-sdk';
import type { NativeSession } from '../../../client/nativeSession';
import { formatNativeError } from '../../../client/nativeErrorText';
import { useNativeRoomSnapshot } from '../../hooks/useNativeRoomSettings';
import { useNativeMediaUrl } from '../../hooks/useNativeMediaUrl';
import { useRoomPermissions } from '../../hooks/useRoomPermissions';
import { IPowerLevels } from '../../hooks/usePowerLevels';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { SettingsLayout, SettingsNavItem } from '../common-settings/SettingsLayout';
import { Page, PageContent, PageHeader } from '../../components/page';
import { RoomAvatar, RoomIcon } from '../../components/room-avatar';
import { CutoutCard } from '../../components/cutout-card';
import { SequenceCard } from '../../components/sequence-card';
import { SettingTile } from '../../components/setting-tile';
import { NativeMembersPage } from '../room/NativeMembersDrawer';
import {
  NativePermissionsPage,
  NativeRoomJoinRulesSection,
  NativeRoomProfileSection,
} from '../room-settings/NativeRoomSettings';
import {
  NativeRoomAddressesSection,
  NativeRoomPublishSection,
  NativeRoomUpgradeSection,
} from '../room-settings/NativeRoomAddresses';
import { usePermissionGroups as useSpacePermissionGroups } from './permissions/usePermissionItems';
import { SpaceSettingsPage } from '../../state/spaceSettings';
import { copyToClipboard } from '../../utils/dom';
import { BreakWord } from '../../styles/Text.css';
import { SequenceCardStyle } from './styles.css';

type NativeSpaceSettingsProps = {
  roomId: string;
  session: NativeSession;
  initialPage?: SpaceSettingsPage;
  requestClose: () => void;
};

const NATIVE_SPACE_SETTINGS_PAGES: SettingsNavItem<SpaceSettingsPage>[] = [
  { page: SpaceSettingsPage.GeneralPage, name: 'General', icon: Icons.Setting },
  { page: SpaceSettingsPage.MembersPage, name: 'Members', icon: Icons.User },
  { page: SpaceSettingsPage.PermissionsPage, name: 'Permissions', icon: Icons.Lock },
  { page: SpaceSettingsPage.DeveloperToolsPage, name: 'Developer Tools', icon: Icons.Terminal },
];

/** Space settings dialog on the native Rust backend. */
export function NativeSpaceSettings({
  roomId,
  session,
  initialPage,
  requestClose,
}: NativeSpaceSettingsProps) {
  const screenSize = useScreenSizeContext();
  const { snapshot, loading, error, refresh } = useNativeRoomSnapshot(session, roomId);
  const avatarUrl = useNativeMediaUrl(session, snapshot?.avatarUrl, {
    width: 96,
    height: 96,
    method: 'crop',
  });
  const spacePermissionGroups = useSpacePermissionGroups();

  const supportedPages = useMemo(
    () => new Set(NATIVE_SPACE_SETTINGS_PAGES.map((item) => item.page)),
    []
  );
  const [activePage, setActivePage] = useState<SpaceSettingsPage | undefined>(() => {
    if (initialPage && supportedPages.has(initialPage)) return initialPage;
    return screenSize === ScreenSize.Mobile ? undefined : SpaceSettingsPage.GeneralPage;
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

  const spaceName = snapshot?.name || roomId;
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
          <Text size="L400">Options</Text>
          <NativeRoomJoinRulesSection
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
      label="Space settings"
      items={NATIVE_SPACE_SETTINGS_PAGES}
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
              alt={spaceName}
              renderFallback={() => (
                <RoomIcon size="50" roomType="m.space" joinRule={joinRule} filled />
              )}
            />
          </Avatar>
          <Text size="T400" style={{ fontWeight: 600 }} truncate>
            {spaceName}
          </Text>
        </Box>
      }
    >
      {activePage === SpaceSettingsPage.GeneralPage && (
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
      {activePage === SpaceSettingsPage.MembersPage && (
        <NativeMembersPage
          roomId={roomId}
          session={session}
          requestClose={handlePageRequestClose}
        />
      )}
      {activePage === SpaceSettingsPage.PermissionsPage && snapshot && (
        <NativePermissionsPage
          session={session}
          snapshot={snapshot}
          permissions={permissions}
          myUserId={myUserId}
          onUpdated={refresh}
          requestClose={handlePageRequestClose}
          permissionGroups={spacePermissionGroups}
        />
      )}
      {activePage === SpaceSettingsPage.DeveloperToolsPage && (
        <Page>
          <PageHeader outlined={false}>
            <Box grow="Yes" gap="200">
              <Box grow="Yes" alignItems="Center" gap="200">
                <Text size="H3" truncate>
                  Developer Tools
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
              <PageContent>
                <Box direction="Column" gap="400">
                  <SequenceCard
                    className={SequenceCardStyle}
                    variant="SurfaceVariant"
                    direction="Column"
                    gap="400"
                  >
                    <SettingTile
                      title="Space ID"
                      description={roomId}
                      after={
                        <Button
                          size="300"
                          variant="Secondary"
                          fill="Soft"
                          radii="300"
                          onClick={() => copyToClipboard(roomId)}
                        >
                          <Text size="B300">Copy</Text>
                        </Button>
                      }
                    />
                  </SequenceCard>
                  {snapshot && (
                    <SequenceCard
                      className={SequenceCardStyle}
                      variant="SurfaceVariant"
                      direction="Column"
                      gap="400"
                    >
                      <SettingTile
                        title="Space Version"
                        description={snapshot.roomVersion}
                      />
                    </SequenceCard>
                  )}
                </Box>
              </PageContent>
            </Scroll>
          </Box>
        </Page>
      )}
    </SettingsLayout>
  );
}
