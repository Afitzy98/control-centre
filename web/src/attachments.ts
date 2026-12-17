import { useEffect, useRef, useState } from 'react';
import { ApiError } from './api';

// Images and files attached to a message: picked, pasted or dropped, and uploaded straight away
// so sending doesn't wait. Images are made small enough for Claude and go to it inline; any other
// file is kept on the Mac under its name, and the agent is told where (server/src/uploads.ts).
// The message carries their upload ids; a file's is `<uuid>/<name>`.

const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** Claude reads images up to about this size on the long side; bigger only costs time. */
const MAX_SIDE = 2000;
/** Claude takes images up to 5 MB; stay well under once encoded. */
const MAX_BYTES = 3.5 * 1024 * 1024;

/** The largest file the Mac takes (MAX_FILE_MB in server/src/uploads.ts). */
const MAX_FILE_BYTES = 50 * 1024 * 1024;

export interface Attachment {
  key: string;
  /** An image's local preview; none for a file. */
  url?: string;
  /** A file's name and size; none for an image. */
  file?: { name: string; size: number };
  /** The upload id, once it's on the Mac. */
  id?: string;
  error?: string;
}

/** Shrinks big photos and screenshots (and turns HEIC and other types into JPEG); small images pass as they are. */
async function prepare(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) {
    if (TYPES.includes(file.type) && file.size <= MAX_BYTES) return file;
    throw new Error('That image can’t be read');
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  if (scale === 1 && TYPES.includes(file.type) && file.size <= MAX_BYTES) {
    bitmap.close();
    return file;
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  // Screenshots stay sharp as PNG when that's small enough; photos become JPEG.
  const png = file.type === 'image/png' ? await toBlob(canvas, 'image/png') : null;
  if (png && png.size <= MAX_BYTES) return png;
  return toBlob(canvas, 'image/jpeg', 0.88);
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('That image can’t be read'))), type, quality));
}

/** An image (shrunk, as its type), or any file as it is, under its name. */
async function upload(blob: Blob, name?: string): Promise<string> {
  const headers: Record<string, string> = name
    ? { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name) }
    : { 'Content-Type': blob.type };
  const res = await fetch('/api/uploads', { method: 'POST', headers, body: blob, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Upload failed (${res.status})`);
  return data.id as string;
}

// `?v=2` skips a broken reply a browser may have cached for a year before uploads were served from a dot folder.
export const uploadUrl = (id: string) => `/api/uploads/${encodeURIComponent(id)}?v=2`;

/** A file's name from its upload id, or null for an image. */
export const fileName = (id: string) => (/^[0-9a-f-]{36}\//.test(id) ? id.slice(37) : null);

/** The words the server gives a message sent with only attachments (attachmentsOnly in uploads.ts): not worth a bubble. */
export function onlyAttachments(text: string, ids: string[]): boolean {
  const names = ids.flatMap((id) => fileName(id) ?? []);
  return text === (names.length ? names.join(', ') : 'Image');
}

export const sizeText = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** What Claude takes as an image; anything else (SVG, PDF, a spreadsheet) goes as a file. */
const isImage = (file: File) => file.type.startsWith('image/') && file.type !== 'image/svg+xml';

/** The images and files waiting to go with the next message. */
export function useAttachments(max = 10) {
  const [items, setItems] = useState<Attachment[]>([]);
  const previews = useRef(new Set<string>());

  useEffect(() => () => previews.current.forEach((url) => URL.revokeObjectURL(url)), []);

  const update = (key: string, patch: Partial<Attachment>) => setItems((list) => list.map((a) => (a.key === key ? { ...a, ...patch } : a)));

  function add(files: Iterable<File>) {
    const all = [...files];
    const room = Math.max(0, max - items.length);
    for (const file of all.slice(0, room)) {
      const key = Math.random().toString(36).slice(2);
      const asFile = () => {
        if (file.size > MAX_FILE_BYTES) throw new Error(`Files can be up to ${MAX_FILE_BYTES / 1024 / 1024} MB`);
        return upload(file, file.name || 'file');
      };
      let sent: Promise<string>;
      if (isImage(file)) {
        const url = URL.createObjectURL(file);
        previews.current.add(url);
        setItems((list) => [...list, { key, url }]);
        // An image the browser can't read (a RAW photo, say) still goes, as a file.
        sent = prepare(file).then(
          (blob) => upload(blob),
          () => {
            update(key, { url: undefined, file: { name: file.name, size: file.size } });
            return asFile();
          },
        );
      } else {
        setItems((list) => [...list, { key, file: { name: file.name, size: file.size } }]);
        sent = Promise.resolve().then(asFile);
      }
      sent.then(
        (id) => update(key, { id }),
        (err: Error) => update(key, { error: err.message }),
      );
    }
    return all.length > room ? `At most ${max} attachments a message` : null;
  }

  function remove(key: string) {
    setItems((list) => list.filter((a) => a.key !== key));
  }

  return {
    items,
    add,
    remove,
    clear: () => setItems([]),
    uploading: items.some((a) => !a.id && !a.error),
    ids: items.flatMap((a) => (a.id ? [a.id] : [])),
  };
}
