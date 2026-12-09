import React, { useEffect, useState } from 'react';
import { useAtom } from 'jotai';
import FocusTrap from 'focus-trap-react';
import classNames from 'classnames';
import { Modal, Overlay, OverlayBackdrop, OverlayCenter } from 'folds';
import { imageViewerAtom } from '../../state/imageViewer';
import { ImageViewer } from './ImageViewer';
import { ModalWide } from '../../styles/Modal.css';
import * as sheetCss from '../sheet/Sheet.css';
import { ViewerFrame } from './ImageViewer.css';
import { stopPropagation } from '../../utils/keyboard';

const VIEWER_FRAME_ID = 'image-viewer-frame';

export function ImageViewerHost() {
  const [image, setImage] = useAtom(imageViewerAtom);
  const close = () => setImage(undefined);
  const blob = image && 'blob' in image ? image.blob : undefined;
  const [objectUrl, setObjectUrl] = useState<{ blob: Blob; src: string }>();
  useEffect(() => {
    if (!blob) {
      setObjectUrl(undefined);
      return undefined;
    }
    const src = URL.createObjectURL(blob);
    setObjectUrl({ blob, src });
    return () => URL.revokeObjectURL(src);
  }, [blob]);
  const blobSrc = objectUrl?.blob === blob ? objectUrl?.src : undefined;
  const src = image && 'src' in image ? image.src : blobSrc;

  return (
    <Overlay open={!!image} backdrop={<OverlayBackdrop className={sheetCss.Backdrop} />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            // a blob image is shown one render later, so the frame can be empty when the trap
            // starts; without a fallback the trap throws and takes the app down
            fallbackFocus: `#${VIEWER_FRAME_ID}`,
            onDeactivate: close,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Modal
            className={classNames(ModalWide, sheetCss.Sheet, ViewerFrame)}
            size="500"
            id={VIEWER_FRAME_ID}
            tabIndex={-1}
            onContextMenu={(evt: any) => evt.stopPropagation()}
          >
            {image && src && <ImageViewer src={src} alt={image.alt} requestClose={close} />}
          </Modal>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
