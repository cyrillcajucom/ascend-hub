"use client";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { offlineReason, RoomOffline } from "../room/room-parts";
import { themePref } from "../room/theme";
import type { DeskPath, OpenPath, PathInfo } from "./desk-types";
import { fullName } from "./desk-view";
import { PathChat } from "./path-chat";
import { PathTree, type CreatePath } from "./path-tree";

const API = "/api/room/desk";
type Desk = { paths: DeskPath[]; folders: string[] };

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

  const post = useCallback(async (path: string, body?: unknown) => {
    try {
      const res = await fetch(`${API}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
      const data = await res.json().catch(() => ({})) as { message?: unknown; error?: string; path?: PathInfo };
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
    const made = "path" in data ? data.path : undefined;
    if (made) {
      // Shown at once; the next answer from the room replaces it.
      setDesk(d => d && { ...d, paths: [...d.paths.filter(p => p.id !== made.id), { ...made, readers: made.agents, waiting: 0, thinking: null }] });
      select(made.id);
    }
    return error;
  }, [post]);

  return { desk, open: open?.path.id === id ? open : null, offline, current, send, create };
}

export default function DeskPage() {
  const { desk, open, offline, current, send, create } = useDesk();
  const theme = useSyncExternalStore(themePref.subscribe, themePref.get, () => "wood" as const);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const parent = desk?.paths.find(p => p.id === current?.parent);
  return (
    <main className="agent-room room-app desk-app" data-theme={theme}>
      <PathTree paths={desk?.paths ?? null} currentId={current?.id ?? null} onOpen={select} create={create} />
      <section className="room-center" aria-label={current && desk ? fullName(current, desk.paths) : "Desk"}>
        <header className="agent-room-bar">
          <h1 className="agent-room-title">{parent && <small>{parent.name} / </small>}{current?.name ?? "Desk"}</h1>
        </header>
        {offline ? <RoomOffline reason={offline} />
          : !desk ? <p className="desk-hint">Opening the Desk…</p>
          : !current ? <p className="desk-hint">No paths yet. Add your first one.</p>
          : !open ? <p className="desk-hint">Opening {current.name}…</p>
          : <PathChat key={open.path.id} open={open} draft={drafts[open.path.id] ?? ""} onDraft={text => setDrafts(d => ({ ...d, [open.path.id]: text }))}
              send={(verb, body) => send(`/paths/${open.path.id}/${verb}`, body)} onOpen={select} />}
      </section>
    </main>
  );
}
