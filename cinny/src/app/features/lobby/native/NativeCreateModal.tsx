import React, { useRef } from 'react';
import { Box, config, Modal, Overlay, OverlayBackdrop, OverlayCenter, Scroll, toRem } from 'folds';
import FocusTrap from 'focus-trap-react';
import { useTranslation } from 'react-i18next';
import { useNativeRoomAdapter } from '../../../hooks/useNativeRoomList';
import { SpaceProvider } from '../../../hooks/useSpace';
import { CreateRoomForm } from '../../create-room/CreateRoom';
import { CreateSpaceForm } from '../../create-space/CreateSpace';
import { CreateRoomType } from '../../../components/create-room/types';
import { stopPropagation } from '../../../utils/keyboard';
import { SheetHeader } from '../../../components/sheet';
import * as sheetCss from '../../../components/sheet/Sheet.css';

export type NativeCreateDialogMode =
  | { kind: 'room'; parentId: string; type?: CreateRoomType }
  | { kind: 'space'; parentId: string };

export function NativeCreateModal({
  mode,
  requestClose,
}: {
  mode: NativeCreateDialogMode;
  requestClose: () => void;
}) {
  const { t } = useTranslation();
  const getRoomAdapter = useNativeRoomAdapter();
  const space = getRoomAdapter(mode.parentId);
  const modalRef = useRef<HTMLDivElement>(null);

  let title = t('createSpace.createSpaceModal.newSpace');
  if (mode.kind === 'room') {
    title =
      mode.type === CreateRoomType.VoiceRoom
        ? t('createRoom.createRoomModal.newVoiceRoom')
        : t('createRoom.createRoomModal.newChatRoom');
  }

  return (
    <SpaceProvider value={space ?? null}>
      <Overlay open backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
        <OverlayCenter>
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              fallbackFocus: () => modalRef.current ?? document.body,
              clickOutsideDeactivates: true,
              onDeactivate: requestClose,
              escapeDeactivates: stopPropagation,
            }}
          >
            <Modal ref={modalRef} className={sheetCss.Sheet} size="300" flexHeight tabIndex={-1}>
              <Box direction="Column">
                <SheetHeader title={title} onClose={requestClose} />
                <Scroll size="300" hideTrack>
                  <Box
                    style={{
                      padding: `${config.space.S200} ${config.space.S300} ${toRem(20)} ${toRem(
                        20
                      )}`,
                    }}
                    direction="Column"
                    gap="500"
                  >
                    {mode.kind === 'room' ? (
                      <CreateRoomForm
                        space={space}
                        defaultType={mode.type}
                        onCreate={requestClose}
                      />
                    ) : (
                      <CreateSpaceForm space={space} onCreate={requestClose} />
                    )}
                  </Box>
                </Scroll>
              </Box>
            </Modal>
          </FocusTrap>
        </OverlayCenter>
      </Overlay>
    </SpaceProvider>
  );
}
