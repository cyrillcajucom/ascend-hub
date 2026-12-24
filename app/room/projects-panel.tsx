"use client";
import { useEffect, useState } from "react";
import { Button } from "@/components/neo/button";
import { getJson } from "./files-panel";

type Line = { id: string; kind: string; text: string; files: string[]; branch?: string; lost?: boolean };
type Page = { working: Line[]; progress: Line[]; problems: Line[]; gone: Line[]; unchecked: Line[]; behind: number; empty: boolean };
type Listed = { key: string; name: string; at: string | null; empty: boolean };
type Opened = { page?: Page; describing?: boolean; error?: string | null };

const post = (body: unknown = {}): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function Lines({ title, lines, act, extra }: { title: string; lines: Line[]; act: (what: string, id: string) => void; extra?: (line: Line) => [what: string, label: string] | null }) {
  if (!lines.length) return null;
  return (
    <>
      <p className="room-projects-part">{title}</p>
      <ul>
        {lines.map(line => {
          const more = extra?.(line);
          return (
            <li key={line.id}>
              {line.kind === "removed" ? `Goes away: ${line.text}` : line.text}
              <span className="room-projects-acts">
                {more && <button type="button" onClick={() => act(more[0], line.id)} aria-label={`${more[1]}: ${line.text}`}>{more[1]}</button>}
                <button type="button" onClick={() => act("remove", line.id)} aria-label={`Remove: ${line.text}`}>Remove</button>
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}

// One project: its page to open or save, and its lines to correct. Without any line yet, an AI can describe it once.
function Project({ project, stage }: { project: Listed; stage?: string }) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<Opened | null>(null);
  const url = `/api/room/projects/${project.key}`;
  const take = (r: { data?: Opened; error?: string }) => setState(old => r.data ?? { ...old, error: r.error });
  const describing = Boolean(state?.describing);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const load = () => void getJson<Opened>(url).then(r => { if (alive) take(r); });
    load();
    const timer = describing ? setInterval(load, 3000) : undefined;
    return () => { alive = false; clearInterval(timer); };
  }, [open, stage, url, describing]);
  const act = (what: string, id: string) => void getJson<Opened>(url, post({ do: what, id })).then(take);
  const page = state?.page;
  return (
    <details onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>{project.name}<small>{project.at ? new Date(project.at).toLocaleDateString([], { day: "numeric", month: "short" }) : (page ?? project).empty ? "no page yet" : "described"}</small></summary>
      <div className="room-projects-body">
        {!page && !state?.error && <p role="status">Reading the code…</p>}
        {page && (
          <p className="room-projects-links">
            <a href={`${url}/page`} target="_blank" rel="noopener">Open</a>
            <a href={`${url}/page?save=1`} download>Save as a file</a>
          </p>
        )}
        {page && page.behind > 0 && <p>{page.behind} {page.behind === 1 ? "commit is" : "commits are"} not described yet.</p>}
        {page?.empty && !describing && (
          <>
            <Button size="sm" variant="neutral" onClick={() => void getJson<Opened>(`${url}/describe`, post()).then(take)}>Describe this project</Button>
            <p>One AI reads the code and writes the first lines. This takes a few minutes and uses your plan.</p>
          </>
        )}
        {describing && <p role="status">An AI reads the project. You can go on with other things.</p>}
        {state?.error && <p role="alert" className="agent-room-error">{state.error}</p>}
        {page && (
          <>
            <Lines title="The folder could not be read" lines={page.unchecked} act={act} />
            <Lines title="Working now" lines={page.working} act={act} />
            <Lines title="In progress" lines={page.progress} act={act} extra={line => (line.branch ? ["merged", "It is merged"] : null)} />
            <Lines title="Known problems" lines={page.problems} act={act} extra={() => ["fixed", "Fixed"]} />
            <Lines title="Its files are gone" lines={page.gone} act={act} />
          </>
        )}
      </div>
    </details>
  );
}

// Every project the room knows. stage: where the open session is, so a page that just changed is read again.
export function ProjectsPanel({ stage }: { stage?: string }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<{ data?: { projects: Listed[] }; error?: string } | null>(null);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void getJson<{ projects: Listed[] }>("/api/room/projects").then(r => { if (alive) setList(r); });
    return () => { alive = false; };
  }, [open, stage]);
  return (
    <details className="room-projects" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="room-left-label">Projects</summary>
      {list?.error && <p role="alert" className="agent-room-error">{list.error}</p>}
      {list?.data?.projects.length === 0 && <p>No projects yet.</p>}
      {list?.data?.projects.map(p => <Project key={p.key} project={p} stage={stage} />)}
    </details>
  );
}
