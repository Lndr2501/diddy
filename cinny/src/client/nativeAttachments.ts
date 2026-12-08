/**
 * Sending files on the native session (issue #298 follow-up): the message content of an
 * attachment and the queue that uploads and sends them. Pure TypeScript, with the upload, the send
 * and the reading of a picture's size injected, so it is tested without a browser or a sidecar
 * (cinny/tests/nativeAttachments.test.cjs).
 *
 * - The content has the shape the JS composer sends (`features/room/msgContent.ts`): `msgtype` by
 *   MIME type, `body` and `filename` the file name, `info`, and `url` — or, in an encrypted room,
 *   the encrypted `file` the sidecar returned.
 * - A picture carries its size and blurhash, and a preview when it is big (`thumbnail_url` or
 *   `thumbnail_file`, `thumbnail_info`). A preview that fails to upload is left out; the picture
 *   still goes.
 * - Files go one after the other, so the sidecar never holds more than one upload. Each shows its
 *   progress and can be cancelled; a failed one stays for a retry. Once the event is handed to the
 *   timeline, its local echo ("Sending…", "Not sent", retry) takes over.
 */
import type { BackendMediaSource } from './rustBackend';
import type { RelationMessageContent, ReplyTarget } from './nativeRelations';
import { NativeMediaError, mediaErrorOf } from './nativeMedia';

/** The info key of a picture's blurhash (`MATRIX_BLUR_HASH_PROPERTY_NAME`). */
export const ATTACHMENT_BLUR_HASH_KEY = 'xyz.amorgan.blurhash';
const SPOILER_KEY = 'page.codeberg.everypizza.msc4193.spoiler';

export type AttachmentKind = 'm.image' | 'm.video' | 'm.audio' | 'm.file';

/** The message type of a file by its MIME type; everything unknown is a plain file. */
export const attachmentMsgtype = (mimetype: string): AttachmentKind => {
  const type = mimetype.toLowerCase();
  if (type.startsWith('image/')) return 'm.image';
  if (type.startsWith('video/')) return 'm.video';
  if (type.startsWith('audio/')) return 'm.audio';
  return 'm.file';
};

export type AttachmentFile = { name: string; size: number; type: string };

/** What the page reads from a file before sending: its info and an optional preview picture. */
export type AttachmentMeta = {
  /** `w`, `h`, `duration` and the blurhash, as far as they could be read. */
  info?: Record<string, unknown>;
  thumbnail?: { blob: Blob; width: number; height: number };
};

const sourceFields = (source: BackendMediaSource, urlKey: string, fileKey: string) =>
  'file' in source ? { [fileKey]: source.file } : { [urlKey]: source.url };

/**
 * The content of the message for an uploaded file. `thumbnail` is the uploaded preview with the
 * numbers of its picture.
 */
export const buildAttachmentContent = (
  file: AttachmentFile,
  source: BackendMediaSource,
  meta: AttachmentMeta,
  thumbnail?: { source: BackendMediaSource; type: string; size: number; width: number; height: number }
): RelationMessageContent => {
  const msgtype = attachmentMsgtype(file.type);
  const info: Record<string, unknown> = {
    ...meta.info,
    mimetype: file.type || 'application/octet-stream',
    size: file.size,
  };
  if (thumbnail) {
    Object.assign(info, sourceFields(thumbnail.source, 'thumbnail_url', 'thumbnail_file'), {
      thumbnail_info: {
        mimetype: thumbnail.type,
        size: thumbnail.size,
        w: thumbnail.width,
        h: thumbnail.height,
      },
    });
  }
  const content: RelationMessageContent = {
    msgtype,
    body: file.name,
    filename: file.name,
    info,
    ...sourceFields(source, 'url', 'file'),
  };
  if (msgtype === 'm.image' || msgtype === 'm.video') content[SPOILER_KEY] = false;
  return content;
};

export type AttachmentStatus = 'waiting' | 'preparing' | 'uploading' | 'failed';

export type AttachmentJob = {
  id: number;
  roomId: string;
  /** Where the file shows: `''` in the room, the thread's root id in a thread panel. */
  scope: string;
  name: string;
  size: number;
  status: AttachmentStatus;
  /** Bytes done of `size`, 0..1. */
  progress: number;
  error?: string;
};

export type AttachmentDeps<F extends AttachmentFile & Blob = File> = {
  /** Uploads bytes; resolves to the source for the event (`file` when `encrypt` is set). */
  upload: (
    file: Blob,
    options: { encrypt: boolean; signal: AbortSignal; onProgress: (done: number, total: number) => void }
  ) => Promise<BackendMediaSource>;
  /** Hands the finished content to the timeline; the local echo carries it from there. */
  send: (roomId: string, content: RelationMessageContent, reply?: ReplyTarget) => Promise<unknown>;
  /** Reads the size and preview of a picture; absent: no info beyond type and size. */
  describe?: (file: F) => Promise<AttachmentMeta>;
};

/**
 * Whether files go up encrypted. A function is asked when the file's turn comes, so the answer is
 * not guessed from a room list that may not be loaded yet; a failure fails the file (a retry asks
 * again) rather than sending it in the clear.
 */
export type EncryptChoice = boolean | (() => Promise<boolean>);

export type AddOptions = {
  /** The room is encrypted: files go up encrypted. */
  encrypt: EncryptChoice;
  /** Where the first file goes (a reply or a thread); the others go to the room. */
  reply?: ReplyTarget;
  /** Which strip shows the file; see `AttachmentJob.scope`. */
  scope?: string;
};

type Job<F> = AttachmentJob & {
  file: F;
  encrypt: EncryptChoice;
  reply?: ReplyTarget;
  abort?: AbortController;
};

