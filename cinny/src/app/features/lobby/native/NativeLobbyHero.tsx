import React, { useRef } from 'react';
import { Avatar, Overlay, OverlayBackdrop, OverlayCenter, Text } from 'folds';
import FocusTrap from 'focus-trap-react';
import { RoomAvatar } from '../../../components/room-avatar';
import { nameInitials } from '../../../utils/common';
import { UseStateProvider } from '../../../components/UseStateProvider';
import { RoomTopicViewer } from '../../../components/room-topic-viewer';
import * as css from '../LobbyHero.css';
import { PageHero } from '../../../components/page';
import { onEnterOrSpace, stopPropagation } from '../../../utils/keyboard';
import { useNativeAvatarUrl } from '../../../hooks/useNativeRoomList';
import type { BackendRoom } from '../../../../client/rustBackend';
import { roomDisplayName } from '../../../../client/nativeRoomListStore';

export function NativeLobbyHero({ space }: { space: BackendRoom }) {
  const name = roomDisplayName(space);
  const topic = space.topic ?? undefined;
  const avatarUrl = useNativeAvatarUrl(space.avatarUrl, 96);
  const topicRef = useRef<HTMLDivElement>(null);

  return (
    <PageHero
      icon={
        <Avatar size="500">
          <RoomAvatar
            roomId={space.roomId}
            src={avatarUrl}
            alt={name}
            renderFallback={() => <Text size="H4">{nameInitials(name)}</Text>}
          />
        </Avatar>
      }
      title={name}
      subTitle={
        topic && (
          <UseStateProvider initial={false}>
            {(viewTopic, setViewTopic) => (
              <>
                <Overlay open={viewTopic} backdrop={<OverlayBackdrop />}>
                  <OverlayCenter>
                    <FocusTrap
                      focusTrapOptions={{
                        initialFocus: false,
                        fallbackFocus: () => topicRef.current ?? document.body,
                        clickOutsideDeactivates: true,
                        onDeactivate: () => setViewTopic(false),
                        escapeDeactivates: stopPropagation,
                      }}
                    >
                      <RoomTopicViewer
                        ref={topicRef}
                        name={name}
                        topic={topic}
                        requestClose={() => setViewTopic(false)}
                      />
                    </FocusTrap>
                  </OverlayCenter>
                </Overlay>
                <Text
                  as="span"
                  onClick={() => setViewTopic(true)}
                  onKeyDown={onEnterOrSpace(() => setViewTopic(true))}
                  tabIndex={0}
                  className={css.LobbyHeroTopic}
                  size="Inherit"
                  priority="300"
                >
                  {topic}
                </Text>
              </>
            )}
          </UseStateProvider>
        )
      }
    />
  );
}
