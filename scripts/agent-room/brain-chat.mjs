import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildInvocation, runTurn as realRunTurn } from './agents.mjs';
import { deskPrompt, MAX_MESSAGE, parseReply } from './brain-prompt.mjs';
import { errorText, RATE_LIMITED, shellCommands } from './events.mjs';
import { dangerousCommand } from './guard.mjs';
import { agentOrder, LEVELS, pickLevel, withModel } from './models.mjs';
import { resolveDebateFolder, roomError } from './paths.mjs';
import { claudeQuota, retryTime } from './quota.mjs';

const MAX_RUNNING = 2;
const STRONGER = 'asked for a stronger model';

// Chats with the Desk's paths. A message is saved first and answered in the background, one at a time per path. The AIs
// only read; notes, chats and paths are written here, through the brain.
export class DeskChat {
  constructor({ brain, settings, runTurn = realRunTurn, quotaOf, stateOf, onQuota }) {
    Object.assign(this, { brain, settings, runTurn, quotaOf, stateOf, onQuota });
    this.turns = new Map(); // path id -> { since, agent, controller, done }
    this.running = 0;
    this.waiting = [];
    this.coolingUntil = {}; // agent -> when its limit is over, in ms
  }

  get busy() { return this.turns.size > 0; }

  // agent is null while the turn waits for a free slot.
  thinking(id) {
    const turn = this.turns.get(id);
    return turn ? { since: turn.since, agent: turn.agent } : null;
  }

  settled(id) { return this.turns.get(id)?.done ?? Promise.resolve(); }

