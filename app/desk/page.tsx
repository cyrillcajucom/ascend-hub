"use client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/neo/button";
import { offlineReason, RoomOffline } from "../room/room-parts";
import { themePref } from "../room/theme";
import type { BriefTimes, Desk, Notes, OpenPath, PathInfo } from "./desk-types";
import { EXECUTIVE, fullName } from "./desk-view";
import { NotesSection, PathAbout, type NotesDraft, type PathChange } from "./path-about";
import { PathChat } from "./path-chat";
import { answered, type ItemChange } from "./path-lists";
import { PathMap } from "./path-map";
import { PathTree, type CreatePath } from "./path-tree";
import { TodayLists } from "./today";
import type { Upload } from "./uploads";

const API = "/api/room/desk";
type Answer = { message?: unknown; error?: string; path?: PathInfo; notes?: Notes };

const onHash = (listener: () => void) => {
  window.addEventListener("hashchange", listener);
  return () => window.removeEventListener("hashchange", listener);
};
const select = (id: string) => { window.location.hash = id; };

// Every path, and the open chat: the path in the address's hash, so reload and Back work, or else the Executive.
function useDesk() {
  const [desk, setDesk] = useState<Desk | null>(null);
  const [open, setOpen] = useState<OpenPath | null>(null);
  const [offline, setOffline] = useState<string | null>(null);
  const [moved, setMoved] = useState(false); // the brain is in Ascend House now
  const [asked, setAsked] = useState(0);
  const hash = useSyncExternalStore(onHash, () => window.location.hash.slice(1), () => "");
  const current = desk?.paths.find(p => p.id === hash) ?? null;
  // Until the paths are known, a hash may still be one of them.
  const id = current?.id ?? (desk || !hash || hash === EXECUTIVE ? EXECUTIVE : null);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // True while an AI is answering anywhere, so the page asks again soon.
    const load = async () => {
      const [all, one] = await Promise.all([fetch(API, { cache: "no-store" }), id ? fetch(`${API}/paths/${id}`, { cache: "no-store" }) : null]);
      if (!all.ok) {
        const reason = await offlineReason(all);
        if (live) { setOffline(reason); setMoved(all.status === 409); }
        return false;
      }
      const next = await all.json() as Desk;
      const path = one?.ok ? await one.json() as OpenPath : null;
      if (!live) return false; // another path is open by now
      setOffline(null);
      setDesk(next);
      if (path) setOpen(path);
      return Boolean(next.executive.thinking) || next.paths.some(p => p.thinking);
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
      setDesk(d => d && { ...d, paths: [...d.paths.filter(p => p.id !== made.id), { ...made, readers: made.agents, waiting: 0, due: 0, thinking: null }] });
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

  return { desk, open: open?.path.id === id ? open : null, offline, moved, current, id, send, create, change, saveNotes };
}

const NO_UPLOADS: Upload[] = [];

export default function DeskPage() {
  const { desk, open, offline, moved, current, id, send, create, change, saveNotes } = useDesk();
  const theme = useSyncExternalStore(themePref.subscribe, themePref.get, () => "wood" as const);
  // Kept here, so another path, the map or a restart of the room never costs unsent text.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [uploads, setUploads] = useState<Record<string, Upload[]>>({});
  const [notesDrafts, setNotesDrafts] = useState<Record<string, NotesDraft | undefined>>({});
  const [mapOn, setMapOn] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false); // narrow windows only: About is a panel there
  const aboutButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (aboutOpen) closeButton.current?.focus(); }, [aboutOpen]);
  const closeAbout = () => { setAboutOpen(false); aboutButton.current?.focus(); };
  const openPath = (pathId: string) => { setMapOn(false); setAboutOpen(false); select(pathId); };
  const [listError, setListError] = useState<string | null>(null);
  const executive = id === EXECUTIVE;
  const changeItem = (pathId: string, item: ItemChange) => send(`/paths/${pathId}/items`, item);
  // Shown beside the Executive's chat; a path shows its own errors there.
  const saveBriefs = async (times: BriefTimes) => { const failed = await send("/briefs", times); setListError(failed); return failed === null; };
  const parent = desk?.paths.find(p => p.id === current?.parent);
  const ready = !offline && desk && open ? { desk, open } : null;
  const hasPaths = Boolean(desk?.paths.some(p => !p.archived));
  const showMap = mapOn && ready !== null && hasPaths;
  const title = executive ? "Executive" : current?.name ?? "Desk";
  const problems = ready ? [...new Set([...(executive ? ready.desk.problems : []), ...ready.open.problems])] : [];
  const notesOf = (pathId: string) => ({ draft: notesDrafts[pathId], onDraft: (draft: NotesDraft | undefined) => setNotesDrafts(d => ({ ...d, [pathId]: draft })) });
  return (
    <main className={`agent-room room-app desk-app${showMap ? " is-map" : ""}${ready ? "" : " is-bare"}`} data-theme={theme}>
      <PathTree paths={desk?.paths ?? null} executive={desk && { ...desk.executive, due: desk.today.due.length }} currentId={id} onOpen={openPath} create={create}
        restore={id => change(id, { archived: false })} remove={(id, name) => send(`/paths/${id}/delete`, { name })} />
      <section className="room-center" aria-label={current && desk ? fullName(current, desk.paths) : title}>
        <header className="agent-room-bar">
          <h1 className="agent-room-title">{showMap ? "All paths" : <>{parent && <small>{parent.name} / </small>}{title}</>}</h1>
          {ready && (
            <div className="desk-row">
              <Button type="button" size="sm" variant="neutral" disabled={!hasPaths} onClick={() => setMapOn(on => !on)}>{showMap ? "Show chat" : "Show map"}</Button>
              <Button ref={aboutButton} type="button" size="sm" variant="neutral" className="desk-about-button" aria-expanded={aboutOpen} onClick={() => setAboutOpen(true)}>{executive ? "Today" : "About"}</Button>
            </div>
          )}
        </header>
        {offline && moved ? <div className="agent-room-offline" role="status"><p>{offline}</p></div> : offline ? <RoomOffline reason={offline} />
          : !desk ? <p className="desk-hint">Opening the Desk…</p>
          : !open ? <p className="desk-hint">Opening {title}…</p>
          : showMap ? <PathMap paths={desk.paths} currentId={id} onOpen={openPath} />
          : <PathChat key={open.path.id} open={open} paths={desk.paths} due={executive ? desk.today.due : desk.today.due.filter(r => r.path === open.path.id)}
              done={r => changeItem(r.path, answered(r))} draft={drafts[open.path.id] ?? ""} onDraft={text => setDrafts(d => ({ ...d, [open.path.id]: text }))}
              uploads={uploads[open.path.id] ?? NO_UPLOADS} onUploads={next => setUploads(u => ({ ...u, [open.path.id]: next }))}
              send={(verb, body) => send(`/paths/${open.path.id}/${verb}`, body)} onOpen={openPath} />}
      </section>
      {ready && (
        <aside className={`room-right desk-about${aboutOpen ? " is-open" : ""}`} aria-label={executive ? "Today" : `About ${ready.open.path.name}`} onKeyDown={e => { if (e.key === "Escape" && aboutOpen) closeAbout(); }}>
          <Button ref={closeButton} type="button" size="sm" variant="neutral" className="desk-about-close" onClick={closeAbout}>Close</Button>
          {problems.map(p => <p key={p} role="alert" className="agent-room-error desk-about-error">{p}</p>)}
          {executive ? (
            <>
              {listError && <p role="alert" className="agent-room-error desk-about-error">{listError}</p>}
              <TodayLists today={ready.desk.today} own={ready.open.reminders} change={(pathId, item) => void changeItem(pathId, item).then(setListError)} saveBriefs={saveBriefs} onOpen={openPath} />
              <NotesSection notes={ready.open.notes} {...notesOf(EXECUTIVE)} save={(text, version) => saveNotes(EXECUTIVE, text, version)} />
            </>
          ) : <PathAbout key={ready.open.path.id} open={ready.open} paths={ready.desk.paths} folders={ready.desk.folders} {...notesOf(ready.open.path.id)}
            changeItem={item => changeItem(ready.open.path.id, item)}
            change={async body => {
              const failed = await change(ready.open.path.id, body);
              if (body.archived && !failed) select(EXECUTIVE);
              return failed;
            }}
            saveNotes={(text, version) => saveNotes(ready.open.path.id, text, version)} />}
        </aside>
      )}
    </main>
  );
}
