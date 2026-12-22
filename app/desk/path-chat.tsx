"use client";
import { SendHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/neo/button";
import { NativeSelect, NativeSelectOption } from "@/components/neo/native-select";
import { Markdown } from "../room/markdown";
import { useNow } from "../status/use-now";
import type { DeskAction, DeskMessage, OpenPath, Thinking } from "./desk-types";
import { answeredBy, DESK_NAMES, unanswered } from "./desk-view";

const MAX_MESSAGE = 8000;
// Sends one request about this path; gives back an error text, or null.
export type SendToPath = (verb: string, body?: unknown) => Promise<string | null>;

function when(iso: string): string {
  const at = new Date(iso);
  const sameDay = at.toDateString() === new Date().toDateString();
  return at.toLocaleString([], { ...(sameDay ? {} : { day: "numeric", month: "short" }), hour: "2-digit", minute: "2-digit" });
}

function Chip({ action, act, onOpen }: { action: DeskAction; act: (what: "undo" | "accept") => void; onOpen: (id: string) => void }) {
  const { type, text, state, why, made } = action;
  if (state === "refused") return <li className="desk-chip is-refused"><span><b>Not done:</b> {text ? `“${text}”. ` : ""}{why}</span></li>;
  if (type === "new-path") {
    return (
      <li className={`desk-chip${state === "undone" ? " is-undone" : ""}`}>
        <span>{state === "accepted" ? "Created the path" : "New path?"} <b>{text}</b></span>
        {state === "waiting" && <button type="button" onClick={() => act("accept")}>Create path</button>}
        {state === "waiting" && <button type="button" onClick={() => act("undo")}>No</button>}
        {state === "accepted" && made && <button type="button" onClick={() => onOpen(made)}>Open</button>}
      </li>
    );
  }
  return (
    <li className={`desk-chip${state === "undone" ? " is-undone" : ""}`}>
      <span><b>Noted:</b> {text}</span>
      {state === "done" && <button type="button" onClick={() => act("undo")}>Undo</button>}
    </li>
  );
}

function Bubble({ message, act, onOpen }: { message: DeskMessage; act: (n: number, what: "undo" | "accept") => void; onOpen: (id: string) => void }) {
  const how = answeredBy(message);
  return (
    <article className={`desk-msg is-${message.from}`}>
      <header><b>{message.from === "you" ? "You" : message.from === "hub" ? "Hub" : DESK_NAMES[message.from]}</b><time dateTime={message.at}>{when(message.at)}</time></header>
      {message.from === "you" ? <p className="desk-typed">{message.text}</p> : message.text && <Markdown text={message.text} />}
      {message.actions && message.actions.length > 0 && (
        <ul className="desk-chips">{message.actions.map(a => <Chip key={a.n} action={a} act={what => act(a.n, what)} onOpen={onOpen} />)}</ul>
      )}
      {how && <footer title={message.model}>{how}</footer>}
    </article>
  );
}

function ThinkingLine({ thinking }: { thinking: Thinking }) {
  const seconds = Math.max(0, Math.round((useNow(1000) - Date.parse(thinking.since)) / 1000));
  return <p className="desk-thinking">{thinking.agent ? `${DESK_NAMES[thinking.agent]} is thinking…` : "Waiting for a free slot…"} <span aria-hidden="true">{seconds} s</span></p>;
}

function Composer({ name, busy, draft, onDraft, onSend }: { name: string; busy: boolean; draft: string; onDraft: (text: string) => void; onSend: (text: string, level: string) => Promise<boolean> }) {
  const [level, setLevel] = useState("auto");
  const [sending, setSending] = useState(false);
  const blocked = busy || sending || !draft.trim();
  const submit = async () => {
    if (blocked) return;
    setSending(true);
    const sent = await onSend(draft, level);
    setSending(false);
    if (sent) setLevel("auto");
  };
  return (
    <form className="desk-composer" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <textarea value={draft} onChange={e => onDraft(e.target.value)} readOnly={sending} maxLength={MAX_MESSAGE} rows={1} aria-label={`Message ${name}`} placeholder={`Message ${name}…`}
        onKeyDown={e => {
          // Enter during text composition (Chinese, Japanese) picks a word; it must not send.
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          void submit();
        }} />
      <NativeSelect size="sm" aria-label="How strong a model to use" value={level} onChange={e => setLevel(e.target.value)} title="Auto picks a cheap model for a simple question and a stronger one when it needs it">
        <NativeSelectOption value="auto">Auto</NativeSelectOption>
        <NativeSelectOption value="quick">Quick</NativeSelectOption>
        <NativeSelectOption value="normal">Normal</NativeSelectOption>
        <NativeSelectOption value="hard">Hard</NativeSelectOption>
      </NativeSelect>
      <Button type="submit" size="sm" disabled={blocked}><SendHorizontal aria-hidden="true" /> Send</Button>
    </form>
  );
}

// One path's chat. Mounted per path, so an error or a level never carries over to the next one; the draft lives in the page.
export function PathChat({ open, draft, onDraft, send, onOpen }: { open: OpenPath; draft: string; onDraft: (text: string) => void; send: SendToPath; onOpen: (id: string) => void }) {
  const { path, messages, thinking } = open;
  const [error, setError] = useState<string | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const lastId = messages.at(-1)?.id;
  const busy = thinking !== null;
  // Follows the newest message, unless the owner scrolled up to read.
  useEffect(() => {
    if (atEnd.current) log.current?.scrollTo({ top: log.current.scrollHeight });
  }, [lastId, busy, error]);
  const run = async (verb: string, body?: unknown) => {
    const failed = await send(verb, body);
    setError(failed);
    return failed === null;
  };
  return (
    <>
      <div ref={log} className="desk-chat" role="log" aria-label={`Chat with ${path.name}`} tabIndex={0}
        onScroll={e => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120; }}>
        {messages.length === 0 && <p className="desk-hint">This path only knows what you tell it here and what is in its notes.</p>}
        {messages.map(m => <Bubble key={m.id} message={m} act={(n, what) => void run("act", { message: m.id, n, do: what })} onOpen={onOpen} />)}
        {thinking && <ThinkingLine thinking={thinking} />}
        {unanswered(messages, thinking) && !path.archived && (
          <p className="desk-thinking">No answer yet. <Button type="button" size="xs" variant="neutral" onClick={() => void run("retry")}>Try again</Button></p>
        )}
        {error && <p role="alert" className="agent-room-error">{error}</p>}
      </div>
      {!path.archived && (
        <Composer name={path.name} busy={busy} draft={draft} onDraft={onDraft} onSend={async (text, level) => {
          atEnd.current = true;
          const sent = await run("chat", { text, level });
          if (sent) onDraft("");
          return sent;
        }} />
      )}
    </>
  );
}
