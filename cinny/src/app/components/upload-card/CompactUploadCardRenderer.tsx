import React, { useCallback, useEffect, useRef } from 'react';
import { Chip, Icon, IconButton, Icons, Text, color } from 'folds';
import { useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { UploadCard, UploadCardError, CompactUploadCardProgress } from './UploadCard';
import { TUploadAtom, UploadStatus, UploadSuccess, useBindUploadAtom } from '../../state/upload';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { TUploadContent } from '../../utils/matrix';
import { bytesToSize, getFileTypeIcon } from '../../utils/common';
import { useMediaConfig } from '../../hooks/useMediaConfig';
import { uploadNativeMedia } from '../../../client/nativeMedia';
import { formatNativeError } from '../../../client/nativeErrorText';
import type { NativeSession } from '../../../client/nativeSession';

type CompactUploadCardRendererProps = {
  isEncrypted?: boolean;
  uploadAtom: TUploadAtom;
  onRemove: (file: TUploadContent) => void;
  onComplete?: (upload: UploadSuccess) => void;
};

function NativeCompactUploadCardRenderer({
  session,
  uploadAtom,
  onRemove,
  onComplete,
}: Omit<CompactUploadCardRendererProps, 'isEncrypted'> & { session: NativeSession }) {
  const { t } = useTranslation();
  const [upload, setUpload] = useAtom(uploadAtom);
  const { file } = upload;
  const abortRef = useRef<AbortController>();
  const startedRef = useRef(false);

  const startUpload = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const promise = uploadNativeMedia(session, file, {
      encrypt: false,
      signal: controller.signal,
      onProgress: (loaded, total) => setUpload({ progress: { loaded, total } }),
    }).then((source) => {
      if (!('url' in source) || typeof source.url !== 'string' || !source.url) {
        throw new Error('The upload did not return a media address.');
      }
      return { content_uri: source.url };
    });
    setUpload({ promise });
    promise.then(
      (res) => {
        if (!controller.signal.aborted) setUpload({ mxc: res.content_uri });
      },
      (err) => {
        if (!controller.signal.aborted) {
          setUpload({ error: new Error(formatNativeError(err)) as never });
        }
      }
    );
  }, [session, file, setUpload]);

  useEffect(() => {
    if (upload.status === UploadStatus.Idle && !startedRef.current) {
      startedRef.current = true;
      startUpload();
    }
  }, [upload.status, startUpload]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    []
  );

  useEffect(() => {
    if (upload.status === UploadStatus.Success) {
      onComplete?.(upload);
    }
  }, [upload, onComplete]);

  const removeUpload = () => {
    abortRef.current?.abort();
    onRemove(file);
  };

  return (
    <UploadCard
      compact
      outlined
      radii="300"
      before={<Icon src={getFileTypeIcon(Icons, file.type)} />}
      after={
        <>
          {upload.status === UploadStatus.Error && (
            <Chip
              as="button"
              onClick={startUpload}
              aria-label={t('common.uploadCard.retryUpload')}
              variant="Critical"
              radii="Pill"
              outlined
            >
              <Text size="B300">{t('common.uploadCard.retry')}</Text>
            </Chip>
          )}
          <IconButton
            onClick={removeUpload}
            aria-label={t('common.uploadCard.cancelUpload')}
            variant="SurfaceVariant"
            radii="Pill"
            size="300"
          >
            <Icon src={Icons.Cross} size="200" />
          </IconButton>
        </>
      }
    >
      {upload.status === UploadStatus.Success ? (
        <>
          <Text size="H6" truncate>
            {file.name}
          </Text>
          <Icon style={{ color: color.Success.Main }} src={Icons.Check} size="100" />
        </>
      ) : (
        <>
          {upload.status === UploadStatus.Idle && (
            <CompactUploadCardProgress sentBytes={0} totalBytes={file.size} />
          )}
          {upload.status === UploadStatus.Loading && (
            <CompactUploadCardProgress sentBytes={upload.progress.loaded} totalBytes={file.size} />
          )}
          {upload.status === UploadStatus.Error && (
            <UploadCardError>
              <Text size="T200">{upload.error.message}</Text>
            </UploadCardError>
          )}
        </>
      )}
    </UploadCard>
  );
}

function JsCompactUploadCardRenderer({
  isEncrypted,
  uploadAtom,
  onRemove,
  onComplete,
}: CompactUploadCardRendererProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const mediaConfig = useMediaConfig();
  const allowSize = mediaConfig['m.upload.size'] || Infinity;

  const { upload, startUpload, cancelUpload } = useBindUploadAtom(mx, uploadAtom, isEncrypted);
  const { file } = upload;
  const fileSizeExceeded = file.size >= allowSize;

  if (upload.status === UploadStatus.Idle && !fileSizeExceeded) {
    startUpload();
  }

  const removeUpload = () => {
    cancelUpload();
    onRemove(file);
  };

  useEffect(() => {
    if (upload.status === UploadStatus.Success) {
      onComplete?.(upload);
    }
  }, [upload, onComplete]);

  return (
    <UploadCard
      compact
      outlined
      radii="300"
      before={<Icon src={getFileTypeIcon(Icons, file.type)} />}
      after={
        <>
          {upload.status === UploadStatus.Error && (
            <Chip
              as="button"
              onClick={startUpload}
              aria-label={t('common.uploadCard.retryUpload')}
              variant="Critical"
              radii="Pill"
              outlined
            >
              <Text size="B300">{t('common.uploadCard.retry')}</Text>
            </Chip>
          )}
          <IconButton
            onClick={removeUpload}
            aria-label={t('common.uploadCard.cancelUpload')}
            variant="SurfaceVariant"
            radii="Pill"
            size="300"
          >
            <Icon src={Icons.Cross} size="200" />
          </IconButton>
        </>
      }
    >
      {upload.status === UploadStatus.Success ? (
        <>
          <Text size="H6" truncate>
            {file.name}
          </Text>
          <Icon style={{ color: color.Success.Main }} src={Icons.Check} size="100" />
        </>
      ) : (
        <>
          {upload.status === UploadStatus.Idle && !fileSizeExceeded && (
            <CompactUploadCardProgress sentBytes={0} totalBytes={file.size} />
          )}
          {upload.status === UploadStatus.Loading && (
            <CompactUploadCardProgress sentBytes={upload.progress.loaded} totalBytes={file.size} />
          )}
          {upload.status === UploadStatus.Error && (
            <UploadCardError>
              <Text size="T200">{upload.error.message}</Text>
            </UploadCardError>
          )}
          {upload.status === UploadStatus.Idle && fileSizeExceeded && (
            <UploadCardError>
              <Text size="T200">
                {t('common.uploadCard.theFileSizeExceeds')} <b>{bytesToSize(allowSize)}</b>
                {t('common.uploadCard.butTheUploadedFile')} <b>{bytesToSize(file.size)}</b>.
              </Text>
            </UploadCardError>
          )}
        </>
      )}
    </UploadCard>
  );
}

export function CompactUploadCardRenderer({
  isEncrypted,
  uploadAtom,
  onRemove,
  onComplete,
}: CompactUploadCardRendererProps) {
  const nativeSession = useNativeSession();
  if (nativeSession) {
    return (
      <NativeCompactUploadCardRenderer
        session={nativeSession}
        uploadAtom={uploadAtom}
        onRemove={onRemove}
        onComplete={onComplete}
      />
    );
  }
  return (
    <JsCompactUploadCardRenderer
      isEncrypted={isEncrypted}
      uploadAtom={uploadAtom}
      onRemove={onRemove}
      onComplete={onComplete}
    />
  );
}
