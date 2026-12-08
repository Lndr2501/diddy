/* eslint-disable jsx-a11y/no-noninteractive-element-interactions */
import React, { useCallback } from 'react';
import classNames from 'classnames';
import { Box, Chip, Icon, IconButton, Icons, Text, as } from 'folds';
import * as css from './ImageViewer.css';
import { useZoom } from '../../hooks/useZoom';
import { usePan } from '../../hooks/usePan';
import { downloadMedia } from '../../utils/matrix';
import { saveAttachment } from '../../utils/saveAttachment';
import { AsyncStatus, useAsyncCallback, ignoreRejection } from '../../hooks/useAsyncCallback';

export type ImageViewerProps = {
  alt: string;
  src: string;
  requestClose: () => void;
};

export const ImageViewer = as<'div', ImageViewerProps>(
  ({ className, alt, src, requestClose, ...props }, ref) => {
    const { zoom, zoomIn, zoomOut, setZoom } = useZoom(0.2);
    const { pan, cursor, onMouseDown } = usePan(zoom !== 1);

    // Not FileSaver directly: in the macOS app it can navigate the whole window to the image,
    // which ends sync and a running call (#265).
    const [downloadState, download] = useAsyncCallback(
      useCallback(async () => saveAttachment(await downloadMedia(src), alt), [src, alt])
    );
    const downloadFailed = downloadState.status === AsyncStatus.Error;

    return (
      <Box
        className={classNames(css.ImageViewer, className)}
        direction="Column"
        {...props}
        ref={ref}
      >
        <div className={css.ImageViewerHeader}>
          <IconButton
            className={classNames(css.Control, css.CloseControl)}
            size="300"
            radii="Pill"
            onClick={requestClose}
            aria-label="Close"
          >
            <Icon size="50" src={Icons.Cross} />
          </IconButton>
          <Text className={css.ImageViewerTitle} size="T300" truncate>
            {alt}
          </Text>
        </div>
        <Box
          grow="Yes"
          className={css.ImageViewerContent}
          justifyContent="Center"
          alignItems="Center"
          onClick={(evt: React.MouseEvent<HTMLDivElement>) => {
            // A click next to the picture closes the viewer, like other chat apps.
            if (evt.target === evt.currentTarget && zoom === 1) requestClose();
          }}
        >
          <img
            className={css.ImageViewerImg}
            style={{
              cursor,
              transform: `scale(${zoom}) translate(${pan.translateX}px, ${pan.translateY}px)`,
            }}
            src={src}
            alt={alt}
            onMouseDown={onMouseDown}
          />
        </Box>
        <div className={css.ControlPill}>
          <IconButton
            className={css.Control}
            size="300"
            radii="Pill"
            onClick={zoomOut}
            aria-label="Zoom Out"
            data-active={zoom < 1}
          >
            <Icon size="50" src={Icons.Minus} />
          </IconButton>
          <Chip
            className={classNames(css.Control, css.ZoomLabel)}
            radii="Pill"
            onClick={() => setZoom(zoom === 1 ? 2 : 1)}
            aria-label="Toggle Zoom"
          >
            <Text size="B300">{Math.round(zoom * 100)}%</Text>
          </Chip>
          <IconButton
            className={css.Control}
            size="300"
            radii="Pill"
            onClick={zoomIn}
            aria-label="Zoom In"
            data-active={zoom > 1}
          >
            <Icon size="50" src={Icons.Plus} />
          </IconButton>
          <span className={css.ControlSeparator} aria-hidden />
          <IconButton
            className={css.Control}
            size="300"
            radii="Pill"
            onClick={ignoreRejection(download)}
            disabled={downloadState.status === AsyncStatus.Loading}
            aria-label={downloadFailed ? 'Download failed. Retry' : 'Download'}
            title={downloadFailed ? 'Download failed. Retry' : 'Download'}
          >
            <Icon size="50" src={downloadFailed ? Icons.Warning : Icons.Download} />
          </IconButton>
        </div>
      </Box>
    );
  }
);
