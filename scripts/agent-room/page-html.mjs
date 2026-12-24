// A project's page as one HTML file, to look at, print or send to somebody. It has no scripts and loads nothing.

import { homedir } from 'node:os';

export const PAGE_POLICY = "default-src 'none'; style-src 'unsafe-inline'";
const DECISIONS = { merge: 'merged', accept: 'accepted', pr: 'pull request opened', reject: 'rejected', stop: 'stopped' };

const STYLE = `:root { color-scheme: light dark; --ink: #1d1b16; --soft: #67604f; --line: #d9d2c0; --paper: #fffdf6; }
@media (prefers-color-scheme: dark) { :root { --ink: #f1ebdc; --soft: #b3aa95; --line: #48422f; --paper: #191712; } }
body { margin: 0 auto; max-width: 44rem; padding: 2rem 1.25rem 3rem; font: 1rem/1.55 system-ui, sans-serif; color: var(--ink); background: var(--paper); overflow-wrap: anywhere; }
h1 { margin: 0; font-size: 1.9rem; line-height: 1.2; }
h2 { margin: 2rem 0 .5rem; padding-top: .9rem; border-top: 1px solid var(--line); font-size: 1.15rem; }
p { margin: .4rem 0; } .soft, small { color: var(--soft); } small { display: block; font-size: .85rem; }
ul { margin: 0; padding-left: 1.2rem; } li { margin: .45rem 0; }
@media print { :root { --ink: #000; --soft: #444; --line: #bbb; --paper: #fff; } body { max-width: none; padding: 0; } li { break-inside: avoid; } }`;

// Full paths of this PC become the file's name: the page may be sent to others. A folder's name can hold spaces, so a path runs up to its last slash;
// rather a word too many goes than a folder stays. The home folder goes first, because it ends in the owner's name.
const literal = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const [first, ...rest] = homedir().split(/[\\/]+/).filter(Boolean).map(literal);
const HOME = new RegExp([first.endsWith(':') ? `(?:${first}|/${first[0]})` : `[\\\\/]+${first}`, ...rest].join('[\\\\/]+') + '(?![\\w-])', 'gi');
const LOCAL = /(?:\b[A-Za-z]:[\\/]+|\\\\+|(?<![\w./])\/(?:home|Users|mnt|tmp|var|opt|[a-z])\/)(?:[^\\/:*?"<>|\r\n]*[^\\/:*?"<>|\s][\\/]+)*[^\\/\s:*?"'<>|,;]*/g;
const withoutFolders = text => String(text ?? '').replace(HOME, 'C:/the home folder').replace(LOCAL, path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? '');
const html = text => withoutFolders(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const day = when => new Date(when).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

const line = (text, notes = []) => `<li>${html(text)}${notes.filter(Boolean).length ? `<small>${html(notes.filter(Boolean).join('; '))}</small>` : ''}</li>`;
const section = (title, lines, none) => `<section>\n<h2>${title}</h2>\n${lines.length ? `<ul>\n${lines.join('\n')}\n</ul>` : `<p class="soft">${none}</p>`}\n</section>`;
const files = item => (item.files ?? []).join(', ');

function waiting(item) {
  const where = item.lost ? (item.branch ? `its branch ${item.branch} is gone, so it may be merged already` : 'not found in the code') : `on the branch ${item.branch}`;
  return line(`${item.kind === 'removed' ? 'Goes away: ' : ''}${item.text}`, [where, files(item)]);
}

// view: what pageView gives. now: the day it was worked out.
export function projectHtml(view, { now = Date.now() } = {}) {
  const lost = view.unchecked.length > 0;
  const behind = view.behind === 1 ? '1 commit since then is not described here.' : `${view.behind} commits since then are not described here.`;
  const facts = [lost ? "The project's folder could not be read, so nothing below was checked." : `What it can do, checked against its code on ${day(now)}.`,
    view.at && `Last session: ${day(view.at)}.${view.behind ? ` ${behind}` : ''}`];
  const working = view.working.map(i => line(i.text, [files(i), i.missing && `gone since: ${i.missing.join(', ')}`, i.from === 'plan' && 'from the plan']));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${html(view.name)}</title>
<style>
${STYLE}
</style>
</head>
<body>
<header>
<h1>${html(view.name)}</h1>
${facts.filter(Boolean).map(f => `<p class="soft">${html(f)}</p>`).join('\n')}
</header>
<main>
${[
    ...(lost ? [section('Not checked', view.unchecked.map(i => line(i.text, [files(i)])), '')] : []),
    section('Working now', working, 'Nothing is described yet.'),
    section('Added', view.added.map(i => line(i.text, [day(i.at)])), 'Nothing was added lately.'),
    section('Removed', [...view.removed.map(i => line(i.text, [day(i.at)])), ...view.gone.map(i => line(i.text, [`its files are gone from the code: ${files(i)}`]))], 'Nothing was removed.'),
    section('In progress', view.progress.map(waiting), 'Nothing is waiting.'),
    section('Known problems', view.problems.map(i => line(i.text, [files(i)])), 'No problems are known.'),
    section('Recent sessions', view.recent.map(s => line(s.title || 'A session', [`${day(s.at)}, ${s.decision === 'accept' && s.branch ? 'kept on its branch' : DECISIONS[s.decision] ?? s.decision}`])), 'No sessions yet.'),
  ].join('\n')}
</main>
</body>
</html>
`;
}
