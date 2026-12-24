import assert from "node:assert/strict";
import test from "node:test";
import { POST as keepCase } from "../../app/api/room/sessions/[id]/case/route";
import { POST as sayWhy } from "../../app/api/room/sessions/[id]/why/route";
import { againDraft, behind } from "../../app/room/trouble-view";

const plan = { tasks: [{ id: 1, title: "Connections" }, { id: 2, title: "Scene" }] };

test("a new start carries the hint, and always fits the prompt box", () => {
  assert.equal(againDraft("Build a page", " Call it size. "), "Build a page\n\nKeep in mind from the last try: Call it size.");
  assert.equal(againDraft("Build a page", "  "), "Build a page");
  const long = againDraft("x".repeat(4000), "y".repeat(1000));
  assert.equal(long.length, 4000);
  assert.ok(long.endsWith("y".repeat(1000)));
});

test("each file behind a problem says which part wrote it", () => {
  const files = [{ path: "src/a.js", task: 1 }, { path: "b.json", task: null }, { path: "c.js", task: 9 }];
  assert.deepEqual(behind({ files }, plan as never), ["src/a.js, from task 1, Connections", "b.json", "c.js"]);
});

test("only this page can say why or keep a case, and only for a real session number", async () => {
  for (const [what, post] of [["why", sayWhy], ["case", keepCase]] as const) {
    const ask = (id: string, origin?: string) => post(new Request(`http://127.0.0.1:5173/api/room/sessions/${id}/${what}`, {
      method: "POST", headers: { host: "127.0.0.1:5173", ...(origin ? { origin } : {}) }, body: "{}",
    }));
    assert.equal((await ask("1-aaaaaa", "http://evil.example")).status, 403);
    assert.equal((await ask("nope")).status, 400);
  }
});
