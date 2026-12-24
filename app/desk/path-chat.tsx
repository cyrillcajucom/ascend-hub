"use client";
import { SendHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/neo/button";
import { NativeSelect, NativeSelectOption } from "@/components/neo/native-select";
import { Markdown } from "../room/markdown";
import { useNow } from "../status/use-now";
import type { DeskAction, DeskMessage, DeskPath, OpenPath, ReminderView, Thinking } from "./desk-types";
import { answeredBy, chipText, DESK_NAMES, EXECUTIVE, fullName, unanswered, whenWords } from "./desk-view";

const MAX_MESSAGE = 8000;
// Sends one request about this path; gives back an error text, or null.
export type SendToPath = (verb: string, body?: unknown) => Promise<string | null>;

function when(iso: string): string {
  const at = new Date(iso);
  const sameDay = at.toDateString() === new Date().toDateString();
  return at.toLocaleString([], { ...(sameDay ? {} : { day: "numeric", month: "short" }), hour: "2-digit", minute: "2-digit" });
}

// What the owner's click does to an action that waits for it.
const ACCEPT: Record<string, string> = { "new-path": "Create path", ask: "Send", handoff: "Send", start: "Start" };
const SENT_WHOLE = ["ask", "handoff", "start"]; // the owner reads all of it before it goes out

function Chip({ action, place, act, onOpen }: { action: DeskAction; place: string | null; act: (what: "undo" | "accept") => void; onOpen: (id: string) => void }) {
  const { type, state, why, made, path } = action;
  if (state === "refused") return <li className="desk-chip is-refused"><span><b>Not done:</b> {action.text ? `“${action.text}”. ` : ""}{why}</span></li>;
  const { label, text } = chipText(action);
  const target = path && place && <button type="button" className="desk-chip-path" onClick={() => onOpen(path)}>{place}</button>;
  return (
    <li className={`desk-chip is-${state}${SENT_WHOLE.includes(type) ? " is-whole" : ""}`}>
      <span className="desk-chip-text"><b>{label}</b> {text}</span>
      {target}
      {state === "waiting" && <button type="button" onClick={() => act("accept")}>{ACCEPT[type] ?? "Add here"}</button>}
      {state === "waiting" && <button type="button" onClick={() => act("undo")}>No</button>}
      {state === "done" && type !== "correct" && !SENT_WHOLE.includes(type) && <button type="button" onClick={() => act("undo")}>Undo</button>}
      {state === "accepted" && made && <button type="button" onClick={() => onOpen(made)}>Open</button>}
      {state === "accepted" && type === "start" && <small>In the <a href="/room">Agent Room</a>&apos;s queue. It starts when all three AIs are ready.</small>}
    </li>
  );
}

const nameOf = (message: DeskMessage, executive: boolean) => {
  if (message.from === "you") return message.via ? "You, through the Executive" : "You";
  if (message.from === "hub") return "Hub";
  return executive && message.from === "claude" ? "Executive (Claude)" : DESK_NAMES[message.from];
};

// again: asks an AI instead of this saved answer; only the newest message has it.
function Bubble({ message, executive, paths, act, again, onOpen }: {
  message: DeskMessage; executive: boolean; paths: DeskPath[]; act: (n: number, what: "undo" | "accept") => void; again: (() => void) | null; onOpen: (id: string) => void;
}) {
  const how = answeredBy(message);
  const placeOf = (action: DeskAction) => {
    const path = paths.find(p => p.id === action.path);
    return path ? fullName(path, paths) : null;
  };
  return (
    <article className={`desk-msg is-${message.from}`}>
      <header><b>{nameOf(message, executive)}</b><time dateTime={message.at}>{when(message.at)}</time></header>
      {message.from === "you" ? <p className="desk-typed">{message.text}</p> : message.text && <Markdown text={message.text} />}
      {message.actions && message.actions.length > 0 && (
        <ul className="desk-chips">{message.actions.map(a => <Chip key={a.n} action={a} place={placeOf(a)} act={what => act(a.n, what)} onOpen={onOpen} />)}</ul>
      )}
      {how && <footer title={message.model}>{how}{message.saved && again && <> <Button type="button" size="xs" variant="neutral" onClick={again}>Ask again</Button></>}</footer>}
    </article>
  );
}

// Due reminders right above the message box: in a narrow window the lists beside the chat are hidden.
function DueStrip({ due, executive, done }: { due: ReminderView[]; executive: boolean; done: (reminder: ReminderView) => void }) {
  const now = new Date(useNow(30_000));
  if (!due.length) return null;
  return (
    <ul className="desk-due" aria-label="Due reminders">
      {due.map(r => (
        <li key={r.id}>
          <span><b>{r.text}</b> <small>{whenWords(r, now)}{executive && r.path !== EXECUTIVE ? `, ${r.pathName}` : ""}</small></span>
          <Button type="button" size="xs" aria-label={`Done: ${r.text}`} onClick={() => done(r)}>Done</Button>
        </li>
      ))}
    </ul>
  );
}

function ThinkingLine({ thinking }: { thinking: Thinking }) {
  const seconds = Math.max(0, Math.round((useNow(1000) - Date.parse(thinking.since)) / 1000));
  return <p className="desk-thinking">{thinking.agent ? `${DESK_NAMES[thinking.agent]} is thinking…` : "Waiting for a free slot…"} <span aria-hidden="true">{seconds} s</span></p>;
}

function Composer({ name, placeholder, busy, draft, onDraft, onSend }: { name: string; placeholder: string; busy: boolean; draft: string; onDraft: (text: string) => void; onSend: (text: string, level: string) => Promise<boolean> }) {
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
      <textarea value={draft} onChange={e => onDraft(e.target.value)} readOnly={sending} maxLength={MAX_MESSAGE} rows={1} aria-label={`Message ${name}`} placeholder={placeholder}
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
// due: the reminders to answer here. done: answers one of them; gives back an error text, or null.
export function PathChat({ open, paths, due, draft, onDraft, send, done, onOpen }: {
  open: OpenPath; paths: DeskPath[]; due: ReminderView[]; draft: string; onDraft: (text: string) => void; send: SendToPath;
  done: (reminder: ReminderView) => Promise<string | null>; onOpen: (id: string) => void;
}) {
  const { path, messages, thinking } = open;
  const [error, setError] = useState<string | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const lastId = messages.at(-1)?.id;
  const busy = thinking !== null;
  const executive = path.id === EXECUTIVE;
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
        {messages.length === 0 && (
          <p className="desk-hint">{executive ? `${paths.length ? "" : "Add your first path on the left. "}Claude reads every path that allows it and helps you decide what comes first. Type “remind me tomorrow at 9 to …” or “task … in” and a path’s name, and Hub does it without an AI.`
            : "This path only knows what you tell it here and what is in its notes."}</p>
        )}
        {messages.map(m => <Bubble key={m.id} message={m} executive={executive} paths={paths} act={(n, what) => void run("act", { message: m.id, n, do: what })}
          again={m.id === lastId && !busy && !path.archived ? () => void run("retry", { fresh: true }) : null} onOpen={onOpen} />)}
        {thinking && <ThinkingLine thinking={thinking} />}
        {unanswered(messages, thinking) && !path.archived && (
          <p className="desk-thinking">No answer yet. <Button type="button" size="xs" variant="neutral" onClick={() => void run("retry")}>Try again</Button></p>
        )}
        {error && <p role="alert" className="agent-room-error">{error}</p>}
      </div>
      {!path.archived && <DueStrip due={due} executive={executive} done={reminder => void done(reminder).then(failed => {
        setError(failed);
        if (!failed) log.current?.focus(); // the button is gone, and the keyboard would lose its place
      })} />}
      {!path.archived && (
        <Composer name={path.name} placeholder={executive ? "Ask, or type: task …, remind me …" : `Message ${path.name}…`} busy={busy} draft={draft} onDraft={onDraft} onSend={async (text, level) => {
          atEnd.current = true;
          const sent = await run("chat", { text, level });
          if (sent) onDraft("");
          return sent;
        }} />
      )}
    </>
  );
}
