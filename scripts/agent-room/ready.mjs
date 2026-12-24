import { execFile } from 'node:child_process';
import { parseAgyUsage } from './quota.mjs';

// Whether an AI can work, without spending a turn on the question where that is possible.

// An AI that answered something this recently is believed when its tool says it is signed in.
const PROOF_MS = 24 * 60 * 60_000;

export function needsRealQuestion(provedAt, now = Date.now()) {
  const at = Date.parse(provedAt ?? '');
  return Number.isNaN(at) || now - at > PROOF_MS;
}

const runCommand = (command, args) => new Promise(resolve => {
  // `agy usage` takes 10 s, and more while all AIs start at once.
  execFile(command, args, { timeout: 60_000, windowsHide: true, encoding: 'utf8' }, (error, stdout) => resolve({ code: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout: stdout ?? '' }));
});

const ASK = { codex: ['login', 'status'], claude: ['auth', 'status'], agy: ['usage'] };

// Asks the AI's own tool whether it is signed in; no tokens. null when it does not clearly say yes: then only a real question tells.
export async function freeCheck(agentId, { agents }, run = runCommand) {
  const { command, prefixArgs, model } = agents[agentId];
  const { code, stdout } = await run(command, [...prefixArgs, ...ASK[agentId]]);
  if (code !== 0) return null;
  if (agentId !== 'agy') return { state: 'ready' };
  const quota = parseAgyUsage(stdout, model);
  return quota && { state: 'ready', quota };
}
