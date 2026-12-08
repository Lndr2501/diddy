import React, { useCallback, useEffect } from 'react';
import FocusTrap from 'focus-trap-react';
import {
  Dialog,
  Overlay,
  OverlayCenter,
  OverlayBackdrop,
  Text,
  color,
  Button,
  Spinner,
} from 'folds';
import { MatrixError } from 'matrix-js-sdk';
import { useMatrixClientOptional } from '../../hooks/useMatrixClient';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { useNativeRoomListStore } from '../../hooks/useNativeRoomList';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { stopPropagation } from '../../utils/keyboard';
import { leaveRoom as leaveRoomAndSync } from '../../utils/leaveRoom';
import { AppLogo } from '../app-logo/AppLogo';
import * as sheetCss from '../sheet/Sheet.css';
import { useTranslation } from 'react-i18next';

type LeaveSpacePromptProps = {
  roomId: string;
  onDone: () => void;
  onCancel: () => void;
};

export function LeaveSpacePrompt({ roomId, onDone, onCancel }: LeaveSpacePromptProps) {
  const { t } = useTranslation();
  const nativeSession = useNativeSession();
  const nativeStore = useNativeRoomListStore();
  const mx = useMatrixClientOptional();

  const [leaveState, leaveRoom] = useAsyncCallback<undefined, Error | MatrixError, []>(
    useCallback(async () => {
      if (nativeSession) {
        if (!nativeStore) throw new Error('Native room list is not ready');
        await nativeStore.leaveRoom(roomId);
        return;
      }
      if (!mx) throw new Error('MatrixClient not initialized!');
      await leaveRoomAndSync(mx, roomId);
    }, [nativeSession, nativeStore, mx, roomId])
  );

  const handleLeave = () => {
    leaveRoom();
  };

  useEffect(() => {
    if (leaveState.status === AsyncStatus.Success) {
      onDone();
    }
  }, [leaveState, onDone]);

  return (
    <Overlay open backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: onCancel,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog variant="Surface" className={sheetCss.Alert}>
            <div className={sheetCss.AlertBody}>
              <AppLogo className={sheetCss.AlertIcon} size={64} />
              <Text as="h2" className={sheetCss.AlertTitle}>
                {t('common.leaveSpacePrompt.leaveSpace')}
              </Text>
              <Text as="p" className={sheetCss.AlertText}>
                {t('common.leaveSpacePrompt.areYouSureYou')}
              </Text>
              {leaveState.status === AsyncStatus.Error && (
                <Text style={{ color: color.Critical.Main }} size="T300">
                  {t('common.leaveSpacePrompt.failedToLeaveSpace', {
                    message: leaveState.error.message,
                  })}
                </Text>
              )}
              <div className={sheetCss.AlertActions}>
                <Button
                  className={sheetCss.Pill}
                  type="submit"
                  variant="Critical"
                  onClick={handleLeave}
                  before={
                    leaveState.status === AsyncStatus.Loading ? (
                      <Spinner fill="Solid" variant="Critical" size="200" />
                    ) : undefined
                  }
                  aria-disabled={
                    leaveState.status === AsyncStatus.Loading ||
                    leaveState.status === AsyncStatus.Success
                  }
                >
                  <Text size="B400">
                    {leaveState.status === AsyncStatus.Loading
                      ? t('common.leaveSpacePrompt.leaving')
                      : t('common.leaveSpacePrompt.leave')}
                  </Text>
                </Button>
                <Button
                  className={sheetCss.Pill}
                  variant="Secondary"
                  fill="Soft"
                  onClick={onCancel}
                >
                  <Text size="B400">{t('common.leaveSpacePrompt.cancel')}</Text>
                </Button>
              </div>
            </div>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
