"use client";
import { useState } from "react";
import { Button } from "@/components/neo/button";
import { Checkbox } from "@/components/neo/checkbox";
import { Input } from "@/components/neo/input";
import { NativeSelect, NativeSelectOption } from "@/components/neo/native-select";
import { Textarea } from "@/components/neo/textarea";
import { SideSection } from "../room/room-parts";
import { AGENT_IDS } from "../room/room-types";
import type { DeskPath, Notes, OpenPath, PathInfo } from "./desk-types";
import { DESK_NAMES, fullName } from "./desk-view";
import { RemindersSection, TasksSection, TrackerSection, type ItemChange } from "./path-lists";

// Notes being edited: the text, the version it started from, and the newer notes when someone else saved first.
export type NotesDraft = { text: string; version: string; newer?: Notes };
export type PathChange = Partial<Pick<PathInfo, "name" | "looks" | "agents" | "repo" | "tracker" | "archived">>;
type Change = (change: PathChange) => Promise<string | null>;
export type SaveNotes = (text: string, version: string) => Promise<{ error: string | null; newer?: Notes }>;

const toggled = <T,>(list: T[], item: T) => (list.includes(item) ? list.filter(i => i !== item) : [...list, item]);

function Looks({ path, paths, change }: { path: PathInfo; paths: DeskPath[]; change: Change }) {
  const isMix = path.kind === "mix";
  const own = paths.filter(p => p.parent === path.id && !p.archived);
  // An archived path stays listed while this one still looks at it: it counts again once restored.
  const others = paths.filter(p => (isMix ? path.looks.includes(p.id) : p.id !== path.id && p.kind !== "mix" && p.parent !== path.id && (!p.archived || path.looks.includes(p.id))));
  return (
    <SideSection title={isMix ? "Mixed from" : "Can look at"} value={`${own.length + others.filter(p => path.looks.includes(p.id) && !p.archived).length}`} open>
      {own.map(p => <label key={p.id} className="agent-room-check"><Checkbox checked disabled /> {p.name} <small>its own sub path</small></label>)}
      {others.map(p => (
        <label key={p.id} className="agent-room-check">
          <Checkbox checked={path.looks.includes(p.id)} disabled={isMix} onCheckedChange={() => void change({ looks: toggled(path.looks, p.id) })} /> {fullName(p, paths)}{p.archived && <small>archived</small>}
        </label>
      ))}
      <p className="agent-room-hint">{own.length + others.length ? "Read-only. It can never change them." : "Nothing to look at yet. Add another path first."}</p>
    </SideSection>
  );
}

export function NotesSection({ notes, draft, onDraft, save }: { notes: Notes; draft: NotesDraft | undefined; onDraft: (draft: NotesDraft | undefined) => void; save: SaveNotes }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = draft?.text ?? notes.text;
  const submit = async () => {
    if (!draft) return;
    setSaving(true);
    // Saving over newer notes counts only for the ones shown here; notes that changed again are refused again.
    const { error: failed, newer } = await save(draft.text, draft.newer?.version ?? draft.version);
    setSaving(false);
    setError(newer ? null : failed);
    if (newer) onDraft({ ...draft, newer });
    else if (!failed) onDraft(undefined);
  };
  return (
    <SideSection title="Notes" value={draft ? "not saved" : text ? "" : "empty"} open>
      {draft?.newer && (
        <div className="desk-newer" role="alert">
          <p><b>These notes changed while you were editing.</b> The newer ones are below. Put what you need from them into your text, then save.</p>
          <pre tabIndex={0} aria-label="The newer notes">{draft.newer.text || "(empty)"}</pre>
        </div>
      )}
      <Textarea aria-label="Notes" className="desk-notes" value={text} readOnly={saving} maxLength={20_000} placeholder="What should always be known here."
        onChange={e => onDraft(e.target.value === notes.text && !draft?.newer ? undefined : { ...draft, text: e.target.value, version: draft?.version ?? notes.version })} />
      <div className="desk-row">
        <Button type="button" size="sm" disabled={!draft || saving} onClick={() => void submit()}>Save</Button>
        {draft && <Button type="button" size="sm" variant="neutral" disabled={saving} onClick={() => { onDraft(undefined); setError(null); }}>Discard</Button>}
      </div>
      {error && <p role="alert" className="agent-room-error">{error}</p>}
    </SideSection>
  );
}

