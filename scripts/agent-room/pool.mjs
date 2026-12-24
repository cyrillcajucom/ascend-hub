// A team at work: every part runs in its own copy of the project, is checked there, and is merged the moment it is ready, so the
// next part can start. Only this loop merges, one part at a time, so the project folder only ever holds checked work.
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import { copyAttachments } from './attachments.mjs';
import { outside } from './parts.mjs';
import { validateVerdict } from './parse.mjs';
import { branchDiff, changedFiles, commitAll, commitFiles, conflictMarkers, createWorktree, finishWorktree, headCommit, linkDependencies, refreshCopy, resetTo, restoreFiles, rollback, sameTree, squashMerge, takeDependencies } from './project.mjs';
import { AGENT_NAMES } from './prompts.mjs';
import { openQuestion, raise, readAsk, settleQuestion } from './questions.mjs';
import { NEAR_FULL } from './quota.mjs';
import { installSkills } from './skills.mjs';
import { addTrouble, settleTroubles } from './trouble.mjs';

const TRIES = 2; // failed tries before another AI takes a part over, and before the owner is asked
const MAX_TALKS = 5; // messages in one round that ask for something instead of finishing it
const HELD = {}; // a round that ended without a result: paused, stopped, at a limit or waiting for the owner

const unfinished = task => task.status !== 'done' && task.status !== 'skipped';
const needsMet = (plan, task) => (task.after ?? []).every(id => !unfinished(plan.tasks[id - 1]));
const messageOf = task => `task-${task.id}: ${task.title}`;

// The coders that can take work now, the one with the most room left first.
const withRoom = (session, coders) => coders.filter(c => !session.resting(c) && session.fullness(c) < NEAR_FULL).sort((a, b) => session.fullness(a) - session.fullness(b));

// Who does this part now: its own AI, or another one with room when that one is at its limit. null: wait for a place or a limit.
function takerOf(session, task, free) {
  const own = task.assignee;
  const able = withRoom(session, session.state.roles.coders);
  if (able.includes(own)) return free(own) ? own : null;
  if (able.length) return able.find(free) ?? null;
  return !session.resting(own) && free(own) ? own : null;
}

// The parts that can start now: what they wait for is merged, and there is a place for them and for their AI.
export function startable(session, busy) {
  const { plan, roles } = session.state;
  const size = session.teamSize;
  const each = Math.ceil(size / roles.coders.length);
  const chosen = [];
  const free = agent => plan.tasks.filter(t => t.assignee === agent && (busy.has(t.id) || chosen.includes(t))).length < each;
  for (const task of plan.tasks) {
    if (busy.size + chosen.length >= size) break;
    if (busy.has(task.id) || !unfinished(task) || task.status === 'waiting' || !needsMet(plan, task)) continue;
    const agent = task.status === 'built' ? task.assignee : takerOf(session, task, free);
    if (!agent) continue;
    if (agent !== task.assignee) {
      session.say('room', `Task ${task.id} moved from ${AGENT_NAMES[task.assignee]}, which is at its limit, to ${AGENT_NAMES[agent]}.`, { task: task.id });
      task.assignee = agent;
    }
    chosen.push(task);
  }
  return chosen;
}

export async function runPool(session) {
  const { state } = session;
  const running = new Map();
  takeBack(session);
  for (;;) {
    if (session.canRun()) {
      const held = state.plan.tasks.find(t => t.held);
      if (held) session.pauseWith(held.held.reason, { ...held.held, task: held.id });
      else for (const task of startable(session, new Set(running.keys()))) running.set(task.id, work(session, task).catch(error => ({ error })).then(end => ({ task, end })));
    }
    if (!running.size) break;
    const resumes = state.plan.tasks.map(t => session.restsUntil(t.assignee) - Date.now()).filter(ms => ms > 0);
    const ended = await Promise.race([...running.values(), session.woken(Math.min(...resumes))]);
    if (!ended) continue;
    const { task, end } = ended;
    running.delete(task.id);
    if (task.status === 'running') task.status = 'pending';
    try {
      if (end.error) throw end.error;
      if (end.fail) await failed(session, task, end.fail, end);
      else if (end.ok && session.canRun()) await land(session, task);
    } catch (error) {
      // Never thrown on: the other parts are still at work.
      if (session.canRun()) {
        addTrouble(state, { kind: 'room', task: task.id, why: error.message });
        session.pauseWith(`Room error in task ${task.id}: ${error.message}`, { task: task.id });
      }
    }
    session.save();
  }
  if (session.canRun() && state.plan.tasks.some(unfinished)) waitForRoom(session);
}

