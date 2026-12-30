import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildInvocation, runTurn as realRunTurn } from './agents.mjs';
import { APP, briefPrompt, consultPrompt, deskPrompt, DESK_NAMES, GOAL, MAX_MESSAGE, parseReply, teamPrompt } from './brain-prompt.mjs';
import { EXECUTIVE, fullName } from './brain.mjs';
import { isGeneral, savedAnswer } from './cache.mjs';
import { cleanUpload, DeskFiles } from './desk-files.mjs';
import { errorText, RATE_LIMITED, shellCommands } from './events.mjs';
import { dangerousCommand } from './guard.mjs';
import { agentOrder, LEVELS, pickLevel, withModel } from './models.mjs';
import { extractJsonBlock } from './parse.mjs';
import { resolveDebateFolder, roomError, samePath } from './paths.mjs';
import { claudeQuota, retryTime } from './quota.mjs';

const MAX_RUNNING = 2;
const STRONGER = 'asked for a stronger model';
const STILL_WORKS = 'Reminders, Today and short entries such as "task …" still work.';
const BRIEFS = { morning: ['Your day:', 'Nothing is planned for today.'], evening: ['Today:', 'Nothing was finished or logged today.'] };
const MAX_COMMENT = 600;
const MAX_ALONG = 12_000; // what the house may add to one message
const clock = ms => new Date(ms).toTimeString().slice(0, 5);

// Chats with the Desk's paths. A message is saved first. A short entry is carried out at once, without any AI; everything
// else is answered in the background, one at a time per path. The AIs only read; Hub writes, through DeskActions.
export class DeskChat {
  constructor({ brain, settings, actions, runTurn = realRunTurn, quotaOf, stateOf, onQuota, now = Date.now }) {
    Object.assign(this, { brain, settings, actions, runTurn, quotaOf, stateOf, onQuota, now });
    this.files = new DeskFiles(brain, settings);
    this.turns = new Map(); // path id -> { since, agent, controller, done }
    this.running = 0;
    this.waiting = [];
    this.coolingUntil = {}; // agent -> when its limit is over, in ms
    this.limited = {}; // agent -> how often in a row it was refused
    actions.handOver = (id, text, sources) => this.receive(id, text, sources);
  }

  get busy() { return this.turns.size > 0; }

  // agent is null while the turn waits for a free slot.
  thinking(id) {
    const turn = this.turns.get(id);
    return turn ? { since: turn.since, agent: turn.agent } : null;
  }

  settled(id) { return this.turns.get(id)?.done ?? Promise.resolve(); }

  // files: what the owner attached, as { path, data: base64 }. A message may be only files.
  // along: only from the house, what the Executive should know for this one message. It is not kept in the chat.
  ask(id, { text, level = 'auto', files: upload, along, alongFor } = {}) {
    if (typeof text !== 'string' || (!text.trim() && !upload?.length) || text.length > MAX_MESSAGE) throw roomError('MESSAGE_INVALID', `A message is 1 to ${MAX_MESSAGE} characters.`);
    if (level !== 'auto' && !LEVELS.includes(level)) throw roomError('MESSAGE_INVALID', 'The level is auto, quick, normal or hard.');
    const attached = cleanUpload(upload);
    this.checkFree(id);
    const said = text.trim();
    // Only an AI can look at a file, so a message with one is never a short entry or an old question.
    const { about, ...short } = (!attached.length && this.actions.short(id, said, this.now())) || {};
    const message = this.keep(id, { from: 'you', text: said, ...(level === 'auto' ? {} : { level }), ...(about ? { sources: about } : {}) }, attached);
    this.takeAlong(id, message, along, alongFor);
    if (short.text) {
      this.brain.append(id, { from: 'hub', short: true, ...short });
      this.brain.save(`desk: ${id}`);
      return message;
    }
    const saved = level === 'auto' && !attached.length ? savedAnswer(this.brain, said, this.now()) : null;
    if (saved) {
      this.brain.append(id, this.copyOf(saved, id));
      this.brain.save(`desk: ${id}`);
    } else this.start(id, turn => this.reply(id, message, turn));
    return message;
  }

