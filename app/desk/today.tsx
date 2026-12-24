"use client";
import { useState } from "react";
import { Button } from "@/components/neo/button";
import { Checkbox } from "@/components/neo/checkbox";
import { Input } from "@/components/neo/input";
import { LimitsBars } from "../room/limits-panel";
import { SideSection } from "../room/room-parts";
import { useNow } from "../status/use-now";
import type { BriefKind, BriefTimes, Reminder, Today } from "./desk-types";
import { dayWords, EXECUTIVE, laterReminders } from "./desk-view";
import { ReminderRow, type ItemChange } from "./path-lists";

const BRIEFS: [BriefKind, string][] = [["morning", "Morning brief"], ["evening", "Evening summary"]];

function Briefs({ times, save }: { times: BriefTimes; save: (times: BriefTimes) => Promise<boolean> }) {
  const [draft, setDraft] = useState<BriefTimes | null>(null); // a time field is empty while it is being typed
  const shown = draft ?? times;
  const on = BRIEFS.filter(([kind]) => times[kind]).map(([kind]) => times[kind]);
  return (
    <SideSection title="Briefs" value={on.length ? on.join(", ") : "off"}>
      <form className="desk-briefs" onSubmit={e => { e.preventDefault(); void save(shown).then(saved => { if (saved) setDraft(null); }); }}>
        {BRIEFS.map(([kind, name]) => (
          <label key={kind}>{name} <Input type="time" value={shown[kind] ?? ""} onChange={e => setDraft({ ...shown, [kind]: e.target.value || null })} /> <small>{shown[kind] ? "" : "Off"}</small></label>
        ))}
        <Button type="submit" size="sm" disabled={!draft}>Save</Button>
      </form>
      <p className="agent-room-hint">Hub posts the list in this chat at that time, while the Agent Room is running. Claude adds a line on what comes first. Leave a time empty to turn it off.</p>
    </SideSection>
  );
}

// The Executive's right column: what needs the owner, across every path.
// own: the Executive's own reminders.
export function TodayLists({ today, own, change, saveBriefs, onOpen }: {
  today: Today; own: Reminder[]; change: (pathId: string, change: ItemChange) => void; saveBriefs: (times: BriefTimes) => Promise<boolean>; onOpen: (id: string) => void;
}) {
  const now = new Date(useNow(30_000));
  const { due, next, moreNext, vision, tasks, moreTasks, room, quota, briefs } = today;
  const where = (r: { path: string; pathName: string }) => (r.path === EXECUTIVE ? undefined : r.pathName);
  const later = laterReminders(own, today);
  const byPath = [...new Set(tasks.map(t => t.path))].map(id => tasks.filter(t => t.path === id));
  return (
    <>
      <SideSection title="Due now" value={due.length ? `${due.length}` : "nothing"} open>
        {due.length ? <ul className="desk-items">{due.map(r => <ReminderRow key={r.id} reminder={r} where={where(r)} now={now} change={c => change(r.path, c)} />)}</ul>
          : <p className="agent-room-hint">Nothing is due.</p>}
      </SideSection>
      <SideSection title="Coming up" value={next.length ? `${next.length}` : "nothing"} open>
        {next.length ? <ul className="desk-items">{next.map(r => <ReminderRow key={r.id} reminder={r} where={where(r)} now={now} change={c => change(r.path, c)} />)}</ul>
          : <p className="agent-room-hint">No reminders in the next seven days. Type “remind me tomorrow at 9 to …”.</p>}
        {moreNext > 0 && <p className="agent-room-hint">And {moreNext} more in the paths themselves.</p>}
      </SideSection>
      {later.length > 0 && (
        <SideSection title="Later" value={`${later.length}`} open>
          <ul className="desk-items">{later.map(r => <ReminderRow key={r.id} reminder={r} now={now} change={c => change(EXECUTIVE, c)} />)}</ul>
        </SideSection>
      )}
      <SideSection title="Open tasks" value={`${tasks.length + moreTasks}`} open>
        {byPath.map(list => (
          <div key={list[0].path} className="desk-task-group">
            <button type="button" className="desk-link" onClick={() => onOpen(list[0].path)}>{list[0].pathName}</button>
            <ul className="desk-items">
              {list.map(t => (
                <li key={t.n}>
                  <label className="agent-room-check desk-item-text"><Checkbox checked={false} onCheckedChange={() => change(t.path, { list: "tasks", ref: t.n, do: "done" })} /> <span>{t.kind === "bug" && <b>Bug: </b>}{t.text}</span></label>
                </li>
              ))}
            </ul>
          </div>
        ))}
        {!tasks.length && <p className="agent-room-hint">No open tasks.</p>}
        {moreTasks > 0 && <p className="agent-room-hint">And {moreTasks} more in the paths themselves.</p>}
      </SideSection>
      <SideSection title="Agent Room" value={room.session ? room.session.needs ? "needs you" : "working" : "idle"} open={Boolean(room.session) || room.queued > 0}>
        <p className="desk-room-line">{room.session ? <><b>{room.session.title}</b>{room.session.needs ? `: ${room.session.needs}` : ""}</> : "Nothing is running."}{room.queued ? ` ${room.queued} waiting in the queue.` : ""}</p>
        <a href="/room">Open the Agent Room</a>
      </SideSection>
      <SideSection title="Plan limits"><LimitsBars quota={quota} /></SideSection>
      {vision.length > 0 && (
        <SideSection title="From Vision" value={`${vision.length}`} open>
          <ul className="desk-items">{vision.map(v => <li key={`${v.at} ${v.text}`}><span className="desk-item-text">{v.text} <small>{dayWords(v.at, now)}</small></span></li>)}</ul>
          <p className="agent-room-hint">Tell Vision when it is done.</p>
        </SideSection>
      )}
      <Briefs times={briefs} save={saveBriefs} />
    </>
  );
}
