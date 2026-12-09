import React, { FormEventHandler, useCallback, useEffect, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  Checkbox,
  Chip,
  Dialog,
  Header,
  Icon,
  IconButton,
  Icons,
  Input,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Spinner,
  Switch,
  Text,
  color,
  config,
  toRem,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import type { NativeSession } from '../../../client/nativeSession';
import {
  UPGRADE_ROOM_VERSIONS,
  NativeCanonicalAlias,
  addNativeLocalAlias,
  canListInDirectory,
  defaultUpgradeVersion,
  fetchNativeCanonicalAlias,
  fetchNativeDirectoryVisibility,
  fetchNativeLocalAliases,
  isAliasInUseError,
  localAliasOf,
  mainAliasContent,
  publishAliasesContent,
  publishedAddresses,
  removeNativeLocalAlias,
  sendNativeCanonicalAlias,
  setNativeDirectoryVisibility,
  unpublishAliasesContent,
  upgradeNativeRoom,
  upgradeSupportsCreators,
} from '../../../client/nativeRoomAddresses';
import { formatNativeError } from '../../../client/nativeErrorText';
import type { NativeRoomSnapshot } from '../../../client/nativeRoomSettings';
import { AsyncStatus, ignoreRejection, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useAlive } from '../../hooks/useAlive';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { RoomPermissionsAPI } from '../../hooks/useRoomPermissions';
import { CutoutCard } from '../../components/cutout-card';
import { SequenceCard } from '../../components/sequence-card';
import { SettingTile } from '../../components/setting-tile';
import { SequenceCardStyle } from './styles.css';
import { StateEvent } from '../../../types/matrix/room';
import { BreakWord } from '../../styles/Text.css';
import { stopPropagation } from '../../utils/keyboard';
import * as sheetCss from '../../components/sheet/Sheet.css';

type NativeSectionProps = {
  session: NativeSession;
  snapshot: NativeRoomSnapshot;
  permissions: RoomPermissionsAPI;
  myUserId: string;
};

type NativeUpdatableSectionProps = NativeSectionProps & { onUpdated: () => void };

const serverOf = (userId: string): string => userId.slice(userId.indexOf(':') + 1);

function ErrorText({ error }: { error: unknown }) {
  return (
    <Text style={{ color: color.Critical.Main }} size="T200" className={BreakWord}>
      {formatNativeError(error)}
    </Text>
  );
}

/** "Publish to Directory": lists the room in the homeserver's public room directory. */
export function NativeRoomPublishSection({
  session,
  snapshot,
  permissions,
  myUserId,
}: NativeSectionProps) {
  const { roomId } = snapshot;
  const canEdit = permissions.stateEvent(StateEvent.RoomCanonicalAlias, myUserId);
  const [loadState, load] = useAsyncCallback<boolean, unknown, []>(
    useCallback(() => fetchNativeDirectoryVisibility(session, roomId), [session, roomId])
  );
  const [toggleState, toggle] = useAsyncCallback<boolean, unknown, [boolean]>(
    useCallback(
      async (listed) => {
        await setNativeDirectoryVisibility(session, roomId, listed);
        return fetchNativeDirectoryVisibility(session, roomId);
      },
      [session, roomId]
    )
  );
  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  const loading =
    loadState.status === AsyncStatus.Loading || toggleState.status === AsyncStatus.Loading;
  const listed =
    toggleState.status === AsyncStatus.Success
      ? toggleState.data
      : loadState.status === AsyncStatus.Success && loadState.data;
  const validRule = canListInDirectory(snapshot.joinRule);

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title="Publish to Directory"
        description={
          snapshot.isSpace
            ? 'List the space in the public directory to make it discoverable by others.'
            : 'List the room in the public directory to make it discoverable by others.'
        }
        after={
          <Box gap="200" alignItems="Center">
            {loading && <Spinner variant="Secondary" />}
            {!loading && loadState.status === AsyncStatus.Success && (
              <Switch
                value={listed}
                onChange={ignoreRejection(toggle)}
                disabled={!canEdit || (!validRule && !listed)}
                aria-label="Publish to directory"
              />
            )}
          </Box>
        }
      >
        {loadState.status === AsyncStatus.Error && <ErrorText error={loadState.error} />}
        {toggleState.status === AsyncStatus.Error && <ErrorText error={toggleState.error} />}
      </SettingTile>
    </SequenceCard>
  );
}

type AddressState = {
  canonical: NativeCanonicalAlias;
  local: string[];
};

function useNativeAddresses(session: NativeSession, roomId: string) {
  const [state, load] = useAsyncCallback<AddressState, unknown, []>(
    useCallback(async () => {
      const [canonical, local] = await Promise.all([
        fetchNativeCanonicalAlias(session, roomId),
        fetchNativeLocalAliases(session, roomId),
      ]);
      return { canonical, local };
    }, [session, roomId])
  );
  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);
  return { state, reload: load };
}

