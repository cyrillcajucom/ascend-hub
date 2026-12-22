import assert from "node:assert/strict";
import test from "node:test";
import type { DeskMessage, DeskPath } from "../../app/desk/desk-types";
import { answeredBy, mapLayout, mixName, treeOf, unanswered } from "../../app/desk/desk-view";

const path = (id: string, over: Partial<DeskPath> = {}): DeskPath => ({
  id, name: id, kind: "path", parent: null, looks: [], agents: ["codex", "claude", "agy"], repo: null, archived: false, createdAt: "", readers: [], waiting: 0, thinking: null, ...over,
});
const base: DeskMessage = { id: "m", at: "", from: "codex", text: "hi", level: "quick", auto: true, model: "gpt-5.6-luna" };

test("the line under an answer says who answered and why not the first choice", () => {
  assert.equal(answeredBy(base), "Codex, quick (picked by Auto)");
  assert.equal(answeredBy({ ...base, auto: false, level: "hard" }), "Codex, hard");
  const tried = (why: string) => answeredBy({ ...base, tried: [{ agent: "agy", model: "x", why }] });
  assert.equal(tried("at its limit"), "Codex, quick (picked by Auto). Gemini was at its limit.");
  assert.equal(tried("not installed"), "Codex, quick (picked by Auto). Gemini is not installed.");
  assert.equal(tried("asked for a stronger model"), "Codex, quick (picked by Auto). Gemini asked for a stronger model.");
  assert.equal(tried("model not found."), "Codex, quick (picked by Auto). Gemini failed: model not found.");
  assert.equal(answeredBy({ ...base, tried: [{ agent: "agy", model: "x", why: "timed out" }, { agent: "claude", model: "y", why: "gave no answer" }] }),
    "Codex, quick (picked by Auto). Gemini timed out. Claude gave no answer.");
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
