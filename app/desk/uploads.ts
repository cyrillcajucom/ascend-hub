import { DESK_LIMITS, kindOf, skipped, skippedFolder } from "../../scripts/agent-room/file-kinds.mjs";

// What the owner attaches to a message before it is sent. path: "ssd.png", or "site/src/a.js" for a file from a folder.
export type Upload = { path: string; size: number; kind: "image" | "pdf" | "text"; data: string };
export type Picked = { path: string; file: File };

const MB = 1024 * 1024;
const MOST_SAID = 3;
const MOST_WALKED = 2000; // enough to know that a folder is too large
const READABLE = "the AIs can read pictures (PNG, JPEG, GIF, WebP), PDF and text files. Save another kind as PDF first.";

const sum = (files: { size: number }[]) => files.reduce((total, f) => total + f.size, 0);

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32_768) binary += String.fromCharCode(...bytes.subarray(i, i + 32_768));
  return btoa(binary);
}

// null: a file the AIs cannot read.
async function read({ path, file }: Picked): Promise<Upload | null> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = kindOf(path, bytes) as Upload["kind"] | null;
  return kind && { path, size: file.size, kind, data: base64(bytes) };
}

// Files of one folder together, everything else on its own. n: the file's place in its message.
export function groupFiles<T extends { path: string }>(files: T[]): { name: string; folder: boolean; files: (T & { n: number })[] }[] {
  const groups = new Map<string, { name: string; folder: boolean; files: (T & { n: number })[] }>();
  files.forEach((file, n) => {
    const at = file.path.indexOf("/");
    const key = at < 0 ? `${n}` : file.path.slice(0, at + 1);
    const group = groups.get(key) ?? { name: at < 0 ? file.path : file.path.slice(0, at), folder: at >= 0, files: [] };
    group.files.push({ ...file, n });
    groups.set(key, group);
  });
  return [...groups.values()];
}

// Adds what the owner picked. A single file that does not fit is named and the others still go in; a folder goes in whole, without
// what nobody means to send, or not at all. said: what the owner should know, or null.
export async function addUploads(current: Upload[], picked: Picked[]): Promise<{ next: Upload[]; said: string | null }> {
  let next = [...current];
  const said: string[] = [];
  const fits = (size: number, count: number) => next.length + count <= DESK_LIMITS.files && sum(next) + size <= DESK_LIMITS.total;
  const add = (files: Upload[]) => { next = [...next, ...files.filter(f => !next.some(o => o.path === f.path && o.data === f.data))]; };
  for (const { name, folder, files } of groupFiles(picked)) {
    if (!folder) {
      const [{ file }] = files;
      if (!file.size) said.push(`${name} is empty.`);
      else if (file.size > DESK_LIMITS.file || !fits(file.size, 1)) said.push(next.length >= DESK_LIMITS.files ? `At most ${DESK_LIMITS.files} files in one message.` : `${name}: at most 8 MB a file and 12 MB in one message.`);
      else {
        const upload = await read(files[0]);
        if (upload) add([upload]);
        else said.push(`${name}: ${READABLE}`);
      }
      continue;
    }
    const wanted = files.filter(f => f.file.size && f.file.size <= DESK_LIMITS.file && f.path.length <= DESK_LIMITS.name && !skipped(f.path));
    const size = sum(wanted.map(f => f.file));
    if (!fits(size, wanted.length)) {
      said.push(`${name} is too large: ${wanted.length} files, ${(size / MB).toFixed(1)} MB. One message holds ${DESK_LIMITS.files} files and 12 MB. For a whole project, choose it as the path's Project folder instead.`);
      continue;
    }
    const uploads = (await Promise.all(wanted.map(read))).filter(f => f !== null);
    const left = files.length - uploads.length;
    if (!uploads.length) said.push(`${name}: nothing in it can be attached.`);
    else if (left) said.push(`${name}: ${left} ${left === 1 ? "file was" : "files were"} left out: empty, too large, not readable for an AI, passwords and keys, or a tool's own files.`);
    add(uploads);
  }
  const reasons = [...new Set(said)];
  if (reasons.length > MOST_SAID) reasons.splice(MOST_SAID, reasons.length, `And ${reasons.length - MOST_SAID} more could not go in.`);
  return { next, said: reasons.join(" ") || null };
}

async function walk(entry: FileSystemEntry, base: string, found: Picked[]): Promise<void> {
  if (found.length >= MOST_WALKED) return;
  const path = `${base}${entry.name}`;
  if (entry.isFile) {
    found.push({ path, file: await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail)) });
    return;
  }
  if (skippedFolder(entry.name)) return;
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  // A browser gives a large folder in parts, and an empty part at the end.
  for (;;) {
    const part = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
    if (!part.length) return;
    for (const child of part) await walk(child, `${path}/`, found);
  }
}

// Files and folders dropped on the page. The browser only gives them out during the drop itself, so they are taken before any wait.
export async function dropped(data: DataTransfer): Promise<Picked[]> {
  const entries = [...data.items].flatMap(item => item.webkitGetAsEntry() ?? []);
  if (!entries.length) return [...data.files].map(file => ({ path: file.name, file }));
  const found: Picked[] = [];
  for (const entry of entries) await walk(entry, "", found);
  return found;
}

export const fileUrl = (path: string, message: string, n: number) => `/api/room/desk/paths/${path}/files/${message}/${n}`;
