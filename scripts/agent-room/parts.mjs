// The files each part of a team plan owns: folders and files, no patterns, so an overlap is always plain to see.
import { posix } from 'node:path';

const MAX_OWNS = 12;
const MAX_PATH = 200;
export const DEFAULT_TEAM = 3;
export const MAX_TEAM = 6;

// Every part may need these, so only a part that runs alone may change them.
export const SHARED_FILES = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'tsconfig.json', 'pyproject.toml', 'requirements.txt'];

const fail = error => ({ ok: false, error });

function cleanPath(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_PATH) return null;
  const path = raw.trim().replaceAll('\\', '/');
  if (path.startsWith('/') || /[*?<>|":\x00-\x1f]/.test(path) || path.split('/').includes('..')) return null;
  const clean = posix.normalize(path).replace(/\/$/, '');
  return ['.git', '.ascend'].includes(clean.split('/')[0].toLowerCase()) ? null : clean;
}

export function cleanOwns(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_OWNS) return fail(`owns must list 1 to ${MAX_OWNS} files or folders.`);
  const paths = value.map(cleanPath);
  const bad = paths.indexOf(null);
  if (bad >= 0) return fail(`owns: "${String(value[bad]).slice(0, 80)}" is not a file or folder inside the project. Use paths such as src/ui/, without patterns.`);
  return { ok: true, value: [...new Set(paths)] };
}

// Windows does not tell upper and lower case apart in file names, so neither does this.
export function covers(owner, path) {
  const [o, p] = [owner.toLowerCase(), path.toLowerCase()];
  return o === '.' || p === o || p.startsWith(`${o}/`);
}

export const outside = (files, owns) => files.filter(file => !owns.some(o => covers(o, file)));

// The pairs of parts that can run at the same time: neither waits for the other, directly or through others.
function together(tasks) {
  const waits = new Map();
  for (const t of tasks) waits.set(t.id, new Set((t.after ?? []).flatMap(id => [id, ...waits.get(id)])));
  return tasks.flatMap((a, i) => tasks.slice(i + 1).filter(b => !waits.get(b.id).has(a.id)).map(b => [a, b]));
}

// Why these parts cannot run as planned, naming both and the path, or null.
export function clash(tasks) {
  for (const [a, b] of together(tasks)) {
    const pair = `Tasks ${a.id} and ${b.id} can run at the same time`;
    const order = 'or let one wait for the other with "after"';
    for (const x of a.owns) for (const y of b.owns) {
      if (covers(x, y) || covers(y, x)) return `${pair} and both own ${covers(x, y) ? y : x}. Give it to one of them, ${order}.`;
    }
    const shared = [...a.owns, ...b.owns].find(o => SHARED_FILES.includes(o.toLowerCase()));
    if (shared) return `${pair}, but ${shared} belongs to everyone. Only a part that runs alone may own it (the first or the last one), ${order}.`;
  }
  return null;
}
