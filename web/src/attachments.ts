import { useEffect, useRef, useState } from 'react';
import { ApiError } from './api';

// Images attached to a message: picked, pasted or dropped, made small enough for Claude, and
// uploaded straight away so sending doesn't wait. The message carries their upload ids.

const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** Claude reads images up to about this size on the long side; bigger only costs time. */
const MAX_SIDE = 2000;
/** Claude takes images up to 5 MB; stay well under once encoded. */
const MAX_BYTES = 3.5 * 1024 * 1024;

export interface Attachment {
  key: string;
  /** A local preview while it uploads, then the uploaded copy. */
  url: string;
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

async function upload(blob: Blob): Promise<string> {
  const res = await fetch('/api/uploads', { method: 'POST', headers: { 'Content-Type': blob.type }, body: blob, credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Upload failed (${res.status})`);
  return data.id as string;
}

// `?v=2` skips a broken reply a browser may have cached for a year before uploads were served from a dot folder.
export const uploadUrl = (id: string) => `/api/uploads/${encodeURIComponent(id)}?v=2`;

/** The images waiting to go with the next message. */
export function useAttachments(max = 8) {
  const [items, setItems] = useState<Attachment[]>([]);
  const previews = useRef(new Set<string>());

  useEffect(() => () => previews.current.forEach((url) => URL.revokeObjectURL(url)), []);

  const update = (key: string, patch: Partial<Attachment>) => setItems((list) => list.map((a) => (a.key === key ? { ...a, ...patch } : a)));

  function add(files: Iterable<File>) {
    const images = [...files].filter((f) => f.type.startsWith('image/'));
    const room = Math.max(0, max - items.length);
    for (const file of images.slice(0, room)) {
      const key = Math.random().toString(36).slice(2);
      const url = URL.createObjectURL(file);
      previews.current.add(url);
      setItems((list) => [...list, { key, url }]);
      prepare(file)
        .then(upload)
        .then(
          (id) => update(key, { id }),
          (err: Error) => update(key, { error: err.message }),
        );
    }
    return images.length > room ? `At most ${max} images a message` : null;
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
