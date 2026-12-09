import { MatrixClient } from 'matrix-js-sdk';
import { mxcUrlToHttp } from '../../utils/matrix';
import { useMatrixClientOptional } from '../../hooks/useMatrixClient';
import { useMediaAuthenticationOptional } from '../../hooks/useMediaAuthentication';
import { useNativeSession } from '../../hooks/useMatrixSession';
import { useNativeMediaUrl } from '../../hooks/useNativeMediaUrl';
import { uploadNativeMedia, type MediaSession } from '../../../client/nativeMedia';
import { safeMxc } from './sanitize';
import { checkNameplateFile, checkNameplateVideoDuration } from './nameplate';
import type { ProfileEffect, ProfileFrame } from './types';
import type { EffectFile, ImportedEffect } from './effectZip';
import type { ImportedFrame } from './frameZip';
import { MAX_FRAME_TOTAL_BYTES } from './profileFrame';
import { EFFECT_REF_HEIGHT, EFFECT_REF_WIDTH, MAX_EFFECT_TOTAL_BYTES } from './profileEffect';

export const MAX_DIDDY_MEDIA_BYTES = 8 * 1024 * 1024;

/** The server's upload limit in bytes, undefined when it does not tell. */
export const serverUploadLimit = async (mx: MatrixClient): Promise<number | undefined> => {
  try {
    const serverMax = (await mx.getMediaConfig())['m.upload.size'];
    return typeof serverMax === 'number' && serverMax > 0 ? serverMax : undefined;
  } catch {
    return undefined;
  }
};

/** The upload limit: ours, or the server's when it is lower. */
const uploadLimit = async (mx: MatrixClient): Promise<number> => {
  let maxBytes = MAX_DIDDY_MEDIA_BYTES;
  try {
    const config = await mx.getMediaConfig();
    const serverMax = config['m.upload.size'];
    if (typeof serverMax === 'number' && serverMax > 0) maxBytes = Math.min(maxBytes, serverMax);
  } catch {
    // unknown server limit: keep the default
  }
  return maxBytes;
};

type UploadBlobFn = (blob: Blob, type: string, name?: string) => Promise<string>;

const uploadViaNative = async (session: MediaSession, blob: Blob): Promise<string> => {
  const source = await uploadNativeMedia(session, blob, { encrypt: false });
  if (!('url' in source) || typeof source.url !== 'string' || !source.url) {
    throw new Error('The upload did not return a media address.');
  }
  return source.url;
};

const uploadDiddyMediaWith = async (
  file: File,
  maxBytes: number,
  send: UploadBlobFn
): Promise<string> => {
  if (!file.type.startsWith('image/') || file.type === 'image/svg+xml') {
    throw new Error('Please choose a PNG, JPG, GIF or WebP image.');
  }
  if (file.size > maxBytes) {
    throw new Error(`File too large (max ${Math.max(1, Math.floor(maxBytes / (1024 * 1024)))} MB)`);
  }
  return send(file, file.type, file.name);
};

/** Uploads a file to the Matrix media repo and returns its mxc:// url. */
export const uploadDiddyMedia = async (mx: MatrixClient, file: File): Promise<string> =>
  uploadDiddyMediaWith(file, await uploadLimit(mx), async (blob, type) => {
    const res = await mx.uploadContent(blob, { type });
    return res.content_uri;
  });

/** Native backend equivalent of `uploadDiddyMedia`. */
export const uploadNativeDiddyMedia = (session: MediaSession, file: File): Promise<string> =>
  uploadDiddyMediaWith(file, MAX_DIDDY_MEDIA_BYTES, (blob) => uploadViaNative(session, blob));

const POSTER_MAX_WIDTH = 960;
const VIDEO_PROBE_TIMEOUT_MS = 15000;

type VideoProbe = { duration: number; poster: Blob };

/**
 * Plays the video locally (before anything is uploaded): checks its length and returns its first
 * frame as a still picture. Fails when this browser cannot decode the file.
 */
