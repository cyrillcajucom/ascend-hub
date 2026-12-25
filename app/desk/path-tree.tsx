"use client";
import { ChevronLeft, ConciergeBell, Plus, Users } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/neo/button";
import { Checkbox } from "@/components/neo/checkbox";
import { Input } from "@/components/neo/input";
import { NativeSelect, NativeSelectOption } from "@/components/neo/native-select";
import type { DeskPath, Needs } from "./desk-types";
import { colorOf, EXECUTIVE, fullName, mixName, needsYou, treeOf } from "./desk-view";

export type CreatePath = (body: { name: string; parent?: string; kind?: "mix"; looks?: string[] }) => Promise<string | null>;

// A dot while an AI answers there, and how many things wait for the owner.
function NodeState(needs: Needs) {
  const count = needsYou(needs);
  return (
    <>
      {needs.thinking && <span className="desk-node-busy" role="img" aria-label="answering" title="An AI is answering here" />}
      {count > 0 && <span className="desk-count" title={[needs.due && `${needs.due} due`, needs.waiting && `${needs.waiting} waiting for you`].filter(Boolean).join(", ")}>{count}<span className="sr-only"> waiting for you</span></span>}
    </>
  );
}

function PathNode({ path, top, current, onOpen }: { path: DeskPath; top?: boolean; current: boolean; onOpen: (id: string) => void }) {
  return (
    <button type="button" className={`desk-node${top ? " is-top" : ""}`} aria-current={current ? "page" : undefined} onClick={() => onOpen(path.id)}>
      <span className="desk-dot" style={{ background: colorOf(path) }} aria-hidden="true" />
      <span className="desk-node-name">{path.name}</span>
      <NodeState {...path} />
    </button>
  );
}

function NewPath({ mains, focus, create, onDone }: { mains: DeskPath[]; focus: boolean; create: CreatePath; onDone: () => void }) {
  const [name, setName] = useState("");
  const [parent, setParent] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    setSaving(true);
    const failed = await create({ name, ...(parent ? { parent } : {}) });
    setSaving(false);
    setError(failed);
    if (failed) return;
    setName("");
    onDone();
  };
  return (
    <form className="desk-new" onSubmit={e => { e.preventDefault(); void add(); }}>
      <Input aria-label="Name of the new path" placeholder="Name" value={name} onChange={e => setName(e.target.value)} maxLength={40} required autoFocus={focus} />
      <div className="desk-row">
        <NativeSelect size="sm" aria-label="Where the new path goes" value={parent} onChange={e => setParent(e.target.value)}>
          <NativeSelectOption value="">as a main path</NativeSelectOption>
          {mains.map(m => <NativeSelectOption key={m.id} value={m.id}>under {m.name}</NativeSelectOption>)}
        </NativeSelect>
        <Button type="submit" size="sm" disabled={saving || !name.trim()}>Add</Button>
      </div>
      {error && <p role="alert" className="agent-room-error">{error}</p>}
    </form>
  );
}

function NewMix({ picked, create, onDone }: { picked: DeskPath[]; create: CreatePath; onDone: () => void }) {
  const [typed, setTyped] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = typed ?? mixName(picked.map(p => p.name));
  const add = async () => {
    setSaving(true);
    const failed = await create({ name, kind: "mix", looks: picked.map(p => p.id) });
    setSaving(false);
    setError(failed);
    if (!failed) onDone();
  };
  return (
    <form className="desk-new" onSubmit={e => { e.preventDefault(); void add(); }}>
      <p className="desk-pick-hint">Tick two or more paths. The mix can read them and never change them.</p>
      <Input aria-label="Name of the mix" placeholder="Name" value={name} onChange={e => setTyped(e.target.value)} maxLength={40} required />
      <Button type="submit" size="sm" disabled={saving || picked.length < 2 || !name.trim()}>Make the mix</Button>
      {error && <p role="alert" className="agent-room-error">{error}</p>}
    </form>
  );
}

