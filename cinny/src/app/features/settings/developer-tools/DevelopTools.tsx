import React, { useCallback, useEffect, useState } from 'react';
import { Box, Button, Icon, Icons, MenuItem, Spinner, Switch, Text, color } from 'folds';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { useNativeSession } from '../../../hooks/useMatrixSession';
import {
  AccountDataEditor,
  AccountDataSubmitCallback,
} from '../../../components/AccountDataEditor';
import { copyToClipboard } from '../../../utils/dom';
import { AccountData } from './AccountData';
import { InsetGroup, InsetItem, InsetRow, InsetSection, SettingsPage } from '../inset-list';
import { CutoutCard } from '../../../components/cutout-card';
import * as sheetCss from '../../../components/sheet/Sheet.css';
import { useTranslation } from 'react-i18next';
import { RustBackendSetting } from './RustBackendSetting';
import type { NativeSession } from '../../../../client/nativeSession';
import {
  KNOWN_NATIVE_ACCOUNT_DATA_KEYS,
  getNativeAccountData,
  setNativeAccountData,
} from '../../../../client/nativeAccountData';
import { formatNativeError } from '../../../../client/nativeErrorText';
import { getNativeAccessToken, listNativeAccountDataTypes } from '../../../../client/nativeDeveloper';
import { BreakWord } from '../../../styles/Text.css';

type DeveloperToolsProps = {
  requestClose: () => void;
};

