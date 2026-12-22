import assert from "node:assert/strict";
import test from "node:test";
import type { DeskMessage, DeskPath } from "../../app/desk/desk-types";
import { answeredBy, treeOf, unanswered } from "../../app/desk/desk-view";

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
