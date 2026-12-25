"use client";
import { FolderPlus, Paperclip, SendHorizontal } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/neo/button";
import { NativeSelect, NativeSelectOption } from "@/components/neo/native-select";
import { mimeOf } from "../../scripts/agent-room/file-kinds.mjs";
import { Markdown } from "../room/markdown";
import { sizeLabel } from "../room/room-parts";
import { useNow } from "../status/use-now";
import type { AttachedFile, DeskAction, DeskMessage, DeskPath, OpenPath, ReminderView, Thinking } from "./desk-types";
import { answeredBy, chipText, DESK_NAMES, EXECUTIVE, fullName, unanswered, whenWords } from "./desk-view";
import { addUploads, dropped, fileUrl, groupFiles, type Picked, type Upload } from "./uploads";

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

// What the owner attached to a message. Pictures are shown, everything else opens in its own tab.
function Attached({ files, urlOf }: { files: AttachedFile[]; urlOf: (n: number) => string }) {
  const link = ({ path, size, n }: AttachedFile & { n: number }) => <a href={urlOf(n)} target="_blank" rel="noopener">{path} <small>{sizeLabel(size)}</small></a>;
  return (
    <ul className="desk-files" aria-label="Attached">
      {groupFiles(files).map(({ name, folder, files: own }) => (
        <li key={own[0].n}>
          {folder ? <details><summary>{name} <small>{own.length} {own.length === 1 ? "file" : "files"}</small></summary><ul>{own.map(f => <li key={f.n}>{link(f)}</li>)}</ul></details>
            // eslint-disable-next-line @next/next/no-img-element -- a private file of the room, never an asset of the site
            : own[0].kind === "image" ? <a href={urlOf(own[0].n)} target="_blank" rel="noopener"><img src={urlOf(own[0].n)} alt={name} loading="lazy" /></a>
            : link(own[0])}
        </li>
      ))}
    </ul>
  );
}

