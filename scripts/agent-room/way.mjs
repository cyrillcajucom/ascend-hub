import { AGENT_IDS, extractJsonBlock } from './parse.mjs';
import { AGENT_NAMES } from './prompts.mjs';

// How a task is worked on: by one AI, as a debate that builds nothing, or by a team that builds parts at once.
export const WAYS = ['one', 'debate', 'team'];

const NOT = String.raw`(?<!\b(?:do not|don'?t|not|never)\s+)`;
const PHRASES = {
  team: new RegExp(String.raw`${NOT}\b(?:please\s+)?(?:work|do (?:it|this)|build (?:it|this))\s+as a team\b`, 'i'),
  debate: new RegExp(String.raw`${NOT}\b(?:please\s+)?(?:debate (?:this|it)\b|let them debate\b)|^\s*debate\s*:`, 'i'),
  one: new RegExp(String.raw`${NOT}\b(?:just do (?:it|this)|with one ai)\b`, 'i'),
};

// The way the owner's own words name, with the task without those words; null when they name none, or more than one.
export function wayByRule(text) {
  const named = WAYS.filter(way => PHRASES[way].test(text));
  if (named.length !== 1) return null;
  const rest = text.replace(PHRASES[named[0]], ' ').replace(/\s+/g, ' ').replace(/ ?([,;:.])(?: ?[,;:.])+/g, '$1').replace(/ ([,;:.?!])/g, '$1');
  return { way: named[0], text: rest.replace(/^[\s,;:.-]+|[\s,;:-]+$/g, ''), why: 'You asked for it.' };
}

const choicePrompt = text => `Decide how a coding request should be worked on. Do not do the work, do not read files.
one: one AI does it. The default. Also when the steps depend on each other or touch the same files.
debate: a question or a choice that is costly to undo, with real options to weigh. Nothing is built.
team: the work splits into 2 or more parts that can be built at the same time in different files, each worth a coder of its own. For example a web shop with pages, an order API and an admin page.
When unsure, pick one.
REQUEST: ${text}
Reply with only one fenced json block:
\`\`\`json
{"way": "one", "why": "one short sentence", "parts": []}
\`\`\`
parts: for team only, 2 to 6 short part names.`;

const line = (value, max) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

// run(prompt): one short read-only turn, { text } or null. Without a clear answer one AI starts: that is the least to undo.
export async function decideWay(text, run) {
  const said = wayByRule(text);
  if (said) return { ...said, parts: [] };
  const answer = await Promise.resolve().then(() => run(choicePrompt(text.slice(0, 4000)))).catch(() => null);
  const { value } = extractJsonBlock(answer?.text ?? '');
  const parts = (Array.isArray(value?.parts) ? value.parts : []).map(p => line(p, 60)).filter(Boolean).slice(0, 6);
  if (!WAYS.includes(value?.way) || (value.way === 'team' && parts.length < 2)) return { way: 'one', text, why: 'It was not clear, so one AI does it.', parts: [] };
  return { way: value.way, text, why: line(value.why, 200), parts: value.way === 'team' ? parts : [] };
}

// ready: the AIs that can work, the one with the most room left first. It leads.
export function rolesForWay(way, ready) {
  if (!ready.length) return null;
  const [lead] = ready;
  return { roles: { orchestrator: lead, coders: way === 'team' ? [...ready] : [lead], reviewer: null }, team: way === 'team' };
}

// Whether a session can start with the AIs that are there. agents: { [id]: { state } }.
export function canStart(body, agents) {
  const no = (code, message) => ({ ok: false, code, message });
  if (AGENT_IDS.some(id => agents[id].state === 'checking')) return no('STILL_CHECKING', 'Hub is still checking which AIs are ready. Try again in a moment.');
  const missing = AGENT_IDS.filter(id => agents[id].state !== 'ready');
  if (missing.length === AGENT_IDS.length) return no('AGENTS_NOT_READY', 'No AI is ready. Sign in to at least one of Codex, Claude and Antigravity.');
  if (body?.mode === 'debate') return AGENT_IDS.length - missing.length < 2 ? no('DEBATE_NEEDS_TWO', `A debate needs two AIs. ${names(missing)} ${missing.length > 1 ? 'are' : 'is'} not ready.`) : { ok: true };
  const { orchestrator, coders, reviewer } = body?.roles ?? {};
  const needed = missing.filter(id => id === orchestrator || id === reviewer || (Array.isArray(coders) && coders.includes(id)));
  return needed.length ? no('ROLE_NOT_READY', `${names(needed)} ${needed.length > 1 ? 'have roles' : 'has a role'} here but ${needed.length > 1 ? 'are' : 'is'} not ready.`) : { ok: true };
}

export const names = ids => ids.map(id => AGENT_NAMES[id]).join(' and ');
