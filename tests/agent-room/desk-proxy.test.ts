import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { GET as readPath, POST as changePath } from "../../app/api/room/desk/[...path]/route";
import { GET as readDesk } from "../../app/api/room/desk/route";
import { deskPath } from "../../app/room/room-proxy";

const restore = (name: string, value: string | undefined) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; };
const at = (path: string) => deskPath(`http://127.0.0.1:5173/api/room${path}`);

test("only the Desk's own requests reach the room", () => {
  for (const path of ["/desk", "/desk/briefs", "/desk/paths", "/desk/paths/executive", "/desk/paths/work-aaaaaa", "/desk/paths/work-aaaaaa/files/m-0123456789ab/12", ...["notes", "chat", "retry", "act", "items", "delete"].map(verb => `/desk/paths/work-aaaaaa/${verb}`)]) assert.equal(at(path), path);
  for (const path of ["/desk/due", "/desk/briefs/x", "/desk/../sessions", "/desk/paths/..%2f..%2fsessions", "/desk/paths/%2e%2e/%2e%2e/sessions", "/desk/paths/work-aaaaaa/rm", "/desk/paths/work-aaaaaa/chat/x", "/desk/paths/work-aaaaaa/files", "/desk/paths/work-aaaaaa/files/m-0123456789ab/1/x", "/desk/paths/work-aaaaaa/files/x/0", "/desk/paths/Work", "/desk/", "/deskx", "/sessions"]) assert.equal(at(path), null, path);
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

test("only a chat message may carry files", async () => {
  const send = (verb: string) => changePath(new Request(`http://127.0.0.1:5173/api/room/desk/paths/work-aaaaaa/${verb}`, { method: "POST", headers: { host: "127.0.0.1:5173" }, body: JSON.stringify({ files: "x".repeat(100_000) }) }));
  assert.equal((await send("notes")).status, 413);
  assert.equal((await send("chat")).status, 503, "it was passed on; no room runs in this test");
});

test("an attached file passes through as bytes, and not to another site", async t => {
  const env = { token: process.env.ASCEND_ROOM_TOKEN, port: process.env.ASCEND_ROOM_PORT };
  const room = createServer((_req, res) => { res.writeHead(200, { "content-type": "image/png", "content-disposition": "inline; filename=\"a.png\"" }); res.end(Buffer.from([1, 0, 255])); });
  await new Promise<void>(done => room.listen(0, "127.0.0.1", done));
  t.after(() => { room.close(); restore("ASCEND_ROOM_TOKEN", env.token); restore("ASCEND_ROOM_PORT", env.port); });
  process.env.ASCEND_ROOM_TOKEN = "t";
  process.env.ASCEND_ROOM_PORT = String((room.address() as AddressInfo).port);
  const url = "http://127.0.0.1:5173/api/room/desk/paths/work-aaaaaa/files/m-0123456789ab/0";
  const res = await readPath(new Request(url));
  assert.deepEqual([res.headers.get("content-type"), res.headers.get("x-content-type-options"), [...new Uint8Array(await res.arrayBuffer())]], ["image/png", "nosniff", [1, 0, 255]]);
  assert.equal((await readPath(new Request(url, { headers: { host: "evil.example:5173" } }))).status, 403);
});
