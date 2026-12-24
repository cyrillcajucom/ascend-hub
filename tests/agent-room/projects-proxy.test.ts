import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { GET, POST } from "../../app/api/room/projects/[[...path]]/route";
import { projectPath } from "../../app/room/room-proxy";

const at = (path: string) => projectPath(`http://127.0.0.1:5173/api/room${path}`);

test("only the project pages' own requests reach the room", () => {
  for (const path of ["/projects", "/projects/planets-123456", "/projects/My.App_2-abcdef/page", "/projects/planets-123456/describe"]) assert.equal(at(path), path);
  for (const path of ["/projects/", "/projects/planets", "/projects/..%2f..%2fsessions", "/projects/%2e%2e/sessions", "/projects/planets-123456/rm", "/projects/planets-123456/page/x", "/projectsx", "/sessions"]) assert.equal(at(path), null, path);
});

test("the page comes with its policy; another site and other verbs get nothing", async t => {
  const seen: string[] = [];
  const room = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-disposition": "inline", "content-security-policy": "default-src 'none'" });
    res.end("<p>hi</p>");
  }).listen(0, "127.0.0.1");
  await new Promise(resolve => room.once("listening", resolve));
  t.after(() => room.close());
  process.env.ASCEND_ROOM_TOKEN = "t";
  process.env.ASCEND_ROOM_PORT = String((room.address() as AddressInfo).port);
  const url = "http://127.0.0.1:5173/api/room/projects/planets-123456";
  const host = { host: "127.0.0.1:5173" };
  const page = await GET(new Request(`${url}/page?save=1&x=2`, { headers: host }));
  assert.equal(page.headers.get("content-security-policy"), "default-src 'none'");
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await page.text(), "<p>hi</p>");
  await GET(new Request(`${url}/page?x=2`, { headers: host }));
  assert.deepEqual(seen, ["GET /projects/planets-123456/page?save=1", "GET /projects/planets-123456/page"]);
  assert.equal((await GET(new Request(`${url}/describe`, { headers: host }))).status, 404);
  assert.equal((await POST(new Request(`${url}/page`, { method: "POST", headers: host, body: "{}" }))).status, 404);
  assert.equal((await POST(new Request("http://127.0.0.1:5173/api/room/projects", { method: "POST", headers: host, body: "{}" }))).status, 404);
  assert.equal((await GET(new Request(`${url}/page`, { headers: { host: "evil.example" } }))).status, 403);
  assert.equal((await POST(new Request(`${url}/describe`, { method: "POST", headers: { ...host, origin: "http://evil.example" }, body: "{}" }))).status, 403);
  assert.equal(seen.length, 2);
});
