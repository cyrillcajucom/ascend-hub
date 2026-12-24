"use client";
import { useNow } from "@/app/status/use-now";
import { AGENT_COLORS } from "./deck/deck-view";
import { AGENT_NAMES, type SessionView } from "./room-types";
import { teamBoard } from "./team-view";
import { formatMs } from "./workflow-view";

// What every part of a team is doing, above the chat.
export function TeamBoard({ session }: { session: SessionView }) {
  const now = useNow(5_000);
  const parts = teamBoard(session, now);
  return (
    <section className="room-team" aria-label="Team">
      <h2>Team <small>{parts.filter(p => p.state === "Done").length} of {parts.length} parts done</small></h2>
      <ol>
        {parts.map(p => (
          <li key={p.id} className={`is-${p.tone}`} style={{ borderLeftColor: AGENT_COLORS[p.agent] }}>
            <span className="room-team-part"><b>{p.id}. {p.title}</b> <small>{AGENT_NAMES[p.agent]}</small></span>
            <span className="room-team-state">{p.state}</span>
            {p.last && <small className="room-team-last">{p.last}{p.since && p.tone === "live" ? ` · ${formatMs(Math.max(0, now - Date.parse(p.since)))}` : ""}</small>}
            {p.look && <small className="room-team-last">{p.look}</small>}
          </li>
        ))}
      </ol>
    </section>
  );
}
