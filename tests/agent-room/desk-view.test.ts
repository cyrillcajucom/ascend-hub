import assert from "node:assert/strict";
import test from "node:test";
import type { DeskAction, DeskMessage, DeskPath, Reminder } from "../../app/desk/desk-types";
import { answeredBy, chipText, EXECUTIVE, laterReminders, mapLayout, mixName, needsYou, treeOf, unanswered, whenWords } from "../../app/desk/desk-view";

const path = (id: string, over: Partial<DeskPath> = {}): DeskPath => ({
  id, name: id, kind: "path", parent: null, looks: [], agents: ["codex", "claude", "agy"], repo: null, tracker: null, archived: false, createdAt: "", readers: [], waiting: 0, due: 0, thinking: null, ...over,
});
const base: DeskMessage = { id: "m", at: "", from: "codex", text: "hi", level: "quick", auto: true, model: "gpt-5.6-luna" };

test("the line under an answer says who answered and why not the first choice", () => {
  assert.equal(answeredBy(base), "Codex, quick (picked by Auto)");
  assert.equal(answeredBy({ ...base, auto: false, level: "hard" }), "Codex, hard");
  const tried = (why: string) => answeredBy({ ...base, tried: [{ agent: "agy", model: "x", why }] });
  assert.equal(tried("at its limit"), "Codex, quick (picked by Auto). Gemini was at its limit.");
  assert.equal(tried("not installed"), "Codex, quick (picked by Auto). Gemini is not installed.");
  assert.equal(tried("not signed in"), "Codex, quick (picked by Auto). Gemini is not signed in.");
  assert.equal(tried("asked for a stronger model"), "Codex, quick (picked by Auto). Gemini asked for a stronger model.");
  assert.equal(tried("model not found."), "Codex, quick (picked by Auto). Gemini failed: model not found.");
  assert.equal(answeredBy({ ...base, tried: [{ agent: "agy", model: "x", why: "timed out" }, { agent: "claude", model: "y", why: "gave no answer" }] }),
    "Codex, quick (picked by Auto). Gemini timed out. Claude gave no answer.");
});

test("a saved answer says from when it is and to which question", () => {
  const saved = { at: "2026-12-03T10:00:00Z", question: "What is a thread?", path: "tasks" };
  assert.equal(answeredBy({ ...base, saved }), "Saved answer from 3 December to “What is a thread?”.");
  assert.match(answeredBy({ ...base, saved: { ...saved, question: "x".repeat(200) } }), /“x{80}…”\.$/);
});

test("when nobody answered, the line only says what each AI did", () => {
  assert.equal(answeredBy({ ...base, from: "hub", failed: true, tried: [{ agent: "claude", model: "y", why: "not installed" }] }), "Claude is not installed.");
  assert.equal(answeredBy({ ...base, from: "hub", failed: true }), "");
});

test("the tree has sub paths under their main path, with mixes and archived paths apart", () => {
  assert.deepEqual(treeOf([]), { mains: [], mixes: [], archived: [] });
  const [work, tasks, projects, hub, notes, mix, old] = [path("work"), path("tasks", { parent: "work" }), path("projects"), path("hub", { parent: "projects" }),
    path("notes", { parent: "work" }), path("mix", { kind: "mix", looks: ["tasks", "hub"] }), path("old", { archived: true })];
  const tree = treeOf([work, tasks, projects, hub, notes, mix, old]);
  assert.deepEqual(tree.mains, [{ path: work, subs: [tasks, notes] }, { path: projects, subs: [hub] }]);
  assert.deepEqual(tree.mixes, [mix]);
  assert.deepEqual(tree.archived, [old]);
});

test("a sub path whose main path is missing is still shown", () => {
  const lost = path("lost", { parent: "gone" });
  assert.deepEqual(treeOf([lost]).mains, [{ path: lost, subs: [] }]);
});

test("a question is unanswered only when nobody is on it", () => {
  const you: DeskMessage = { id: "1", at: "", from: "you", text: "hi" };
  const failed: DeskMessage = { ...base, from: "hub", failed: true };
  const thinking = { since: "", agent: null };
  assert.equal(unanswered([], null), false);
  assert.equal(unanswered([you], null), true);
  assert.equal(unanswered([you], thinking), false);
  assert.equal(unanswered([you, failed], null), true);
  assert.equal(unanswered([you, failed], thinking), false);
  assert.equal(unanswered([you, base], null), false);
});

test("the map places every active path without overlaps and draws what belongs and what looks", () => {
  const paths = [path("work"), path("tasks", { parent: "work" }), path("projects"), path("hub", { parent: "projects", looks: ["tasks", "old"] }),
    path("mix", { kind: "mix", looks: ["work", "hub"] }), path("old", { archived: true })];
  const { boxes, lines, width, height } = mapLayout(paths);
  assert.deepEqual(boxes.map(b => b.id).sort(), ["hub", "mix", "projects", "tasks", "work"]);
  for (const a of boxes) {
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + 164 <= width && a.y + 46 <= height, `${a.id} is inside the map`);
    for (const b of boxes) if (a !== b) assert.ok(Math.abs(a.x - b.x) >= 164 || Math.abs(a.y - b.y) >= 46, `${a.id} and ${b.id} do not overlap`);
  }
  assert.deepEqual(lines, [
    { from: "tasks", to: "work", kind: "belongs" }, { from: "hub", to: "projects", kind: "belongs" },
    { from: "hub", to: "tasks", kind: "looks" }, { from: "mix", to: "work", kind: "looks" }, { from: "mix", to: "hub", kind: "looks" },
  ]);
  assert.deepEqual(mapLayout([]).boxes, []);
});

