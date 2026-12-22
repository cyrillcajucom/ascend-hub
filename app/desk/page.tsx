"use client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/neo/button";
import { offlineReason, RoomOffline } from "../room/room-parts";
import { themePref } from "../room/theme";
import type { DeskPath, Notes, OpenPath, PathInfo } from "./desk-types";
import { fullName } from "./desk-view";
import { PathAbout, type NotesDraft, type PathChange } from "./path-about";
import { PathChat } from "./path-chat";
import { PathMap } from "./path-map";
import { PathTree, type CreatePath } from "./path-tree";

const API = "/api/room/desk";
type Desk = { paths: DeskPath[]; folders: string[] };
type Answer = { message?: unknown; error?: string; path?: PathInfo; notes?: Notes };

const onHash = (listener: () => void) => {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
};
const select = (id: string) => { window.location.hash = id; };

// Every path, and the open one. The open path is the address's hash, so reload and Back work.
function useDesk() {
  const [desk, setDesk] = useState<Desk | null>(null);
  const [open, setOpen] = useState<OpenPath | null>(null);
  const [offline, setOffline] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  const hash = useSyncExternalStore(onHash, () => window.location.hash.slice(1), () => "");
  const current = desk?.paths.find(p => p.id === hash) ?? desk?.paths.find(p => !p.archived) ?? null;
  const id = current?.id ?? null;

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // True while an AI is answering anywhere, so the page asks again soon.
    const load = async () => {
      const [all, one] = await Promise.all([fetch(API, { cache: "no-store" }), id ? fetch(`${API}/paths/${id}`, { cache: "no-store" }) : null]);
      if (!all.ok) {
        const reason = await offlineReason(all);
        if (live) setOffline(reason);
        return false;
      }
      const next = await all.json() as Desk;
      const path = one?.ok ? await one.json() as OpenPath : null;
      if (!live) return false; // another path is open by now
      setOffline(null);
      setDesk(next);
      if (path) setOpen(path);
      return next.paths.some(p => p.thinking);
    };
    const tick = async () => {
      const thinking = await load().catch(() => { if (live) setOffline("Hub could not be reached."); return false; });
      if (live) timer = setTimeout(tick, document.hidden ? 10_000 : thinking ? 1_500 : 8_000);
    };
    void tick();
    return () => { live = false; clearTimeout(timer); };
  }, [id, asked]);

  const post = useCallback(async (path: string, body?: unknown): Promise<{ error: string | null; data: Answer }> => {
    try {
      const res = await fetch(`${API}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
      const data = await res.json().catch(() => ({})) as Answer;
      setAsked(n => n + 1);
      if (res.ok) return { error: null, data };
      return { error: typeof data.message === "string" ? data.message : data.error ?? `Request failed (${res.status})`, data };
    } catch {
      return { error: "Hub could not be reached.", data: {} };
    }
  }, []);
  const send = useCallback(async (path: string, body?: unknown) => (await post(path, body)).error, [post]);
  const create: CreatePath = useCallback(async body => {
    const { error, data } = await post("/paths", body);
    const made = data.path;
    if (made) {
      // Shown at once; the next answer from the room replaces it.
      setDesk(d => d && { ...d, paths: [...d.paths.filter(p => p.id !== made.id), { ...made, readers: made.agents, waiting: 0, thinking: null }] });
      select(made.id);
    }
    return error;
  }, [post]);

  const change = useCallback((pathId: string, body: PathChange) => {
    // Shown at once. If the room refuses it, the next answer brings the old values back.
    const merge = <T extends PathInfo>(p: T): T => (p.id === pathId ? { ...p, ...body } : p);
    setDesk(d => d && { ...d, paths: d.paths.map(merge) });
    setOpen(o => o && { ...o, path: merge(o.path) });
    return send(`/paths/${pathId}`, body);
  }, [send]);
  const saveNotes = useCallback(async (pathId: string, text: string, version: string) => {
    const { error, data } = await post(`/paths/${pathId}/notes`, { text, version });
    if (error) return { error, newer: data.notes };
    if (data.notes) setOpen(o => o?.path.id === pathId ? { ...o, notes: data.notes! } : o);
    return { error: null };
  }, [post]);

  return { desk, open: open?.path.id === id ? open : null, offline, current, send, create, change, saveNotes };
}

export default function DeskPage() {
  const { desk, open, offline, current, send, create, change, saveNotes } = useDesk();
  const theme = useSyncExternalStore(themePref.subscribe, themePref.get, () => "wood" as const);
  // Kept here, so another path, the map or a restart of the room never costs unsent text.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [notesDrafts, setNotesDrafts] = useState<Record<string, NotesDraft | undefined>>({});
  const [mapOn, setMapOn] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false); // narrow windows only: About is a panel there
  const aboutButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (aboutOpen) closeButton.current?.focus(); }, [aboutOpen]);
  const closeAbout = () => { setAboutOpen(false); aboutButton.current?.focus(); };
  const openPath = (id: string) => { setMapOn(false); setAboutOpen(false); select(id); };
  const parent = desk?.paths.find(p => p.id === current?.parent);
  const ready = !offline && desk && current && open ? { desk, open } : null;
  const showMap = mapOn && ready !== null;
  return (
    <main className={`agent-room room-app desk-app${showMap ? " is-map" : ""}${ready ? "" : " is-bare"}`} data-theme={theme}>
      <PathTree paths={desk?.paths ?? null} currentId={current?.id ?? null} onOpen={openPath} create={create}
        restore={id => change(id, { archived: false })} remove={(id, name) => send(`/paths/${id}/delete`, { name })} />
      <section className="room-center" aria-label={current && desk ? fullName(current, desk.paths) : "Desk"}>
        <header className="agent-room-bar">
          <h1 className="agent-room-title">{showMap ? "All paths" : <>{parent && <small>{parent.name} / </small>}{current?.name ?? "Desk"}</>}</h1>
          {ready && (
            <div className="desk-row">
              <Button type="button" size="sm" variant="neutral" onClick={() => setMapOn(on => !on)}>{showMap ? "Show chat" : "Show map"}</Button>
              <Button ref={aboutButton} type="button" size="sm" variant="neutral" className="desk-about-button" aria-expanded={aboutOpen} onClick={() => setAboutOpen(true)}>About</Button>
            </div>
          )}
        </header>
        {offline ? <RoomOffline reason={offline} />
          : !desk ? <p className="desk-hint">Opening the Desk…</p>
          : !current ? <p className="desk-hint">No paths yet. Add your first one.</p>
          : !open ? <p className="desk-hint">Opening {current.name}…</p>
          : showMap ? <PathMap paths={desk.paths} currentId={current.id} onOpen={openPath} />
          : <PathChat key={open.path.id} open={open} draft={drafts[open.path.id] ?? ""} onDraft={text => setDrafts(d => ({ ...d, [open.path.id]: text }))}
              send={(verb, body) => send(`/paths/${open.path.id}/${verb}`, body)} onOpen={openPath} />}
      </section>
      {ready && (
        <aside className={`room-right desk-about${aboutOpen ? " is-open" : ""}`} aria-label={`About ${ready.open.path.name}`} onKeyDown={e => { if (e.key === "Escape" && aboutOpen) closeAbout(); }}>
          <Button ref={closeButton} type="button" size="sm" variant="neutral" className="desk-about-close" onClick={closeAbout}>Close</Button>
          <PathAbout key={ready.open.path.id} open={ready.open} paths={ready.desk.paths} folders={ready.desk.folders} draft={notesDrafts[ready.open.path.id]}
            onDraft={draft => setNotesDrafts(d => ({ ...d, [ready.open.path.id]: draft }))}
            change={async body => {
              const failed = await change(ready.open.path.id, body);
              if (body.archived && !failed) select(""); // back to the first path that is still in the tree
              return failed;
            }}
            saveNotes={(text, version) => saveNotes(ready.open.path.id, text, version)} />
        </aside>
      )}
    </main>
  );
}
