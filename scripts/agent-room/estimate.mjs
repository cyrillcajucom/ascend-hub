// What a team's plan will take, before the owner approves it: which parts run together, how many turns, and a rough time and use
// from this PC's own finished builds.
const ENOUGH = 3; // finished builds; fewer say too little for a time

export function pastTurns(sessions) {
  const done = sessions.map(s => s.state).filter(s => s.mode !== 'debate' && s.stage === 'done' && s.turns > 0 && s.workMs > 0);
  const sum = (list, of) => list.reduce((total, x) => total + of(x), 0);
  const turns = sum(done, s => s.turns);
  const agents = [...new Set(done.flatMap(s => Object.keys(s.usage ?? {})))].filter(id => sum(done, s => s.usage?.[id]?.turns ?? 0) > 0);
  return {
    sessions: done.length,
    msPerTurn: turns ? Math.round(sum(done, s => s.workMs) / turns) : 0,
    tokensPerTurn: Object.fromEntries(agents.map(id => [id, Math.round(sum(done, s => s.usage?.[id]?.tokens ?? 0) / sum(done, s => s.usage?.[id]?.turns ?? 0))])),
  };
}

// The parts in steps that run together, as the pool would start them if all took equally long.
function stepsOf(tasks, size, coders) {
  const each = Math.ceil(size / coders.length);
  const steps = [];
  const done = new Set();
  while (done.size < tasks.length) {
    const step = [];
    for (const task of tasks) {
      if (step.length >= size) break;
      const same = step.filter(t => t.assignee === task.assignee).length;
      if (!done.has(task.id) && same < each && (task.after ?? []).every(id => done.has(id))) step.push(task);
    }
    if (!step.length) return steps; // a plan that waits for itself; the plan check refuses those
    step.forEach(t => done.add(t.id));
    steps.push(step.map(t => t.id));
  }
  return steps;
}

export function previewOf(tasks, { size, coders, past }) {
  const steps = stepsOf(tasks, size, coders);
  const view = { steps, turns: tasks.length * 2 + 1, minutes: null, tokens: null, builds: past.sessions };
  if (past.sessions < ENOUGH) return view;
  // At best every step takes as long as one part: its build and its second look. Questions and second tries come on top.
  const least = Math.max(1, Math.round((steps.length * 2 + 1) * past.msPerTurn / 60_000));
  const turns = {};
  for (const { assignee } of tasks) {
    const looker = coders.find(c => c !== assignee) ?? assignee;
    for (const agent of [assignee, looker]) turns[agent] = (turns[agent] ?? 0) + 1;
  }
  const known = Object.entries(turns).filter(([agent]) => past.tokensPerTurn[agent]);
  return { ...view, minutes: [least, least * 2], tokens: Object.fromEntries(known.map(([agent, n]) => [agent, n * past.tokensPerTurn[agent]])) };
}
