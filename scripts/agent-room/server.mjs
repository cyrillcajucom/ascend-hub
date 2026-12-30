import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildInvocation, defaultSettings, mergeSettings, runTurn as realRunTurn } from './agents.mjs';
import { DeskActions } from './brain-actions.mjs';
import { DeskChat } from './brain-chat.mjs';
import { deskRoute } from './brain-routes.mjs';
import { Brain, EXECUTIVE } from './brain.mjs';
import { Briefs } from './briefs.mjs';
import { cleanWhy, keepCase, shown } from './cases.mjs';
import { connectorList } from './connectors.mjs';
import { AGENT_IDS } from './parse.mjs';
import { listDebateFolders, listRepos, resolveRepo, roomDataDir, roomError } from './paths.mjs';
import { changedFiles, commitAll, commitsSince, finishWorktree, producedBlob, producedFiles, producedZip, projectFile, projectFiles, rootCommit, suggestCheck } from './project.mjs';
import { PAGE_POLICY, projectHtml } from './page-html.mjs';
import { describeProject, editItem, listProjects, pageView, projectKey } from './project-page.mjs';
import { AGENT_NAMES } from './prompts.mjs';
import { claudeQuota, fullness, latestCodexQuota, quotaWarning, readAgyQuota } from './quota.mjs';
import { freeCheck, needsRealQuestion } from './ready.mjs';
import { memoryPullRequest, readMemory, writeMemory } from './memory.mjs';
import { attentionNotifier, phonePush } from './notify.mjs';
import { replyWatcher } from './phone.mjs';
import { RoomQueue } from './queue.mjs';
import { Reminders } from './reminders.mjs';
import { readSessions, scorecard, sendWeekly } from './scorecard.mjs';
import { sessionDigest, sessionMarkdown } from './export.mjs';
import { LIVE_SCREEN, RoomSession, TERMINAL } from './session.mjs';
import { ghToken, stageSkill } from './github.mjs';
import { discardStaged, installStaged, listSkills, readRoleSets, removeSkill, saveProposedSkill, viewSkill, writeRoleSets } from './skills.mjs';
import { readJson, readJsonLines, writeJsonAtomic } from './store.mjs';
import { Tasks } from './tasks.mjs';
import { agentOrder } from './models.mjs';
import { ensureRoomToken } from './token.mjs';
import { Trackers } from './trackers.mjs';
import { canStart, decideWay } from './way.mjs';
import { PROBE_TTL_MS, defaultTask, needsOwner, sessionsEnded, sessionsToday, trayView } from './tray.mjs';

const MAX_BODY = 64 * 1024;
// Starting a session or writing in a Desk chat may carry attachments: 12 MB of files, base64-encoded.
const MAX_START_BODY = 17 * 1024 * 1024;
const TAKES_FILES = /^POST \/(?:sessions|desk\/paths\/[a-z0-9-]+\/chat)$/;

export async function probeAgent(agentId, settings, runTurn = realRunTurn, onEvent) {
  // From the builds folder, like every session turn, so a per-folder trust prompt or setting shows up here first.
  let cwd = tmpdir();
  try { mkdirSync(settings.buildsRoot, { recursive: true }); cwd = settings.buildsRoot; } catch { /* the temp folder will do */ }
  const outFile = join(tmpdir(), `ascend-room-probe-${agentId}.txt`);
  const result = await runTurn(buildInvocation(agentId, 'read', 'Reply with exactly: READY', { cwd, settings, outFile }), { cwd, timeoutMs: 120_000, onEvent });
  if (result.ok && result.text.includes('READY')) return { state: 'ready' };
  return { state: 'offline', detail: result.timedOut ? 'timed out' : (result.error ?? (result.stderr || result.text || 'no reply')).slice(-200) };
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    // Drain an oversized body instead of destroying the socket, so the 413 reply still arrives.
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= limit) chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > limit) return reject(roomError('BODY_TOO_LARGE'));
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolveBody({});
      try {
        const body = JSON.parse(text);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
        resolveBody(body);
      } catch {
        reject(roomError('BODY_INVALID'));
      }
    });
    req.on('error', reject);
  });
}

function restoreSession(dataDir, settings, runTurn) {
  const sessions = join(dataDir, 'sessions');
  if (!existsSync(sessions)) return null;
  for (const name of readdirSync(sessions).sort().reverse()) {
    const state = readJson(join(sessions, name, 'state.json'));
    if (state && !TERMINAL.has(state.stage)) return RoomSession.load({ settings, runTurn }, join(sessions, name));
  }
  return null;
}

