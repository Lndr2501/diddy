import React, { useRef } from 'react';
import { Scroll } from 'folds';

import {
  Sidebar,
  SidebarContent,
  SidebarStackSeparator,
  SidebarStack,
} from '../../components/sidebar';
import {
  HomeTab,
  SpaceTabs,
  InboxTab,
  ExploreTab,
  UnverifiedTab,
  SearchTab,
  PluginsTab,
} from './sidebar';
import { CreateTab } from './sidebar/CreateTab';
import { NativeUnverifiedTab } from './sidebar/NativeUnverifiedTab';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useNativeSession } from '../../hooks/useMatrixSession';

export function SidebarNav() {
  const screenSize = useScreenSizeContext();
  const nativeSession = useNativeSession();
  const scrollRef = useRef<HTMLDivElement>(null);

  return (
    <Sidebar>
      <SidebarContent
        scrollable={
          <Scroll ref={scrollRef} variant="Background" size="0">
            <SidebarStack>
              <HomeTab />
              <InboxTab />
            </SidebarStack>
            <SpaceTabs scrollRef={scrollRef} />
            <SidebarStackSeparator />
            <SidebarStack>
              <ExploreTab />
              <CreateTab />
            </SidebarStack>
          </Scroll>
        }
        sticky={
          <>
            <SidebarStackSeparator />
            <SidebarStack>
              <PluginsTab />
              {/* on larger screens the search field in the header does the same */}
              {screenSize === ScreenSize.Mobile && <SearchTab />}
              {nativeSession ? <NativeUnverifiedTab /> : <UnverifiedTab />}
            </SidebarStack>
          </>
        }
      />
    </Sidebar>
  );
}
