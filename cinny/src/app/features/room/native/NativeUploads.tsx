import React, { useSyncExternalStore } from 'react';
import { Box, Button, Icon, IconButton, Icons, Text, config } from 'folds';
import {
  UploadCard,
  UploadCardError,
  UploadCardProgress,
} from '../../../components/upload-card';
import { bytesToSize } from '../../../utils/common';
import type { AttachmentJob, NativeAttachmentSender } from '../../../../client/nativeAttachments';

type NativeUploadsProps = {
  sender: NativeAttachmentSender;
  roomId: string;
  /** `''` for the room, the root id for a thread panel. */
  scope?: string;
};

/** The files of this room that are on their way up, each with progress and a way to stop it. */
export function NativeUploads({ sender, roomId, scope = '' }: NativeUploadsProps) {
  const jobs = useSyncExternalStore(
    (listener) => sender.subscribe(listener),
    () => sender.getJobs()
  );
  const mine = jobs.filter((job: AttachmentJob) => job.roomId === roomId && job.scope === scope);
  if (mine.length === 0) return null;
  return (
    <Box
      direction="Column"
      gap="200"
      style={{ padding: `${config.space.S200} ${config.space.S200} 0` }}
      data-native-uploads
    >
      {mine.map((job) => (
        <UploadCard
          key={job.id}
          radii="400"
          outlined
          compact
          before={<Icon src={Icons.File} size="200" />}
          after={
            <Box gap="100" alignItems="Center">
              {job.status === 'failed' && (
                <Button
                  size="300"
                  variant="Critical"
                  fill="None"
                  onClick={() => sender.retry(job.id)}
                >
                  <Text size="B300">Retry</Text>
                </Button>
              )}
              <IconButton
                size="300"
                radii="Pill"
                variant="SurfaceVariant"
                fill="None"
                aria-label={job.status === 'failed' ? 'Discard file' : 'Cancel upload'}
                onClick={() => sender.cancel(job.id)}
              >
                <Icon src={Icons.Cross} size="50" />
              </IconButton>
            </Box>
          }
          bottom={
            job.status === 'failed' ? (
              <UploadCardError>
                <Text size="T200">{job.error || 'The upload failed'}</Text>
              </UploadCardError>
            ) : (
              <UploadCardProgress sentBytes={job.progress * job.size} totalBytes={job.size} />
            )
          }
        >
          <Box direction="Column" grow="Yes" style={{ minWidth: 0 }}>
            <Text size="T300" truncate>
              {job.name}
            </Text>
            <Text size="T200" priority="300">
              {job.status === 'waiting' && `Waiting · ${bytesToSize(job.size)}`}
              {job.status === 'preparing' && `Preparing · ${bytesToSize(job.size)}`}
              {job.status === 'uploading' && `Uploading · ${bytesToSize(job.size)}`}
              {job.status === 'failed' && bytesToSize(job.size)}
            </Text>
          </Box>
        </UploadCard>
      ))}
    </Box>
  );
}
