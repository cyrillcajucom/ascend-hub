import assert from "node:assert/strict";
import test from "node:test";
import { addUploads, dropped, fileUrl, groupFiles, type Upload } from "../../app/desk/uploads";

const PNG = Buffer.from("89504e470d0a1a0a00", "hex");
const picked = (path: string, content: string | Buffer = "hello") => ({ path, file: new File([typeof content === "string" ? content : new Uint8Array(content)], path.split("/").at(-1)!) });
const paths = (list: { path: string }[]) => list.map(f => f.path);

test("photos and files are taken as they are", async () => {
  const { next, said } = await addUploads([], [picked("ssd.png", PNG), picked("notes.md")]);
  assert.equal(said, null);
  assert.deepEqual(next, [{ path: "ssd.png", size: 9, kind: "image", data: PNG.toString("base64") }, { path: "notes.md", size: 5, kind: "text", data: "aGVsbG8=" }]);
  const large = Buffer.alloc(100_000, 200);
  large.set(PNG);
  assert.equal((await addUploads([], [picked("large.png", large)])).next[0].data, large.toString("base64"));
  assert.equal((await addUploads(next, [picked("notes.md")])).next.length, 2, "the same file once");
  assert.equal((await addUploads(next, [picked("notes.md", "other")])).next.length, 3);
});

test("a file that cannot go in is named, and the others go in", async () => {
  const { next, said } = await addUploads([], [picked("a.docx", "PK\0"), picked("b.md")]);
  assert.deepEqual(paths(next), ["b.md"]);
  assert.match(said!, /^a\.docx: the AIs can read pictures/);
  assert.match((await addUploads([], [picked("empty.md", "")])).said!, /^empty\.md is empty/);
  const big = await addUploads([], [picked("a.txt", "x".repeat(8 * 1024 * 1024 + 1)), picked("b.txt", "x".repeat(7 * 1024 * 1024)), picked("c.txt", "x".repeat(7 * 1024 * 1024))]);
  assert.deepEqual(paths(big.next), ["b.txt"]);
  assert.match(big.said!, /^a\.txt: at most 8 MB a file and 12 MB in one message\. c\.txt: /);
});

test("many files that cannot go in give a short message", async () => {
  const { next, said } = await addUploads([], [...Array.from({ length: 205 }, (_, i) => picked(`${i}.md`, `${i}`)), ...["a", "b", "c", "d", "e"].map(n => picked(`${n}.docx`, ""))]);
  assert.equal(next.length, 200);
  assert.equal(said, "At most 200 files in one message. a.docx is empty. b.docx is empty. And 3 more could not go in.");
});

test("a folder leaves out tools' files, secrets and what the AIs cannot read, and says so", async () => {
  const { next, said } = await addUploads([], [picked("site/a.js"), picked("site/node_modules/x/index.js"), picked("site/.env"), picked("site/logo.png", PNG), picked("site/old.docx", "PK\0"), picked("site/empty.txt", "")]);
  assert.deepEqual(paths(next), ["site/a.js", "site/logo.png"]);
  assert.match(said!, /^site: 4 files were left out/);
  assert.match((await addUploads([], [picked("keys/.env")])).said!, /^keys: nothing in it can be attached/);
});

test("a folder goes in whole or not at all", async () => {
  const many = Array.from({ length: 201 }, (_, i) => picked(`site/${i}.md`));
  const before: Upload[] = [{ path: "a.md", size: 1, kind: "text", data: "eA==" }];
  const { next, said } = await addUploads(before, many);
  assert.deepEqual(next, before);
  assert.match(said!, /^site is too large: 201 files.*Project folder/);
  assert.equal((await addUploads([], many.slice(1))).next.length, 200);
});

test("a dropped folder is read with everything below it, but not what it leaves out anyway", async () => {
  let opened = 0;
  const file = (name: string) => ({ isFile: true, name, file: (ok: (f: File) => void) => ok(new File(["x"], name)) });
  const folder = (name: string, children: unknown[]) => ({ isFile: false, name, createReader: () => { opened++; const parts = [children.slice(0, 1), children.slice(1), []]; return { readEntries: (ok: (e: unknown[]) => void) => ok(parts.shift() ?? []) }; } });
  const items = [folder("site", [file("a.md"), folder("src", [file("b.js")]), folder("node_modules", [file("c.js")])]), file("photo.png")].map(entry => ({ webkitGetAsEntry: () => entry }));
  assert.deepEqual(paths(await dropped({ items, files: [] } as unknown as DataTransfer)), ["site/a.md", "site/src/b.js", "photo.png"]);
  assert.equal(opened, 2);
});

test("a folder is shown as one thing, with each file's place in the message", () => {
  const groups = groupFiles([{ path: "a.png" }, { path: "site/x.md" }, { path: "b.md" }, { path: "site/src/y.md" }]);
  assert.deepEqual(groups.map(g => [g.name, g.folder, g.files.map(f => f.n)]), [["a.png", false, [0]], ["site", true, [1, 3]], ["b.md", false, [2]]]);
  assert.equal(fileUrl("work-aaaaaa", "m-0123456789ab", 3), "/api/room/desk/paths/work-aaaaaa/files/m-0123456789ab/3");
});
