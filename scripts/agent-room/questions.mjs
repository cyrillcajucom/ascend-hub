// Parts of a team ask while they work: each other, or the owner. The Executive answers for the owner when their notes already do.
// Only the part that asks waits; what was answered goes into its prompt and into that of the part that promised it.
import { existsSync } from 'node:fs';
import { extractJsonBlock } from './parse.mjs';
import { AGENT_NAMES } from './prompts.mjs';

export const MAX_ASKS = 2; // for each part in each round
export const MAX_ANSWER = 2000;
const MAX_QUESTION = 1000;

// What an AI's message asks for: { to: part number | 'owner', question }, { error } for a question nobody can answer, or null.
export function readAsk(text, tasks, self) {
  const block = extractJsonBlock(text);
  const ask = block.ok ? block.value?.ask : undefined;
  if (ask === undefined) {
    return /\{\s*"ask"\s*:/.test(text) ? { error: 'Your question could not be read. Write it on one line in a ```json block, for example {"ask": {"to": 2, "question": "…"}}. If you need no answer any more, finish your part.' } : null;
  }
  const question = typeof ask?.question === 'string' ? ask.question.trim() : '';
  if (!question) return { error: 'Your ask had no question in it. Write {"ask": {"to": 2, "question": "…"}}.' };
  const to = /^\d+$/.test(ask.to) ? Number(ask.to) : ask.to;
  if (to !== 'owner' && (to === self || !tasks.some(t => t.id === to))) {
    return { error: `Nobody can answer that: "to" is "owner" or the number of another part: ${tasks.filter(t => t.id !== self).map(t => `part ${t.id}, ${t.title}`).join('; ') || 'there is none'}.` };
  }
  return { to, question: question.slice(0, MAX_QUESTION) };
}

// The question this part still needs an answer to.
export const openQuestion = (state, task) => (state.questions ?? []).find(q => q.task === task.id && !q.answer && !q.closed);

// Records what a part asks, or what it is told instead.
export function raise(session, task, ask) {
  const { state } = session;
  if (ask.error) task.told = ask.error;
  else if ((task.asked ?? 0) >= MAX_ASKS) task.told = `You already asked ${MAX_ASKS} questions in this round. Decide yourself and write your assumption in the summary.`;
  else {
    task.asked = (task.asked ?? 0) + 1;
    const n = (state.questions ?? []).length + 1;
    state.questions = [...(state.questions ?? []), { n, task: task.id, to: ask.to, question: ask.question, answer: null, by: null, at: new Date().toISOString() }];
    const target = ask.to === 'owner' ? null : state.plan.tasks[ask.to - 1];
    const whom = target ? `part ${ask.to}, ${target.title}` : 'the owner';
    session.say('room', `${AGENT_NAMES[task.assignee]} (task ${task.id}) asks ${whom}: ${ask.question}`, { kind: 'ask', by: task.assignee, to: target ? [target.assignee] : [], task: task.id, ask: n });
  }
}

export function take(question, answer, by) {
  delete question.waiting;
  Object.assign(question, { answer, by, answeredAt: new Date().toISOString() });
}

// False when the part has to wait: for the owner, or because the session paused or stopped.
export async function settleQuestion(session, task, question) {
  const { state } = session;
  if (!session.canRun() || session.dropping) return false;
  if (question.to !== 'owner') return askPart(session, task, question);
  if (!question.waiting) {
    const known = await fromNotes(session, question);
    if (state.stage !== 'build' || session.dropping) return false;
    if (known) {
      take(question, known, 'executive');
      session.say('room', `The Executive answered task ${task.id} from your notes: ${known}`, { task: task.id, ask: question.n });
      return true;
    }
    question.waiting = true;
  }
  task.status = 'waiting';
  session.save();
  return false;
}

async function fromNotes(session, { question }) {
  const { state } = session;
  const controller = new AbortController();
  session.controllers.add(controller);
  try {
    return await session.askExecutive?.({ question, repo: state.repo?.dir ?? state.projectDir, agents: session.agents, signal: controller.signal }) ?? null;
  } catch {
    return null; // then the owner is asked
  } finally {
    session.controllers.delete(controller);
  }
}

// The other part's AI answers in a turn of its own, also while it works; when it cannot, the next AI does.
async function askPart(session, task, question) {
  const { state } = session;
  const target = state.plan.tasks[question.to - 1];
  const others = session.agents.filter(a => a !== target.assignee)
    .sort((a, b) => (a === task.assignee) - (b === task.assignee) || session.fullness(a) - session.fullness(b));
  for (const agent of [target.assignee, ...others].filter(a => !session.resting(a))) {
    const copy = target.copy && existsSync(target.copy.dir) ? target.copy.dir : null;
    const work = session.turn(agent, 'read', session.prompt('answer', agent, { task, target, question: question.question }), `answering task ${task.id}`, [task.assignee],
      { cwd: copy ?? state.projectDir, side: true, task, ask: question.n });
    const text = await (copy ? session.visit(target.id, work) : work);
    delete task.blocked;
    if (text?.trim()) {
      take(question, text.trim().slice(0, MAX_ANSWER), agent);
      session.save();
      return true;
    }
    if (!session.canRun()) return false;
  }
  take(question, 'Nobody could answer this now. Decide yourself and write your assumption in the summary.', null);
  session.say('room', `Nobody could answer task ${task.id} now, so it decides itself.`, { task: task.id, ask: question.n });
  return true;
}
