import { names } from './attention.mjs';
import { AGENT_IDS, extractJsonBlock } from './parse.mjs';

// How a task is worked on: by one AI, as a debate that builds nothing, or by a team that builds parts at once.
export const WAYS = ['one', 'debate', 'team'];

// Only words that stand on their own count, not a part of a sentence such as "a forum where users can debate this week's news".
const alone = (phrase, end = '') => new RegExp(String.raw`(?:^|[.,;!?)\n]|\s[-–—]\s)\s*(?:(?:please|and|then|let'?s)\s+)*(?:${phrase})(?:\s*(?=$|[.,;:!?(\n]|\s[-–—]\s)${end})`, 'i');
const PHRASES = {
  team: alone('(?:work|do (?:it|this)|build (?:it|this)) as a team', String.raw`|\s+(?:to|and|on)\s+`),
  debate: new RegExp(String.raw`${alone('debate (?:this|it)|let them debate').source}|^\s*debate(?=\s*:)`, 'i'),
  one: alone('just do (?:it|this)|with one ai'),
};

// The way the owner's own words name, with the task without those words; null when they name none, or more than one.
export function wayByRule(text) {
  if (text.includes('DECIDED IN A DEBATE')) return null;
  const named = WAYS.filter(way => PHRASES[way].test(text));
  if (named.length !== 1) return null;
  const { 0: words, index } = PHRASES[named[0]].exec(text);
  // The mark before the words belongs to the sentence before them.
  const before = (text.slice(0, index) + (/^[.!?)]/.test(words) ? words[0] : '')).replace(/[\s,;–—-]+$/, '');
  const after = text.slice(index + words.length);
  const line = words.startsWith('\n');
  const rest = !before || line || /[.!?)]$/.test(before) ? after.replace(/^[^\S\n]*[.,;:!?–—-]*[^\S\n]*/, '') : after;
  const gap = !before || !rest || /^[\s.,;:!?]/.test(rest) ? '' : line ? '\n' : ' ';
  return { way: named[0], text: `${before}${gap}${rest}`.trim(), why: 'You asked for it.' };
}

const choicePrompt = text => `Decide how a coding request should be worked on. Do not do the work, do not read files.
one: one AI does it. The default. Also when the steps depend on each other or touch the same files.
debate: a question or a choice that is costly to undo, with real options to weigh. Nothing is built. Never when the request says DECIDED IN A DEBATE.
team: the work splits into 2 or more parts that can be built at the same time in different files, each worth a coder of its own. For example a web shop with pages, an order API and an admin page.
When the request itself says how to work, do that. When unsure, pick one.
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
  if (AGENT_IDS.some(id => agents[id].state === 'checking')) return no('STILL_CHECKING', 'It is still being checked which AIs are ready. Try again in a moment.');
  const missing = AGENT_IDS.filter(id => agents[id].state !== 'ready');
  if (missing.length === AGENT_IDS.length) return no('AGENTS_NOT_READY', `No AI is ready. Sign in to at least one of ${names(AGENT_IDS)}.`);
  if (body?.mode === 'debate') {
    const wanted = Array.isArray(body.agents) ? AGENT_IDS.filter(id => body.agents.includes(id)) : AGENT_IDS;
    const gone = wanted.filter(id => missing.includes(id));
    return gone.length && wanted.length - gone.length < 2 ? no('DEBATE_NEEDS_TWO', `A debate needs two AIs. ${names(gone)} ${gone.length > 1 ? 'are' : 'is'} not ready.`) : { ok: true };
  }
  const { orchestrator, coders, reviewer } = body?.roles ?? {};
  const needed = missing.filter(id => id === orchestrator || id === reviewer || (Array.isArray(coders) && coders.includes(id)));
  return needed.length ? no('ROLE_NOT_READY', `${names(needed)} ${needed.length > 1 ? 'have roles' : 'has a role'} here but ${needed.length > 1 ? 'are' : 'is'} not ready.`) : { ok: true };
}