// A stopped repo session keeps its worktree for inspection until the owner clears it from Hub; its branch always stays.
function leftoverWorktrees(dataDir) {
  const sessions = join(dataDir, 'sessions');
  if (!existsSync(sessions)) return [];
  return readdirSync(sessions).map(id => readJson(join(sessions, id, 'state.json')))
    .filter(s => s?.stage === 'stopped' && s.repo && existsSync(s.projectDir))
    .map(s => ({ id: s.id, project: s.project, dir: s.projectDir, branch: s.repo.branch, repo: s.repo.dir, title: summaryOf(s).title, createdAt: s.createdAt, ...inside(s) }));
}
// Every folder a session of several repos has. The main one has no name.
const foldersOf = s => [{ name: '', repo: s.repo.dir, dir: s.projectDir, branch: s.repo.branch, base: s.repo.base }, ...(s.extraRepos ?? []).map(e => ({ name: `${e.id}/`, repo: e.dir, dir: e.worktree, branch: e.branch, base: e.base }))].filter(f => existsSync(f.dir));
// commits: what the session committed; unsaved: files that no commit has. Both are null when Git cannot read a folder.
function inside(s) {
  try {
    const folders = foldersOf(s);
    return { commits: folders.reduce((n, f) => n + commitsSince(f.dir, 'HEAD', [f.base]), 0), unsaved: folders.flatMap(f => changedFiles(f.dir, 'HEAD').map(path => f.name + path)) };
  } catch { return { commits: null, unsaved: null }; }
}
// One of them, as the owner says: save commits what no commit has and keeps the branch, drop deletes the branch too.
function cleanOne(dataDir, { id, how }) {
  const found = leftoverWorktrees(dataDir).filter(w => w.id === id);
  if (!found.length || !['save', 'drop'].includes(how)) throw roomError('WORKTREE_UNKNOWN', 'This folder is not there any more.');
  for (const f of foldersOf(readJson(join(dataDir, 'sessions', id, 'state.json')))) {
    // A folder that a program held the last time is no checkout any more: its work was saved then.
    if (how === 'save' && existsSync(join(f.dir, '.git'))) commitAll(f.dir, `Kept from a stopped session: ${found[0].title}`);
    finishWorktree(f.repo, f.dir, f.branch, null, how === 'save' ? 'keep' : 'reject');
  }
  return found;
}

// Folders of finished sessions that a program still held then (see gate in session.mjs).
function clearHeld(dataDir) {
  for (const id of sessionIds(join(dataDir, 'sessions'))) {
    const file = join(dataDir, 'sessions', id, 'state.json');
    const state = readJson(file);
    if (!state?.held?.length) continue;
    state.held = state.held.filter(h => { try { finishWorktree(h.repo, h.dir, null, null, 'keep'); return false; } catch { return true; } });
    writeJsonAtomic(file, state);
  }
}

const SESSION_ID = /^\d+-[0-9a-f]{6}$/;
const SCORE_DAYS = new Set(['7', '30', 'all']);

const summaryOf = s => ({ id: s.id, mode: s.mode ?? 'build', project: s.project, folder: s.repo?.dir ?? s.projectDir, stage: s.stage, title: String(s.task ?? '').split('\n')[0].slice(0, 80), createdAt: s.createdAt });
const sessionIds = root => (existsSync(root) ? readdirSync(root).filter(id => SESSION_ID.test(id)).sort().reverse() : []);

// The history list: newest first, a one-line summary each.
function listSessions(dataDir) {
  const root = join(dataDir, 'sessions');
  return sessionIds(root).slice(0, 100).map(id => readJson(join(root, id, 'state.json'))).filter(Boolean).map(summaryOf);
}

// About 140 characters of text around the first place it contains term, on one line.
function snippetAround(text, term) {
  const flat = text.replace(/\s+/g, ' ').trim();
  const at = Math.max(0, flat.toLowerCase().indexOf(term));
  const start = Math.max(0, at - 60);
  return `${start > 0 ? '…' : ''}${flat.slice(start, at + term.length + 80)}${at + term.length + 80 < flat.length ? '…' : ''}`;
}

// Past sessions whose task, transcript or verdict hold every word of q (any case), newest first, at most 50, each with where it matched.
// shortcut: reads every session's files on each search; fine for hundreds of sessions, add an index (SQLite FTS5) if it gets slow.
export function searchSessions(dataDir, q) {
  const query = String(q).trim().toLowerCase();
  if (query.length < 2 || query.length > 200) throw roomError('QUERY_INVALID', 'Search for 2 to 200 characters.');
  const terms = query.split(/\s+/);
  const root = join(dataDir, 'sessions');
  const found = [];
  for (const id of sessionIds(root)) {
    const state = readJson(join(root, id, 'state.json'));
    if (!state) continue;
    const parts = [
      { from: 'task', text: String(state.task ?? '') },
      ...readJsonLines(join(root, id, 'transcript.jsonl')).map(m => ({ from: m.from, text: String(m.text ?? '') })),
      ...(state.answer ? [{ from: 'verdict', text: String(state.answer) }] : []),
      { from: 'project', text: String(state.project ?? '') },
    ];
    const all = parts.map(p => p.text.toLowerCase()).join('\n');
    if (!terms.every(t => all.includes(t))) continue;
    const hit = parts.find(p => p.text.toLowerCase().includes(terms[0]));
    found.push({ ...summaryOf(state), match: { from: hit.from, snippet: snippetAround(hit.text, terms[0]) } });
    if (found.length === 50) break;
  }
  return found;
}

// A build session's folder (its project or worktree), while it still exists. A debate's folder is the owner's own checkout,
// so the file viewer never opens it.
function buildState(dataDir, id) {
  if (!SESSION_ID.test(id)) throw roomError('SESSION_ID_INVALID');
  const state = readJson(join(dataDir, 'sessions', id, 'state.json'));
  return state && state.mode !== 'debate' && existsSync(state.projectDir) ? state : null;
}
const buildFolder = (dataDir, id) => buildState(dataDir, id)?.projectDir ?? null;

// Where a session's own work starts: the commit a repo session branched from, or a new project's first commit.
const workBase = state => state.repo?.base ?? rootCommit(state.projectDir);