const failureText = (err: unknown): string => mediaErrorOf(err).message;

export class NativeAttachmentSender<F extends AttachmentFile & Blob = File> {
  private readonly deps: AttachmentDeps<F>;

  private jobs: Job<F>[] = [];

  private nextId = 1;

  private running = false;

  private snapshot: readonly AttachmentJob[] = [];

  private readonly listeners = new Set<() => void>();

  constructor(deps: AttachmentDeps<F>) {
    this.deps = deps;
  }

  /** The jobs that are not done, in the order they were added (a stable array until one changes). */
  getJobs(): readonly AttachmentJob[] {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Queues files for a room; the returned ids belong to the jobs. */
  add(roomId: string, files: readonly F[], options: AddOptions): number[] {
    const ids = files.map((file, index) => {
      const id = this.nextId;
      this.nextId += 1;
      this.jobs.push({
        id,
        roomId,
        scope: options.scope ?? '',
        name: file.name,
        size: file.size,
        status: 'waiting',
        progress: 0,
        file,
        encrypt: options.encrypt,
        reply: index === 0 ? options.reply : undefined,
      });
      return id;
    });
    this.publish();
    this.pump();
    return ids;
  }

  /** Stops an upload (or drops a waiting or failed one). */
  cancel(id: number): void {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return;
    if (job.abort) job.abort.abort();
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.publish();
  }

  /** Stops everything (the view is gone): running uploads abort, the queue is emptied. */
  cancelAll(): void {
    this.jobs.forEach((job) => job.abort?.abort());
    this.jobs = [];
    this.publish();
  }

  /** Tries a failed file again, at the end of the queue. */
  retry(id: number): void {
    const job = this.jobs.find((j) => j.id === id);
    if (!job || job.status !== 'failed') return;
    job.status = 'waiting';
    job.progress = 0;
    job.error = undefined;
    this.publish();
    this.pump();
  }

  private publish() {
    this.snapshot = this.jobs.map(({ id, roomId, scope, name, size, status, progress, error }) => ({
      id,
      roomId,
      scope,
      name,
      size,
      status,
      progress,
      error,
    }));
    this.listeners.forEach((listener) => {
      try {
        listener();
      } catch {
        // A failing view must not keep the others from the update.
      }
    });
  }

  private pump() {
    if (this.running) return;
    const next = this.jobs.find((j) => j.status === 'waiting');
    if (!next) return;
    this.running = true;
    this.process(next).finally(() => {
      this.running = false;
      this.pump();
    });
  }

  private async process(job: Job<F>): Promise<void> {
    const abort = new AbortController();
    // eslint-disable-next-line no-param-reassign -- the job is this queue's own record
    job.abort = abort;
    const update = (patch: Partial<AttachmentJob>) => {
      if (!this.jobs.includes(job)) return;
      Object.assign(job, patch);
      this.publish();
    };
    try {
      update({ status: 'preparing' });
      let meta: AttachmentMeta = {};
      if (this.deps.describe) {
        // A file whose size cannot be read is still sent.
        meta = await this.deps.describe(job.file).catch(() => ({}));
      }
      if (abort.signal.aborted) return;
      const encrypt = typeof job.encrypt === 'function' ? await job.encrypt() : job.encrypt;
      if (abort.signal.aborted) return;
      const total = job.size + (meta.thumbnail?.blob.size ?? 0);
      update({ status: 'uploading', progress: 0 });
      let thumbnailUpload: Parameters<typeof buildAttachmentContent>[3];
      if (meta.thumbnail) {
        const { blob, width, height } = meta.thumbnail;
        try {
          const source = await this.deps.upload(blob, {
            encrypt,
            signal: abort.signal,
            onProgress: (done) => update({ progress: total > 0 ? done / total : 0 }),
          });
          thumbnailUpload = { source, type: blob.type, size: blob.size, width, height };
        } catch (err) {
          if (abort.signal.aborted) return;
          // The preview is optional: the picture goes without it.
        }
      }
      const offset = thumbnailUpload && meta.thumbnail ? meta.thumbnail.blob.size : 0;
      const source = await this.deps.upload(job.file, {
        encrypt,
        signal: abort.signal,
        onProgress: (done) => update({ progress: total > 0 ? (offset + done) / total : 0 }),
      });
      if (abort.signal.aborted || !this.jobs.includes(job)) return;
      const content = buildAttachmentContent(job.file, source, meta, thumbnailUpload);
      this.jobs = this.jobs.filter((j) => j !== job);
      this.publish();
      // A failed send stays in the timeline as "Not sent" with its error; the rejection is that.
      Promise.resolve(this.deps.send(job.roomId, content, job.reply)).catch(() => undefined);
    } catch (err) {
      if (abort.signal.aborted || (err instanceof NativeMediaError && err.info.code === 'aborted')) {
        return;
      }
      update({ status: 'failed', error: failureText(err) });
    } finally {
      // eslint-disable-next-line no-param-reassign
      job.abort = undefined;
    }
  }
}

/**
 * Whether a room is encrypted, for the upload. The room list says so (`known`); when it does not
 * (not loaded yet, or the room's state had not synced when it was read) the room's
 * `m.room.encryption` state decides, so a file never goes up in the clear to an encrypted room.
 */
export const roomNeedsEncryption = async (
  session: { call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> },
  roomId: string,
  known?: boolean
): Promise<boolean> => {
  if (known === true) return true;
  const events = await session.call<unknown[]>('backend_room_state', {
    roomId,
    eventType: 'm.room.encryption',
    stateKey: '',
  });
  return Array.isArray(events) && events.length > 0;
};
