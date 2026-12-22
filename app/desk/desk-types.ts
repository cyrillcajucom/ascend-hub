import type { AgentId } from "../room/room-types";

// The shapes of the room's /desk answers (scripts/agent-room/brain.mjs and brain-routes.mjs).
export type Level = "quick" | "normal" | "hard";
export type DeskAction = { n: number; type: string; text: string; state: "done" | "undone" | "waiting" | "accepted" | "refused"; why?: string; made?: string };
export type DeskMessage = {
  id: string; at: string; from: "you" | "hub" | AgentId; text: string; failed?: boolean; level?: Level; auto?: boolean; model?: string;
  sources?: string[]; tried?: { agent: AgentId; model: string; why: string }[]; actions?: DeskAction[]; ms?: number;
};
// agent is null while the turn waits for a free slot.
export type Thinking = { since: string; agent: AgentId | null };
export type PathInfo = {
  id: string; name: string; kind: "path" | "mix"; parent: string | null; looks: string[]; agents: AgentId[]; repo: string | null; archived: boolean; createdAt: string;
};
// waiting: how many suggestions in its chat wait for the owner.
export type DeskPath = PathInfo & { readers: AgentId[]; waiting: number; thinking: Thinking | null };
export type Notes = { text: string; version: string };
export type OpenPath = {
  path: PathInfo; sources: { id: string; name: string }[]; readers: AgentId[]; notes: Notes; messages: DeskMessage[]; thinking: Thinking | null;
};
