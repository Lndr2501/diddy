import React, { useCallback, useEffect, useRef } from 'react';
import { Box, Dialog, Overlay, OverlayBackdrop, OverlayCenter, Text, color } from 'folds';
import FocusTrap from 'focus-trap-react';
import { useTranslation } from 'react-i18next';
import type { NativeSession } from '../../client/nativeSession';
import {
  acceptVerification,
  cancelVerification,
  confirmVerificationSas,
  isFinished,
  NativeVerificationFlow,
  startVerificationSas,
  verificationStep,
} from '../../client/nativeVerification';
import { formatNativeError } from '../../client/nativeErrorText';
import { AsyncStatus, useAsyncCallback } from '../hooks/useAsyncCallback';
import { useNativeVerification } from '../hooks/useNativeVerification';
import { SheetHeader } from './sheet';
import * as sheetCss from './sheet/Sheet.css';
import {
  EmojiComparison,
  VerificationAccept,
  VerificationCanceled,
  VerificationDone,
  VerificationWaitAccept,
  VerificationWaitStart,
  WaitingMessage,
} from './DeviceVerification';
import { BreakWord } from '../styles/Text.css';

type NativeDeviceVerificationProps = {
  session: NativeSession;
  flow: NativeVerificationFlow;
  onExit: () => void;
};

/**
 * The verification dialog of the native backend: the same steps and wording as `DeviceVerification`
 * of the JS shell (accept, wait, compare emojis, done, canceled), driven by the sidecar's flow
 * updates instead of a js-sdk request.
 */
export function NativeDeviceVerification({ session, flow, onExit }: NativeDeviceVerificationProps) {
  const { t } = useTranslation();
  const step = verificationStep(flow);
  const { flowId } = flow;

  const handleCancel = useCallback(() => {
    if (!isFinished(flow)) cancelVerification(session, flowId).catch(() => undefined);
    onExit();
  }, [session, flow, flowId, onExit]);

  const handleAccept = useCallback(async () => {
    await acceptVerification(session, flowId);
  }, [session, flowId]);
  const handleConfirm = useCallback(() => confirmVerificationSas(session, flowId), [session, flowId]);
  const handleMismatch = useCallback(() => {
    cancelVerification(session, flowId, true).catch(() => undefined);
  }, [session, flowId]);

  // The side that asked starts the emoji flow as soon as the other one answered, like the JS shell.
  const [startState, start] = useAsyncCallback(
    useCallback(() => startVerificationSas(session, flowId), [session, flowId])
  );
  const started = useRef<string>();
  useEffect(() => {
    if (step !== 'starting' || started.current === flowId) return;
    started.current = flowId;
    start().catch(() => undefined);
  }, [step, flowId, start]);

  return (
    <Overlay open backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            clickOutsideDeactivates: false,
            escapeDeactivates: false,
          }}
        >
          <Dialog variant="Surface" className={sheetCss.Sheet}>
            <SheetHeader
              title={t('common.deviceVerification.deviceVerification')}
              onClose={handleCancel}
            />
            <Box className={sheetCss.SheetBody} direction="Column" gap="400">
              {step === 'wait_for_accept' && <VerificationWaitAccept />}
              {step === 'accept' && <VerificationAccept onAccept={handleAccept} />}
              {step === 'wait_for_start' && <VerificationWaitStart />}
              {(step === 'starting' || step === 'waiting') && (
                <WaitingMessage message={t('common.deviceVerification.startingVerificationUsingEmoji')} />
              )}
              {step === 'compare' && (
                <EmojiComparison
                  emojis={flow.emojis ?? []}
                  onConfirm={handleConfirm}
                  onMismatch={handleMismatch}
                />
              )}
              {step === 'done' && <VerificationDone onExit={onExit} />}
              {step === 'cancelled' && (
                <>
                  <VerificationCanceled onClose={onExit} />
                  {flow.cancelReason && (
                    <Text size="T200" priority="300" className={BreakWord}>
                      {flow.cancelReason}
                    </Text>
                  )}
                </>
              )}
              {startState.status === AsyncStatus.Error && (
                <Text size="T200" style={{ color: color.Critical.Main }} className={BreakWord}>
                  {formatNativeError(startState.error)}
                </Text>
              )}
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/**
 * Shows the dialog for every verification of this device's own account, requested here or by
 * another device (the native counterpart of `ReceiveSelfDeviceVerification`).
 */
export function ReceiveNativeDeviceVerification({ session }: { session: NativeSession }) {
  const { flow, dismiss } = useNativeVerification(session);
  const handleExit = useCallback(() => {
    if (flow) dismiss(flow.flowId);
  }, [flow, dismiss]);

  if (!flow) return null;
  return <NativeDeviceVerification session={session} flow={flow} onExit={handleExit} />;
}