const probeVideo = (file: File): Promise<VideoProbe> =>
  new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    let done = false;
    let timer = 0;
    const finish = (error?: string, result?: VideoProbe) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      video.removeAttribute('src');
      video.load();
      URL.revokeObjectURL(url);
      if (result) resolve(result);
      else reject(new Error(error ?? 'This video cannot be played here.'));
    };
    timer = window.setTimeout(
      () => finish('Reading the video took too long.'),
      VIDEO_PROBE_TIMEOUT_MS
    );
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.onerror = () => finish();
    video.onloadeddata = () => {
      const lengthError = checkNameplateVideoDuration(video.duration);
      if (lengthError) {
        finish(lengthError);
        return;
      }
      video.currentTime = Math.min(0.05, video.duration / 2);
    };
    video.onseeked = () => {
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (!w || !h) {
        finish();
        return;
      }
      const scale = Math.min(1, POSTER_MAX_WIDTH / w);
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(w * scale);
      canvas.height = Math.round(h * scale);
      canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => {
        if (blob) finish(undefined, { duration: video.duration, poster: blob });
        else finish();
      }, 'image/png');
    };
    video.src = url;
  });

const uploadNameplateMediaWith = async (
  file: File,
  maxBytes: number,
  send: UploadBlobFn
): Promise<{ imageMxc: string; videoMxc?: string }> => {
  const check = checkNameplateFile(file, maxBytes);
  if (!check.ok) throw new Error(check.error);
  if (check.kind === 'image') {
    return { imageMxc: await send(file, file.type, file.name) };
  }
  const { poster } = await probeVideo(file);
  const imageMxc = await send(poster, 'image/png', 'nameplate.png');
  const videoMxc = await send(file, file.type, file.name);
  return { imageMxc, videoMxc };
};

/**
 * Uploads a nameplate background (#78). A picture becomes `imageMxc`; a short WebM / MP4 loop
 * becomes `videoMxc` and its first frame `imageMxc`, the still picture shown where nameplates do
 * not move. Type, size and length are checked before anything is uploaded.
 */
export const uploadNameplateMedia = async (
  mx: MatrixClient,
  file: File
): Promise<{ imageMxc: string; videoMxc?: string }> =>
  uploadNameplateMediaWith(file, await uploadLimit(mx), async (blob, type, name) => {
    const res = await mx.uploadContent(blob, { type, ...(name ? { name } : {}) });
    return res.content_uri;
  });

/** Native backend equivalent of `uploadNameplateMedia`. */
export const uploadNativeNameplateMedia = (
  session: MediaSession,
  file: File
): Promise<{ imageMxc: string; videoMxc?: string }> =>
  uploadNameplateMediaWith(file, MAX_DIDDY_MEDIA_BYTES, (blob) => uploadViaNative(session, blob));

const toBlob = (file: EffectFile): Blob => new Blob([file.data], { type: file.type });

const decodeFirstFrame = async (
  blob: Blob
): Promise<CanvasImageSource & { width: number; height: number }> => {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob);
    } catch {
      // older WebKit: fall back to an <img>
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
};

/**
 * The still picture of an effect that came without one: the first frame of every layer, drawn
 * into the reference box at its place, as PNG.
 */
const drawEffectStill = async (effect: ImportedEffect): Promise<Blob | undefined> => {
  const canvas = document.createElement('canvas');
  canvas.width = EFFECT_REF_WIDTH;
  canvas.height = EFFECT_REF_HEIGHT;
  const context = canvas.getContext('2d');
  if (!context) return undefined;
  const ordered = [...effect.layers].sort((a, b) => a.timing.z - b.timing.z);
  // eslint-disable-next-line no-restricted-syntax
  for (const layer of ordered) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const frame = await decodeFirstFrame(toBlob(layer));
      const { x, y, w, h } = layer.timing;
      context.drawImage(frame, x, y, w, h);
    } catch {
      // a layer this browser cannot decode is left out of the still
    }
  }
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob ?? undefined), 'image/png');
  });
};

const uploadProfileEffectWith = async (
  effect: ImportedEffect,
  limit: number,
  send: (blob: Blob, name: string, type: string) => Promise<string>
): Promise<ProfileEffect> => {
  const files = [...effect.layers, effect.still, effect.preview].filter(
    (f): f is EffectFile => !!f
  );
  const total = files.reduce((sum, f) => sum + f.data.byteLength, 0);
  if (total > MAX_EFFECT_TOTAL_BYTES || files.some((f) => f.data.byteLength > limit)) {
    throw new Error('This effect is too large for this server.');
  }

  const out: ProfileEffect = { layers: [] };
  // eslint-disable-next-line no-restricted-syntax
  for (const layer of effect.layers) {
    // eslint-disable-next-line no-await-in-loop
    const mxc = await send(toBlob(layer), layer.name, layer.type);
    out.layers?.push({ mxc, ...layer.timing });
  }
  if (effect.still) {
    out.stillMxc = await send(toBlob(effect.still), effect.still.name, effect.still.type);
  } else {
    const still = await drawEffectStill(effect).catch(() => undefined);
    if (still) out.stillMxc = await send(still, 'effect-still.png', 'image/png');
  }
  if (effect.preview) {
    out.previewMxc = await send(toBlob(effect.preview), effect.preview.name, effect.preview.type);
  }
  if (effect.name) out.name = effect.name;
  return out;
};