function LocalAddressInput({
  server,
  add,
}: {
  server: string;
  add: (alias: string) => Promise<void>;
}) {
  const alive = useAlive();
  const [addState, addAlias] = useAsyncCallback<void, unknown, [string]>(add);
  const adding = addState.status === AsyncStatus.Loading;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (adding) return;
    const target = evt.target as HTMLFormElement | undefined;
    const aliasInput = target?.aliasInput as HTMLInputElement | undefined;
    if (!aliasInput) return;
    const alias = localAliasOf(aliasInput.value, server);
    if (!alias) return;
    addAlias(alias)
      .then(() => {
        if (alive()) aliasInput.value = '';
      })
      .catch(() => undefined);
  };

  return (
    <Box as="form" onSubmit={handleSubmit} direction="Column" gap="200">
      <Box gap="200">
        <Box grow="Yes" direction="Column">
          <Input
            name="aliasInput"
            variant="Secondary"
            size="400"
            radii="300"
            aria-label="New local address"
            before={<Text size="T200">#</Text>}
            readOnly={adding}
            after={
              <Text style={{ maxWidth: toRem(300) }} size="T200" truncate>
                :{server}
              </Text>
            }
          />
        </Box>
        <Box shrink="No">
          <Button
            variant="Success"
            size="400"
            radii="300"
            type="submit"
            disabled={adding}
            before={adding && <Spinner size="100" variant="Success" fill="Solid" />}
          >
            <Text size="B400">Save</Text>
          </Button>
        </Box>
      </Box>
      {addState.status === AsyncStatus.Error && (
        <Text style={{ color: color.Critical.Main }} size="T200">
          {isAliasInUseError(addState.error)
            ? 'Address is already in use!'
            : formatNativeError(addState.error)}
        </Text>
      )}
    </Box>
  );
}