function Name({ name, change }: { name: string; change: Change }) {
  const [value, setValue] = useState(name);
  return (
    <form className="desk-row" onSubmit={e => { e.preventDefault(); void change({ name: value.trim() }); }}>
      <Input aria-label="Name" className="desk-grow" value={value} onChange={e => setValue(e.target.value)} maxLength={40} required />
      <Button type="submit" size="sm" disabled={!value.trim() || value.trim() === name}>Rename</Button>
    </form>
  );
}

// The right column: what the open path may read, who may answer, and what it remembers.
export function PathAbout({ open, paths, folders, draft, onDraft, change, changeItem, saveNotes }: {
  open: OpenPath; paths: DeskPath[]; folders: string[]; draft: NotesDraft | undefined; onDraft: (draft: NotesDraft | undefined) => void; change: Change; changeItem: (change: ItemChange) => Promise<string | null>; saveNotes: SaveNotes;
}) {
  const { path, readers, notes, tasks, reminders, tracker } = open;
  const [error, setError] = useState<string | null>(null);
  const run: Change = async next => {
    const failed = await change(next);
    setError(failed);
    return failed;
  };
  const item = (next: ItemChange) => void changeItem(next).then(setError);
  const alert = error && <p role="alert" className="agent-room-error desk-about-error">{error}</p>;
  if (path.archived) {
    const parent = paths.find(p => p.id === path.parent && p.archived);
    return (
      <SideSection title="Archived" open>
        <p className="agent-room-hint">{parent ? `It was archived with ${parent.name}. Restore ${parent.name} to use it again.` : "Restore it to write here again."}</p>
        {!parent && <Button type="button" size="sm" onClick={() => void run({ archived: false })}>Restore</Button>}
        {alert}
      </SideSection>
    );
  }
  return (
    <>
      {alert}
      <TasksSection tasks={tasks} change={item} />
      <RemindersSection reminders={reminders} change={item} />
      {path.kind === "path" && <TrackerSection kind={path.tracker} tracker={tracker} choose={kind => void run({ tracker: kind })} change={item} />}
      <Looks path={path} paths={paths} change={run} />
      <SideSection title="AIs allowed to read this" value={path.agents.length === AGENT_IDS.length ? "all" : `${path.agents.length} of ${AGENT_IDS.length}`} open>
        {AGENT_IDS.map(a => (
          <label key={a} className="agent-room-check"><Checkbox checked={path.agents.includes(a)} onCheckedChange={() => void run({ agents: toggled(path.agents, a) })} /> {DESK_NAMES[a]}</label>
        ))}
        <p className="agent-room-hint">{readers.length ? `Can answer here: ${readers.map(a => DESK_NAMES[a]).join(", ")}` : "No AI is allowed by every path this one reads, so it cannot answer."}</p>
        <p className="agent-room-hint">What you write here goes to these companies. Your privacy settings with each one decide if they may learn from it.</p>
      </SideSection>
      <NotesSection notes={notes} draft={draft} onDraft={onDraft} save={saveNotes} />
      <SideSection title="Project folder" value={path.repo?.split(/[\\/]/).at(-1) ?? "none"}>
        <NativeSelect size="sm" aria-label="Project folder" value={path.repo ?? ""} onChange={e => void run({ repo: e.target.value || null })}>
          <NativeSelectOption value="">none</NativeSelectOption>
          {[...new Set([...(path.repo ? [path.repo] : []), ...folders])].map(f => <NativeSelectOption key={f} value={f}>{f}</NativeSelectOption>)}
        </NativeSelect>
        {open.page && <a className="desk-link" href={`/api/room/projects/${open.page}/page`} target="_blank" rel="noopener">Open the project page</a>}
        <p className="agent-room-hint">The AIs can read the files in it when they answer here. They cannot change them.</p>
      </SideSection>
      <SideSection title="Name and archive" value={path.name}>
        <Name key={path.name} name={path.name} change={run} />
        <Button type="button" size="sm" variant="neutral" onClick={() => void run({ archived: true })}>Archive</Button>
        <p className="agent-room-hint">Hides it{paths.some(p => p.parent === path.id && !p.archived) ? " and its sub paths" : ""} from the tree. Its notes and chat are kept, and you can restore it.</p>
      </SideSection>
    </>
  );
}
