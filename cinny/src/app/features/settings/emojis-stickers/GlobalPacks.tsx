import React, {
  MouseEventHandler,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Box,
  Text,
  Button,
  Icon,
  Icons,
  IconButton,
  Avatar,
  AvatarImage,
  AvatarFallback,
  config,
  Spinner,
  Menu,
  RectCords,
  PopOut,
  Checkbox,
  toRem,
  Scroll,
  Header,
  Line,
  Chip,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import { useAtomValue } from 'jotai';
import { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { useGlobalImagePacks, useRoomsImagePacks } from '../../../hooks/useImagePacks';
import { SequenceCardStyle } from '../styles.css';
import { SequenceCard } from '../../../components/sequence-card';
import { SettingTile } from '../../../components/setting-tile';
import { InsetGroup, InsetRow, InsetSection } from '../inset-list';
import * as sheetCss from '../../../components/sheet/Sheet.css';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import { useAccountData } from '../../../hooks/useAccountData';
import { useNativeRoomListState } from '../../../hooks/useNativeRoomList';
import { useMxcUrl } from '../../../plugins/diddy/media';
import {
  EmoteRoomsContent,
  ImagePack,
  ImageUsage,
  PackAddress,
  PackContent,
  packAddressEqual,
} from '../../../plugins/custom-emoji';
import {
  GLOBAL_PACKS_TYPE,
  loadNativeRoomPacksForRooms,
  parseGlobalPackAddresses,
  saveNativeGlobalPacks,
} from '../../../../client/nativeImagePacks';
import { getNativeAccountNotifier } from '../../../../client/nativeAccountData';
import { roomDisplayName } from '../../../../client/nativeRoomListStore';
import type { NativeSession } from '../../../../client/nativeSession';
import { LineClamp2 } from '../../../styles/Text.css';
import { allRoomsAtom } from '../../../state/room-list/roomList';
import { AccountDataEvent } from '../../../../types/matrix/accountData';
import { AsyncStatus, useAsyncCallback, ignoreRejection } from '../../../hooks/useAsyncCallback';
import { stopPropagation } from '../../../utils/keyboard';

function PackAvatar({ mxc }: { mxc?: string }) {
  const avatarUrl = useMxcUrl(mxc);
  return (
    <Avatar size="300" radii="300">
      {avatarUrl ? (
        <AvatarImage style={{ objectFit: 'contain' }} src={avatarUrl} />
      ) : (
        <AvatarFallback>
          <Icon size="400" src={Icons.Sticker} filled />
        </AvatarFallback>
      )}
    </Avatar>
  );
}

function GlobalPackSelector({
  packs,
  getRoomName,
  onSelect,
}: {
  packs: ImagePack[];
  getRoomName: (roomId: string) => string | undefined;
  onSelect: (addresses: PackAddress[]) => void;
}) {
  const { t } = useTranslation();
  const roomToPacks = useMemo(() => {
    const rToP = new Map<string, ImagePack[]>();
    packs
      .filter((pack) => !pack.deleted)
      .forEach((pack) => {
        if (!pack.address) return;
        const pks = rToP.get(pack.address.roomId) ?? [];
        pks.push(pack);
        rToP.set(pack.address.roomId, pks);
      });
    return rToP;
  }, [packs]);

  const [selected, setSelected] = useState<PackAddress[]>([]);
  const toggleSelect = (address: PackAddress) => {
    setSelected((addresses) => {
      const newAddresses = addresses.filter((addr) => !packAddressEqual(addr, address));
      if (newAddresses.length !== addresses.length) {
        return newAddresses;
      }
      newAddresses.push(address);
      return newAddresses;
    });
  };

  const addSelected = (adds: PackAddress[]) => {
    setSelected((addresses) => {
      const newAddresses = Array.from(addresses);
      adds.forEach((address) => {
        if (newAddresses.find((addr) => packAddressEqual(addr, address))) {
          return;
        }
        newAddresses.push(address);
      });
      return newAddresses;
    });
  };

  const removeSelected = (adds: PackAddress[]) => {
    setSelected((addresses) => {
      const newAddresses = addresses.filter(
        (addr) => !adds.find((address) => packAddressEqual(addr, address))
      );
      return newAddresses;
    });
  };

  const hasSelected = selected.length > 0;
  return (
    <Box grow="Yes" direction="Column">
      <Header size="400" variant="Surface" style={{ padding: `0 ${config.space.S300}` }}>
        <Box grow="Yes">
          <Text size="L400" truncate>
            {t('settings.globalPacks.roomPacks')}
          </Text>
        </Box>
        <Box shrink="No">
          <Button
            size="300"
            radii="300"
            variant={hasSelected ? 'Success' : 'Secondary'}
            fill={hasSelected ? 'Solid' : 'Soft'}
            onClick={() => onSelect(selected)}
          >
            <Text size="B300">
              {hasSelected ? t('settings.globalPacks.save') : t('settings.globalPacks.close')}
            </Text>
          </Button>
        </Box>
      </Header>
      <Line variant="Surface" size="300" />
      <Box grow="Yes">
        <Scroll size="300" hideTrack visibility="Hover">
          <Box
            direction="Column"
            gap="400"
            style={{
              paddingLeft: config.space.S300,
              paddingTop: config.space.S300,
              paddingBottom: config.space.S300,
              paddingRight: config.space.S100,
            }}
          >
            {Array.from(roomToPacks.entries()).map(([roomId, roomPacks]) => {
              const roomName = getRoomName(roomId);
              if (!roomName) return null;
              const roomPackAddresses = roomPacks
                .map((pack) => pack.address)
                .filter((addr): addr is PackAddress => addr !== undefined);
              const allSelected = roomPackAddresses.every((addr) =>
                selected.find((address) => packAddressEqual(addr, address))
              );

              return (
                <Box key={roomId} direction="Column" gap="100">
                  <Box alignItems="Center">
                    <Box grow="Yes">
                      <Text size="L400">{roomName}</Text>
                    </Box>
                    <Box shrink="No">
                      <Chip
                        variant={allSelected ? 'Critical' : 'Surface'}
                        radii="Pill"
                        onClick={() => {
                          if (allSelected) {
                            removeSelected(roomPackAddresses);
                            return;
                          }
                          addSelected(roomPackAddresses);
                        }}
                      >
                        <Text size="B300">
                          {allSelected
                            ? t('settings.globalPacks.unselectAll')
                            : t('settings.globalPacks.selectAll')}
                        </Text>
                      </Chip>
                    </Box>
                  </Box>
                  {roomPacks.map((pack) => {
                    const avatarMxc = pack.getAvatarUrl(ImageUsage.Emoticon);
                    const { address } = pack;
                    if (!address) return null;

                    const added = !!selected.find((addr) => packAddressEqual(addr, address));
                    return (
                      <SequenceCard
                        key={pack.id}
                        className={SequenceCardStyle}
                        variant={added ? 'Success' : 'SurfaceVariant'}
                        direction="Column"
                        gap="400"
                      >
                        <SettingTile
                          title={pack.meta.name ?? t('settings.globalPacks.unknown')}
                          description={<span className={LineClamp2}>{pack.meta.attribution}</span>}
                          before={
                            <Box alignItems="Center" gap="300">
                              <PackAvatar mxc={avatarMxc} />
                            </Box>
                          }
                          after={
                            <Checkbox
                              checked={added}
                              variant="Success"
                              onClick={() => toggleSelect(address)}
                            />
                          }
                        />
                      </SequenceCard>
                    );
                  })}
                </Box>
              );
            })}

            {roomToPacks.size === 0 && (
              <SequenceCard
                className={SequenceCardStyle}
                variant="SurfaceVariant"
                direction="Column"
                gap="400"
              >
                <Box
                  justifyContent="Center"
                  direction="Column"
                  gap="200"
                  style={{
                    padding: `${config.space.S700} ${config.space.S400}`,
                    maxWidth: toRem(300),
                    margin: 'auto',
                  }}
                >
                  <Text size="H5" align="Center">
                    {t('settings.globalPacks.noPacks')}
                  </Text>
                  <Text size="T200" align="Center">
                    {t('settings.globalPacks.packFromRoomsWill')}
                  </Text>
                </Box>
              </SequenceCard>
            )}
          </Box>
        </Scroll>
      </Box>
    </Box>
  );
}

type GlobalPacksBodyProps = {
  globalPacks: ImagePack[];
  roomsImagePack: ImagePack[];
  getRoomName: (roomId: string) => string | undefined;
  onApply: (selectedPacks: PackAddress[], removedPacks: PackAddress[]) => Promise<void>;
  onViewPack: (imagePack: ImagePack) => void;
};

function GlobalPacksBody({
  globalPacks,
  roomsImagePack,
  getRoomName,
  onApply,
  onViewPack,
}: GlobalPacksBodyProps) {
  const { t } = useTranslation();
  const [menuCords, setMenuCords] = useState<RectCords>();
  const menuRef = useRef<HTMLDivElement>(null);

  const nonGlobalPacks = useMemo(
    () =>
      roomsImagePack.filter(
        (pack) => !globalPacks.find((p) => packAddressEqual(pack.address, p.address))
      ),
    [roomsImagePack, globalPacks]
  );

  const [selectedPacks, setSelectedPacks] = useState<PackAddress[]>([]);
  const [removedPacks, setRemovedPacks] = useState<PackAddress[]>([]);

  const unselectedGlobalPacks = useMemo(
    () =>
      nonGlobalPacks.filter(
        (pack) => !selectedPacks.find((addr) => packAddressEqual(pack.address, addr))
      ),
    [selectedPacks, nonGlobalPacks]
  );

  const handleRemove = (address: PackAddress) => {
    setRemovedPacks((addresses) => [...addresses, address]);
  };

  const handleUndoRemove = (address: PackAddress) => {
    setRemovedPacks((addresses) => addresses.filter((addr) => !packAddressEqual(addr, address)));
  };

  const handleSelected = (addresses: PackAddress[]) => {
    setMenuCords(undefined);
    if (addresses.length > 0) {
      setSelectedPacks((a) => [...addresses, ...a]);
    }
  };

  const [applyState, applyChanges] = useAsyncCallback(
    useCallback(() => onApply(selectedPacks, removedPacks), [onApply, selectedPacks, removedPacks])
  );

  const resetChanges = useCallback(() => {
    setSelectedPacks([]);
    setRemovedPacks([]);
  }, []);

  useEffect(() => {
    if (applyState.status === AsyncStatus.Success) {
      resetChanges();
    }
  }, [applyState, resetChanges]);

  const handleSelectMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(evt.currentTarget.getBoundingClientRect());
  };

  const applyingChanges = applyState.status === AsyncStatus.Loading;
  const hasChanges = removedPacks.length > 0 || selectedPacks.length > 0;

  const renderPack = (pack: ImagePack) => {
    const avatarMxc = pack.getAvatarUrl(ImageUsage.Emoticon);
    const { address } = pack;
    if (!address) return null;
    const removed = !!removedPacks.find((addr) => packAddressEqual(addr, address));

    return (
      <InsetRow
        key={pack.id}
        variant={removed ? 'Critical' : 'Default'}
        title={
          <span style={{ textDecoration: removed ? 'line-through' : undefined }}>
            {pack.meta.name ?? t('settings.globalPacks.unknown')}
          </span>
        }
        description={<span className={LineClamp2}>{pack.meta.attribution}</span>}
        before={
          <Box alignItems="Center" gap="300">
            {removed ? (
              <IconButton
                size="300"
                radii="Pill"
                variant="Critical"
                onClick={() => handleUndoRemove(address)}
                disabled={applyingChanges}
              >
                <Icon src={Icons.Plus} size="100" />
              </IconButton>
            ) : (
              <IconButton
                size="300"
                radii="Pill"
                variant="Secondary"
                onClick={() => handleRemove(address)}
                disabled={applyingChanges}
              >
                <Icon src={Icons.Cross} size="100" />
              </IconButton>
            )}
            <PackAvatar mxc={avatarMxc} />
          </Box>
        }
        after={
          !removed && (
            <Button
              className={sheetCss.Pill}
              variant="Secondary"
              fill="Soft"
              size="300"
              radii="Pill"
              onClick={() => onViewPack(pack)}
            >
              <Text size="B300">{t('settings.globalPacks.view')}</Text>
            </Button>
          )
        }
      />
    );
  };

  return (
    <>
      <InsetSection title={t('settings.globalPacks.favoritePacks')}>
        <InsetGroup>
          <InsetRow
            title={t('settings.globalPacks.selectPack')}
            description={t('settings.globalPacks.pickEmojisAndStickers')}
            after={
              <>
                <Button
                  className={sheetCss.Pill}
                  onClick={handleSelectMenu}
                  variant="Secondary"
                  fill="Soft"
                  size="300"
                  radii="Pill"
                  after={<Icon size="300" src={Icons.ChevronBottom} />}
                >
                  <Text size="B300">{t('settings.globalPacks.select')}</Text>
                </Button>
                <PopOut
                  anchor={menuCords}
                  position="Bottom"
                  align="End"
                  content={
                    <FocusTrap
                      focusTrapOptions={{
                        initialFocus: false,
                        fallbackFocus: () => menuRef.current ?? document.body,
                        onDeactivate: () => setMenuCords(undefined),
                        clickOutsideDeactivates: true,
                        isKeyForward: (evt: KeyboardEvent) =>
                          evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
                        isKeyBackward: (evt: KeyboardEvent) =>
                          evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
                        escapeDeactivates: stopPropagation,
                      }}
                    >
                      <Menu
                        ref={menuRef}
                        tabIndex={-1}
                        className={sheetCss.MenuMaterial}
                        style={{
                          display: 'flex',
                          maxWidth: toRem(400),
                          width: '100vw',
                          maxHeight: toRem(500),
                        }}
                      >
                        <GlobalPackSelector
                          packs={unselectedGlobalPacks}
                          getRoomName={getRoomName}
                          onSelect={handleSelected}
                        />
                      </Menu>
                    </FocusTrap>
                  }
                />
              </>
            }
          />
          {globalPacks.map(renderPack)}
          {nonGlobalPacks
            .filter((pack) => !!selectedPacks.find((addr) => packAddressEqual(pack.address, addr)))
            .map(renderPack)}
        </InsetGroup>
      </InsetSection>
      {hasChanges && (
        <Menu
          className={sheetCss.Sheet}
          style={{
            position: 'sticky',
            padding: config.space.S200,
            paddingLeft: config.space.S400,
            bottom: config.space.S400,
            left: config.space.S400,
            right: 0,
            zIndex: 1,
          }}
          variant="Success"
        >
          <Box alignItems="Center" gap="400">
            <Box grow="Yes" direction="Column">
              {applyState.status === AsyncStatus.Error ? (
                <Text size="T200">
                  <b>{t('settings.globalPacks.failedToApplyChanges')}</b>
                </Text>
              ) : (
                <Text size="T200">
                  <b>{t('settings.globalPacks.changesSavedApplyWhen')}</b>
                </Text>
              )}
            </Box>
            <Box shrink="No" gap="200">
              <Button
                className={sheetCss.Pill}
                size="300"
                variant="Success"
                fill="None"
                radii="Pill"
                disabled={applyingChanges}
                onClick={resetChanges}
              >
                <Text size="B300">{t('settings.globalPacks.reset')}</Text>
              </Button>
              <Button
                className={sheetCss.Pill}
                size="300"
                variant="Success"
                radii="Pill"
                disabled={applyingChanges}
                before={applyingChanges && <Spinner variant="Success" fill="Solid" size="100" />}
                onClick={ignoreRejection(applyChanges)}
              >
                <Text size="B300">{t('settings.globalPacks.applyChanges')}</Text>
              </Button>
            </Box>
          </Box>
        </Menu>
      )}
    </>
  );
}

type GlobalPacksProps = {
  onViewPack: (imagePack: ImagePack) => void;
};

function NativeGlobalPacks({
  session,
  onViewPack,
}: GlobalPacksProps & { session: NativeSession }) {
  const roomState = useNativeRoomListState();
  const emoteRoomsEvent = useAccountData(GLOBAL_PACKS_TYPE);
  const emoteRoomsContent = emoteRoomsEvent?.getContent<EmoteRoomsContent>();
  const [roomsImagePack, setRoomsImagePack] = useState<ImagePack[]>([]);

  const joinedRoomIds = useMemo(
    () =>
      roomState
        ? Object.values(roomState.roomsById)
            .filter((r) => !r.isSpace)
            .map((r) => r.roomId)
        : [],
    [roomState]
  );
  const roomIdsKey = joinedRoomIds.join('\u0000');

  useEffect(() => {
    let active = true;
    if (joinedRoomIds.length === 0) {
      setRoomsImagePack([]);
      return undefined;
    }
    loadNativeRoomPacksForRooms(session, joinedRoomIds)
      .then((sources) => {
        if (!active) return;
        setRoomsImagePack(
          sources
            .filter((s) => typeof s.roomId === 'string' && typeof s.stateKey === 'string')
            .map(
              (s) =>
                new ImagePack(
                  s.id,
                  s.content as PackContent,
                  new PackAddress(s.roomId as string, s.stateKey as string)
                )
            )
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, roomIdsKey]);

  const globalAddresses = useMemo(
    () => parseGlobalPackAddresses(emoteRoomsContent),
    [emoteRoomsContent]
  );

  const globalPacks = useMemo(
    () =>
      roomsImagePack.filter(
        (pack) =>
          pack.address &&
          globalAddresses.some(
            (addr) =>
              addr.roomId === pack.address?.roomId && addr.stateKey === pack.address?.stateKey
          )
      ),
    [roomsImagePack, globalAddresses]
  );

  const getRoomName = useCallback(
    (roomId: string) => {
      const room = roomState?.roomsById[roomId];
      return room ? roomDisplayName(room) : undefined;
    },
    [roomState]
  );

  const handleApply = useCallback(
    async (selectedPacks: PackAddress[], removedPacks: PackAddress[]) => {
      await saveNativeGlobalPacks(session, selectedPacks, removedPacks);
      getNativeAccountNotifier(session).emitAccountData(GLOBAL_PACKS_TYPE);
    },
    [session]
  );

  return (
    <GlobalPacksBody
      globalPacks={globalPacks}
      roomsImagePack={roomsImagePack}
      getRoomName={getRoomName}
      onApply={handleApply}
      onViewPack={onViewPack}
    />
  );
}

function JsGlobalPacks({ onViewPack }: GlobalPacksProps) {
  const mx = useMatrixClient();
  const globalPacks = useGlobalImagePacks();
  const roomIds = useAtomValue(allRoomsAtom);
  const rooms = useMemo(() => {
    const rs: Room[] = [];
    roomIds.forEach((rId) => {
      const r = mx.getRoom(rId);
      if (r) rs.push(r);
    });
    return rs;
  }, [mx, roomIds]);
  const roomsImagePack = useRoomsImagePacks(rooms);

  const getRoomName = useCallback((roomId: string) => mx.getRoom(roomId)?.name, [mx]);

  const handleApply = useCallback(
    async (selectedPacks: PackAddress[], removedPacks: PackAddress[]) => {
      const content =
        mx
          .getAccountData(AccountDataEvent.PoniesEmoteRooms as never)
          ?.getContent<EmoteRoomsContent>() ?? {};
      const updatedContent: EmoteRoomsContent = JSON.parse(JSON.stringify(content));

      selectedPacks.forEach((addr) => {
        const roomsToState = updatedContent.rooms ?? {};
        const stateKeyToObj = roomsToState[addr.roomId] ?? {};
        stateKeyToObj[addr.stateKey] = {};
        roomsToState[addr.roomId] = stateKeyToObj;
        updatedContent.rooms = roomsToState;
      });

      removedPacks.forEach((addr) => {
        if (updatedContent.rooms?.[addr.roomId]?.[addr.stateKey]) {
          delete updatedContent.rooms?.[addr.roomId][addr.stateKey];
        }
      });

      await mx.setAccountData(AccountDataEvent.PoniesEmoteRooms as never, updatedContent as never);
    },
    [mx]
  );

  return (
    <GlobalPacksBody
      globalPacks={globalPacks}
      roomsImagePack={roomsImagePack}
      getRoomName={getRoomName}
      onApply={handleApply}
      onViewPack={onViewPack}
    />
  );
}

export function GlobalPacks({ onViewPack }: GlobalPacksProps) {
  const nativeSession = useNativeSession();
  if (nativeSession) return <NativeGlobalPacks session={nativeSession} onViewPack={onViewPack} />;
  return <JsGlobalPacks onViewPack={onViewPack} />;
}