// Nothing runs and nothing can start: the owner has a question to answer, or every AI that could work is at its limit.
function waitForRoom(session) {
  const { plan, roles, resting } = session.state;
  const asks = plan.tasks.find(t => t.status === 'waiting');
  const blocked = plan.tasks.some(t => unfinished(t) && t.status !== 'waiting' && needsMet(plan, t));
  if (asks && !blocked) return session.pauseWith(`Task ${asks.id} (${asks.title}) waits for your answer.`, { kind: 'question', task: asks.id });
  const [first] = roles.coders.filter(c => session.resting(c)).sort((a, b) => session.restsUntil(a) - session.restsUntil(b));
  if (first) session.waitForLimit(first, resting[first]);
  else session.pauseWith('No part can start. Go back to the plan, or stop.', { kind: 'nothing-ready' });
}

// The part's own copy of the project, on its own branch; the one it already has is used again, with everything in it.
function openCopy(session, task) {
  const { state } = session;
  const { projectDir } = state;
  if (task.copy && existsSync(task.copy.dir)) return task.copy;
  const place = join(session.settings.buildsRoot, 'worktrees', `${basename(projectDir)}-t${task.id}`);
  const branch = `room/par-${state.id.slice(-6)}-t${task.id}`;
  try { finishWorktree(projectDir, place, branch, null, 'reject'); } catch { /* nothing left over, or a program still holds the folder */ }
  let dir = place;
  for (let n = 2; existsSync(dir); n++) dir = `${place}-${n}`;
  const { base } = createWorktree(projectDir, dir, branch);
  task.copy = { dir, branch, base };
  session.save();
  linkDependencies(projectDir, dir);
  installSkills(session.dataDir, state.roleSets ?? [], dir);
  copyAttachments(projectDir, dir);
  return task.copy;
}

