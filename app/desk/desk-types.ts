import type { AgentId, AgentQuota } from "../room/room-types";

// The shapes of the room's /desk answers (scripts/agent-room/brain.mjs, brain-routes.mjs and briefs.mjs).
export type Level = "quick" | "normal" | "hard";
export type Repeat = "once" | "daily" | "weekdays" | "weekly";
export type TrackerKind = "calories" | "gym" | "weight";
// path: set when the action was for another path than the chat it stands in, so only by the Executive.
export type DeskAction = {
  n: number; type: string; text: string; state: "done" | "undone" | "waiting" | "accepted" | "refused"; why?: string; made?: string;
  path?: string; at?: string; repeat?: Repeat; tracker?: TrackerKind; values?: Record<string, unknown>; estimate?: boolean; agent?: AgentId; mode?: "debate" | "build";
};
export type AttachedFile = { path: string; kind: "image" | "pdf" | "text"; size: number };
export type DeskMessage = {
  id: string; at: string; from: "you" | "hub" | AgentId; text: string; failed?: boolean; level?: Level; auto?: boolean; model?: string;
  via?: "executive"; brief?: BriefKind; sources?: string[]; tried?: { agent: AgentId; model: string; why: string }[]; actions?: DeskAction[]; ms?: number;
  saved?: { at: string; question: string; path: string }; // an earlier answer, used again
  files?: AttachedFile[];
};
// agent is null while the turn waits for a free slot.
export type Thinking = { since: string; agent: AgentId | null };
export type PathInfo = {
  id: string; name: string; kind: "path" | "mix" | "executive"; parent: string | null; looks: string[]; agents: AgentId[]; repo: string | null; tracker: TrackerKind | null; archived: boolean; createdAt: string;
};
// waiting: how many suggestions in its chat wait for the owner. due: how many of its reminders are due.
export type Needs = { waiting: number; due: number; thinking: Thinking | null };
export type DeskPath = PathInfo & Needs & { readers: AgentId[] };
export type Task = { n: number; text: string; kind: "task" | "bug"; at: string; doneAt: string | null };
export type Reminder = { id: string; path: string; text: string; at: string; repeat: Repeat; dueSince: string | null; late: boolean; doneAt: string | null };
export type ReminderView = Reminder & { pathName: string };
export type Entry = { ref: string; at: string; text: string; values: Record<string, unknown>; estimate?: boolean };
export type Tracker = { kind: TrackerKind; today: Entry[]; recent: Entry[]; problem: string | null };
export type BriefKind = "morning" | "evening";
export type BriefTimes = Record<BriefKind, string | null>;
export type Today = {
  due: ReminderView[]; next: ReminderView[]; moreNext: number; vision: { text: string; at: string }[];
  tasks: { path: string; pathName: string; n: number; text: string; kind: Task["kind"] }[]; moreTasks: number; briefs: BriefTimes;
  room: { session: { title: string; stage: string; needs: string | null } | null; queued: number }; quota: Partial<Record<AgentId, AgentQuota>>;
};
export type Desk = { paths: DeskPath[]; folders: string[]; executive: Needs; today: Today; problems: string[] };
export type Notes = { text: string; version: string };
export type OpenPath = {
  path: PathInfo; sources: { id: string; name: string }[]; readers: AgentId[]; notes: Notes; messages: DeskMessage[]; thinking: Thinking | null;
  tasks: Task[]; reminders: Reminder[]; tracker: Tracker | null; problems: string[];
  page: string | null; // the key of its project's page
};
