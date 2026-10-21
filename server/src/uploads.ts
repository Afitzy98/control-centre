import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { listProjects, ValidationError } from './projects.js';

// Images you attach to a message (a screenshot, a photo), kept in DATA_DIR/uploads and named by
// a random id. The agent gets them inline with the message; the chat shows them from here.

/** The image types Claude reads, and the extension each is saved with. */
export const IMAGE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
const TYPE_OF: Record<string, string> = Object.fromEntries(Object.entries(IMAGE_TYPES).map(([t, e]) => [e, t]));
const ID = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;
/** The most images one message can carry. */
export const MAX_IMAGES = 8;

const dir = () => path.join(config.dataDir, 'uploads');

export function saveUpload(data: Buffer, type: string): string {
  const ext = IMAGE_TYPES[type];
  if (!ext) throw new ValidationError('Only PNG, JPEG, GIF and WebP images can be attached');
  if (!data.length) throw new ValidationError('The image is empty');
  mkdirSync(dir(), { recursive: true });
  const id = `${randomUUID()}.${ext}`;
  writeFileSync(path.join(dir(), id), data);
  return id;
}

/** An upload's file and type, or undefined if there's no such upload. */
export function uploadFile(id: string): { file: string; type: string } | undefined {
  if (!ID.test(id)) return undefined;
  const file = path.join(dir(), id);
  return existsSync(file) ? { file, type: TYPE_OF[id.split('.').pop()!] } : undefined;
}

/** Checks a request's list of upload ids: all must exist. */
export function checkImages(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new ValidationError('images must be a list of upload ids');
  if (value.length > MAX_IMAGES) throw new ValidationError(`At most ${MAX_IMAGES} images a message`);
  for (const id of value) if (!uploadFile(id)) throw new ValidationError('An attached image is missing; attach it again');
  return value.length ? value : undefined;
}

/** An upload as a Claude image block. */
export function imageBlock(id: string) {
  const upload = uploadFile(id);
  if (!upload) return null;
  return {
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: upload.type as 'image/png', data: readFileSync(upload.file).toString('base64') },
  };
}

// Images an agent shows in its reply (a plot it rendered), by absolute path: only image files,
// and only inside a project's folder, the plots folder agents are given, or the temp folders.

const LOCAL_TYPES: Record<string, string> = { ...TYPE_OF, jpeg: 'image/jpeg', svg: 'image/svg+xml' };

/** Where agents save the plots they render, passed to them as CONTROL_CENTRE_PLOTS. */
export const plotsDir = () => path.join(config.dataDir, 'plots');

/** A local image's file and type, or undefined if it isn't one the chat may show. */
export function localImage(requested: string): { file: string; type: string } | undefined {
  if (!path.isAbsolute(requested)) return undefined;
  let file: string;
  try {
    file = realpathSync(requested);
  } catch {
    return undefined;
  }
  // The file itself, not just the name asked for: a link called plot.png could lead anywhere.
  const type = LOCAL_TYPES[path.extname(file).slice(1).toLowerCase()];
  if (!type) return undefined;
  const roots = [plotsDir(), tmpdir(), '/tmp', ...listProjects().map((p) => p.path)].flatMap((root) => {
    try {
      return [realpathSync(root)];
    } catch {
      return [];
    }
  });
  const inside = roots.some((root) => file.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  return inside && statSync(file).isFile() ? { file, type } : undefined;
}
