import assert from "node:assert/strict";
import test from "node:test";
import { GET as readPath, POST as changePath } from "../../app/api/room/desk/[...path]/route";
import { GET as readDesk } from "../../app/api/room/desk/route";
import { deskPath } from "../../app/room/room-proxy";

const at = (path: string) => deskPath(`http://127.0.0.1:5173/api/room${path}`);

test("only the Desk's own requests reach the room", () => {
  for (const path of ["/desk", "/desk/briefs", "/desk/paths", "/desk/paths/executive", "/desk/paths/work-aaaaaa", ...["notes", "chat", "retry", "act", "items", "delete"].map(verb => `/desk/paths/work-aaaaaa/${verb}`)]) assert.equal(at(path), path);
  for (const path of ["/desk/due", "/desk/briefs/x", "/desk/../sessions", "/desk/paths/..%2f..%2fsessions", "/desk/paths/%2e%2e/%2e%2e/sessions", "/desk/paths/work-aaaaaa/rm", "/desk/paths/work-aaaaaa/chat/x", "/desk/paths/Work", "/desk/", "/deskx", "/sessions"]) assert.equal(at(path), null, path);
  assert.equal(deskPath("http://127.0.0.1:5173/api/room/desk?x=1"), "/desk");
});

test("another site cannot read or change the Desk", async () => {
  const url = "http://127.0.0.1:5173/api/room/desk/paths/work-aaaaaa";
  const foreign = { host: "evil.example:5173" };
  assert.equal((await readDesk(new Request("http://127.0.0.1:5173/api/room/desk", { headers: foreign }))).status, 403);
  assert.equal((await readPath(new Request(url, { headers: foreign }))).status, 403);
  assert.equal((await changePath(new Request(`${url}/chat`, { method: "POST", headers: { host: "127.0.0.1:5173", origin: "http://evil.example" }, body: "{}" }))).status, 403);
  assert.equal((await changePath(new Request(`${url}/rm`, { method: "POST", headers: { host: "127.0.0.1:5173" }, body: "{}" }))).status, 404);
});
