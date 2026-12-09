import {
  ShowSasCallbacks,
  VerificationPhase,
  VerificationRequest,
  Verifier,
} from 'matrix-js-sdk/lib/crypto-api';
import React, { useCallback, useEffect, useState } from 'react';
import { VerificationMethod } from 'matrix-js-sdk/lib/types';
import {
  Box,
  Button,
  config,
  Dialog,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Spinner,
  Text,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import {
  useVerificationRequestPhase,
  useVerificationRequestReceived,
  useVerifierCancel,
  useVerifierShowSas,
} from '../hooks/useVerificationRequest';
import { AsyncStatus, useAsyncCallback, ignoreRejection } from '../hooks/useAsyncCallback';
import { ContainerColor } from '../styles/ContainerColor.css';
import { SheetHeader } from './sheet';
import * as sheetCss from './sheet/Sheet.css';
import { useTranslation } from 'react-i18next';

type WaitingMessageProps = {
  message: string;
};
export function WaitingMessage({ message }: WaitingMessageProps) {
  return (
    <Box alignItems="Center" gap="200">
      <Spinner variant="Secondary" size="200" />
      <Text size="T300">{message}</Text>
    </Box>
  );
}

type VerificationUnexpectedProps = { message: string; onClose: () => void };
export function VerificationUnexpected({ message, onClose }: VerificationUnexpectedProps) {
  const { t } = useTranslation();
  return (
    <Box direction="Column" gap="400">
      <Text>{message}</Text>
      <Button className={sheetCss.Pill} variant="Secondary" fill="Soft" onClick={onClose}>
        <Text size="B400">{t('common.deviceVerification.close')}</Text>
      </Button>
    </Box>
  );
}

export function VerificationWaitAccept() {
  const { t } = useTranslation();
  return (
    <Box direction="Column" gap="400">
      <Text>{t('common.deviceVerification.pleaseAcceptTheRequest')}</Text>
      <WaitingMessage message={t('common.deviceVerification.waitingForRequestTo')} />
    </Box>
  );
}

type VerificationAcceptProps = {
  onAccept: () => Promise<void>;
};
export function VerificationAccept({ onAccept }: VerificationAcceptProps) {
  const { t } = useTranslation();
  const [acceptState, accept] = useAsyncCallback(onAccept);

  const accepting = acceptState.status === AsyncStatus.Loading;
  return (
    <Box direction="Column" gap="400">
      <Text>{t('common.deviceVerification.clickAcceptToStart')}</Text>
      <Button
        className={sheetCss.Pill}
        variant="Primary"
        fill="Solid"
        onClick={ignoreRejection(accept)}
        before={accepting && <Spinner size="100" variant="Primary" fill="Solid" />}
        disabled={accepting}
      >
        <Text size="B400">{t('common.deviceVerification.accept')}</Text>
      </Button>
    </Box>
  );
}

export function VerificationWaitStart() {
  const { t } = useTranslation();
  return (
    <Box direction="Column" gap="400">
      <Text>{t('common.deviceVerification.verificationRequestHasBeen')}</Text>
      <WaitingMessage message={t('common.deviceVerification.waitingForTheResponse')} />
    </Box>
  );
}

type VerificationStartProps = {
  onStart: () => Promise<void>;
};
function AutoVerificationStart({ onStart }: VerificationStartProps) {
  const { t } = useTranslation();
  useEffect(() => {
    onStart();
  }, [onStart]);

  return (
    <Box direction="Column" gap="400">
      <WaitingMessage message={t('common.deviceVerification.startingVerificationUsingEmoji')} />
    </Box>
  );
}

type EmojiComparisonProps = {
  emojis: ReadonlyArray<readonly [string, string]>;
  onConfirm: () => Promise<unknown>;
  onMismatch: () => void;
};
/** The emojis of a SAS verification with the "they match" and "do not match" buttons. */
export function EmojiComparison({ emojis, onConfirm, onMismatch }: EmojiComparisonProps) {
  const { t } = useTranslation();
  const [confirmState, confirm] = useAsyncCallback(onConfirm);

  const confirming =
    confirmState.status === AsyncStatus.Loading || confirmState.status === AsyncStatus.Success;

  return (
    <Box direction="Column" gap="400">
      <Text>{t('common.deviceVerification.confirmTheEmojiBelow')}</Text>
      <Box
        className={ContainerColor({ variant: 'SurfaceVariant' })}
        style={{
          borderRadius: config.radii.R400,
          padding: config.space.S500,
        }}
        gap="700"
        wrap="Wrap"
        justifyContent="Center"
      >
        {emojis.map(([emoji, name], index) => (
          <Box
            // eslint-disable-next-line react/no-array-index-key
            key={`${emoji}${name}${index}`}
            direction="Column"
            gap="100"
            justifyContent="Center"
            alignItems="Center"
          >
            <Text size="H1">{emoji}</Text>
            <Text size="T200">{name}</Text>
          </Box>
        ))}
      </Box>
      <Box direction="Column" gap="200">
        <Button
          className={sheetCss.Pill}
          variant="Primary"
          fill="Soft"
          onClick={ignoreRejection(confirm)}
          disabled={confirming}
          before={confirming && <Spinner size="100" variant="Primary" />}
        >
          <Text size="B400">{t('common.deviceVerification.theyMatch')}</Text>
        </Button>
        <Button
          className={sheetCss.Pill}
          variant="Primary"
          fill="Soft"
          onClick={onMismatch}
          disabled={confirming}
        >
          <Text size="B400">{t('common.deviceVerification.doNotMatch')}</Text>
        </Button>
      </Box>
    </Box>
  );
}

function CompareEmoji({ sasData }: { sasData: ShowSasCallbacks }) {
  const confirm = useCallback(() => sasData.confirm(), [sasData]);
  const mismatch = useCallback(() => sasData.mismatch(), [sasData]);
  return (
    <EmojiComparison
      emojis={(sasData.sas.emoji ?? []) as ReadonlyArray<readonly [string, string]>}
      onConfirm={confirm}
      onMismatch={mismatch}
    />
  );
}

type SasVerificationProps = {
  verifier: Verifier;
  onCancel: () => void;
};
function SasVerification({ verifier, onCancel }: SasVerificationProps) {
  const { t } = useTranslation();
  const [sasData, setSasData] = useState<ShowSasCallbacks>();

  useVerifierShowSas(verifier, setSasData);
  useVerifierCancel(verifier, onCancel);

  useEffect(() => {
    verifier.verify();
  }, [verifier]);

  if (sasData) {
    return <CompareEmoji sasData={sasData} />;
  }

  return (
    <Box direction="Column" gap="400">
      <WaitingMessage message={t('common.deviceVerification.startingVerificationUsingEmoji')} />
    </Box>
  );
}

type VerificationDoneProps = {
  onExit: () => void;
};
export function VerificationDone({ onExit }: VerificationDoneProps) {
  const { t } = useTranslation();
  return (
    <Box direction="Column" gap="400">
      <div>
        <Text>{t('common.deviceVerification.yourDeviceIsVerified')}</Text>
      </div>
      <Button className={sheetCss.Pill} variant="Primary" fill="Solid" onClick={onExit}>
        <Text size="B400">{t('common.deviceVerification.okay')}</Text>
      </Button>
    </Box>
  );
}

type VerificationCanceledProps = {
  onClose: () => void;
};
export function VerificationCanceled({ onClose }: VerificationCanceledProps) {
  const { t } = useTranslation();
  return (
    <Box direction="Column" gap="400">
      <Text>{t('common.deviceVerification.verificationHasBeenCanceled')}</Text>
      <Button className={sheetCss.Pill} variant="Secondary" fill="Soft" onClick={onClose}>
        <Text size="B400">{t('common.deviceVerification.close')}</Text>
      </Button>
    </Box>
  );
}

type DeviceVerificationProps = {
  request: VerificationRequest;
  onExit: () => void;
};
export function DeviceVerification({ request, onExit }: DeviceVerificationProps) {
  const { t } = useTranslation();
  const phase = useVerificationRequestPhase(request);

  const handleCancel = useCallback(() => {
    if (request.phase !== VerificationPhase.Done && request.phase !== VerificationPhase.Cancelled) {
      request.cancel();
    }
    onExit();
  }, [request, onExit]);

  const handleAccept = useCallback(() => request.accept(), [request]);
  const handleStart = useCallback(async () => {
    await request.startVerification(VerificationMethod.Sas);
  }, [request]);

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
            <Box className={sheetCss.SheetBody} direction="Column">
              {phase === VerificationPhase.Requested &&
                (request.initiatedByMe ? (
                  <VerificationWaitAccept />
                ) : (
                  <VerificationAccept onAccept={handleAccept} />
                ))}
              {phase === VerificationPhase.Ready &&
                (request.initiatedByMe ? (
                  <AutoVerificationStart onStart={handleStart} />
                ) : (
                  <VerificationWaitStart />
                ))}
              {phase === VerificationPhase.Started &&
                (request.verifier ? (
                  <SasVerification verifier={request.verifier} onCancel={handleCancel} />
                ) : (
                  <VerificationUnexpected
                    message={t('common.deviceVerification.unexpectedErrorVerificationIs')}
                    onClose={handleCancel}
                  />
                ))}
              {phase === VerificationPhase.Done && <VerificationDone onExit={onExit} />}
              {phase === VerificationPhase.Cancelled && (
                <VerificationCanceled onClose={handleCancel} />
              )}
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

export function ReceiveSelfDeviceVerification() {
  const [request, setRequest] = useState<VerificationRequest>();

  useVerificationRequestReceived(setRequest);

  const handleExit = useCallback(() => {
    setRequest(undefined);
  }, []);

  if (!request) return null;

  if (!request.isSelfVerification) {
    return null;
  }

  return <DeviceVerification request={request} onExit={handleExit} />;
}