// One check run's facts and full output, as runChecks saved them.
function readCheckRun(dataDir, id, n) {
  if (!SESSION_ID.test(id)) throw roomError('SESSION_ID_INVALID');
  const dir = join(dataDir, 'sessions', id);
  const run = readJson(join(dir, 'state.json'))?.checkRuns?.find(r => r.n === n);
  const file = join(dir, 'checks', `${n}.log`);
  return run && existsSync(file) ? { run, output: readFileSync(file, 'utf8') } : null;
}

// A whole session as Markdown, from disk with its full transcript (the page only holds the last 200 messages).
function exportSession(dataDir, id, as = sessionMarkdown) {
  if (!SESSION_ID.test(id)) throw roomError('SESSION_ID_INVALID');
  const dir = join(dataDir, 'sessions', id);
  const state = readJson(join(dir, 'state.json'));
  return state ? as(state, readJsonLines(join(dir, 'transcript.jsonl'))) : null;
}

// One past session as the room page shows it, read from disk without changing it.
function readSession(dataDir, id) {
  if (!SESSION_ID.test(id)) throw roomError('SESSION_ID_INVALID');
  const dir = join(dataDir, 'sessions', id);
  const state = readJson(join(dir, 'state.json'));
  if (!state) return null;
  // Sessions stopped before stop() reset its task still say "running" on disk; a finished session runs nothing.
  const plan = state.plan && TERMINAL.has(state.stage)
    ? { ...state.plan, tasks: state.plan.tasks.map(t => (['running', 'review', 'built', 'waiting'].includes(t.status) ? { ...t, status: 'pending' } : t)) } : state.plan;
  return { ...shown({ ...state, plan }, dataDir), active: null, attention: null, transcript: readJsonLines(join(dir, 'transcript.jsonl')).slice(-200) };
}

const STATUS_FOR = { SKILL_SCAN: 409, FOLDER_HELD: 409, SKILL_EXISTS: 409, BODY_TOO_LARGE: 413, PROJECT_EXISTS: 409, SKILL_PICK: 409, SKILL_FETCH_FAILED: 502, GITHUB_FAILED: 502, REVIEW_POSTED: 409, WHY_NOT_NOW: 409, NOTHING_WENT_WRONG: 409, CASE_GONE: 409,
  PATH_UNKNOWN: 404, FILE_UNKNOWN: 404, ACTION_UNKNOWN: 404, PATH_ARCHIVED: 409, PATH_BUSY: 409, NOTES_CHANGED: 409, PATH_NOT_ARCHIVED: 409, PATH_HAS_CHILDREN: 409, NOTE_GONE: 409, NOTHING_TO_RETRY: 409, QUESTION_CLOSED: 409, ACTION_CLOSED: 409,
  PROJECT_UNKNOWN: 404, ITEM_UNKNOWN: 404, PAGE_NOT_EMPTY: 409, DESCRIBE_BUSY: 409,
  TASK_UNKNOWN: 404, REMINDER_UNKNOWN: 404, ENTRY_UNKNOWN: 404, PATH_FIXED: 409, VAULT_GONE: 409, TRACKER_UNAVAILABLE: 409, TASKS_UNREADABLE: 409, REMINDERS_UNREADABLE: 409 };

// ASCEND_ROOM_IDLE_MS: how long the room waits without requests before it exits; 0 never exits.
export function idleFromEnv(env) {
  const value = Number(env.ASCEND_ROOM_IDLE_MS);
  return env.ASCEND_ROOM_IDLE_MS !== undefined && Number.isFinite(value) && value >= 0 ? value : 30 * 60_000;
}

