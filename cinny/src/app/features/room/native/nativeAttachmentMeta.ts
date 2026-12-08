import to from 'await-to-js';
import {
  getImageFileUrl,
  getThumbnail,
  getVideoFileUrl,
  loadImageElement,
  loadVideoElement,
} from '../../../utils/dom';
import { encodeBlurHash } from '../../../utils/blurHash';
import { scaleYDimension } from '../../../utils/common';
import { imageThumbnailSize } from '../../../utils/imageThumbnail';
import { safeFile } from '../../../utils/mimeTypes';
import {
  ATTACHMENT_BLUR_HASH_KEY,
  AttachmentMeta,
} from '../../../../client/nativeAttachments';

/** What the composer reads from a picked file before it goes up: sizes, blurhash and a preview. */
export const describeAttachment = async (file: File): Promise<AttachmentMeta> => {
  if (file.type.startsWith('image/')) {
    const url = getImageFileUrl(file);
    try {
      const [error, img] = await to(loadImageElement(url));
      if (error || !img) return {};
      const info: Record<string, unknown> = { w: img.width, h: img.height };
      const hash = encodeBlurHash(img, 512, scaleYDimension(img.width, 512, img.height));
      if (hash) info[ATTACHMENT_BLUR_HASH_KEY] = hash;
      const size = imageThumbnailSize(img.width, img.height, file.type);
      if (!size) return { info };
      const blob = await getThumbnail(img, size[0], size[1]);
      return {
        info,
        thumbnail: blob ? { blob, width: size[0], height: size[1] } : undefined,
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  if (file.type.startsWith('video/')) {
    const url = getVideoFileUrl(file);
    try {
      const [error, video] = await to(loadVideoElement(url));
      if (error || !video) return {};
      const info: Record<string, unknown> = { w: video.videoWidth, h: video.videoHeight };
      if (Number.isFinite(video.duration)) info.duration = Math.floor(video.duration * 1000);
      return { info };
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return {};
};

/** A picked file with a MIME type the page may use as it is (the same rule as the JS composer). */
export const safePickedFile = safeFile;