  // alongFor: the AI it was put together for. Another one must not get it, it may hold what is closed to that one.
  takeAlong(id, message, along, alongFor = 'claude') {
    this.along = this.settings.house && id === EXECUTIVE && typeof along === 'string' ? { of: message.id, for: alongFor, text: along.slice(0, MAX_ALONG) } : null;
  }

  // Adds a message of the owner to the chat, after its files.
  keep(id, message, attached) {
    if (!attached.length) return this.brain.append(id, message);
    const messageId = this.brain.newId();
    return this.brain.append(id, { id: messageId, ...message, files: this.files.save(id, messageId, attached) });
  }

  // An answer from another chat is as private as that chat and everything it was drawn from.
  copyOf({ path, message, question }, id) {
    const sources = [...new Set([path, ...(message.sources ?? [])])].filter(s => s !== id && s !== EXECUTIVE);
    return { from: message.from, text: message.text, model: message.model, saved: { at: message.at, question, path }, ...(sources.length ? { sources } : {}) };
  }

  // A message the Executive hands to a path. It is answered there as if the owner had typed it.
  receive(id, text, sources) {
    this.checkFree(id);
    const message = this.brain.append(id, { from: 'you', via: EXECUTIVE, text, ...(sources.length ? { sources } : {}) });
    this.start(id, turn => this.reply(id, message, turn));
  }

  // Answers the last question again when nobody did: an error, or Hub closed meanwhile. fresh: a saved answer did, and the
  // owner wants a new one.
  retry(id, { fresh = false, along, alongFor } = {}) {
    this.checkFree(id);
    const messages = this.brain.chat(id);
    const last = messages.at(-1);
    if (fresh ? !last?.saved : last?.from !== 'you' && !last?.failed) throw roomError('NOTHING_TO_RETRY');
    const question = messages.findLast(m => m.from === 'you');
    this.takeAlong(id, question, along, alongFor);
    this.start(id, turn => this.reply(id, question, turn));
  }

  checkFree(id) {
    if (this.brain.get(id).archived) throw roomError('PATH_ARCHIVED', 'Restore this path to chat in it.');
    if (this.turns.has(id)) throw roomError('PATH_BUSY', 'This path is still answering.');
  }

  // work: what this turn does once it has a slot.
  start(id, work) {
    const turn = { since: new Date().toISOString(), agent: null, controller: new AbortController() };
    this.turns.set(id, turn);
    turn.done = this.run(id, work, turn).finally(() => this.turns.delete(id));
  }