export async function startRoomServer({ dataDir, settings, runTurn: runCli = realRunTurn, probe, check = freeCheck, fetchImpl = globalThis.fetch, port = 5181, idleMs = 30 * 60_000, probeTtlMs = PROBE_TTL_MS, queueMs = 15_000, wayMs = 60_000, tickMs = 15_000, replyMs = 10_000, now = Date.now, onDue = () => {}, token = randomBytes(32).toString('hex') }) {
  // When each AI last answered anything. A failed turn ends the proof, so the next check asks for real.
  const provedFile = join(dataDir, 'ready.json');
  let proved = {};
  try { proved = readJson(provedFile) ?? {}; } catch { /* no proof yet */ }
  const prove = (agent, ok) => {
    proved[agent] = ok ? new Date().toISOString() : null;
    try { writeJsonAtomic(provedFile, proved); } catch { /* the next check asks for real */ }
  };
  const runTurn = async (invocation, options) => {
    const agent = invocation.stream;
    try {
      const result = await runCli(invocation, options);
      if (!result.aborted) prove(agent, result.ok);
      return result;
    } finally {
      // Gemini's stream does not name its limits, so they are asked for after its turns.
      if (agent === 'agy') void refreshAgyQuota();
    }
  };
  // A real turn, so it also refreshes Claude's quota before any session runs.
  const askOne = probe ?? (id => probeAgent(id, settings, runTurn, event => {
    const value = id === 'claude' ? claudeQuota(event) : null;
    if (value) recordQuota('claude', value);
  }));
  // An open page checks every few minutes; a tool that says it is signed in, and answered lately, is not asked for real.
  const probeOne = probe ?? (async id => {
    const free = needsRealQuestion(proved[id]) ? null : await check(id, settings);
    if (!free) return askOne(id);
    if (free.quota) {
      agyQuotaAt = Date.now();
      recordQuota(id, free.quota);
    }
    return { state: free.state };
  });
  const expected = Buffer.from(`Bearer ${token}`);
  const agents = Object.fromEntries(AGENT_IDS.map(id => [id, { state: 'checking' }]));
  let probedAt = 0;
  // Resolves once every probe has answered, for callers that must act on fresh readiness (the tray's task box).
  const refreshProbes = () => {
    probedAt = Date.now();
    // What was known stays until the check has answered, so an AI is not away for the length of every check.
    return Promise.all(AGENT_IDS.map(id => probeOne(id).then(result => { agents[id] = result; }, error => { agents[id] = { state: 'offline', detail: error.message }; })));
  };
  let session = null;
  const busy = () => Boolean(session && !TERMINAL.has(session.state.stage));
  // Last known subscription windows per agent; kept across restarts so the meter is not blank until the next turn.
  const quotaFile = join(dataDir, 'quota.json');
  const quota = { claude: null, codex: null, agy: null, ...(existsSync(quotaFile) ? readJson(quotaFile) : {}) };
  const recordQuota = (agent, value) => {
    quota[agent] = { ...value, seenAt: new Date().toISOString() };
    try { writeJsonAtomic(quotaFile, quota); } catch { /* the meter is a convenience */ }
  };
  let codexQuotaAt = 0;
  const refreshCodexQuota = () => {
    if (Date.now() - codexQuotaAt < 30_000 || !settings.codexHome) return;
    codexQuotaAt = Date.now();
    const value = latestCodexQuota(settings.codexHome);
    if (value) recordQuota('codex', value);
  };
  let agyQuotaAt = 0;
  const refreshAgyQuota = async () => {
    if (Date.now() - agyQuotaAt < 5 * 60_000) return;
    agyQuotaAt = Date.now();
    const value = await readAgyQuota(settings);
    if (value) recordQuota('agy', value);
  };
  // Claude names its limits only in a real (tiny) turn, so a manual refresh asks at most once a minute.
  let claudeProbedAt = 0;
  const notify = attentionNotifier(settings.notify, fetchImpl);
  const watch = s => {
    if (s) {
      s.onQuota = recordQuota;
      s.onAttention = notify;
      s.quotaOf = agent => quota[agent];
      s.askExecutive = question => desk.answerForTeam(question);
    }
    return s;
  };
  let lastRequest = Date.now();
  // When a Hub page last reached the room (Hub's proxy marks its requests); the launcher stops Hub after a quiet spell.
  let lastViewerAt = null;
  const queue = new RoomQueue(dataDir);
  // The Desk's chats run beside sessions: they never take the session slot and never wait for one.
  const brain = new Brain(settings);
  const tasks = new Tasks(brain);
  const reminders = new Reminders(brain);
  const trackers = new Trackers(brain, settings);
  const room = {
    start: body => { queue.add(body, 'desk'); runQueue(); },
    folders: () => listDebateFolders(settings),
    now: () => ({ session: busy() ? { title: String(session.state.task).split('\n')[0].slice(0, 80), stage: session.state.stage, needs: needsOwner(session.view()) } : null, queued: queue.items.length }),
    status: () => {
      const { session: running, queued } = room.now();
      return `${running ? `It is working on "${running.title}"${running.needs ? ` and waits for the owner: ${running.needs}` : ''}.` : 'It is idle.'}${queued ? ` ${queued} waiting in its queue.` : ''}`;
    },
  };
  const briefs = new Briefs({ brain, tasks, reminders, trackers, sessions: since => sessionsEnded(dataDir, since) });
  const desk = new DeskChat({ brain, settings, now, actions: new DeskActions({ brain, tasks, reminders, trackers, room }), runTurn, onQuota: recordQuota, stateOf: agent => agents[agent].state, quotaOf: agent => {
    if (agent === 'codex') refreshCodexQuota();
    return quota[agent];
  } });
  // The AIs that can work now, the one with the most room left first.
  const readyAgents = () => AGENT_IDS.filter(id => agents[id].state === 'ready').sort((a, b) => fullness(quota[a]) - fullness(quota[b]));
  const newSession = body => watch(RoomSession.create({ dataDir, settings, runTurn, agents: readyAgents() }, body));
  // The queue runner: due schedules join the queue, and the first item whose AIs are ready starts once no session runs.
  // A start that fails (a bad body, a missing repo) is kept with its reason and the queue moves on.
  const runQueue = () => {
    queue.due();
    if (busy() || !queue.items.length) return;
    if (Date.now() - probedAt > probeTtlMs) return refreshProbes();
    const item = queue.take(waiting => canStart(waiting.body, agents).ok);
    if (!item) return;
    try {
      session = newSession(item.body);
      session.say('room', `Started from the queue${item.source.startsWith('schedule:') ? ' by a schedule' : ''}: ${item.title}`);
      session.kick();
    } catch (error) {
      queue.fail(item, error.message);
    }
  };
  // One project at a time is described, by the first AI that answers; the page asks again until it is done. failed: why the last try gave nothing.
  let describing = null;
  const failed = {};
  const describe = key => {
    if (describing) throw roomError('DESCRIBE_BUSY', 'Another project is being described. Wait a minute.');
    if (!pageView(dataDir, key, listDebateFolders(settings)).empty) throw roomError('PAGE_NOT_EMPTY', 'This project already has a page.');
    describing = key;
    delete failed[key];
    const ask = async (prompt, repo) => {
      // Hub picks the AI here, so one that a path with this folder refuses is left out.
      const paths = brain.list().filter(p => p.repo && projectKey({ projectDir: p.repo }) === key);
      const allowed = readyAgents().filter(id => paths.every(p => p.agents.includes(id)));
      let why = 'No AI is ready that may read this folder.';
      for (const id of agentOrder('normal', settings.models, allowed, { ...desk, now: now() })) {
        const answer = await desk.runAgent(id, settings.models.normal[id], { prompt, repo, signal: AbortSignal.timeout(settings.timeouts.chat) });
        if (answer.text) return answer.text;
        why = `${AGENT_NAMES[id]} ${answer.why}.`;
      }
      throw roomError('DESCRIBE_FAILED', why);
    };
    describeProject(dataDir, key, { folders: listDebateFolders(settings), ask }).catch(error => { failed[key] = error.message.replace(/^[A-Z_]+: /, ''); }).finally(() => { describing = null; });
  };
  // The Desk's clock: due reminders, then the two briefs. One that cannot work must not stop the other, and says so once.
  const warned = {};
  const attempt = (name, work) => {
    try {
      work();
      warned[name] = null;
    } catch (error) {
      if (warned[name] !== error.message) console.warn(`${name} skipped: ${error.message}`);
      warned[name] = error.message;
    }
  };
  const tick = () => {
    if (brain.elsewhere) return;
    attempt('Reminders', () => {
      const due = reminders.tick(now());
      for (const r of due) phonePush(settings.notify, `Reminder: ${r.text}`, fetchImpl);
      if (due.length) onDue(due);
    });
    attempt('Briefs', () => {
      const kind = briefs.due(now());
      if (!kind || desk.thinking(EXECUTIVE)) return;
      const facts = briefs.facts(kind, now()); // since the one before
      briefs.sent(kind, now()); // first, so a chat that cannot be written does not bring it back every few seconds
      desk.brief(kind, facts);
    });
  };
  const dueReminders = () => { try { return brain.elsewhere ? [] : reminders.due(); } catch { return []; } };
  // Also when the house has them: Vision asks this room what is due.
  const awaited = () => { try { return reminders.list().some(r => !r.doneAt) || (!brain.elsewhere && Object.values(briefs.times()).some(Boolean)); } catch { return false; } };
  // When the clock has something to do next, in ms, or null.
  const nextDue = () => {
    if (brain.elsewhere) return null;
    const times = [reminders, briefs].flatMap(list => { try { return list.next(now()) ?? []; } catch { return []; } });
    return times.length ? Math.min(...times) : null;
  };
  // gh can be slow to answer the first time, so a token once found is kept; until then each fetch asks again.
  let ghAuth = null;
  const githubToken = () => (ghAuth ??= ghToken(settings.gh));

  const server = createServer(async (req, res) => {
    if (req.url !== '/desk/due') lastRequest = Date.now(); // Vision asks this all day; it is not someone using the room
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    // A file download; the name is sent both plain (ASCII only) and RFC 5987-encoded.
    const sendBytes = (bytes, type, name, inline = false, more = {}) => {
      const plain = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
      res.writeHead(200, { ...more, 'content-type': type, 'content-length': bytes.length, 'cache-control': 'no-store',
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${plain}"; filename*=UTF-8''${encodeURIComponent(name)}` });
      res.end(bytes);
    };
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return send(401, { error: 'UNAUTHORIZED' });
    if (req.headers['x-ascend-viewer'] === '1') lastViewerAt = new Date().toISOString();
    try {
      const route = `${req.method} ${new URL(req.url, 'http://room').pathname}`;
      const body = req.method === 'POST' ? await readBody(req, TAKES_FILES.test(route) ? MAX_START_BODY : MAX_BODY) : null;
      const place = new URL(req.url, 'http://room').pathname;
      if (/^\/desk(?:\/|$)/.test(place) && place !== '/desk/due' && brain.elsewhere) {
        const message = settings.house ? 'Your brain is still in Ascend Hub.' : 'Your brain is in the house now. Open Ascend House.';
        return send(409, { error: 'BRAIN_ELSEWHERE', message, reason: message });
      }
      const answer = deskRoute({ brain, desk, settings, tasks, reminders, trackers, briefs, agentRoom: room.now(), quota, now: now() }, req.method, new URL(req.url, 'http://room').pathname, body);
      if (answer?.file) return sendBytes(answer.file.bytes, answer.file.type, answer.file.name, true, { 'x-content-type-options': 'nosniff' });
      if (answer) return send(answer.status, answer.body);
      // The launcher's tray remote: never probes unless asked to refresh readiness that has gone stale.
      if (route === 'GET /tray') {
        const refresh = new URL(req.url, 'http://room').searchParams.get('refresh') === '1';
        // Started, not awaited: probes are real CLI turns, and the tray must answer at once (its TVs show "checking").
        if (refresh && Date.now() - probedAt > probeTtlMs && !busy()) void refreshProbes();
        const nowMs = Date.now();
        return send(200, trayView({ agents, session: session?.view() ?? null, sessions: sessionsToday(dataDir, nowMs), probedAt, lastViewerAt, nowMs, buildsRoot: settings.buildsRoot, due: dueReminders() }));
      }
      if (route === 'POST /viewer') return send(200, { ok: true });
      if (route === 'POST /tray/task') {
        const text = String(body?.text ?? '').trim();
        if (!text) return send(400, { error: 'TEXT_REQUIRED', message: 'Type a task first.' });
        const brief = defaultTask(text, listDebateFolders(settings));
        if (!(brief.task ?? brief.question)) return send(400, { error: 'TEXT_REQUIRED', message: 'Say what to do too, for example "work as a team: build a map site".' });
        if (busy()) return send(201, { queued: true, item: queue.add(brief), ...queue.view() });
        if (Date.now() - probedAt > probeTtlMs) await refreshProbes();
        const can = canStart(brief, agents);
        if (!can.ok) return send(409, { error: can.code, message: can.message });
        session = newSession(brief);
        session.kick();
        return send(201, { session: session.summary() });
      }
      if (route === 'GET /status') {
        if (Date.now() - probedAt > probeTtlMs && !busy()) refreshProbes();
        const repos = listRepos(settings).map(dir => ({ dir, check: suggestCheck(dir, settings.checks) }));
        refreshCodexQuota();
        return send(200, { online: true, agents, buildsRoot: settings.buildsRoot, folders: listDebateFolders(settings), repos, connectors: connectorList(settings), quota, quotaWarning: quotaWarning(quota), session: session?.summary() ?? null });
      }
      // The meter alone: unlike /status it never starts readiness probes, so a page can poll it for free.
      if (route === 'GET /quota') {
        refreshCodexQuota();
        return send(200, { quota, quotaWarning: quotaWarning(quota) });
      }
      if (route === 'POST /quota/refresh') {
        codexQuotaAt = 0;
        refreshCodexQuota();
        await refreshAgyQuota();
        // During a session Claude's own turns keep its reading current.
        const claude = !busy() && Date.now() - claudeProbedAt >= 60_000;
        if (claude) {
          claudeProbedAt = Date.now();
          agents.claude = await askOne('claude').catch(error => ({ state: 'offline', detail: error.message }));
        }
        return send(200, { quota, quotaWarning: quotaWarning(quota), refreshed: { codex: Boolean(settings.codexHome), claude } });
      }
      if (route === 'GET /scorecard') {
        const days = new URL(req.url, 'http://room').searchParams.get('days') ?? '7';
        if (!SCORE_DAYS.has(days)) return send(400, { error: 'DAYS_INVALID', message: 'days must be 7, 30 or all.' });
        return send(200, { scorecard: scorecard(readSessions(dataDir), { days: days === 'all' ? null : Number(days) }) });
      }
      if (route === 'POST /notify') {
        const text = body?.text;
        if (typeof text !== 'string' || !text.trim() || text.length > 200) return send(400, { error: 'NOTIFY_INVALID', message: 'text must be 1 to 200 characters.' });
        phonePush(settings.notify, text, fetchImpl);
        return send(200, { sent: Boolean(settings.notify?.ntfy) });
      }
      // One AI, a debate or a team: the owner's own words, else one short turn of the AI with the most room left.
      if (route === 'POST /way') {
        const text = String(body?.text ?? '').trim();
        const signal = AbortSignal.timeout(wayMs);
        const way = text && text.length <= 4000 ? await decideWay(text, async prompt => {
          // The quick models in the Desk's order, not the AI with the most room: the owner waits for this.
          for (const id of agentOrder('quick', settings.models, readyAgents(), { ...desk, now: now() })) {
            const answer = await desk.runAgent(id, settings.models.quick[id], { prompt, repo: null, signal: AbortSignal.any([signal, AbortSignal.timeout(wayMs / 2)]) });
            if (answer.text) return answer;
          }
          return null;
        }) : null;
        return way?.text ? send(200, way) : send(400, { error: 'TEXT_REQUIRED', message: 'Say what to do, in up to 4,000 characters.' });
      }
      if (route === 'GET /queue') return send(200, queue.view());
      if (route === 'POST /queue') {
        const item = queue.add(body?.body);
        runQueue();
        return send(201, { item, ...queue.view() });
      }
      if (route === 'POST /queue/remove') {
        queue.remove(body?.id);
        return send(200, queue.view());
      }
      if (route === 'POST /schedules') return send(201, { item: queue.schedule(body ?? {}), ...queue.view() });
      if (route === 'POST /sessions') {
        if (busy()) return send(409, { error: 'SESSION_ACTIVE', message: 'A session is already running.' });
        const can = canStart(body, agents);
        if (!can.ok) return send(409, { error: can.code, message: can.message });
        session = newSession(body);
        session.kick();
        return send(201, { session: session.summary() });
      }
      if (route === 'GET /sessions/current') return send(200, { session: session?.view() ?? null });
      if (route === 'GET /sessions') {
        const q = new URL(req.url, 'http://room').searchParams.get('q');
        return send(200, { sessions: q ? searchSessions(dataDir, q) : listSessions(dataDir) });
      }
      const produced = req.method === 'GET' && /^\/sessions\/([^/]+)\/produced(?:\/(file|zip))?$/.exec(new URL(req.url, 'http://room').pathname);
      if (produced) {
        const state = buildState(dataDir, produced[1]);
        if (!state) return send(404, { error: 'NO_FOLDER', message: 'This session has no folder on disk any more.' });
        const base = workBase(state);
        if (!produced[2]) return send(200, producedFiles(state.projectDir, base));
        if (produced[2] === 'zip') return sendBytes(producedZip(state.projectDir, base), 'application/zip', `${state.project}-produced.zip`);
        const path = new URL(req.url, 'http://room').searchParams.get('path') ?? '';
        return sendBytes(producedBlob(state.projectDir, base, path), 'application/octet-stream', basename(path));
      }
      const files = req.method === 'GET' && /^\/sessions\/([^/]+)\/(files|file)$/.exec(new URL(req.url, 'http://room').pathname);
      if (files) {
        const dir = buildFolder(dataDir, files[1]);
        if (!dir) return send(404, { error: 'NO_FOLDER', message: 'This session has no folder on disk any more.' });
        return send(200, files[2] === 'files' ? { dir, ...projectFiles(dir) } : projectFile(dir, new URL(req.url, 'http://room').searchParams.get('path')));
      }
      const checkRun = req.method === 'GET' && /^\/sessions\/([^/]+)\/checks\/(\d{1,6})$/.exec(new URL(req.url, 'http://room').pathname);
      if (checkRun) {
        const found = readCheckRun(dataDir, checkRun[1], Number(checkRun[2]));
        return found ? send(200, found) : send(404, { error: 'NO_CHECK_RUN' });
      }
      const exported = req.method === 'GET' && /^\/sessions\/([^/]+)\/export$/.exec(new URL(req.url, 'http://room').pathname);
      if (exported) {
        const markdown = exportSession(dataDir, exported[1]);
        return markdown ? send(200, { markdown }) : send(404, { error: 'NO_SESSION' });
      }
      const digest = req.method === 'GET' && /^\/sessions\/([^/]+)\/summary$/.exec(new URL(req.url, 'http://room').pathname);
      if (digest) {
        const summary = exportSession(dataDir, digest[1], sessionDigest);
        return summary ? send(200, { summary }) : send(404, { error: 'NO_SESSION' });
      }
      const past = req.method === 'GET' && /^\/sessions\/([^/]+)$/.exec(new URL(req.url, 'http://room').pathname);
      if (past) {
        const view = session?.state.id === past[1] ? session.view() : readSession(dataDir, past[1]);
        return view ? send(200, { session: view }) : send(404, { error: 'NO_SESSION' });
      }
      const wrong = req.method === 'POST' && /^\/sessions\/([^/]+)\/(why|case|post-review)$/.exec(new URL(req.url, 'http://room').pathname);
      if (wrong) {
        const [, id, what] = wrong;
        if (!SESSION_ID.test(id)) throw roomError('SESSION_ID_INVALID');
        const live = session?.state.id === id ? session : null;
        const dir = join(dataDir, 'sessions', id);
        const state = live?.state ?? readJson(join(dir, 'state.json'));
        if (!state) return send(404, { error: 'NO_SESSION' });
        if (what === 'post-review') {
          if (!live && !TERMINAL.has(state.stage)) throw roomError('REVIEW_NOT_READY');
          (live ?? RoomSession.load({ settings, runTurn }, dir)).postReview();
          return send(200, { ok: true });
        }
        if (what === 'case') return send(201, { case: keepCase({ dataDir, dir, state }) });
        if (live) live.setWhy(body?.text);
        else writeJsonAtomic(join(dir, 'state.json'), Object.assign(state, { why: cleanWhy(state.stage, body?.text) }));
        // A case that was kept before the owner said why gets the reason too.
        if (shown(state, dataDir).wentWrong?.kept) keepCase({ dataDir, dir, state });
        return send(200, { why: state.why });
      }
      const project = /^(GET|POST) \/projects(?:\/([^/]+))?(\/describe|\/page)?$/.exec(route);
      if (project && (project[1] === 'GET' ? project[3] !== '/describe' : project[2] && project[3] !== '/page')) {
        const [, method, key, more] = project;
        const folders = listDebateFolders(settings);
        if (!key) return send(200, { projects: listProjects(dataDir, folders) });
        if (more === '/page') {
          const view = pageView(dataDir, key, folders);
          const save = new URL(req.url, 'http://room').searchParams.get('save') === '1';
          return sendBytes(Buffer.from(projectHtml(view, { now: now() })), 'text/html; charset=utf-8', `${view.name}.html`, !save, { 'content-security-policy': PAGE_POLICY, 'x-content-type-options': 'nosniff' });
        }
        if (more) describe(key);
        else if (method === 'POST') editItem(dataDir, key, body);
        return send(more ? 202 : 200, { page: pageView(dataDir, key, folders), describing: describing === key, error: failed[key] ?? null });
      }
      if (route === 'GET /worktrees') return send(200, { worktrees: leftoverWorktrees(dataDir) });
      if (route === 'POST /worktrees/clean') {
        if (body?.id !== undefined) return send(200, { removed: cleanOne(dataDir, body) });
        const removed = leftoverWorktrees(dataDir);
        for (const w of removed) finishWorktree(w.repo, w.dir, w.branch, null, 'keep');
        return send(200, { removed });
      }
      if (route === 'GET /memory') {
        const key = new URL(req.url, 'http://room').searchParams.get('key');
        return send(200, { key, notes: readMemory(dataDir, key) });
      }
      if (route === 'POST /memory') return send(200, { key: body?.key, notes: writeMemory(dataDir, body?.key, body?.notes) });
      // Pushes a branch and opens a pull request, so Hub asks the owner first.
      if (route === 'POST /memory/pr') return send(200, memoryPullRequest(dataDir, resolveRepo(body?.repo, settings), settings));
      if (route === 'GET /role-sets') return send(200, { sets: readRoleSets(dataDir) });
      if (route === 'POST /role-sets') return send(200, { sets: writeRoleSets(dataDir, body) });
      if (route === 'GET /skills') return send(200, { skills: listSkills(dataDir) });
      if (route === 'GET /skills/view') {
        const id = new URL(req.url, 'http://room').searchParams.get('id');
        return send(200, { id, text: viewSkill(dataDir, id) });
      }
      // A download from GitHub that the owner started from the skill library; it only stages, never installs.
      if (route === 'POST /skills/fetch') return send(200, { staged: await stageSkill(dataDir, body.url, { fetchImpl, update: body.update ?? null, id: body.id ?? null, token: githubToken() }) });
      if (route === 'POST /skills/install') return send(200, { installed: installStaged(dataDir, body.token, body.id ?? undefined), sets: readRoleSets(dataDir) });
      if (route === 'POST /skills/discard') { discardStaged(dataDir, body.token); return send(200, { ok: true }); }
      if (route === 'POST /skills/remove') { removeSkill(dataDir, body.id); return send(200, { ok: true }); }
      // The owner keeps a skill the agents proposed at the result gate.
      if (route === 'POST /skills/save') return send(201, { saved: saveProposedSkill(dataDir, { ...body, session: session?.state.id }), sets: readRoleSets(dataDir) });
      // The live screen's latest capture while a UI task is edited (see startLiveScreen).
      if (route === 'GET /sessions/current/screen') {
        const file = session?.state.screen ? join(session.state.projectDir, LIVE_SCREEN) : null;
        if (!file || !existsSync(file)) return send(404, { error: 'NO_SCREEN' });
        return sendBytes(readFileSync(file), 'image/png', 'live.png', true);
      }
      if (route === 'GET /sessions/current/live-diff') {
        if (!session || TERMINAL.has(session.state.stage)) return send(404, { error: 'NO_SESSION' });
        return send(200, session.liveDiff());
      }
      if (route === 'GET /sessions/current/diff') {
        if (!session) return send(404, { error: 'NO_SESSION' });
        return send(200, session.diff(new URL(req.url, 'http://room').searchParams.get('commit')));
      }
      if (!['POST /sessions/current/gate', 'POST /sessions/current/resume', 'POST /sessions/current/stop', 'POST /sessions/current/post-review',
        'POST /sessions/current/rewind', 'POST /sessions/current/note', 'POST /sessions/current/answer'].includes(route)) return send(404, { error: 'NOT_FOUND' });
      if (!session) return send(404, { error: 'NO_SESSION' });
      if (route === 'POST /sessions/current/gate') session.gate(body);
      else if (route === 'POST /sessions/current/post-review') session.postReview();
      else if (route === 'POST /sessions/current/rewind') session.rewind(body);
      else if (route === 'POST /sessions/current/note') session.note(body?.text);
      else if (route === 'POST /sessions/current/answer') session.answer(body?.n, body?.text);
      else if (route === 'POST /sessions/current/resume') session.resume(body);
      else await session.stop();
      return send(200, { session: session.summary() });
    } catch (error) {
      const status = STATUS_FOR[error.code] ?? (error.code ? 400 : 500);
      return send(status, { error: error.code ?? 'INTERNAL', message: error.message, ...(error.candidates ? { candidates: error.candidates } : {}), ...(error.findings ? { findings: error.findings } : {}) });
    }
  });

  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolveListen);
  });
  // Only the process that owns the port may probe, restore or touch a project: a duplicate must fail first.
  await desk.files.clear();
  refreshProbes();
  const queueTimer = setInterval(runQueue, queueMs);
  queueTimer.unref();
  const deskTimer = setInterval(tick, tickMs);
  deskTimer.unref();
  // The Monday scorecard push; a failure is only logged, it must never take the room down.
  const weeklyTimer = setInterval(() => {
    try { sendWeekly(dataDir, settings, fetchImpl); } catch (error) { console.warn(`Weekly scorecard skipped: ${error.message}`); }
  }, 10 * 60_000);
  weeklyTimer.unref();
  // Answers from the phone arrive by polling the private reply topic; the outcome goes back as a push.
  const replies = replyWatcher({
    notify: settings.notify, fetchImpl, everyMs: replyMs,
    onReply: reply => phonePush(settings.notify, (session?.phoneAnswer(reply) ?? { text: 'No session is open.' }).text, fetchImpl),
  });
  clearHeld(dataDir);
  session = watch(restoreSession(dataDir, settings, runTurn));
  session?.kick();
  const actualPort = server.address().port;
  const infoFile = join(dataDir, 'server.json');
  writeJsonAtomic(infoFile, { port: actualPort, token, pid: process.pid });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(idleTimer);
    clearInterval(queueTimer);
    clearInterval(deskTimer);
    clearInterval(weeklyTimer);
    replies?.stop();
    desk.close();
    rmSync(infoFile, { force: true });
    await new Promise(resolveClose => server.close(resolveClose));
  };
  // Queued or scheduled work, an open reminder and a brief keep the room up, or nothing would start them.
  // idleMs 0: never idle out (the desktop launcher owns the room and would only start it again).
  const idleTimer = idleMs > 0 ? setInterval(() => { if (!busy() && !desk.busy && !queue.waiting && Date.now() - lastRequest > idleMs && !awaited()) void close(); }, Math.min(idleMs, 60_000)) : null;
  idleTimer?.unref();

  return { port: actualPort, token, close, nextDue, getSession: () => session, pollReplies: () => replies?.poll() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const hubRoot = fileURLToPath(new URL('../../', import.meta.url));
  const dataDir = roomDataDir(hubRoot);
  // envFile: where connector variables are read when the room's environment lacks them (see connectors.mjs).
  const settings = { ...mergeSettings(defaultSettings(), readJson(join(dataDir, 'settings.json'), {})), envFile: join(hubRoot, '.env.local') };
  const token = ensureRoomToken(join(hubRoot, '.env.local'));
  const room = await startRoomServer({ dataDir, settings, token, port: Number(process.env.ASCEND_ROOM_PORT ?? 5181), idleMs: idleFromEnv(process.env) });
  const shutdown = () => room.close().then(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
