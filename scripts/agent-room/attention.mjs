import { splitProposal } from './memory.mjs';
import { AGENT_NAMES } from './prompts.mjs';

export const GATES = { 'gate-roles': 'roles', 'gate-plan': 'plan', 'gate-race': 'race', 'gate-result': 'result' };

export const names = ids => {
  const list = ids.map(id => AGENT_NAMES[id]);
  return list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list.at(-1)}` : list[0];
};

// The orchestrator's summary of a finished build. Sessions saved before it was kept have it as their last message.
export function closingSummary(state, transcript) {
  if (state.summary) return state.summary;
  const final = transcript.findLast(m => m.from === state.roles?.orchestrator);
  return final ? splitProposal(final.text).summary : null;
}

const question = state => {
  const asked = state.stage === 'build' && (state.questions ?? []).find(q => q.waiting);
  if (!asked || (state.pause && state.pause.kind !== 'question' && state.pause.kind !== 'rate-limit')) return null;
  const task = state.plan.tasks[asked.task - 1];
  return { kind: 'question', n: asked.n, task: task.id, summary: `${AGENT_NAMES[task.assignee]} asks about ${task.title}: ${asked.question}`, options: [], decisions: ['answer'] };
};

// What the owner is being asked, in words a voice assistant can read out; null while the agents work.
export function attention(state, transcript = []) {
  const asked = question(state);
  if (asked) return asked;
  if (state.pause) return { kind: 'pause', summary: state.pause.reason, options: [], decisions: ['retry', 'stop'] };
  const gate = GATES[state.stage];
  if (!gate || state.mode === 'debate') return null;
  if (gate === 'roles') {
    const { orchestrator, coders, reviewer } = state.roles;
    const summary = `${AGENT_NAMES[orchestrator]} orchestrates. ${names(coders)} ${coders.length > 1 ? 'code' : 'codes'}.${reviewer ? ` ${AGENT_NAMES[reviewer]} reviews.` : ''}`;
    return { kind: 'gate', gate, summary, options: state.roleOptions ?? [], decisions: ['approve', 'revise'] };
  }
  if (gate === 'plan') {
    const tasks = state.plan.tasks;
    const list = tasks.map((t, i) => `${i + 1}, ${t.title}, ${t.race ? 'raced by every coder' : `for ${AGENT_NAMES[t.assignee]}`}.`).join(' ');
    const summary = `The plan has ${tasks.length} task${tasks.length === 1 ? '' : 's'}. ${list}`;
    return { kind: 'gate', gate, summary, options: state.plan.options ?? [], decisions: ['approve', 'revise'] };
  }
  if (gate === 'race') {
    // Voice can only keep the judge's pick; picking another attempt needs the Hub page and its diffs.
    const task = state.plan.tasks.find(t => t.id === state.raceTask);
    const { pick, reason, pending } = task.raced;
    const rest = names(pending.attempts.map(a => a.agent).filter(a => a !== pick));
    const why = reason ? `: ${reason.replace(/\.$/, '')}.` : '.';
    const summary = `Task ${task.id}, ${task.title}, was raced. The judge picked ${AGENT_NAMES[pick]}'s attempt${why} ${rest} also passed. Approve keeps the judge's pick; pick another on the Hub page.`;
    return { kind: 'gate', gate, summary, options: [], decisions: ['approve'] };
  }
  const text = (closingSummary(state, transcript) ?? 'The work is finished.').replace(/\s+/g, ' ').trim();
  const cut = text.length > 400 ? `${text.slice(0, 397).trimEnd()}...` : text;
  const memory = state.memoryProposal ?? [];
  if (!state.repo) return { kind: 'gate', gate, summary: cut, options: [], decisions: ['accept', 'reject'], memory };
  const checks = state.check ? (state.plan?.tasks.every(t => t.status !== 'done' || t.check?.ok) ? ' Checks passed.' : ' Some checks failed.') : '';
  return { kind: 'gate', gate, summary: `The work is on branch ${state.repo.branch}.${checks} ${cut}`, options: [], decisions: ['merge', 'accept', 'reject'], memory };
}