function DeletePath({ path, remove, onClose }: { path: DeskPath; remove: (name: string) => Promise<string | null>; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const confirm = async () => {
    setDeleting(true);
    const failed = await remove(typed);
    setDeleting(false);
    setError(failed);
    if (!failed) dialog.current?.close();
  };
  return (
    <dialog ref={dialog} className="desk-dialog" aria-labelledby="desk-delete" onClose={onClose}>
      <form onSubmit={e => { e.preventDefault(); void confirm(); }}>
        <h2 id="desk-delete">Delete {path.name} for good?</h2>
        <p>This removes the path, its notes and its chat from the Desk. It cannot be undone here. Older versions stay in the brain folder&apos;s local history on this PC, but not the photos and files you attached: those are gone.</p>
        <label>Type <b>{path.name}</b> to delete it.<Input value={typed} onChange={e => setTyped(e.target.value)} autoComplete="off" autoFocus /></label>
        {error && <p role="alert" className="agent-room-error">{error}</p>}
        <div className="desk-row">
          <Button type="button" size="sm" variant="neutral" onClick={() => dialog.current?.close()}>Cancel</Button>
          <Button type="submit" size="sm" variant="danger" disabled={deleting || typed !== path.name}>Delete for good</Button>
        </div>
      </form>
    </dialog>
  );
}

function Archived({ archived, paths, onOpen, restore, remove }: {
  archived: DeskPath[]; paths: DeskPath[]; onOpen: (id: string) => void; restore: (id: string) => Promise<string | null>; remove: (id: string, name: string) => Promise<string | null>;
}) {
  const [deleting, setDeleting] = useState<DeskPath | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <details className="desk-archived">
      <summary>Archived ({archived.length})</summary>
      <ul>
        {archived.map(p => (
          <li key={p.id}>
            <button type="button" className="desk-node" onClick={() => onOpen(p.id)}><span className="desk-node-name">{fullName(p, paths)}</span></button>
            <div className="desk-row">
              {/* A sub path comes back together with its main path. */}
              {!archived.some(o => o.id === p.parent) && <Button type="button" size="xs" variant="neutral" onClick={() => void restore(p.id).then(setError)}>Restore</Button>}
              <Button type="button" size="xs" variant="neutral" onClick={() => setDeleting(p)}>Delete…</Button>
            </div>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="agent-room-error">{error}</p>}
      {deleting && <DeletePath key={deleting.id} path={deleting} remove={name => remove(deleting.id, name)} onClose={() => setDeleting(null)} />}
    </details>
  );
}

// The left column: the Executive, then every path the owner made, as main paths with their sub paths. paths is null until the
// room has answered.
export function PathTree({ paths, executive, currentId, onOpen, create, restore, remove }: {
  paths: DeskPath[] | null; executive: Needs | null; currentId: string | null; onOpen: (id: string) => void; create: CreatePath;
  restore: (id: string) => Promise<string | null>; remove: (id: string, name: string) => Promise<string | null>;
}) {
  const tree = treeOf(paths ?? []);
  const empty = paths !== null && tree.mains.length + tree.mixes.length === 0;
  const [mode, setMode] = useState<"new" | "mix" | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const single = tree.mains.flatMap(m => [m.path, ...m.subs]); // what a mix can be made of
  const adding = empty || mode === "new";
  const mixing = !empty && mode === "mix";
  const node = (path: DeskPath, top = false) => mixing && path.kind === "path" ? (
    <label className={`desk-node desk-pick${top ? " is-top" : ""}`}>
      <Checkbox checked={picked.includes(path.id)} onCheckedChange={() => setPicked(ids => ids.includes(path.id) ? ids.filter(id => id !== path.id) : [...ids, path.id])} />
      <span className="desk-node-name">{path.name}</span>
    </label>
  ) : <PathNode path={path} top={top} current={path.id === currentId} onOpen={onOpen} />;
  return (
    <nav className="room-left desk-left" aria-label="Paths">
      <div className="desk-row">
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- vinext Link does nothing on click in production builds */}
        <a href="/" className="room-left-item"><ChevronLeft size={16} aria-hidden="true" /> Shelf</a>
        <a href="/room" className="room-left-item"><Users size={16} aria-hidden="true" /> Room</a>
      </div>
      <button type="button" className="desk-node is-top desk-executive" aria-current={currentId === EXECUTIVE ? "page" : undefined} onClick={() => onOpen(EXECUTIVE)}>
        <ConciergeBell size={16} aria-hidden="true" />
        <span className="desk-node-name">Executive</span>
        {executive && <NodeState {...executive} />}
      </button>
      <div className="desk-row">
        <Button type="button" size="sm" aria-expanded={adding} disabled={empty || paths === null} onClick={() => setMode(m => m === "new" ? null : "new")}><Plus aria-hidden="true" /> New path</Button>
        <Button type="button" size="sm" variant="neutral" aria-expanded={mixing} disabled={single.length < 2} title={single.length < 2 ? "A mix needs two paths" : "One chat that reads several paths"}
          onClick={() => { setPicked([]); setMode(m => m === "mix" ? null : "mix"); }}>Mix</Button>
      </div>
      {adding && <NewPath mains={tree.mains.map(m => m.path)} focus={mode === "new"} create={create} onDone={() => setMode(null)} />}
      {mixing && <NewMix picked={single.filter(p => picked.includes(p.id))} create={create} onDone={() => setMode(null)} />}
      <div className="desk-scroll">
        <ul className="desk-tree">
          {tree.mains.map(({ path, subs }) => (
            <li key={path.id}>
              {node(path, true)}
              {subs.length > 0 && <ul>{subs.map(s => <li key={s.id}>{node(s)}</li>)}</ul>}
            </li>
          ))}
        </ul>
        {tree.mixes.length > 0 && (
          <>
            <p className="room-left-label">Mixes</p>
            <ul className="desk-tree">{tree.mixes.map(m => <li key={m.id}>{node(m, true)}</li>)}</ul>
          </>
        )}
        {tree.archived.length > 0 && <Archived archived={tree.archived} paths={paths ?? []} onOpen={onOpen} restore={restore} remove={remove} />}
      </div>
    </nav>
  );
}
