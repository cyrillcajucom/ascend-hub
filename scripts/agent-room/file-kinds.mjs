// What the owner may attach. Only plain JavaScript, so the page and the room follow the same rules.

const MB = 1024 * 1024;
export const DESK_LIMITS = { files: 200, file: 8 * MB, total: 12 * MB, name: 160 };

const starts = (bytes, text, at = 0) => [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0));
const jpeg = { kind: 'image', mime: 'image/jpeg', ok: b => starts(b, '\xff\xd8\xff') };
const text = { kind: 'text', ok: b => !b.includes(0) };

// What each of these extensions must start with; a text file must simply hold no NUL byte.
export const TYPES = {
  png: { kind: 'image', mime: 'image/png', ok: b => starts(b, '\x89PNG\r\n\x1a\n') },
  jpg: jpeg,
  jpeg,
  gif: { kind: 'image', mime: 'image/gif', ok: b => starts(b, 'GIF8') },
  webp: { kind: 'image', mime: 'image/webp', ok: b => starts(b, 'RIFF') && starts(b, 'WEBP', 8) },
  pdf: { kind: 'pdf', mime: 'application/pdf', ok: b => starts(b, '%PDF-') },
  md: text,
  txt: text,
};

const extOf = name => /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
export const mimeOf = name => TYPES[extOf(name)]?.mime ?? 'text/plain; charset=utf-8';

// "image", "pdf" or "text", or null for a file the AIs cannot read. In the Desk every other extension counts as text.
export function kindOf(name, bytes) {
  const type = Object.hasOwn(TYPES, extOf(name) ?? '') ? TYPES[extOf(name)] : text;
  return type.ok(bytes) ? type.kind : null;
}

const SKIP_FOLDERS = new Set(['node_modules', '.git', '.svn', '.venv', 'venv', '__pycache__', '.next', '.cache', '.idea', '.vs', 'dist', 'build', 'coverage']);
const SECRET = /^\.env(?!\.(?:example|sample|template)$)(?:\..*)?$|^id_(?:rsa|dsa|ecdsa|ed25519)$|\.(?:pem|key|pfx|p12|kdbx)$/i;
const JUNK = /^(?:thumbs\.db|desktop\.ini|\.ds_store)$|\.pyc$/i;
export const skippedFolder = name => SKIP_FOLDERS.has(name.toLowerCase());

// What a folder leaves out: tools' own files, and files that usually hold passwords or keys. "site/src/a.js" is how a path looks.
export function skipped(path) {
  const parts = path.split('/');
  const name = parts.pop();
  return parts.some(skippedFolder) || SECRET.test(name) || JUNK.test(name);
}