test("many paths still do not overlap on the map", () => {
  const paths = Array.from({ length: 6 }, (_, m) => [path(`m${m}`), ...Array.from({ length: m }, (_, s) => path(`m${m}s${s}`, { parent: `m${m}` }))]).flat();
  const { boxes } = mapLayout([...paths, ...[0, 1, 2].map(n => path(`x${n}`, { kind: "mix", looks: ["m0", "m1"] }))]);
  assert.equal(boxes.length, 24);
  for (const a of boxes) for (const b of boxes) if (a !== b) assert.ok(Math.abs(a.x - b.x) >= 164 || Math.abs(a.y - b.y) >= 46, `${a.id} and ${b.id}`);
});

test("a mix is named after its paths, within the 40 characters a name may have", () => {
  assert.equal(mixName(["Work", "Hub"]), "Work + Hub");
  const long = mixName(["A rather long first path", "Second path", "Third"]);
  assert.equal(long, "A rather long first path + Second path", "no loose plus at the cut");
  assert.ok(long.length <= 40);
});

const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

test("a time is said the way people say it", () => {
  const now = at(24, 15, 30);
  const said = (d: Date, late = false) => whenWords({ at: d.toISOString(), late }, now);
  assert.equal(said(at(24, 16)), "today 16:00");
  assert.equal(said(at(25, 9)), "tomorrow 09:00");
  assert.equal(said(at(26, 16, 5)), "Sat 26 Dec 16:05");
  assert.equal(said(at(21, 8), true), "late, Mon 21 Dec 08:00");
  assert.equal(said(at(24, 15, 29)), "today 15:29", "late is only what Hub noticed late, such as with the PC off");
});

test("every kind of action says what it did or wants to do", () => {
  const now = at(24, 15);
  const chip = (action: Partial<DeskAction>) => {
    const { label, text } = chipText({ n: 1, type: "note", text: "x", state: "done", ...action }, now);
    return `${label} ${text}`;
  };
  assert.equal(chip({}), "Noted: x");
  assert.equal(chip({ type: "task" }), "Task: x");
  assert.equal(chip({ type: "bug" }), "Bug: x");
  assert.equal(chip({ type: "done" }), "Done: x");
  assert.equal(chip({ type: "remind", at: at(25, 9).toISOString(), repeat: "once" }), "Reminder: x, tomorrow 09:00");
  assert.equal(chip({ type: "remind", at: at(25, 9).toISOString(), repeat: "weekdays" }), "Reminder: x, tomorrow 09:00, then every weekday");
  assert.equal(chip({ type: "remind", at: at(21, 8).toISOString(), repeat: "once" }), "Reminder: x, Mon 21 Dec 08:00", "an old message is not late");
  assert.equal(chip({ type: "log", tracker: "calories", text: "rice and egg, 450 kcal", values: { what: "rice and egg", kcal: 450 }, estimate: true }), "Eaten: rice and egg, about 450 kcal (estimate)");
  assert.equal(chip({ type: "log", tracker: "calories", text: "rice, 450 kcal", values: { what: "rice", kcal: 450 } }), "Eaten: rice, 450 kcal");
  assert.equal(chip({ type: "log", tracker: "calories", text: "water, 500 ml", values: { ml: 500 } }), "Logged: water, 500 ml");
  assert.equal(chip({ type: "log", tracker: "weight", text: "70 kg", values: { kg: 70 } }), "Logged: 70 kg");
  assert.equal(chip({ type: "correct", text: "rice, 500 kcal" }), "Corrected: rice, 500 kcal");
  assert.equal(chip({ type: "new-path", state: "waiting" }), "New path? x");
  assert.equal(chip({ type: "new-path", state: "accepted" }), "Created the path x");
  assert.equal(chip({ type: "ask", agent: "agy", state: "waiting" }), "Ask Gemini? x");
  assert.equal(chip({ type: "ask", agent: "codex", state: "accepted" }), "Asked Codex: x");
  assert.equal(chip({ type: "handoff", state: "waiting" }), "Send this message? x");
  assert.equal(chip({ type: "handoff" }), "Sent: x");
  assert.equal(chip({ type: "start", mode: "debate", state: "waiting" }), "Start a debate? x");
  assert.equal(chip({ type: "start", mode: "build", state: "waiting" }), "Start a build? x");
  assert.equal(chip({ type: "start", mode: "build", state: "accepted" }), "Build: x");
  assert.equal(chip({ type: "start", mode: "debate", state: "undone" }), "Debate: x");
});

test("a path's number counts what is due and what waits", () => {
  assert.equal(needsYou(path("a", { waiting: 2, due: 1 })), 3);
});

test("the Executive is never in the tree or on the map", () => {
  const paths = [path("work"), { ...path(EXECUTIVE), kind: "executive" as const }];
  const { mains, mixes, archived } = treeOf(paths);
  assert.deepEqual([mains.map(m => m.path.id), mixes, archived], [["work"], [], []]);
  assert.deepEqual(mapLayout(paths).boxes.map(b => b.id), ["work"]);
});

test("the Executive's own reminders that Coming up leaves out are listed under Later", () => {
  const r = (id: string, over: Partial<Reminder> = {}): Reminder => ({ id, path: EXECUTIVE, text: id, at: "", repeat: "once", dueSince: null, late: false, doneAt: null, ...over });
  const shown = { ...r("soon"), pathName: "Executive" };
  assert.deepEqual(laterReminders([r("soon"), r("due", { dueSince: "x" }), r("far"), r("done", { doneAt: "x" })], { due: [{ ...r("due"), pathName: "Executive" }], next: [shown] }).map(x => x.id), ["far"]);
});
