import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_MODELS } from '../../scripts/agent-room/models.mjs';
import { RoomSession } from '../../scripts/agent-room/session.mjs';

export function testSettings(buildsRoot) {
  return {
    buildsRoot, brainRoot: join(buildsRoot, '..', 'brain'), visionData: join(buildsRoot, '..', 'vision'), models: DEFAULT_MODELS, debateFolders: [], maxDiscussTurns: 6, timeouts: { chat: 1000, build: 1000 },
    agents: {
      codex: { command: 'fake-codex', prefixArgs: [], model: 'm' },
      claude: { command: 'fake-claude', prefixArgs: [] },
      agy: { command: 'fake-agy', prefixArgs: [] },
    },
  };
}

export function tempRoom() {
  const base = mkdtempSync(join(tmpdir(), 'ascend-room-session-'));
  return { dataDir: join(base, 'data'), buildsRoot: join(base, 'builds') };
}

// null for a Desk chat, whose prompts have no stage.
export const stageOf = prompt => /^Room stage: (\w+)/.exec(prompt)?.[1] ?? null;

// respond({ agent, mode, stage, prompt, cwd, signal, resumed, emit }) -> { text, files?, ok?, aborted? } (may be async)
// emit(event) feeds a stream event to the session, like a CLI printing it mid-turn.
export function fakeRunTurn(respond, calls = []) {
  return async (invocation, { cwd, signal, timeoutMs, onEvent }) => {
    const agent = invocation.command.replace('fake-', '');
    const mode = invocation.args.some(a => ['workspace-write', 'acceptEdits', 'accept-edits'].includes(a)) ? 'edit' : 'read';
    const prompt = agent === 'agy' ? JSON.parse(invocation.stdin).message.content : invocation.stdin;
    const resumed = invocation.args.some(a => ['resume', '--resume', '--conversation'].includes(a));
    const call = { agent, mode, stage: stageOf(prompt), prompt, cwd, timeoutMs, args: invocation.args, resumed };
    calls.push(call);
    const reply = await respond({ ...call, cwd, signal, emit: event => onEvent?.(event) });
    for (const [file, content] of Object.entries(reply.files ?? {})) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), content);
    }
    const ok = reply.ok ?? !reply.aborted;
    return { ok, text: reply.text ?? '', stderr: '', error: null, code: ok ? 0 : 1, timedOut: Boolean(reply.timedOut), aborted: Boolean(reply.aborted), durationMs: 1 };
  };
}

const OPENING = { codex: id => ({ type: 'thread.started', thread_id: id }), claude: id => ({ type: 'system', subtype: 'init', session_id: id }), agy: id => ({ event: 'init', conversation_id: id }) };

export const part = (title, assignee, owns, extra = {}) => ({ title, assignee, description: `about ${title}`, owns, ...extra });

// A team of Claude and Codex with a plan by Antigravity, from the owner's approval on. build(call, id, { session, builds }) answers for part id;
// look(call) gives a second look's verdict, or { reply } for anything else; answer(call) answers another part's question; guess(call) says why a check failed. Without wait it returns while the parts run.
export async function runTeam(tasks, build, { look = () => ({ verdict: 'ok' }), answer = () => ({ text: 'ok' }), arbiter = () => ({ text: 'could not' }), guess = () => ({ ok: false }), change, quotaOf, wait = true, ...body } = {}) {
  const { dataDir, buildsRoot } = tempRoom();
  const calls = [];
  const run = { calls, builds: [] };
  const runTurn = fakeRunTurn(async c => {
    if (c.stage === 'plan') return { text: json({ tasks }) };
    if (c.stage === 'finish') return { text: 'Done.' };
    if (c.stage === 'review') {
      const seen = await look(c);
      return seen.reply ?? { text: json(seen) };
    }
    if (c.stage === 'answer') return answer(c);
    if (c.stage === 'arbiter') return arbiter(c);
    if (c.stage === 'docs') return { text: 'ok' };
    if (!c.stage) return guess(c);
    if (c.stage !== 'build') throw new Error(c.stage);
    run.builds.push(c);
    c.emit(OPENING[c.agent](`talk-${calls.length}`));
    return build(c, Number(/task (\d+)/.exec(c.prompt)[1]), run);
  }, calls);
  const settings = testSettings(buildsRoot);
  const session = RoomSession.create({ dataDir, settings, runTurn },
    { project: 'team-app', task: 't', roles: { orchestrator: 'agy', coders: ['claude', 'codex'], reviewer: null }, team: true, ...body });
  Object.assign(run, { session, settings, runTurn });
  if (quotaOf) session.quotaOf = quotaOf;
  await session.kick();
  change?.(session);
  run.done = session.gate({ gate: 'plan', decision: 'approve' });
  if (wait) await run.done;
  return run;
}

export const json = value => `Here you go:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