  async run(id, work, turn) {
    if (this.running < MAX_RUNNING) this.running++;
    else await new Promise(resolve => this.waiting.push(resolve)); // the turn that ends hands over its slot
    try {
      if (!turn.controller.signal.aborted) await work(turn);
    } catch (error) {
      // Such as a path deleted while its AI was thinking: there is no chat left to write to.
      console.warn(`Desk: the turn in ${id} was lost (${error.message}).`);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }

  async reply(id, question, turn) {
    const message = await this.answer(id, question, turn);
    if (!message) return;
    this.brain.append(id, message);
    this.brain.save(`desk: ${id}`);
    for (const action of (message.actions ?? []).filter(a => a.type === 'ask' && a.state === 'done')) await this.consult(id, action, turn);
  }

  // Passes one question on to the AI it names, and to nobody else. Its answer is as private as the question.
  async consult(id, { agent, text, sources = [] }, turn) {
    const started = Date.now();
    const choice = this.settings.models.normal[agent];
    turn.agent = agent;
    const result = await this.runAgent(agent, choice, { prompt: consultPrompt({ agent, question: text, now: new Date(this.now()) }), repo: null, signal: turn.controller.signal });
    if (turn.controller.signal.aborted) return;
    const answer = result.text?.trim();
    this.brain.append(id, answer ? { from: agent, lead: false, text: answer, level: 'normal', auto: false, model: choice.model, ...(sources.length ? { sources } : {}), ms: Date.now() - started }
      : { from: 'hub', text: `${DESK_NAMES[agent]} could not answer: ${result.why ?? 'gave no answer'}.` });
    this.brain.save(`desk: ${id}`);
  }

  // Posts one of the two daily briefs: Hub's own list at once, then a line from the Executive on the part it may read.
  // facts: see Briefs. False when the Executive is still answering.
  brief(kind, facts) {
    if (this.turns.has(EXECUTIVE)) return false;
    const [title, nothing] = BRIEFS[kind];
    const lines = [...(facts.length ? [title] : []), ...facts.map(f => `- ${f.text}`), ...(facts.every(f => f.text.startsWith(GOAL)) ? [nothing] : [])];
    // In the house each part has its head, and the Executive is only asked when something changed or needs the owner.
    const parted = facts.some(f => f.part), heads = [...new Set(facts.map(f => f.part))];
    this.brain.append(EXECUTIVE, { from: 'hub', brief: kind, text: parted ? heads.map(h => [`**${h}**`, '', ...facts.filter(f => f.part === h).map(f => `- ${f.text}`)].join('\n')).join('\n\n') : lines.join('\n') });
    this.brain.save(`desk: ${EXECUTIVE}`);
    if (parted && !heads.some(h => ['Needs you', 'What changed'].includes(h))) return true;
    if (this.openToLeader(facts).length) this.start(EXECUTIVE, turn => this.comment(kind, facts, turn));
    return true;
  }

  openToLeader(facts, leader = this.brain.leader()) {
    const allowedBy = this.brain.allowedBy();
    return facts.filter(f => f.sources.every(id => allowedBy.get(id)?.includes(leader)));
  }

  // Nothing is added when it cannot answer: the list stands on its own.
  async comment(kind, all, turn) {
    const agent = this.brain.leader(), facts = this.openToLeader(all, agent); // only now: a path may have been closed to it while this turn waited
    if (!facts.length) return;
    const started = Date.now();
    const choice = this.settings.models.quick[agent];
    turn.agent = agent;
    const { text } = await this.runAgent(agent, choice, { prompt: briefPrompt({ agent, kind, facts: facts.map(f => f.text), hidden: all.length - facts.length, now: new Date(this.now()) }), repo: null, signal: turn.controller.signal });
    if (!text?.trim() || turn.controller.signal.aborted) return;
    const sources = [...new Set(facts.flatMap(f => f.sources))];
    this.brain.append(EXECUTIVE, { from: agent, lead: true, text: text.trim().slice(0, MAX_COMMENT), level: 'quick', auto: true, model: choice.model, ...(sources.length ? { sources } : {}), ms: Date.now() - started });
    this.brain.save(`desk: ${EXECUTIVE}`);
  }

  // A team's question about a project folder, answered from the notes of the path that works in it; null when they do not say.
  // The whole team hears the answer, so each of its AIs must be allowed to read everything it may come from.
  async answerForTeam({ question, repo, agents, signal = new AbortController().signal }) {
    if (this.brain.elsewhere || this.stateOf?.('claude') === 'offline' || (this.coolingUntil.claude ?? 0) > this.now()) return null;
    const team = [...new Set(['claude', ...agents])];
    const all = this.brain.list();
    const path = all.find(p => !p.archived && p.repo && samePath(p.repo, repo) && team.every(a => this.brain.readers(p.id, all).includes(a)));
    if (!path) return null;
    const allowedBy = this.brain.allowedBy(all);
    const open = id => {
      const from = this.brain.noteSources(id);
      return this.brain.notes(id).text.split('\n').filter(line => (from.get(line.trim()) ?? []).every(source => team.every(a => allowedBy.get(source)?.includes(a)))).join('\n').trim();
    };
    const notes = [path, ...this.brain.sources(path.id, all)].map(p => ({ name: fullName(p, all), notes: open(p.id) })).filter(n => n.notes);
    if (!notes.length) return null;
    const { text } = await this.runAgent('claude', this.settings.models.normal.claude, { prompt: teamPrompt({ question, notes, now: new Date(this.now()) }), repo: null, signal });
    const { value } = extractJsonBlock(text ?? '');
    return value?.known === true && typeof value.answer === 'string' && value.answer.trim() ? value.answer.trim().slice(0, 1000) : null;
  }

  // Why the Executive is silent. Only the AI the owner chose answers there.
  leaderTrouble(agent, why) {
    const until = this.coolingUntil[agent], name = DESK_NAMES[agent];
    if (why === 'at its limit') return `${name} is at its limit until ${until - this.now() > 20 * 60 * 60_000 ? `${new Date(until).toLocaleDateString('en-GB', { weekday: 'long' })} ` : ''}${clock(until)}.`;
    if (why === 'not signed in') return agent !== 'claude' ? `${name} is not signed in on this PC. Sign in there, then ask again.` : `Claude is not signed in on this PC. Run this in a PowerShell window, then ask again: \`& "${this.settings.agents.claude.command}" auth login\`.`;
    return why === 'not installed' ? `${name}'s command-line tool is not installed on this PC.` : `${name} could not answer: ${why}.`;
  }

  // The message to add to the chat, or null when the room is closing.
  async answer(id, question, turn) {
    const started = Date.now();
    const executive = id === EXECUTIVE;
    const path = executive ? { ...this.brain.get(id), targets: this.actions.targets(), house: this.settings.house } : this.brain.get(id);
    const allowed = this.brain.readers(id);
    const auto = !question.level;
    let level = question.level ?? pickLevel(question.text, { sources: executive ? 0 : this.brain.sources(id).length, code: Boolean(path.repo || question.files) });
    // Whether the next one who asks this may get the same answer. The AI says so itself (see deskPrompt).
    const mayBeSaved = !path.repo && !question.via && isGeneral(question.text, this.brain.list().map(p => p.name));
    const tried = [];
    const failed = text => ({ from: 'hub', failed: true, text, level, auto, ...(tried.length ? { tried } : {}) });
    if (!allowed.length) return failed('No AI is allowed by every path this chat reads, so nobody can answer. You can change that under "AIs allowed".');
    try {
      if (path.repo) resolveDebateFolder(path.repo, this.settings);
    } catch {
      return failed(`The project folder ${path.repo} cannot be opened. Choose another one under "Project folder".`);
    }

    const attempt = async mayAskStronger => {
      const order = agentOrder(level, this.settings.models, allowed.filter(a => !tried.some(t => t.agent === a && t.why !== STRONGER)), { ...this, now: this.now() });
      for (const agent of order) {
        const view = this.view(id, question, agent);
        if (!view) continue; // unticked while another AI was trying
        const choice = this.settings.models[level][agent];
        turn.agent = agent;
        const save = mayBeSaved && ![...view.chat, question].some(m => m.files); // "the same for anybody" cannot hold for the owner's own files
        const result = await this.runOnce(agent, choice, { path, view, question, mayAskStronger, mayBeSaved: save, signal: turn.controller.signal });
        if (turn.controller.signal.aborted) return null;
        if (result.reply?.stronger && mayAskStronger) {
          tried.push({ agent, model: choice.model, why: STRONGER });
          level = 'normal';
          return attempt(false);
        }
        if (result.reply) {
          const { text, actions, general, feeling } = result.reply;
          const done = actions.map(a => this.actions.perform(id, a, { said: view.said, asked: question.text, keep: true, drew: view.drew, now: this.now() }));
          return { from: agent, ...(executive ? { lead: true } : {}), text, level, auto, model: choice.model, ...(view.drew.length ? { sources: view.drew } : {}), ...(done.length ? { actions: done } : {}), ...(feeling ? { feeling } : {}),
            ...(save ? { asked: question.id, general: general && !actions.length } : {}) };
        }
        tried.push({ agent, model: choice.model, why: result.why });
      }
      return failed(executive ? `${this.leaderTrouble(allowed[0], tried.at(-1)?.why)} ${STILL_WORKS}` : 'No AI could answer.');
    };
    const message = await attempt(auto && level === 'quick');
    if (!message || message.failed) return message;
    return { ...message, ...(tried.length ? { tried } : {}), ms: Date.now() - started };
  }

  // What this AI may read for the question, taken in one go right before it starts; null when a path no longer allows it.
  // An earlier answer, a note or a task that came from another path is as private as that path. drew: every path behind it
  // all. said: the owner's own words in it.
  view(id, question, agent) {
    const all = this.brain.list();
    if (!this.brain.readers(id, all).includes(agent)) return null;
    const allowedBy = this.brain.allowedBy(all);
    const sources = this.brain.sources(id, all);
    const drew = new Set(sources.map(s => s.id));
    const mayUse = from => {
      if (!from.every(source => allowedBy.get(source)?.includes(agent))) return false;
      from.forEach(source => drew.add(source));
      return true;
    };
    if (!mayUse(question.sources ?? [])) return null; // a message the Executive handed over
    const notesOf = path => {
      const from = this.brain.noteSources(path);
      const lines = this.brain.notes(path).text.split('\n');
      const open = lines.filter(line => mayUse(from.get(line.trim()) ?? []));
      const index = this.brain.index(path).trim();
      return { notes: `${open.join('\n')}${index ? `\n\nThe list of its other notes:\n${index}` : ''}`, hidden: lines.length - open.length };
    };
    const messages = this.brain.chat(id);
    const chat = messages.slice(0, messages.findIndex(m => m.id === question.id)).filter(m => (m.from !== 'hub' || m.short) && mayUse(m.sources ?? []));
    const read = path => ({ ...notesOf(path.id), facts: this.actions.facts(path, mayUse) });
    const seen = { ...read(this.brain.get(id, all)), sources: sources.map(s => ({ name: id === EXECUTIVE ? fullName(s, all) : s.name, ...read(s) })), chat };
    const said = [...chat, question].filter(m => m.from === 'you' && !m.sources?.length).map(m => m.text).join('\n');
    return { ...seen, said, drew: [...drew], ...(id === EXECUTIVE ? { desk: { ...this.actions.overview(), trackers: [...new Set(sources.map(s => s.tracker).filter(Boolean))], limits: this.limits(), along: this.along?.of === question.id && this.along.for === agent ? this.along.text : '' } } : {}) };
  }

  // "Claude 40% of its 5 hours and 20% of the week; ..."
  limits() {
    return Object.entries(DESK_NAMES).flatMap(([agent, name]) => {
      const { fiveHour, weekly } = this.quotaOf?.(agent) ?? {};
      const used = [fiveHour && `${fiveHour.usedPercent}% of its 5 hours`, weekly && `${weekly.usedPercent}% of the week`].filter(Boolean);
      return used.length ? [`${name} has used ${used.join(' and ')}`] : [];
    }).join('; ');
  }

  // One AI's try: { reply } or { why }.
  async runOnce(agent, choice, { path, view, question, mayAskStronger, mayBeSaved, signal }) {
    const laid = await this.files.lay(path.id, [...view.chat, question]);
    try {
      const withFiles = m => (m.files ? { ...m, attached: laid?.of.get(m.id) } : m);
      const prompt = deskPrompt({ path, parentName: path.parent && this.brain.get(path.parent).name, ...view, chat: view.chat.map(withFiles), question: withFiles(question),
        attachments: laid && { dir: laid.dir, own: !path.repo }, agent, mayAskStronger, mayBeSaved, now: new Date(this.now()) });
      const result = await this.runAgent(agent, choice, { prompt, repo: path.repo, files: laid, signal });
      if (result.why) return result;
      const reply = parseReply(result.text, path);
      return reply.text || reply.actions.length || (reply.stronger && mayAskStronger) ? { reply } : { why: 'gave no answer' };
    } finally {
      await laid?.close();
    }
  }

  // Runs one read-only turn of a command-line tool: { text } or { why }. files: see DeskFiles.lay.
  async runAgent(agent, choice, { prompt, repo, files = null, signal }) {
    // Never inside the brain or a Hub checkout: an AI started there would pick up other paths' files or Hub's own instructions.
    const cwd = repo ?? files?.dir ?? join(this.settings.buildsRoot, '.desk');
    if (!repo) mkdirSync(cwd, { recursive: true });
    const outFile = join(tmpdir(), `ascend-desk-${randomBytes(6).toString('hex')}.txt`);
    const controller = new AbortController();
    const errors = [];
    let blocked = false;
    // shortcut: as in the room, a command is seen when the CLI reports it, so a fast one may already have run; the turn is still killed.
    const onEvent = event => {
      const quota = agent === 'claude' ? claudeQuota(event) : null;
      if (quota) this.onQuota?.(agent, quota);
      const error = errorText(agent, event);
      if (error) errors.push(error);
      if (!blocked && shellCommands(agent, event).some(c => dangerousCommand(c, cwd))) {
        blocked = true;
        controller.abort();
      }
    };
    try {
      const invocation = buildInvocation(agent, 'read', prompt, { cwd, settings: withModel(this.settings, agent, choice), outFile, subagents: false,
        addDirs: repo && files ? [files.dir] : [], chat: { files: Boolean(repo || files), images: files?.images } });
      const result = await this.runTurn(invocation, { cwd, timeoutMs: this.settings.timeouts.chat, signal: AbortSignal.any([signal, controller.signal]), onEvent });
      if (blocked) return { why: `ran a command ${APP.self} does not allow` };
      if (!result.ok) return { why: this.failure(agent, result, errors) };
      this.limited[agent] = 0;
      return { text: result.text };
    } finally {
      rmSync(outFile, { force: true });
    }
  }

  failure(agent, result, errors) {
    if (result.timedOut) return 'timed out';
    const text = [...errors, result.stderr, result.error].filter(Boolean).join('\n');
    if (/\bENOENT\b|Cannot find module/.test(text)) return 'not installed';
    if (/failed to authenticate|not logged in|please run \/login/i.test(text)) return 'not signed in';
    if (RATE_LIMITED.test(text)) {
      this.limited[agent] = (this.limited[agent] ?? 0) + 1;
      this.coolingUntil[agent] = Date.parse(retryTime(text, this.quotaOf?.(agent), this.now(), this.limited[agent]));
      return 'at its limit';
    }
    if (result.code === 0) return 'gave no answer';
    return (text.replace(/\s+/g, ' ').trim() || `stopped with code ${result.code}`).slice(0, 200);
  }

  // The owner's click on one action of an answer.
  act(id, { message, n, do: what, ...how } = {}) {
    const holder = this.brain.chat(id).find(m => m.id === message);
    const action = holder?.actions?.find(a => a.n === n);
    if (!action) throw roomError('ACTION_UNKNOWN');
    if (what === 'kept') {
      const kept = this.brain.mark(id, message, n, this.actions.kept(action, how));
      this.brain.save(`desk: ${id}`);
      return kept;
    }
    if (what !== 'undo' && what !== 'accept') throw roomError('ACTION_CLOSED', 'This was already answered.');
    const asks = what === 'accept' && action.type === 'ask' && action.state === 'waiting';
    if (asks) this.checkFree(id);
    const change = what === 'accept' ? this.actions.accept(id, action, this.now()) : this.actions.undo(id, action);
    let updated = this.brain.mark(id, message, n, change);
    // One entry offered for several paths goes to one of them.
    const others = what === 'accept' && updated.short && change.state === 'done' ? updated.actions.filter(a => a.state === 'waiting') : [];
    for (const other of others) updated = this.brain.mark(id, message, other.n, { state: 'undone' });
    this.brain.save(`desk: ${id}`);
    // The click lets this one AI see the question. The answer stays as private as the message the question came from.
    if (asks) this.start(id, turn => this.consult(id, { agent: action.agent, text: action.text, sources: holder.sources }, turn));
    return updated;
  }

  close() {
    for (const turn of this.turns.values()) turn.controller.abort();
  }
}