/**
 * Uploads an imported profile effect (#86): every layer, the still picture (drawn from the first
 * frames when the import has none) and the preview. Sizes were checked while importing.
 */
export const uploadProfileEffect = async (
  mx: MatrixClient,
  effect: ImportedEffect
): Promise<ProfileEffect> =>
  uploadProfileEffectWith(effect, await uploadLimit(mx), async (blob, name, type) =>
    (await mx.uploadContent(blob, { type, name })).content_uri
  );

/** Native backend equivalent of `uploadProfileEffect`. */
export const uploadNativeProfileEffect = (
  session: MediaSession,
  effect: ImportedEffect
): Promise<ProfileEffect> =>
  uploadProfileEffectWith(effect, MAX_DIDDY_MEDIA_BYTES, (blob) => uploadViaNative(session, blob));

const uploadProfileFrameWith = async (
  frame: ImportedFrame,
  limit: number,
  send: (blob: Blob, name: string, type: string) => Promise<string>
): Promise<ProfileFrame> => {
  const total = frame.layers.reduce((sum, l) => sum + l.data.byteLength, 0);
  if (total > MAX_FRAME_TOTAL_BYTES || frame.layers.some((l) => l.data.byteLength > limit)) {
    throw new Error('This frame is too large for this server.');
  }
  const out: ProfileFrame = { ...frame.geometry, layers: [] };
  // eslint-disable-next-line no-restricted-syntax
  for (const layer of frame.layers) {
    // eslint-disable-next-line no-await-in-loop
    const mxc = await send(new Blob([layer.data], { type: layer.type }), layer.name, layer.type);
    out.layers?.push({ mxc, order: layer.order, anchor: layer.anchor });
  }
  if (frame.name) out.name = frame.name;
  return out;
};

/**
 * Uploads an imported profile frame (#87): every layer picture, then the frame with its
 * geometry. Sizes were checked while importing.
 */
export const uploadProfileFrame = async (
  mx: MatrixClient,
  frame: ImportedFrame
): Promise<ProfileFrame> =>
  uploadProfileFrameWith(frame, await uploadLimit(mx), async (blob, name, type) =>
    (await mx.uploadContent(blob, { type, name })).content_uri
  );

/** Native backend equivalent of `uploadProfileFrame`. */
export const uploadNativeProfileFrame = (
  session: MediaSession,
  frame: ImportedFrame
): Promise<ProfileFrame> =>
  uploadProfileFrameWith(frame, MAX_DIDDY_MEDIA_BYTES, (blob) => uploadViaNative(session, blob));

/**
 * Converts an mxc:// url to a url the page can load: an http(s) url (authenticated media aware)
 * with the matrix-js-sdk client, a `blob:` url from the sidecar's media download on the native
 * session (Rust backend), which has no JS client.
 */
export const useMxcUrl = (
  mxc: string | undefined,
  size?: { w: number; h: number },
  options?: { animated?: boolean }
): string | undefined => {
  const mx = useMatrixClientOptional();
  const nativeSession = useNativeSession();
  const useAuthentication = useMediaAuthenticationOptional();
  // remote data is untrusted: only well-formed mxc:// uris become urls
  const safe = safeMxc(mxc);
  const thumbnail =
    size && !options?.animated ? { width: size.w, height: size.h, method: 'crop' as const } : undefined;
  const nativeUrl = useNativeMediaUrl(mx ? undefined : nativeSession, safe, thumbnail);
  if (!safe) return undefined;
  if (!mx) return nativeUrl;
  return (
    mxcUrlToHttp(
      mx,
      safe,
      useAuthentication,
      size && !options?.animated ? size.w : undefined,
      size && !options?.animated ? size.h : undefined,
      size && !options?.animated ? 'crop' : undefined
    ) || undefined
  );
};
