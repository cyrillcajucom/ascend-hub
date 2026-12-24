"use client";
import { Button } from "@/components/neo/button";
import { Checkbox } from "@/components/neo/checkbox";
import { NativeSelect, NativeSelectOption } from "@/components/neo/native-select";
import { SideSection } from "../room/room-parts";
import { useNow } from "../status/use-now";
import type { Entry, Reminder, Task, Tracker, TrackerKind } from "./desk-types";
import { dayWords, REPEATS, whenWords } from "./desk-view";

const DAY_MS = 24 * 60 * 60_000;

// One change to something Hub keeps for a path. ref: the task's number, or the id of a reminder or an entry.
export type ItemChange = { list: "tasks" | "reminders" | "tracker"; ref: number | string; do: "done" | "open" | "remove"; dueSince?: string | null };
export type ChangeItem = (change: ItemChange) => void;

export const answered = (r: Reminder): ItemChange => ({ list: "reminders", ref: r.id, do: "done", dueSince: r.dueSince });

// A reminder with its time. where: the path's name, when that is not clear from the place it stands in.
export function ReminderRow({ reminder, where, now, change }: { reminder: Reminder; where?: string; now: Date; change: ChangeItem }) {
  const { id, text, at, repeat, dueSince } = reminder;
  return (
    <li className={dueSince ? "is-due" : undefined}>
      <span className="desk-item-text">{text} <small>{[dueSince || new Date(at) > now ? whenWords(reminder, now) : "now", REPEATS[repeat], where].filter(Boolean).join(", ")}</small></span>
      {dueSince && <Button type="button" size="xs" aria-label={`Done: ${text}`} onClick={() => change(answered(reminder))}>Done</Button>}
      <Button type="button" size="xs" variant="neutral" aria-label={`Remove: ${text}`} onClick={() => change({ list: "reminders", ref: id, do: "remove" })}>Remove</Button>
    </li>
  );
}

export function TasksSection({ tasks, change }: { tasks: Task[]; change: ChangeItem }) {
  const now = useNow(60_000);
  const open = tasks.filter(t => !t.doneAt);
  const done = tasks.filter(t => t.doneAt && now - Date.parse(t.doneAt) < 7 * DAY_MS).sort((a, b) => b.doneAt!.localeCompare(a.doneAt!));
  return (
    <SideSection title="Tasks" value={open.length ? `${open.length} open` : "none open"} open={tasks.length > 0}>
      {open.length + done.length > 0 && (
        <ul className="desk-items">
          {[...open, ...done].map(t => (
            <li key={t.n} className={t.doneAt ? "is-done" : undefined}>
              <label className="agent-room-check desk-item-text">
                <Checkbox checked={Boolean(t.doneAt)} onCheckedChange={() => change({ list: "tasks", ref: t.n, do: t.doneAt ? "open" : "done" })} /> <span>{t.kind === "bug" && <b>Bug: </b>}{t.text}</span>
              </label>
              <Button type="button" size="xs" variant="neutral" aria-label={`Remove: ${t.text}`} onClick={() => change({ list: "tasks", ref: t.n, do: "remove" })}>Remove</Button>
            </li>
          ))}
        </ul>
      )}
      <p className="agent-room-hint">Type “task …” in the chat to add one, and “done …” to finish it.</p>
    </SideSection>
  );
}

export function RemindersSection({ reminders, change }: { reminders: Reminder[]; change: ChangeItem }) {
  const now = new Date(useNow(30_000));
  const open = reminders.filter(r => !r.doneAt);
  return (
    <SideSection title="Reminders" value={open.length ? `${open.length}` : "none"} open={open.length > 0}>
      {open.length > 0 && <ul className="desk-items">{open.map(r => <ReminderRow key={r.id} reminder={r} now={now} change={change} />)}</ul>}
      <p className="agent-room-hint">Type “remind me tomorrow at 9 to …” in the chat.</p>
    </SideSection>
  );
}

const TRACKERS: Record<TrackerKind, { name: string; how: string }> = {
  calories: { name: "Calories", how: "Type what you had: “ate 150 g rice and 2 eggs” (grams make the estimate better), “water 500 ml”, or “correct 450” to fix the last meal. It is Vision’s food diary, so both show the same. An AI reads it only when every path with this tracker allows that AI." },
  gym: { name: "Gym", how: "Type the exercise with its weight and sets: “gym squat 80kg 3x5”." },
  weight: { name: "Weight", how: "Type “weight 70.5”." },
};

function EntryRow({ entry, now, change }: { entry: Entry; now: Date; change: ChangeItem }) {
  return (
    <li>
      <span className="desk-item-text">{entry.text}{entry.estimate ? " (estimate)" : ""} <small>{dayWords(entry.at, now)}</small></span>
      <Button type="button" size="xs" variant="neutral" aria-label={`Remove: ${entry.text}`} onClick={() => change({ list: "tracker", ref: entry.ref, do: "remove" })}>Remove</Button>
    </li>
  );
}

export function TrackerSection({ kind, tracker, choose, change }: { kind: TrackerKind | null; tracker: Tracker | null; choose: (kind: TrackerKind | null) => void; change: ChangeItem }) {
  const now = new Date(useNow(60_000));
  const shown = tracker && tracker.kind === kind ? tracker : null; // the choice shows at once, its entries a moment later
  const eaten = shown?.kind === "calories" ? shown.today.reduce((sum, e) => sum + (typeof e.values.kcal === "number" ? e.values.kcal : 0), 0) : 0;
  const last = shown?.recent[0];
  return (
    <SideSection title="Tracker" value={!kind ? "none" : eaten ? `${eaten} kcal today` : TRACKERS[kind].name} open={kind !== null}>
      <NativeSelect size="sm" aria-label="Tracker" value={kind ?? ""} onChange={e => choose((e.target.value || null) as TrackerKind | null)}>
        <NativeSelectOption value="">none</NativeSelectOption>
        {Object.entries(TRACKERS).map(([id, { name }]) => <NativeSelectOption key={id} value={id}>{name}</NativeSelectOption>)}
      </NativeSelect>
      {shown?.problem && <p role="alert" className="agent-room-error">{shown.problem}</p>}
      {shown && !shown.problem && shown.today.length > 0 && <ul className="desk-items">{shown.today.map(e => <EntryRow key={e.ref} entry={e} now={now} change={change} />)}</ul>}
      {shown && !shown.problem && !shown.today.length && <p className="agent-room-hint">Nothing logged today.{last ? ` Last: ${last.text}, ${dayWords(last.at, now)}.` : ""}</p>}
      <p className="agent-room-hint">{kind ? TRACKERS[kind].how : "Keeps meals, training or body weight typed in this chat, without an AI."}</p>
    </SideSection>
  );
}