/** "Addresses": the published (main and alternative) and the local addresses of the room. */
export function NativeRoomAddressesSection({
  session,
  snapshot,
  permissions,
  myUserId,
  onUpdated,
}: NativeUpdatableSectionProps) {
  const { roomId } = snapshot;
  const alive = useAlive();
  const canEdit = permissions.stateEvent(StateEvent.RoomCanonicalAlias, myUserId);
  const { state, reload } = useNativeAddresses(session, roomId);
  const [expand, setExpand] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);

  const canonical: NativeCanonicalAlias =
    state.status === AsyncStatus.Success ? state.data.canonical : { altAliases: [] };
  const local = state.status === AsyncStatus.Success ? state.data.local : [];
  const published = publishedAddresses(canonical);

  const [changeState, change] = useAsyncCallback<void, unknown, [() => Promise<unknown>]>(
    useCallback(
      async (action) => {
        await action();
        if (alive()) {
          await reload();
          onUpdated();
        }
      },
      [alive, reload, onUpdated]
    )
  );
  const busy = changeState.status === AsyncStatus.Loading;
  const run = (action: () => Promise<unknown>) => change(action).catch(() => undefined);

  const setMain = (alias: string | undefined) =>
    run(() => sendNativeCanonicalAlias(session, roomId, mainAliasContent(canonical, alias)));
  const selectionPublished = selected.some((alias) => published.includes(alias));
  const clearSelection = () => {
    if (alive()) setSelected([]);
  };
  const toggleSelect = (alias: string) =>
    setSelected((list) =>
      list.includes(alias) ? list.filter((a) => a !== alias) : [...list, alias]
    );

  const publishSelected = () =>
    run(() =>
      sendNativeCanonicalAlias(session, roomId, publishAliasesContent(canonical, selected))
    ).then(clearSelection);
  const unpublishSelected = () =>
    run(() =>
      sendNativeCanonicalAlias(session, roomId, unpublishAliasesContent(canonical, selected))
    ).then(clearSelection);
  const deleteSelected = () =>
    run(async () => {
      for (let i = 0; i < selected.length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await removeNativeLocalAlias(session, selected[i]);
      }
    }).then(clearSelection);

  const addLocal = useCallback(
    async (alias: string) => {
      await addNativeLocalAlias(session, roomId, alias);
      if (alive()) await reload();
    },
    [session, roomId, alive, reload]
  );

  return (
    <Box direction="Column" gap="100">
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SettingTile
          title="Published Addresses"
          description={
            <span>
              If access is <b>Public</b>, Published addresses will be used to join by anyone.
            </span>
          }
        />
        <CutoutCard variant="Surface" style={{ padding: config.space.S300 }}>
          {state.status === AsyncStatus.Loading && <Spinner variant="Secondary" size="100" />}
          {state.status === AsyncStatus.Error && <ErrorText error={state.error} />}
          {state.status === AsyncStatus.Success && published.length === 0 && (
            <Box direction="Column" gap="100">
              <Text size="L400">No Addresses</Text>
              <Text size="T200">
                To publish an address, it needs to be set as a local address first
              </Text>
            </Box>
          )}
          {state.status === AsyncStatus.Success && published.length > 0 && (
            <Box direction="Column" gap="300">
              {published.map((alias) => (
                <Box key={alias} as="span" gap="200" alignItems="Center">
                  <Box grow="Yes" gap="Inherit" alignItems="Center">
                    <Text size="T300" truncate>
                      {alias === canonical.alias ? <b>{alias}</b> : alias}
                    </Text>
                    {alias === canonical.alias && (
                      <Badge variant="Success" fill="Solid" size="500">
                        <Text size="L400">Main</Text>
                      </Badge>
                    )}
                  </Box>
                  {canEdit && (
                    <Box shrink="No" gap="100">
                      {alias === canonical.alias ? (
                        <Chip
                          variant="Warning"
                          radii="Pill"
                          fill="None"
                          disabled={busy}
                          onClick={() => setMain(undefined)}
                        >
                          <Text size="B300">Unset Main</Text>
                        </Chip>
                      ) : (
                        <Chip
                          variant="Success"
                          radii="Pill"
                          fill={canonical.alias ? 'None' : 'Soft'}
                          disabled={busy}
                          onClick={() => setMain(alias)}
                        >
                          <Text size="B300">Set Main</Text>
                        </Chip>
                      )}
                    </Box>
                  )}
                </Box>
              ))}
            </Box>
          )}
          {changeState.status === AsyncStatus.Error && <ErrorText error={changeState.error} />}
        </CutoutCard>
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SettingTile
          title="Local Addresses"
          description="Set local address so users can join through your homeserver."
          after={
            <Button
              type="button"
              onClick={() => setExpand(!expand)}
              size="300"
              variant="Secondary"
              fill="Soft"
              outlined
              radii="300"
              before={
                <Icon size="100" src={expand ? Icons.ChevronTop : Icons.ChevronBottom} filled />
              }
            >
              <Text as="span" size="B300" truncate>
                {expand ? 'Collapse' : 'Expand'}
              </Text>
            </Button>
          }
        />
        {expand && (
          <CutoutCard variant="Surface" style={{ padding: config.space.S300 }}>
            <Box direction="Column" gap="300">
              {selected.length > 0 && (
                <Box gap="200">
                  <Box grow="Yes">
                    <Text size="L400">{selected.length} Selected</Text>
                  </Box>
                  <Box shrink="No" gap="Inherit">
                    {canEdit && (
                      <Chip
                        variant={selectionPublished ? 'Warning' : 'Success'}
                        radii="Pill"
                        disabled={busy}
                        onClick={selectionPublished ? unpublishSelected : publishSelected}
                      >
                        <Text size="B300">{selectionPublished ? 'Unpublish' : 'Publish'}</Text>
                      </Chip>
                    )}
                    <Chip variant="Critical" radii="Pill" disabled={busy} onClick={deleteSelected}>
                      <Text size="B300">Delete</Text>
                    </Chip>
                  </Box>
                </Box>
              )}
              {local.length === 0 && <Text size="L400">No Addresses</Text>}
              {local.map((alias) => (
                <Box key={alias} as="span" alignItems="Center" gap="200">
                  <Box shrink="No">
                    <Checkbox
                      checked={selected.includes(alias)}
                      onClick={() => toggleSelect(alias)}
                      size="50"
                      variant="Primary"
                      disabled={busy}
                      aria-label={`Select ${alias}`}
                    />
                  </Box>
                  <Box grow="Yes">
                    <Text size="T300" truncate>
                      {alias}
                    </Text>
                  </Box>
                  {published.includes(alias) && (
                    <Badge variant="Success" fill="Soft" size="500">
                      <Text size="L400">Published</Text>
                    </Badge>
                  )}
                </Box>
              ))}
            </Box>
          </CutoutCard>
        )}
        {expand && <LocalAddressInput server={serverOf(myUserId)} add={addLocal} />}
      </SequenceCard>
    </Box>
  );
}