function NativeDeveloperTools({
  session,
  requestClose,
}: DeveloperToolsProps & { session: NativeSession }) {
  const { t } = useTranslation();
  const [developerTools, setDeveloperTools] = useSetting(settingsAtom, 'developerTools');
  const [expand, setExpand] = useState(false);
  const [editing, setEditing] = useState<
    { type: string | undefined; content: Record<string, unknown> | undefined } | undefined
  >();
  const [loadingKey, setLoadingKey] = useState<string>();
  const [loadError, setLoadError] = useState<string>();
  const [types, setTypes] = useState<string[]>(() => [...KNOWN_NATIVE_ACCOUNT_DATA_KEYS]);
  const [tokenError, setTokenError] = useState<string>();

  useEffect(() => {
    if (!developerTools || !expand) return undefined;
    let current = true;
    listNativeAccountDataTypes(session)
      .then((list) => {
        if (current) setTypes(list);
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [session, developerTools, expand]);

  const copyAccessToken = useCallback(() => {
    setTokenError(undefined);
    getNativeAccessToken(session)
      .then((token) => copyToClipboard(token))
      .catch((err) => setTokenError(formatNativeError(err, 'The access token could not be read.')));
  }, [session]);

  const openAccountData = useCallback(
    async (type: string | null) => {
      setLoadError(undefined);
      if (type === null) {
        setEditing({ type: undefined, content: undefined });
        return;
      }
      setLoadingKey(type);
      try {
        const content = await getNativeAccountData(session, type);
        setEditing({ type, content: content ?? {} });
      } catch (err) {
        setLoadError(formatNativeError(err));
      } finally {
        setLoadingKey(undefined);
      }
    },
    [session]
  );

  const submitAccountData: AccountDataSubmitCallback = useCallback(
    async (type, content) => {
      try {
        await setNativeAccountData(session, type, content as Record<string, unknown>);
      } catch (err) {
        throw new Error(formatNativeError(err));
      }
    },
    [session]
  );

  if (editing !== undefined) {
    return (
      <AccountDataEditor
        type={editing.type}
        content={editing.content}
        submitChange={submitAccountData}
        requestClose={() => setEditing(undefined)}
      />
    );
  }

  return (
    <SettingsPage title={t('settings.developTools.developerTools')} requestClose={requestClose}>
      <InsetSection title={t('settings.developTools.options')}>
        <InsetGroup>
          <InsetRow
            title={t('settings.developTools.enableDeveloperTools')}
            after={<Switch variant="Primary" value={developerTools} onChange={setDeveloperTools} />}
          />
          {developerTools && (
            <InsetRow
              title={t('settings.developTools.accessToken')}
              description={t('settings.developTools.copyAccessTokenTo')}
              after={
                <Button
                  className={sheetCss.Pill}
                  onClick={copyAccessToken}
                  variant="Secondary"
                  fill="Soft"
                  size="300"
                  radii="Pill"
                >
                  <Text size="B300">{t('settings.developTools.copy')}</Text>
                </Button>
              }
            >
              {tokenError && (
                <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                  {tokenError}
                </Text>
              )}
            </InsetRow>
          )}
          <RustBackendSetting />
        </InsetGroup>
      </InsetSection>
      {developerTools && (
        <InsetSection title={t('settings.accountData.accountData')}>
          <InsetGroup>
            <InsetRow
              title={t('settings.accountData.global')}
              description="Inspect or edit Matrix and Diddy (app.diddy.*) account data via the native backend."
              after={
                <Button
                  className={sheetCss.Pill}
                  onClick={() => setExpand((v) => !v)}
                  variant="Secondary"
                  fill="Soft"
                  size="300"
                  radii="Pill"
                  before={
                    <Icon src={expand ? Icons.ChevronTop : Icons.ChevronBottom} size="100" filled />
                  }
                >
                  <Text size="B300">
                    {expand
                      ? t('settings.accountData.collapse')
                      : t('settings.accountData.expand')}
                  </Text>
                </Button>
              }
            >
              {loadError && (
                <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                  {loadError}
                </Text>
              )}
            </InsetRow>
            {expand && (
              <InsetItem>
                <CutoutCard>
                  <MenuItem
                    variant="Surface"
                    fill="None"
                    size="300"
                    radii="0"
                    before={<Icon size="50" src={Icons.Plus} />}
                    onClick={() => openAccountData(null)}
                  >
                    <Box grow="Yes">
                      <Text size="T200" truncate>
                        {t('settings.accountData.addNew')}
                      </Text>
                    </Box>
                  </MenuItem>
                  {types.map((type) => (
                    <MenuItem
                      key={type}
                      variant="Surface"
                      fill="None"
                      size="300"
                      radii="0"
                      disabled={loadingKey !== undefined}
                      after={
                        loadingKey === type ? (
                          <Spinner size="50" />
                        ) : (
                          <Icon size="50" src={Icons.ChevronRight} />
                        )
                      }
                      onClick={() => {
                        openAccountData(type).catch(() => undefined);
                      }}
                    >
                      <Box grow="Yes">
                        <Text size="T200" truncate>
                          {type}
                        </Text>
                      </Box>
                    </MenuItem>
                  ))}
                </CutoutCard>
              </InsetItem>
            )}
          </InsetGroup>
        </InsetSection>
      )}
    </SettingsPage>
  );
}

function JsDeveloperTools({ requestClose }: DeveloperToolsProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const [developerTools, setDeveloperTools] = useSetting(settingsAtom, 'developerTools');
  const [expand, setExpend] = useState(false);
  const [accountDataType, setAccountDataType] = useState<string | null>();

  const submitAccountData: AccountDataSubmitCallback = useCallback(
    async (type, content) => {
      await mx.setAccountData(type as never, content as never);
    },
    [mx]
  );

  if (accountDataType !== undefined) {
    return (
      <AccountDataEditor
        type={accountDataType ?? undefined}
        content={
          accountDataType ? mx.getAccountData(accountDataType as never)?.getContent() : undefined
        }
        submitChange={submitAccountData}
        requestClose={() => setAccountDataType(undefined)}
      />
    );
  }

  return (
    <SettingsPage title={t('settings.developTools.developerTools')} requestClose={requestClose}>
      <InsetSection title={t('settings.developTools.options')}>
        <InsetGroup>
          <InsetRow
            title={t('settings.developTools.enableDeveloperTools')}
            after={<Switch variant="Primary" value={developerTools} onChange={setDeveloperTools} />}
          />
          {developerTools && (
            <InsetRow
              title={t('settings.developTools.accessToken')}
              description={t('settings.developTools.copyAccessTokenTo')}
              after={
                <Button
                  className={sheetCss.Pill}
                  onClick={() => copyToClipboard(mx.getAccessToken() ?? '<NO_ACCESS_TOKEN_FOUND>')}
                  variant="Secondary"
                  fill="Soft"
                  size="300"
                  radii="Pill"
                >
                  <Text size="B300">{t('settings.developTools.copy')}</Text>
                </Button>
              }
            />
          )}
          <RustBackendSetting />
        </InsetGroup>
      </InsetSection>
      {developerTools && (
        <AccountData expand={expand} onExpandToggle={setExpend} onSelect={setAccountDataType} />
      )}
    </SettingsPage>
  );
}

export function DeveloperTools(props: DeveloperToolsProps) {
  const nativeSession = useNativeSession();
  if (nativeSession) {
    return <NativeDeveloperTools session={nativeSession} requestClose={props.requestClose} />;
  }
  return <JsDeveloperTools {...props} />;
}
