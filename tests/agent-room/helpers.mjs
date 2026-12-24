import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DEFAULT_MODELS } from '../../scripts/agent-room/models.mjs';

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

// respond({ agent, mode, stage, prompt, cwd, signal, emit }) -> { text, files?, ok?, aborted? } (may be async)
// emit(event) feeds a stream event to the session, like a CLI printing it mid-turn.
export function fakeRunTurn(respond, calls = []) {
  return async (invocation, { cwd, signal, timeoutMs, onEvent }) => {
    const agent = invocation.command.replace('fake-', '');
    const mode = invocation.args.some(a => ['workspace-write', 'acceptEdits', 'accept-edits'].includes(a)) ? 'edit' : 'read';
    const prompt = agent === 'agy' ? JSON.parse(invocation.stdin).message.content : invocation.stdin;
    const call = { agent, mode, stage: stageOf(prompt), prompt, cwd, timeoutMs, args: invocation.args };
    calls.push(call);
    const reply = await respond({ ...call, cwd, signal, emit: event => onEvent?.(event) });
    for (const [file, content] of Object.entries(reply.files ?? {})) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), content);
    }
    const ok = reply.ok ?? !reply.aborted;
    return { ok, text: reply.text ?? '', stderr: '', error: null, code: ok ? 0 : 1, timedOut: false, aborted: Boolean(reply.aborted), durationMs: 1 };
  };
}

export const json = value => `Here you go:\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