function NativeRoomUpgradeDialog({
  session,
  snapshot,
  requestClose,
  onUpgraded,
}: {
  session: NativeSession;
  snapshot: NativeRoomSnapshot;
  requestClose: () => void;
  onUpgraded: () => void;
}) {
  const alive = useAlive();
  const [version, setVersion] = useState(() => defaultUpgradeVersion(snapshot.roomVersion));
  const [upgradeState, upgrade] = useAsyncCallback<string, unknown, []>(
    useCallback(() => {
      // Version 12 and later: the creators of this room stay creators of the new one.
      const creators = upgradeSupportsCreators(version) ? Array.from(snapshot.creators) : [];
      return upgradeNativeRoom(session, snapshot.roomId, version, creators);
    }, [session, snapshot.roomId, snapshot.creators, version])
  );
  const upgrading = upgradeState.status === AsyncStatus.Loading;

  const handleUpgrade = () => {
    upgrade()
      .then(() => {
        if (!alive()) return;
        onUpgraded();
        requestClose();
      })
      .catch(() => undefined);
  };

  return (
    <Overlay open backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: requestClose,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog className={sheetCss.Sheet} variant="Surface" aria-label="Upgrade room">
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
                  {snapshot.isSpace ? 'Space Upgrade' : 'Room Upgrade'}
                </Text>
              </Box>
              <IconButton size="300" onClick={requestClose} radii="300" aria-label="Close">
                <Icon src={Icons.Cross} />
              </IconButton>
            </Header>
            <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
              <Text priority="400" style={{ color: color.Critical.Main }}>
                <b>This action is irreversible!</b>
              </Text>
              <Box direction="Column" gap="100">
                <Text size="L400">Room version</Text>
                <Box gap="200" wrap="Wrap">
                  {UPGRADE_ROOM_VERSIONS.map((option) => (
                    <Chip
                      key={option}
                      variant={option === version ? 'Primary' : 'SurfaceVariant'}
                      aria-pressed={option === version}
                      radii="Pill"
                      disabled={upgrading}
                      onClick={() => setVersion(option)}
                    >
                      <Text size="B300">{option}</Text>
                    </Chip>
                  ))}
                </Box>
              </Box>
              {upgradeState.status === AsyncStatus.Error && <ErrorText error={upgradeState.error} />}
              <Button
                className={sheetCss.Pill}
                onClick={handleUpgrade}
                variant="Secondary"
                disabled={upgrading}
                before={upgrading && <Spinner size="200" variant="Secondary" fill="Solid" />}
              >
                <Text size="B400">{snapshot.isSpace ? 'Upgrade Space' : 'Upgrade Room'}</Text>
              </Button>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/** "Advanced Options → Upgrade Room": a new room version, with a way to the replacement room. */
export function NativeRoomUpgradeSection({
  session,
  snapshot,
  permissions,
  myUserId,
  onUpdated,
  requestClose,
}: NativeUpdatableSectionProps & { requestClose: () => void }) {
  const { navigateRoom, navigateSpace } = useRoomNavigate();
  const canUpgrade = permissions.stateEvent(StateEvent.RoomTombstone, myUserId);
  const [prompt, setPrompt] = useState(false);
  const [tombstone, setTombstone] = useState<{ replacement?: string; body?: string }>({});

  useEffect(() => {
    let active = true;
    session
      .call<Array<{ content?: Record<string, unknown> }>>('backend_room_state', {
        roomId: snapshot.roomId,
        eventType: StateEvent.RoomTombstone,
        stateKey: '',
      })
      .then((events) => {
        if (!active) return;
        const content = Array.isArray(events) ? events[0]?.content : undefined;
        const replacement = content?.replacement_room;
        setTombstone({
          replacement: typeof replacement === 'string' ? replacement : undefined,
          body: typeof content?.body === 'string' ? content.body : undefined,
        });
      })
      .catch(() => {
        if (active) setTombstone({});
      });
    return () => {
      active = false;
    };
  }, [session, snapshot.roomId, snapshot]);

  const noun = snapshot.isSpace ? 'space' : 'room';
  const openReplacement = () => {
    if (!tombstone.replacement) return;
    requestClose();
    if (snapshot.isSpace) navigateSpace(tombstone.replacement);
    else navigateRoom(tombstone.replacement);
  };

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title={snapshot.isSpace ? 'Upgrade Space' : 'Upgrade Room'}
        description={
          tombstone.replacement
            ? tombstone.body || `This ${noun} has been replaced!`
            : `Current version: ${snapshot.roomVersion}.`
        }
        after={
          tombstone.replacement ? (
            <Button
              className={sheetCss.Pill}
              size="300"
              variant="Success"
              fill="Solid"
              radii="300"
              onClick={openReplacement}
            >
              <Text size="B300">{snapshot.isSpace ? 'Open New Space' : 'Open New Room'}</Text>
            </Button>
          ) : (
            <Button
              className={sheetCss.Pill}
              size="300"
              variant="Secondary"
              fill="Solid"
              radii="300"
              disabled={!canUpgrade}
              onClick={() => setPrompt(true)}
            >
              <Text size="B300">Upgrade</Text>
            </Button>
          )
        }
      >
        {prompt && (
          <NativeRoomUpgradeDialog
            session={session}
            snapshot={snapshot}
            requestClose={() => setPrompt(false)}
            onUpgraded={onUpdated}
          />
        )}
      </SettingTile>
    </SequenceCard>
  );
}
