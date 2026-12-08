import React, { MouseEventHandler, useState } from 'react';
import { Box, config, Icon, Icons, Menu, PopOut, RectCords, Text } from 'folds';
import FocusTrap from 'focus-trap-react';
import { useNavigate } from 'react-router-dom';
import { SidebarAvatar, SidebarItem, SidebarItemTooltip } from '../../../components/sidebar';
import * as css from '../../../components/sidebar/Sidebar.css';
import { stopPropagation } from '../../../utils/keyboard';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
import {
  encodeSearchParamValueArray,
  getCreatePath,
  getSpacePath,
  withSearchParam,
} from '../../pathUtils';
import { useCreateSelected } from '../../../hooks/router/useCreateSelected';
import { JoinAddressPrompt } from '../../../components/join-address-prompt';
import { _RoomSearchParams } from '../../paths';
import { useTranslation } from 'react-i18next';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import {
  useNativeRoomListState,
  useNativeRoomListStore,
} from '../../../hooks/useNativeRoomList';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { resolveRoomIdFromAlias } from '../../../../client/nativeRoomListStore';
import { isRoomAlias } from '../../../utils/matrix';

export function CreateTab() {
  const { t } = useTranslation();
  const createSelected = useCreateSelected();
  const nativeSession = useNativeSession();
  const nativeStore = useNativeRoomListStore();
  const nativeState = useNativeRoomListState();
  const { navigateRoom, navigateSpace } = useRoomNavigate();

  const navigate = useNavigate();
  const [menuCords, setMenuCords] = useState<RectCords>();
  const [joinAddress, setJoinAddress] = useState(false);

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(menuCords ? undefined : evt.currentTarget.getBoundingClientRect());
  };

  const handleCreateSpace = () => {
    navigate(getCreatePath());
    setMenuCords(undefined);
  };

  const handleJoinWithAddress = () => {
    setJoinAddress(true);
    setMenuCords(undefined);
  };

  return (
    <SidebarItem active={createSelected}>
      <SidebarItemTooltip tooltip={t('nav.create.addSpace')}>
        {(triggerRef) => (
          <PopOut
            anchor={menuCords}
            position="Right"
            align="Center"
            content={
              <FocusTrap
                focusTrapOptions={{
                  returnFocusOnDeactivate: false,
                  initialFocus: false,
                  onDeactivate: () => setMenuCords(undefined),
                  clickOutsideDeactivates: true,
                  isKeyForward: (evt: KeyboardEvent) =>
                    evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
                  isKeyBackward: (evt: KeyboardEvent) =>
                    evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
                  escapeDeactivates: stopPropagation,
                }}
              >
                <Menu>
                  <Box direction="Column">
                    <SequenceCard
                      style={{ padding: config.space.S300 }}
                      variant="Surface"
                      direction="Column"
                      gap="100"
                      radii="0"
                      as="button"
                      type="button"
                      onClick={handleCreateSpace}
                    >
                      <SettingTile before={<Icon size="400" src={Icons.Space} />}>
                        <Text size="H6">{t('nav.create.createSpace')}</Text>
                        <Text size="T300" priority="300">
                          {t('nav.create.buildASpaceFor')}
                        </Text>
                      </SettingTile>
                    </SequenceCard>
                    <SequenceCard
                      style={{ padding: config.space.S300 }}
                      variant="Surface"
                      direction="Column"
                      gap="100"
                      radii="0"
                      as="button"
                      type="button"
                      onClick={handleJoinWithAddress}
                    >
                      <SettingTile before={<Icon size="400" src={Icons.Link} />}>
                        <Text size="H6">{t('nav.create.joinWithAddress')}</Text>
                        <Text size="T300" priority="300">
                          {t('nav.create.becomeAPartOf')}
                        </Text>
                      </SettingTile>
                    </SequenceCard>
                  </Box>
                </Menu>
              </FocusTrap>
            }
          >
            <SidebarAvatar
              aria-label={t('nav.create.create')}
              className={css.SidebarAddAvatar}
              data-open={!!menuCords}
              as="button"
              ref={triggerRef}
              onClick={handleMenu}
            >
              <Icon src={Icons.Plus} />
            </SidebarAvatar>
            {joinAddress && (
              <JoinAddressPrompt
                onCancel={() => setJoinAddress(false)}
                onOpen={(roomIdOrAlias, viaServers) => {
                  setJoinAddress(false);
                  if (nativeSession && nativeStore) {
                    const existingId =
                      nativeState && isRoomAlias(roomIdOrAlias)
                        ? resolveRoomIdFromAlias(nativeState.roomsById, roomIdOrAlias)
                        : nativeState?.roomsById[roomIdOrAlias]?.roomId;
                    if (existingId) {
                      if (nativeState?.roomsById[existingId]?.isSpace) {
                        navigateSpace(existingId);
                      } else {
                        navigateRoom(existingId);
                      }
                      return;
                    }
                    nativeStore
                      .joinRoom(roomIdOrAlias)
                      .then((joinedId) => {
                        if (nativeStore.getState().roomsById[joinedId]?.isSpace) {
                          navigateSpace(joinedId);
                        } else {
                          navigateRoom(joinedId);
                        }
                      })
                      .catch(() => undefined);
                    return;
                  }
                  const path = getSpacePath(roomIdOrAlias);
                  navigate(
                    viaServers
                      ? withSearchParam<_RoomSearchParams>(path, {
                          viaServers: encodeSearchParamValueArray(viaServers),
                        })
                      : path
                  );
                }}
              />
            )}
          </PopOut>
        )}
      </SidebarItemTooltip>
    </SidebarItem>
  );
}