// again: asks an AI instead of this saved answer; only the newest message has it.
function Bubble({ message, pathId, executive, paths, act, again, onOpen }: {
  message: DeskMessage; pathId: string; executive: boolean; paths: DeskPath[]; act: (n: number, what: "undo" | "accept") => void; again: (() => void) | null; onOpen: (id: string) => void;
}) {
  const how = answeredBy(message);
  const placeOf = (action: DeskAction) => {
    const path = paths.find(p => p.id === action.path);
    return path ? fullName(path, paths) : null;
  };
  return (
    <article className={`desk-msg is-${message.from}`}>
      <header><b>{nameOf(message, executive)}</b><time dateTime={message.at}>{when(message.at)}</time></header>
      {message.from === "you" ? message.text && <p className="desk-typed">{message.text}</p> : message.text && <Markdown text={message.text} />}
      {message.files && <Attached files={message.files} urlOf={n => fileUrl(pathId, message.id, n)} />}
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

// What will go out with the message, each with a button to take it off again.
function UploadChips({ uploads, onUploads }: { uploads: Upload[]; onUploads: (next: Upload[]) => void }) {
  return (
    <ul className="agent-room-attachments desk-uploads" aria-label="Attachments">
      {groupFiles(uploads).map(({ name, folder, files }) => (
        <li key={`${files[0].n} ${name}`}>
          {/* eslint-disable-next-line @next/next/no-img-element -- not sent anywhere yet, so there is no address to load it from */}
          {!folder && files[0].kind === "image" && <img src={`data:${mimeOf(name)};base64,${files[0].data}`} alt="" />}
          <span>{name}</span><small>{folder ? `${files.length} ${files.length === 1 ? "file" : "files"}, ` : ""}{sizeLabel(files.reduce((sum, f) => sum + f.size, 0))}</small>
          <button type="button" aria-label={`Remove ${name}`} onClick={() => onUploads(uploads.filter((_, n) => !files.some(f => f.n === n)))}>×</button>
        </li>
      ))}
    </ul>
  );
}

function Composer({ name, placeholder, busy, draft, onDraft, uploads, onUploads, onSend }: {
  name: string; placeholder: string; busy: boolean; draft: string; onDraft: (text: string) => void; uploads: Upload[]; onUploads: (next: Upload[]) => void;
  onSend: (text: string, level: string) => Promise<boolean>;
}) {
  const [level, setLevel] = useState("auto");
  const [sending, setSending] = useState(false);
  const [reading, setReading] = useState(0);
  const [over, setOver] = useState(false); // files are being dragged over the page
  const [said, setSaid] = useState<string | null>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const folderPicker = useRef<HTMLInputElement>(null);
  // Adds run one after another from the latest list, so a paste and a pick close together both land.
  const latest = useRef(uploads);
  const queue = useRef(Promise.resolve());
  useEffect(() => { latest.current = uploads; }, [uploads]);
  const add = (picked: Picked[] | Promise<Picked[]>) => {
    if (sending) return;
    setReading(n => n + 1);
    queue.current = queue.current.then(async () => {
      const result = await addUploads(latest.current, await picked);
      latest.current = result.next;
      onUploads(result.next);
      setSaid(result.said);
    }).catch(() => setSaid("A file could not be read.")).finally(() => setReading(n => n - 1));
  };
  // The whole page takes a drop: beside the box the browser would open the file and leave the Desk.
  useEffect(() => {
    const holds = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
    const onOver = (e: DragEvent) => { if (holds(e)) { e.preventDefault(); setOver(true); } };
    const onLeave = (e: DragEvent) => { if (!e.relatedTarget) setOver(false); };
    const onDrop = (e: DragEvent) => { if (e.dataTransfer && holds(e)) { e.preventDefault(); setOver(false); add(dropped(e.dataTransfer)); } };
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  });
  const pick = (input: HTMLInputElement) => {
    add([...(input.files ?? [])].map(file => ({ path: file.webkitRelativePath || file.name, file })));
    input.value = ""; // so the same file can be picked again
  };
  const blocked = busy || sending || reading > 0 || (!draft.trim() && !uploads.length);
  const submit = async () => {
    if (blocked) return;
    setSending(true);
    const sent = await onSend(draft, level);
    setSending(false);
    if (!sent) return;
    setLevel("auto");
    setSaid(null);
  };
  return (
    <form className={`desk-composer${over ? " is-over" : ""}`} onSubmit={e => { e.preventDefault(); void submit(); }}>
      {uploads.length > 0 && <UploadChips uploads={uploads} onUploads={onUploads} />}
      {(over || reading > 0 || said) && <p role="status" className="desk-composer-note">{over ? "Drop to attach." : reading > 0 ? "Reading the files…" : said}</p>}
      <input ref={filePicker} type="file" multiple hidden onChange={e => pick(e.currentTarget)} />
      <input ref={folderPicker} type="file" multiple hidden {...{ webkitdirectory: "" }} onChange={e => pick(e.currentTarget)} />
      <textarea value={draft} onChange={e => onDraft(e.target.value)} readOnly={sending} maxLength={MAX_MESSAGE} rows={1} aria-label={`Message ${name}`} placeholder={placeholder}
        onPaste={e => {
          const files = [...e.clipboardData.files];
          if (!files.length || e.clipboardData.types.includes("text/plain")) return; // cells copied from a sheet come as text and as a picture
          e.preventDefault();
          // A copied picture always arrives as "image.png".
          add(files.map((file, i) => ({ path: file.name === "image.png" ? `screenshot-${Date.now().toString(36)}${i ? `-${i + 1}` : ""}.png` : file.name, file })));
        }}
        onKeyDown={e => {
          // Enter during text composition (Chinese, Japanese) picks a word; it must not send.
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          void submit();
        }} />
      <Button type="button" size="icon-sm" variant="neutral" aria-label="Attach photos or files" title="Attach photos, PDFs or text files. You can also paste a picture or drop files here." disabled={sending} onClick={() => filePicker.current?.click()}><Paperclip aria-hidden="true" /></Button>
      <Button type="button" size="icon-sm" variant="neutral" aria-label="Attach a folder" title="Attach a folder: up to 200 files and 12 MB. Passwords, keys and tools' own files are left out." disabled={sending} onClick={() => folderPicker.current?.click()}><FolderPlus aria-hidden="true" /></Button>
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
export function PathChat({ open, paths, due, draft, onDraft, uploads, onUploads, send, done, onOpen }: {
  open: OpenPath; paths: DeskPath[]; due: ReminderView[]; draft: string; onDraft: (text: string) => void; uploads: Upload[]; onUploads: (next: Upload[]) => void; send: SendToPath;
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
            : "This path only knows what you tell it or attach here, and what is in its notes."}</p>
        )}
        {messages.map(m => <Bubble key={m.id} message={m} pathId={path.id} executive={executive} paths={paths} act={(n, what) => void run("act", { message: m.id, n, do: what })}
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
        <Composer name={path.name} placeholder={executive ? "Ask, or type: task …, remind me …" : `Message ${path.name}…`} busy={busy} draft={draft} onDraft={onDraft} uploads={uploads} onUploads={onUploads} onSend={async (text, level) => {
          atEnd.current = true;
          const sent = await run("chat", { text, level, ...(uploads.length ? { files: uploads.map(({ path: name, data }) => ({ path: name, data })) } : {}) });
          if (sent) {
            onDraft("");
            onUploads([]);
          }
          return sent;
        }} />
      )}
    </>
  );
}