  ask(id, { text, level = 'auto' } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_MESSAGE) throw roomError('MESSAGE_INVALID', `A message is 1 to ${MAX_MESSAGE} characters.`);
    if (level !== 'auto' && !LEVELS.includes(level)) throw roomError('MESSAGE_INVALID', 'The level is auto, quick, normal or hard.');
    this.checkFree(id);
    const message = this.brain.append(id, { from: 'you', text: text.trim(), ...(level === 'auto' ? {} : { level }) });
    this.start(id, message);
    return message;
  }

  // Answers the last question again when nobody did: an error, or Hub closed meanwhile.
  retry(id) {
    this.checkFree(id);
    const messages = this.brain.chat(id);
    const last = messages.at(-1);
    if (last?.from !== 'you' && !last?.failed) throw roomError('NOTHING_TO_RETRY');
    this.start(id, messages.findLast(m => m.from === 'you'));
  }

  checkFree(id) {
    if (this.brain.get(id).archived) throw roomError('PATH_ARCHIVED', 'Restore this path to chat in it.');
    if (this.turns.has(id)) throw roomError('PATH_BUSY', 'This path is still answering.');
  }

  start(id, question) {
    const turn = { since: new Date().toISOString(), agent: null, controller: new AbortController() };
    this.turns.set(id, turn);
    turn.done = this.run(id, question, turn).finally(() => this.turns.delete(id));
  }

  async run(id, question, turn) {
    if (this.running < MAX_RUNNING) this.running++;
    else await new Promise(resolve => this.waiting.push(resolve)); // the turn that ends hands over its slot
    try {
      if (turn.controller.signal.aborted) return;
      const message = await this.answer(id, question, turn);
      if (!message) return;
      this.brain.append(id, message.actions ? { ...message, actions: this.keepNotes(id, message.actions) } : message);
      this.brain.save(`desk: ${id}`);
    } catch (error) {
      // Such as a path deleted while its AI was thinking: there is no chat left to write to.
      console.warn(`Desk: the turn in ${id} was lost (${error.message}).`);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }

  // The message to add to the chat, or null when the room is closing.
  async answer(id, question, turn) {
    const started = Date.now();
    const path = this.brain.get(id);
    const allowed = this.brain.readers(id);
    const auto = !question.level;
    let level = question.level ?? pickLevel(question.text, { sources: this.brain.sources(id).length, code: Boolean(path.repo) });
    const tried = [];
    const failed = text => ({ from: 'hub', failed: true, text, level, auto, ...(tried.length ? { tried } : {}) });
    if (!allowed.length) return failed('No AI is allowed by every path this chat reads, so nobody can answer. You can change that under "AIs allowed".');
    try {
      if (path.repo) resolveDebateFolder(path.repo, this.settings);
    } catch {
      return failed(`The project folder ${path.repo} cannot be opened. Choose another one under "Project folder".`);
    }

    const attempt = async mayAskStronger => {
      const order = agentOrder(level, this.settings.models, allowed.filter(a => !tried.some(t => t.agent === a && t.why !== STRONGER)), this);
      for (const agent of order) {
        const view = this.view(id, question, agent);
        if (!view) continue; // unticked while another AI was trying
        const choice = this.settings.models[level][agent];
        turn.agent = agent;
        const result = await this.runOnce(agent, choice, { path, view, question, mayAskStronger, signal: turn.controller.signal });
        if (turn.controller.signal.aborted) return null;
        if (result.reply?.stronger && mayAskStronger) {
          tried.push({ agent, model: choice.model, why: STRONGER });
          level = 'normal';
          return attempt(false);
        }
        if (result.reply) {
          const { text, actions } = result.reply;
          return { from: agent, text, level, auto, model: choice.model, ...(view.drew.length ? { sources: view.drew } : {}), ...(actions.length ? { actions } : {}) };
        }
        tried.push({ agent, model: choice.model, why: result.why });
      }
      return failed('No AI could answer.');
    };
    const message = await attempt(auto && level === 'quick');
    if (!message || message.failed) return message;
    return { ...message, ...(tried.length ? { tried } : {}), ms: Date.now() - started };
  }

  // What this AI may read for the question, taken in one go right before it starts; null when a path no longer allows it.
  // An earlier answer or a saved note that came from another path is as private as that path. drew: every path behind it all.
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
    const notesOf = path => {
      const from = this.brain.noteSources(path);
      const lines = this.brain.notes(path).text.split('\n');
      const open = lines.filter(line => mayUse(from.get(line.trim()) ?? []));
      return { notes: open.join('\n'), hidden: lines.length - open.length };
    };
    const messages = this.brain.chat(id);
    const chat = messages.slice(0, messages.findIndex(m => m.id === question.id)).filter(m => m.from !== 'hub' && mayUse(m.sources ?? []));
    return { ...notesOf(id), sources: sources.map(s => ({ name: s.name, ...notesOf(s.id) })), chat, drew: [...drew] };
  }

  // One AI's try: { reply } or { why }.
  async runOnce(agent, choice, { path, view, question, mayAskStronger, signal }) {
    // Never inside the brain or a Hub checkout: an AI started there would pick up other paths' files or Hub's own instructions.
    const cwd = path.repo ?? join(this.settings.buildsRoot, '.desk');
    if (!path.repo) mkdirSync(cwd, { recursive: true });
    const prompt = deskPrompt({ path, parentName: path.parent && this.brain.get(path.parent).name, ...view, question: question.text, agent, mayAskStronger });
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
      const invocation = buildInvocation(agent, 'read', prompt, { cwd, settings: withModel(this.settings, agent, choice), outFile, subagents: false, chat: { files: Boolean(path.repo) } });
      const result = await this.runTurn(invocation, { cwd, timeoutMs: this.settings.timeouts.chat, signal: AbortSignal.any([signal, controller.signal]), onEvent });
      if (blocked) return { why: 'ran a command Hub does not allow' };
      if (!result.ok) return { why: this.failure(agent, result, errors) };
      const reply = parseReply(result.text, path);
      return reply.text || reply.actions.length || (reply.stronger && mayAskStronger) ? { reply } : { why: 'gave no answer' };
    } finally {
      rmSync(outFile, { force: true });
    }
  }

  failure(agent, result, errors) {
    if (result.timedOut) return 'timed out';
    const text = [...errors, result.stderr, result.error].filter(Boolean).join('\n');
    if (/\bENOENT\b|Cannot find module/.test(text)) return 'not installed';
    if (RATE_LIMITED.test(text)) {
      this.coolingUntil[agent] = Date.parse(retryTime(text, this.quotaOf?.(agent)));
      return 'at its limit';
    }
    if (result.code === 0) return 'gave no answer';
    return (text.replace(/\s+/g, ' ').trim() || `stopped with code ${result.code}`).slice(0, 200);
  }

  keepNotes(id, actions) {
    return actions.map(action => {
      if (action.type !== 'note' || action.state !== 'done') return action;
      try {
        return this.brain.addNote(id, action.text) ? action : { ...action, state: 'refused', why: 'It is already in the notes.' };
      } catch (error) {
        if (error.code !== 'NOTES_TOO_LONG') throw error;
        return { ...action, state: 'refused', why: 'The notes of this path are full.' };
      }
    });
  }

  // Undo takes back a note, or says no to a suggestion. Accept makes the suggested path.
  act(id, { message, n, do: what } = {}) {
    const action = this.brain.chat(id).find(m => m.id === message)?.actions?.find(a => a.n === n);
    if (!action) throw roomError('ACTION_UNKNOWN');
    let change;
    if (what === 'undo' && action.state === 'waiting') change = { state: 'undone' };
    else if (what === 'undo' && action.type === 'note' && action.state === 'done') {
      if (!this.brain.dropNote(id, action.text)) throw roomError('NOTE_GONE', 'This note was already changed or removed in the notes.');
      change = { state: 'undone' };
    } else if (what === 'accept' && action.type === 'new-path' && action.state === 'waiting') {
      const path = this.brain.get(id);
      const parent = path.kind === 'mix' ? null : path.parent ?? path.id;
      change = { state: 'accepted', made: this.brain.create({ name: action.text, parent }).id };
    } else throw roomError('ACTION_CLOSED', 'This was already answered.');
    const updated = this.brain.mark(id, message, n, change);
    this.brain.save(`desk: ${id}`);
    return updated;
  }

  close() {
    for (const turn of this.turns.values()) turn.controller.abort();
  }
}
