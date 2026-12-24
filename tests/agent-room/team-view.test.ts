import assert from "node:assert/strict";
import test from "node:test";
import { buildDraft, chatLines, previewLines, teamBoard } from "../../app/room/team-view";
import type { Message, PlanTask, SessionView } from "../../app/room/room-types";

const t = (s: number) => new Date(Date.UTC(2026, 11, 24, 8, 0, s)).toISOString();
const now = Date.parse(t(100));
const task = (id: number, title: string, patch: Partial<PlanTask> = {}): PlanTask =>
  ({ id, title, assignee: "claude", description: "d", status: "pending", attempts: 0, commit: null, notes: "", ...patch });
const msg = (seq: number, text: string, extra: Partial<Message> = {}): Message => ({ seq, at: t(seq), from: "room", text, ...extra });

const session = {
  id: "s1", mode: "build", project: "app", projectDir: "D:/b/app", task: "t", stage: "build", team: { size: 3 },
  roles: { orchestrator: "codex", coders: ["codex", "claude", "agy"], reviewer: null },
  plan: { tasks: [
    task(1, "UI", { status: "running" }),
    task(2, "Controls", { status: "running", assignee: "codex" }),
    task(3, "3D", { status: "waiting", assignee: "agy" }),
    task(4, "Data", { status: "built", look: { agent: "codex", ok: true, notes: "" } }),
    task(5, "Join", { after: [1, 4] }),
    task(6, "Connections", { status: "done", commit: "abc1234" }),
  ] },
  working: [{ task: 1, agent: "claude", activity: "editing", since: t(40) }],
  questions: [
    { n: 1, task: 2, to: 3, question: "How big is the canvas?", answer: null, by: null, at: t(50) },
    { n: 2, task: 3, to: "owner", question: "Real sizes?", answer: null, by: null, at: t(55), waiting: true },
    { n: 3, task: 1, to: "owner", question: "Old?", answer: "Yes", by: "owner", at: t(30), answeredAt: t(35) },
  ],
  pause: null, active: null,
  transcript: [msg(1, "Task 1: UI → Claude", { kind: "assign", by: "codex", to: ["claude"], task: 1 }), msg(2, "Merged task 6.\nmore", { task: 6 }), msg(3, "A note for all")],
} as unknown as SessionView;
const only = (patch: Partial<PlanTask>, extra: Partial<SessionView> = {}) =>
  teamBoard({ ...session, working: [], questions: [], ...extra, plan: { tasks: [task(1, "UI", patch)] } } as SessionView, now)[0].state;

test("the board says in plain words what each part is doing", () => {
  assert.deepEqual(teamBoard({ ...session, plan: { tasks: session.plan!.tasks.map(p => (p.id === 5 ? { ...p, after: [1] } : p)) } }, now).map(p => p.state),
    ["Working", "Asked 3D a question", "Waiting for you", "Ready to merge", "Waits for UI", "Done"]);
  const [ui, , , data, join, connections] = teamBoard(session, now);
  assert.equal(join.state, "Waits for UI and Data");
  assert.deepEqual([ui.last, ui.since, connections.last], ["Task 1: UI → Claude", t(40), "Merged task 6."]);
  assert.match(data.look ?? "", /Codex/);
  assert.equal(ui.look, null);
});

test("the board tells a second look, checks, limits, held and stopped parts apart", () => {
  assert.equal(only({ status: "built" }, { working: [{ task: 1, agent: "agy", activity: "second look", since: t(1) }] }), "Antigravity looks at it");
  assert.equal(only({ status: "built" }, { checking: { label: "task 1 in its own copy", since: t(1) } }), "Checks are running");
  assert.equal(only({}, { resting: { claude: new Date(now + 60_000).toISOString() } }), "Waits for Claude's limit");
  assert.equal(only({}, { resting: { claude: new Date(now - 60_000).toISOString() } }), "Waits for a place");
  assert.equal(only({ held: { kind: "stuck", reason: "x" } }), "Waiting for you");
  assert.equal(only({ status: "skipped" }), "Skipped");
  assert.equal(only({ rounds: 1, notes: "the checks failed" }), "Goes on with changes");
  assert.equal(only({}, { stage: "stopped" }), "Not built");
  assert.equal(only({ status: "running" }, { questions: [{ n: 1, task: 1, to: "owner", question: "q", answer: null, by: null, at: t(1) }] }), "The Executive checks your notes");
});

test("a second look that was not possible or found something is said", () => {
  const look = (value: unknown) => teamBoard({ ...session, plan: { tasks: [task(1, "UI", { look: value as PlanTask["look"] })] } } as SessionView, now)[0].look;
  assert.equal(look({ skipped: "no other AI could look at it", head: "x" }), "No second look: no other AI could look at it");
  assert.equal(look({ agent: "codex", ok: false, notes: "Escape the name." }), "Codex asked for changes: Escape the name.");
  assert.equal(look({ agent: "codex", ok: true, notes: "" }), "Codex found nothing to change");
});

test("the preview says what runs together, how long it may take and what it uses", () => {
  const plan = { tasks: session.plan!.tasks.slice(0, 4), preview: { steps: [[1], [2, 3], [4]], turns: 9, minutes: [14, 28] as [number, number], tokens: { codex: 300_000, claude: 90_000 }, builds: 5, room: "Codex 64%, Claude 41%" } };
  assert.deepEqual(previewLines(plan), [
    "First UI. Then together: Controls, 3D. Then Data.",
    "About 14 to 28 minutes and 9 turns, from your last 5 builds.",
    "About 300k tokens for Codex and 90k for Claude.",
    "Room left: Codex 64%, Claude 41%.",
  ]);
  assert.deepEqual(previewLines({ tasks: plan.tasks, preview: { steps: [[1, 2]], turns: 5, minutes: null, tokens: null, builds: 1, room: "" } }), [
    "Together: UI, Controls.",
    "About 5 turns. A time needs three finished builds to go by.",
  ]);
  assert.deepEqual(previewLines({ tasks: plan.tasks }), []);
});

test("a debate becomes a build request with its recommendation", () => {
  const debate = { id: "d", mode: "debate", task: "SQLite or Supabase?", stage: "done", transcript: [], answer: "## Where they agree\nBoth work.\n\n## Recommendation\nUse SQLite. It is local.\n" } as unknown as SessionView;
  const text = buildDraft(debate);
  assert.ok(text.startsWith(debate.task));
  assert.match(text, /DECIDED IN A DEBATE:\nUse SQLite/);
  assert.doesNotMatch(text, /Where they agree/);
  assert.ok(text.length <= 4000);
  const long = buildDraft({ ...debate, task: "q".repeat(3990), answer: "Use SQLite. ".repeat(900) });
  assert.ok(long.length <= 4000);
  assert.match(long, /DECIDED IN A DEBATE:\nUse SQLite/, "a long question leaves room for the decision");
});

test("the chat shows an answer under its question, also when others spoke in between", () => {
  const lines = chatLines([
    msg(1, "How big?", { kind: "ask", by: "claude", to: ["agy"], task: 1, ask: 1 }),
    msg(2, "busy", { from: "codex", task: 2 }),
    msg(3, "1200 by 675", { from: "agy", to: ["claude"], task: 1, ask: 1 }),
    msg(4, "An answer to a question that is no longer shown", { from: "agy", ask: 9 }),
  ]);
  assert.deepEqual(lines.map(l => [l.message.seq, l.answers.map(a => a.seq)]), [[1, [3]], [2, []], [4, []]]);
});
