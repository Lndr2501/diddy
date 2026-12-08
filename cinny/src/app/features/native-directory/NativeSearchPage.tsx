import React, { useMemo, useRef } from 'react';
import { Box, Icon, IconButton, Icons, Scroll, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { Page, PageContent, PageContentCenter, PageHeader } from '../../components/page';
import { BackRouteHandler } from '../../components/BackRouteHandler';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useNativeRoomListState } from '../../hooks/useNativeRoomList';
import { useSpaceOptionally } from '../../hooks/useSpace';
import { spaceDescendantRoomIds } from '../../../client/nativeDirectory';
import { NativeMessageSearch } from './NativeMessageSearch';

/** Message search of Home, or of the space the route provides, on the native session. */
export function NativeSearchPage() {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const screenSize = useScreenSizeContext();
  const state = useNativeRoomListState();
  const space = useSpaceOptionally();

  const scopeRoomIds = useMemo(() => {
    if (!state) return undefined;
    if (space) return spaceDescendantRoomIds(space.roomId, state.spaceChildrenBySpace, state.roomsById);
    return [...state.homeRoomIds, ...state.directIds];
  }, [state, space]);

  return (
    <Page>
      <PageHeader balance>
        <Box grow="Yes" alignItems="Center" gap="200">
          <Box grow="Yes" basis="No">
            {screenSize === ScreenSize.Mobile && (
              <BackRouteHandler>
                {(onBack) => (
                  <IconButton onClick={onBack}>
                    <Icon src={Icons.ArrowLeft} />
                  </IconButton>
                )}
              </BackRouteHandler>
            )}
          </Box>
          <Box justifyContent="Center" alignItems="Center" gap="200">
            {screenSize !== ScreenSize.Mobile && <Icon size="400" src={Icons.Search} />}
            <Text size="H3" truncate>
              {t('nav.search.messageSearch')}
            </Text>
          </Box>
          <Box grow="Yes" basis="No" />
        </Box>
      </PageHeader>
      <Box style={{ position: 'relative' }} grow="Yes">
        <Scroll ref={scrollRef} hideTrack visibility="Hover">
          <PageContent>
            <PageContentCenter>
              <NativeMessageSearch
                scopeRoomIds={scopeRoomIds}
                scopeName={space ? space.name : t('nav.search.home')}
              />
            </PageContentCenter>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
