"use client";
import { ChevronLeft, Plus, Users } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/neo/button";
import { Input } from "@/components/neo/input";
import { NativeSelect, NativeSelectOption } from "@/components/neo/native-select";
import type { DeskPath } from "./desk-types";
import { colorOf, treeOf } from "./desk-view";

export type CreatePath = (body: { name: string; parent?: string; kind?: "mix"; looks?: string[] }) => Promise<string | null>;

function PathNode({ path, top, current, onOpen }: { path: DeskPath; top?: boolean; current: boolean; onOpen: (id: string) => void }) {
  return (
    <button type="button" className={`desk-node${top ? " is-top" : ""}`} aria-current={current ? "page" : undefined} onClick={() => onOpen(path.id)}>
      <span className="desk-dot" style={{ background: colorOf(path) }} aria-hidden="true" />
      <span className="desk-node-name">{path.name}</span>
      {path.thinking && <span className="desk-node-busy" role="img" aria-label="answering" title="An AI is answering here" />}
      {path.waiting > 0 && <span className="desk-count" title={`${path.waiting} waiting for you`}>{path.waiting}<span className="sr-only"> waiting for you</span></span>}
    </button>
  );
}

function NewPath({ mains, create, onDone }: { mains: DeskPath[]; create: CreatePath; onDone: () => void }) {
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
      <Input aria-label="Name of the new path" placeholder="Name" value={name} onChange={e => setName(e.target.value)} maxLength={40} required autoFocus />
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

// The left column: every path the owner made, as main paths with their sub paths. paths is null until the room has answered.
export function PathTree({ paths, currentId, onOpen, create }: { paths: DeskPath[] | null; currentId: string | null; onOpen: (id: string) => void; create: CreatePath }) {
  const tree = treeOf(paths ?? []);
  const empty = paths !== null && tree.mains.length + tree.mixes.length === 0;
  const [adding, setAdding] = useState(false);
  const node = (path: DeskPath, top = false) => <PathNode path={path} top={top} current={path.id === currentId} onOpen={onOpen} />;
  return (
    <nav className="room-left desk-left" aria-label="Paths">
      <div className="desk-row">
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- vinext Link does nothing on click in production builds */}
        <a href="/" className="room-left-item"><ChevronLeft size={16} aria-hidden="true" /> Shelf</a>
        <a href="/room" className="room-left-item"><Users size={16} aria-hidden="true" /> Room</a>
      </div>
      <div className="desk-row">
        <Button type="button" size="sm" aria-expanded={adding || empty} disabled={empty || paths === null} onClick={() => setAdding(open => !open)}><Plus aria-hidden="true" /> New path</Button>
      </div>
      {(adding || empty) && <NewPath mains={tree.mains.map(m => m.path)} create={create} onDone={() => setAdding(false)} />}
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
      </div>
    </nav>
  );
}
