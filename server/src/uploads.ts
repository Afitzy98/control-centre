import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { listProjects, ValidationError } from './projects.js';

// What you attach to a message, kept in DATA_DIR/uploads. Images (a screenshot, a photo) are
// named by a random id and go to the agent inline with the message. Any other file (a PDF, a
// spreadsheet, a zip) keeps its own name in a folder of its own, files/<uuid>/<name>, and the agent
// is told where it is, to open with its tools. Both kinds of id travel in a message's `images`.

/** The image types Claude reads, and the extension each is saved with. */
export const IMAGE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
const TYPE_OF: Record<string, string> = Object.fromEntries(Object.entries(IMAGE_TYPES).map(([t, e]) => [e, t]));
const ID = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;
/** The most attachments one message can carry. */
export const MAX_IMAGES = 10;
/** The largest file that can be attached (images are shrunk well below this before upload). */
export const MAX_FILE_MB = 50;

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

/** An image upload's file and type, or undefined if there's no such upload. */
export function uploadFile(id: string): { file: string; type: string } | undefined {
  if (!ID.test(id)) return undefined;
  const file = path.join(dir(), id);
  return existsSync(file) ? { file, type: TYPE_OF[id.split('.').pop()!] } : undefined;
}

// --- Other files ---------------------------------------------------------------------

const FILE_ID = /^[0-9a-f-]{36}\/[^/\\\x00-\x1f\x7f]{1,120}$/;

/** Where attached files are kept: agents may read anything in it. */
export const filesDir = () => path.join(dir(), 'files');

/** A name that's safe as one path segment: no folders, control characters or leading dots, at most 120 characters with its extension kept. */
function safeName(name: string): string {
  const base = (name.split(/[/\\]/).pop() ?? '').replace(/[\x00-\x1f\x7f]/g, '').replace(/^[.\s]+/, '').trim();
  if (base.length <= 120) return base || 'file';
  const ext = path.extname(base).slice(0, 20);
  return base.slice(0, 120 - ext.length) + ext;
}

export function saveFile(data: Buffer, name: string): string {
  if (!data.length) throw new ValidationError('The file is empty');
  const id = `${randomUUID()}/${safeName(name)}`;
  const file = path.join(filesDir(), id);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
  return id;
}

/** An attached file's path, name and size, or undefined if there's no such file. */
export function attachedFile(id: string): { file: string; name: string; size: number } | undefined {
  if (!FILE_ID.test(id)) return undefined;
  const file = path.join(filesDir(), id);
  try {
    return { file, name: id.slice(37), size: statSync(file).size };
  } catch {
    return undefined;
  }
}

const sizeText = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** Told to the agent ahead of a message with files: where they are. Null when there are none. */
export function filesNote(ids: string[] | undefined): string | null {
  const files = (ids ?? []).flatMap((id) => attachedFile(id) ?? []);
  if (!files.length) return null;
  return [
    'Files attached to this message, saved on this computer. Open them with your tools (Read handles PDFs, text and notebooks):',
    ...files.map((f) => `- ${f.file} (${sizeText(f.size)})`),
  ].join('\n');
}

/** Words for a message that has only attachments: the chat needs some, for its title and for the agent. */
export function attachmentsOnly(ids: string[]): string {
  const names = ids.flatMap((id) => attachedFile(id)?.name ?? []);
  return names.length ? names.join(', ') : 'Image';
}

/** Checks a request's list of upload ids (images and files): all must exist. */
export function checkImages(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw new ValidationError('images must be a list of upload ids');
  if (value.length > MAX_IMAGES) throw new ValidationError(`At most ${MAX_IMAGES} attachments a message`);
  for (const id of value) if (!uploadFile(id) && !attachedFile(id)) throw new ValidationError('An attachment is missing; attach it again');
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
