"use client";
import { useId, useState, type ReactNode } from "react";
import { Button } from "@/components/neo/button";
import { Input } from "@/components/neo/input";
import { Textarea } from "@/components/neo/textarea";
import { AGENT_NAMES, TERMINAL_STAGES, type SessionView, type WentWrong } from "./room-types";
import { behind } from "./trouble-view";

async function post(path: string, body: unknown = {}): Promise<{ ok: boolean; data: { message?: string; case?: { note: string }; why?: string } }> {
  try {
    const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { ok: res.ok, data: await res.json() as { message?: string } };
  } catch {
    return { ok: false, data: {} };
  }
}
const OFFLINE = "Hub could not be reached.";

// The step that broke, what the checks said, the files behind it and a small model's guess.
function Problem({ wrong, session }: { wrong: WentWrong; session: SessionView }) {
  const { proof, guess, thinking, trouble } = wrong;
  const files = behind(proof, session.plan);
  const blamed = session.plan?.tasks.find(t => t.id === guess?.task);
  return (
    <>
      <h3>{wrong.title}</h3>
      {proof.lines.length > 0
        ? <pre className="agent-room-diff" aria-label="What the checks said" tabIndex={0}>{proof.lines.join("\n")}</pre>
        : trouble.kind !== "owner" && <p>{trouble.why}</p>}
      {files.length > 0 && <details><summary>Files behind it ({files.length})</summary><ul>{files.map(f => <li key={f}>{f}</li>)}</ul></details>}
      {thinking && <p role="status">{AGENT_NAMES[thinking]}&apos;s small model looks for the cause. You can go on without it.</p>}
      {guess && (
        <p><b>Likely cause, a guess by {AGENT_NAMES[guess.by]}&apos;s small model:</b> {guess.cause}{" "}
          {guess.task === 0 ? "It thinks no task is wrong." : blamed && guess.task !== trouble.task ? `It points at task ${blamed.id}, ${blamed.title}.` : ""}</p>
      )}
    </>
  );
}

function KeepCase({ wrong, session }: { wrong: WentWrong; session: SessionView }) {
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!wrong.keepable) return null;
  const keep = async () => {
    setBusy(true);
    const { ok, data } = await post(`/api/room/sessions/${session.id}/case`);
    setBusy(false);
    setSaid(ok && data.case ? data.case.note : data.message ?? OFFLINE);
  };
  if (wrong.kept && !said) return <small>Kept as cases/{wrong.kept}.</small>;
  return (
    <>
      <Button size="sm" variant="neutral" disabled={busy || Boolean(wrong.kept)} onClick={() => void keep()}>Keep as a test case</Button>
      {said && <small role="status">{said}</small>}
    </>
  );
}

// children: what the owner can do next, given the hint as it stands in the box; without them the hint is only shown.
export function TroubleCard({ wrong, session, children }: { wrong: WentWrong; session: SessionView; children?: (hint: string) => ReactNode }) {
  const [typed, setTyped] = useState<string | null>(null);
  const id = useId();
  const hint = typed ?? wrong.guess?.hint ?? "";
  return (
    <>
      <div className="agent-room-wrong">
        <Problem wrong={wrong} session={session} />
        {children ? (
          <>
            <label htmlFor={id}>Hint for the AIs (optional)</label>
            <Textarea id={id} rows={2} maxLength={1000} value={hint} onChange={e => setTyped(e.target.value)} placeholder="What should they do differently?" />
          </>
        ) : wrong.guess && <p><b>Its hint:</b> {wrong.guess.hint}</p>}
      </div>
      {children?.(hint)}
      <KeepCase wrong={wrong} session={session} />
    </>
  );
}

// One line for what no check can know, after the owner rejected or stopped a session.
function WhatWasWrong({ session }: { session: SessionView }) {
  const [text, setText] = useState("");
  const [saved, setSaved] = useState<string | null>(session.why ?? null);
  const [error, setError] = useState<string | null>(null);
  const why = saved ?? session.why;
  if (why) return <p>You said what was wrong: {why}</p>;
  return (
    <form className="agent-room-note" onSubmit={async event => {
      event.preventDefault();
      const { ok, data } = await post(`/api/room/sessions/${session.id}/why`, { text });
      setSaved(ok ? data.why ?? text : null);
      setError(ok ? null : data.message ?? OFFLINE);
    }}>
      <Input value={text} onChange={e => setText(e.target.value)} maxLength={500} aria-label="What was wrong?" placeholder="What was wrong?" />
      <Button type="submit" size="sm" variant="neutral" disabled={!text.trim()}>Save</Button>
      {error && <small role="alert">{error}</small>}
    </form>
  );
}

// The same card for work that waits for the owner's decision, or that has ended.
export function EndedCard({ session, onAgain }: { session: SessionView; onAgain: (hint: string) => void }) {
  const wrong = session.wentWrong;
  const refused = session.stage === "rejected" || session.stage === "stopped";
  if (session.pause || (!wrong && !refused)) return null;
  const again = TERMINAL_STAGES.includes(session.stage)
    ? (hint: string) => <Button size="sm" onClick={() => onAgain(hint)}>{hint.trim() ? "Start again with this hint" : "Start again"}</Button> : undefined;
  return (
    <section className="agent-room-gate" aria-label="What went wrong">
      {wrong && <TroubleCard wrong={wrong} session={session}>{again}</TroubleCard>}
      {refused && <WhatWasWrong session={session} />}
    </section>
  );
}
