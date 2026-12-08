import React, { FormEventHandler, useCallback, useRef, useState } from 'react';
import {
  Box,
  Button,
  color,
  config,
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
  Text,
} from 'folds';
import FocusTrap from 'focus-trap-react';
import { useTranslation } from 'react-i18next';
import type { NativeSession } from '../../../client/nativeSession';
import {
  ModerationOptions,
  NativeModerationAction,
  runNativeModeration,
} from '../../../client/nativeModeration';
import { formatNativeError } from '../../../client/nativeErrorText';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { stopPropagation } from '../../utils/keyboard';
import { BreakWord } from '../../styles/Text.css';

type NativeModerationActionsProps = {
  session: NativeSession;
  roomId: string;
  userId: string;
  options: ModerationOptions;
  /** Called after the homeserver accepted the action. */
  onDone: () => void;
};

type ModerationDialogProps = Omit<NativeModerationActionsProps, 'options'> & {
  action: NativeModerationAction;
  onClose: () => void;
};

/** One reason prompt; mounted per use, so an error never outlives its dialog. */
function ModerationDialog({
  session,
  roomId,
  userId,
  action,
  onDone,
  onClose,
}: ModerationDialogProps) {
  const { t } = useTranslation();
  const reasonRef = useRef<HTMLInputElement>(null);

  const [state, run] = useAsyncCallback<void, unknown, [string]>(
    useCallback(
      async (reason: string) => {
        await runNativeModeration(action, session, roomId, userId, reason);
        onDone();
      },
      [action, session, roomId, userId, onDone]
    )
  );
  const busy = state.status === AsyncStatus.Loading;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (busy) return;
    run(reasonRef.current?.value ?? '')
      .then(onClose)
      .catch(() => undefined);
  };

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: () => reasonRef.current,
            onDeactivate: onClose,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Dialog variant="Surface" as="form" onSubmit={handleSubmit}>
            <Header
              style={{ padding: `0 ${config.space.S200} 0 ${config.space.S400}` }}
              variant="Surface"
              size="500"
            >
              <Box grow="Yes">
                <Text size="H4">{t(`profile.moderation.${action}`)}</Text>
              </Box>
              <IconButton size="300" onClick={onClose} radii="400" type="button">
                <Icon src={Icons.Cross} />
              </IconButton>
            </Header>
            <Box style={{ padding: config.space.S400, paddingTop: 0 }} direction="Column" gap="400">
              <Text className={BreakWord} priority="400">
                {userId}
              </Text>
              <Input
                ref={reasonRef}
                name="reason"
                placeholder={t('profile.moderation.reasonOptional')}
                size="400"
                variant="Background"
                radii="400"
                disabled={busy}
                style={{ width: '100%' }}
              />
              {state.status === AsyncStatus.Error && (
                <Text style={{ color: color.Critical.Main }} className={BreakWord} size="T200">
                  <b>{formatNativeError(state.error)}</b>
                </Text>
              )}
              <Button
                type="submit"
                variant={action === 'unban' ? 'Primary' : 'Critical'}
                disabled={busy}
                before={busy && <Spinner size="100" variant="Critical" fill="Solid" />}
              >
                <Text size="B400">{t(`profile.moderation.${action}`)}</Text>
              </Button>
            </Box>
          </Dialog>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/**
 * Kick, ban and unban buttons of the native profile. Each asks for an optional reason; a
 * refusal (`M_FORBIDDEN`) shows the typed error text and leaves the dialog open.
 */
export function NativeModerationActions({ options, ...rest }: NativeModerationActionsProps) {
  const { t } = useTranslation();
  const [action, setAction] = useState<NativeModerationAction>();
  const shown = (['kick', 'ban', 'unban'] as const).filter((name) => options[name]);
  if (shown.length === 0) return null;

  return (
    <>
      {shown.map((name) => (
        <Button
          key={name}
          size="300"
          variant={name === 'unban' ? 'Secondary' : 'Critical'}
          fill="Soft"
          radii="300"
          onClick={() => setAction(name)}
        >
          <Text size="B300">{t(`profile.moderation.${name}`)}</Text>
        </Button>
      ))}
      {action && <ModerationDialog {...rest} action={action} onClose={() => setAction(undefined)} />}
    </>
  );
}