async function dropCopy(session, task) {
  const { dir, branch } = task.copy;
  await session.visited(task.id);
  delete task.copy;
  delete task.checked;
  delete task.conversation;
  for (let tries = 1; ; tries++) {
    try {
      return finishWorktree(session.state.projectDir, dir, branch, null, 'reject');
    } catch (error) {
      // Windows keeps a folder for a moment after the program that worked in it is gone.
      if (tries === 5) return session.say('room', `Could not remove the copy of task ${task.id} (${dir}): ${error.message}`, { task: task.id });
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }
}

// Ends every part that is still at work and removes all copies. For Stop and for going back.
export async function dropParts(session) {
  session.dropping = true;
  for (const controller of session.controllers) controller.abort();
  try {
    await session.loop;
    for (const task of session.state.plan?.tasks ?? []) {
      if (task.copy) await dropCopy(session, task);
      if (unfinished(task)) task.status = 'pending';
      delete task.held;
    }
    takeBack(session);
    for (const question of session.state.questions ?? []) if (!question.answer) Object.assign(question, { closed: true, waiting: undefined });
  } finally {
    session.dropping = false;
  }
}

// Kept on the part, so that two parts that need the owner at once are asked about one after the other.
function hold(task, kind, reason, extra = {}) {
  task.status = 'pending';
  task.held = { kind, reason, ...extra };
  return HELD;
}

// Who can look at a part before it is merged: any AI of this session but its author, the session's reviewer first, then by room left.
export function lookers(session, task) {
  const { reviewer } = session.state.roles;
  return session.agents.filter(a => a !== task.assignee && !session.resting(a))
    .sort((a, b) => (b === reviewer) - (a === reviewer) || session.fullness(a) - session.fullness(b));
}

// Another company's AI reads the change, and only the change. { ok }, { fail } or HELD; a part nobody else can look at is merged and says so.
async function secondLook(session, task, copy, head) {
  if (task.look?.head === head) return { ok: true };
  const { state } = session;
  const extra = {
    task, check: state.check, diff: branchDiff(copy.dir, copy.base, 20_000),
    look: { files: [...new Set((task.after ?? []).flatMap(id => state.plan.tasks[id - 1].files ?? []))].slice(0, 40), set: session.setIds.includes('code-reviewer') ? 'code-reviewer' : null },
  };
  for (const agent of lookers(session, task)) {
    const verdict = await session.jsonTurn(agent, session.prompt('review', agent, extra), 'second look', validateVerdict, [task.assignee], { cwd: copy.dir, side: true, task });
    if (!verdict && !session.canRun()) return HELD;
    if (!verdict) continue;
    if (verdict.verdict !== 'ok') {
      task.look = { agent, ok: false, notes: verdict.notes };
      return { fail: `${AGENT_NAMES[agent]} looked at it and found: ${verdict.notes || 'changes are needed'}`, kind: 'look', commit: head, base: copy.base };
    }
    task.look = { agent, ok: true, notes: verdict.notes, head };
    settleTroubles(state, task.id, ['look']);
    session.save();
    return { ok: true };
  }
  task.look = { skipped: 'no other AI could look at it', head };
  session.say('room', `Task ${task.id} is merged without a second look: no other AI could look at it.`, { task: task.id });
  return { ok: true };
}

// One round of a part in its copy: its AI works, then the checks, then the second look. A part that was already built goes on after that.
async function work(session, task) {
  const { state } = session;
  const copy = openCopy(session, task);
  if (task.status !== 'built') {
    const ended = await build(session, task, copy);
    if (ended) return ended;
  }
  settleTroubles(state, task.id, ['strays', 'empty']);
  if (!session.canRun()) return HELD;
  const head = headCommit(copy.dir);
  if (state.check && task.checked !== head) {
    const result = await session.runChecks(copy.dir, `task ${task.id} in its own copy`);
    if (result === null || session.dropping) return HELD;
    rollback(copy.dir); // what the checks left behind is nobody's work
    task.check = result;
    if (!result.ok) return { fail: `the checks failed (${state.check}):\n${result.output.slice(-3000)}`, kind: 'checks', run: result.run, commit: head, base: copy.base };
    settleTroubles(state, task.id, ['checks']);
    task.checked = head;
    session.say('room', `Task ${task.id}: checks passed in its own copy (${Math.round(result.ms / 1000)}s).`, { task: task.id });
    session.save();
  }
  if (!session.canRun()) return HELD;
  const look = await secondLook(session, task, copy, head);
  return look.ok && !session.canRun() ? HELD : look;
}

async function build(session, task, copy) {
  const { state } = session;
  const agent = task.assignee;
  // A round that stopped at a question goes on; anything else is a new one.
  if (!task.mid) {
    if ((task.rounds ?? 0) >= (state.limits?.rounds ?? Infinity) + (task.extraRounds ?? 0) && !(await session.keepGoing(task))) {
      return hold(task, 'rounds', `Task ${task.id} reached ${task.rounds} rounds. Retry allows one more.`);
    }
    if (task.refresh) {
      copy.base = refreshCopy(copy.dir, copy.base, headCommit(state.projectDir));
      delete task.refresh;
    }
    task.rounds = (task.rounds ?? 0) + 1;
    task.asked = 0;
    session.say('room', `Task ${task.id}: ${task.title} → ${AGENT_NAMES[agent]}`, { kind: 'assign', by: state.roles.orchestrator, to: [agent], task: task.id });
  }
  delete task.mid;
  task.status = 'running';
  session.save();
  for (let talks = 0; ; talks++) {
    const question = openQuestion(state, task);
    if (question && !(await settleQuestion(session, task, question))) {
      task.mid = true;
      return HELD;
    }
    const extra = { task, unfinished: changedFiles(copy.dir, copy.base).length > 0 };
    const resume = task.conversation?.agent === agent ? { id: task.conversation.id, prompt: session.prompt('build', agent, { ...extra, goOn: true }) } : null;
    delete task.ended;
    const text = await session.turn(agent, 'edit', session.prompt('build', agent, extra), 'editing', [state.roles.reviewer ?? state.roles.orchestrator],
      { cwd: copy.dir, side: true, task, resume });
    const { ended } = task;
    delete task.ended;
    if (text === null) {
      if (session.canRun() && !session.resting(agent)) return { fail: ended?.why ?? 'the turn failed', kind: ended?.kind ?? 'turn' };
      task.rounds -= 1;
      return HELD;
    }
    delete task.told;
    const ask = talks < MAX_TALKS ? readAsk(text, state.plan.tasks, task.id) : null;
    if (!ask) break;
    raise(session, task, ask);
  }
  const strays = task.owns ? outside(changedFiles(copy.dir, copy.base), task.owns) : [];
  if (strays.length && !task.strays) {
    addTrouble(state, { kind: 'strays', task: task.id, agent, why: `It changed files outside its part: ${listed(strays)}.`, files: strays });
    sendBack(session, task, strays);
    return HELD;
  }
  commitAll(copy.dir, messageOf(task));
  if (strays.length) {
    addTrouble(state, { kind: 'strays', task: task.id, agent, why: `It changed files outside its part again: ${listed(strays)}.`, files: strays });
    return hold(task, 'strays', `${AGENT_NAMES[agent]} changed files outside task ${task.id} (${task.title}) again: ${listed(strays)}.`, { files: strays });
  }
  if (!changedFiles(copy.dir, copy.base).length) return { fail: 'no changes were made', kind: 'empty' };
  task.status = 'built';
  session.save();
  return null;
}

const listed = files => (files.length > 20 ? `${files.slice(0, 20).join(', ')} and ${files.length - 20} more` : files.join(', '));

// Takes work outside the part out again; its AI gets the list and another round.
function sendBack(session, task, files) {
  restoreFiles(task.copy.dir, task.copy.base, files);
  commitAll(task.copy.dir, messageOf(task));
  task.strays = 1;
  task.status = 'pending';
  task.notes = `You changed files that are not part of your task: ${listed(files)}. The room put them back to how they were. Do your part without them; if another part must change something for you, say what you need.`;
  session.say('room', `Task ${task.id}: ${AGENT_NAMES[task.assignee]} changed files outside its part (${listed(files)}). They were put back, and the work goes back once.`, { task: task.id });
}

// A failed try. After two, another coder takes the part with the notes and the unfinished work; after two more, the owner is asked.
async function failed(session, task, reason, trouble) {
  task.status = 'pending';
  session.noteFailure(task, reason, trouble);
  if (task.attempts < TRIES) return;
  const others = session.state.roles.coders.filter(c => c !== task.assignee);
  const next = task.tried ? null : withRoom(session, others)[0] ?? others[0];
  if (next) return handOver(session, task, next, `after ${TRIES} failed tries`);
  if (session.canRun() && await session.keepGoing(task)) {
    task.attempts = TRIES - 1;
    return;
  }
  hold(task, 'stuck', `Task ${task.id} (${task.title}) is stuck: ${[...(task.tried ?? []).map(t => t.agent), task.assignee].map(a => AGENT_NAMES[a]).join(' and ')} failed ${TRIES} tries each. Retry gives ${AGENT_NAMES[task.assignee]} two more, or choose another AI.`);
}

export function handOver(session, task, agent, why) {
  session.say('room', `Task ${task.id} goes from ${AGENT_NAMES[task.assignee]} to ${AGENT_NAMES[agent]} ${why}, with the notes and the unfinished work.`, { kind: 'assign', by: session.state.roles.orchestrator, to: [agent], task: task.id });
  task.tried = [...(task.tried ?? []), { agent: task.assignee, failures: task.failures ?? [] }];
  Object.assign(task, { assignee: agent, attempts: 0, rounds: 0, notes: '', failures: [] });
  delete task.conversation;
  delete task.strays;
  delete task.mid;
}

// The owner's answer to a pause about one part.
export function settle(session, task, action, { kind, files }) {
  delete task.held;
  if (action === 'allow') {
    task.owns = [...task.owns, ...files];
    task.status = 'built';
    session.say('room', `Owner allowed ${listed(files)} in task ${task.id}.`, { task: task.id });
  } else if (kind === 'strays') sendBack(session, task, files);
  else if (kind === 'stuck') Object.assign(task, { attempts: 0, rounds: 0 });
}

// Undoes the merge that nobody finished judging: it was refused, the session paused, or Hub was closed in it.
function takeBack(session) {
  const { projectDir, plan } = session.state;
  for (const task of plan?.tasks ?? []) {
    if (!task.landing) continue;
    rollback(projectDir);
    resetTo(projectDir, task.landing);
    delete task.landing;
    Object.assign(task, { commit: null, passed: [] });
    // The project has the packages by now; the part still needs them.
    if (task.copy && existsSync(task.copy.dir)) linkDependencies(projectDir, task.copy.dir);
  }
}

// Merges one part as a single commit and checks the result, unless it is exactly what was checked in the copy. Any failure undoes this merge only.
async function land(session, task) {
  const { state } = session;
  const { projectDir } = state;
  const { dir, branch } = task.copy;
  rollback(projectDir);
  const before = headCommit(projectDir);
  const undo = () => takeBack(session);
  task.landing = before;
  session.save();
  const refuse = (reason, trouble) => {
    const commit = task.commit ?? headCommit(dir);
    undo();
    task.refresh = true;
    return failed(session, task, reason, { commit, base: before, ...trouble });
  };
  const merged = squashMerge(projectDir, branch, messageOf(task), { keepConflict: true });
  if (merged.conflict) {
    const solved = await arbitrate(session, task, merged.conflict, before);
    if (!solved) return undo();
    if (!solved.commit) return refuse(`its changes conflict with work merged before it (${merged.conflict.join(', ')}) and ${solved.why}. Redo it on top of the current code.`, { kind: 'conflict', files: merged.conflict });
    merged.commit = solved.commit;
  }
  if (!merged.commit) return refuse('nothing was left to merge', { kind: 'empty', commit: null });
  settleTroubles(state, task.id, ['conflict']);
  task.commit = merged.commit;
  session.say('room', `Merged task ${task.id} as ${task.commit} "${messageOf(task)}".`, { task: task.id });
  takeDependencies(dir, projectDir);
  if (state.check && !sameTree(projectDir, 'HEAD', branch)) {
    const result = await session.runChecks(projectDir, `task ${task.id} after merging`);
    if (result === null || session.dropping) return undo();
    task.check = result;
    if (!result.ok) return refuse(`the checks failed after merging (${state.check}):\n${result.output.slice(-3000)}`, { kind: 'checks', run: result.run });
    session.say('room', `Checks passed after merging task ${task.id} (${Math.round(result.ms / 1000)}s).`, { task: task.id });
  }
  if (!(await session.measure(task))) return undo();
  const review = await session.runReviews(task);
  if (!review) return undo();
  if (!review.ok) return refuse(review.notes, { kind: 'review' });
  state.landed = (state.landed ?? 0) + 1;
  delete task.landing;
  Object.assign(task, { status: 'done', before, landed: state.landed, files: commitFiles(projectDir, before) });
  session.save();
  await dropCopy(session, task);
}

// One turn for the part's own AI when its merge conflicts: it solves the markers in place, and the checks and reviews that follow
// judge the result. { commit }, { why } when it did not solve it, or null when the session paused or stopped.
async function arbitrate(session, task, files, before) {
  const { projectDir, roles } = session.state;
  const agent = task.assignee;
  session.say('room', `Task ${task.id} conflicts with work merged before it (${files.join(', ')}). ${AGENT_NAMES[agent]} gets one turn to resolve it.`,
    { kind: 'assign', by: roles.orchestrator, to: [agent], task: task.id });
  const text = await session.turn(agent, 'edit', session.prompt('arbiter', agent, { task, files }), 'resolving a conflict', [], { task });
  if (text === null) return null;
  const left = conflictMarkers(projectDir, files);
  if (left.length) return { why: `the arbiter left conflict markers in ${left.join(', ')}` };
  // Codex and Antigravity may commit themselves; that commit is the resolution.
  const commit = commitAll(projectDir, messageOf(task)) ?? (headCommit(projectDir) !== before ? headCommit(projectDir) : null);
  if (!commit) return { why: 'the arbiter left nothing to commit' };
  session.say('room', `${AGENT_NAMES[agent]} resolved the conflict in ${files.join(', ')}.`, { task: task.id });
  return { commit };
}
