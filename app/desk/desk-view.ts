import type { AgentId } from "../room/room-types";
import type { DeskMessage, DeskPath, Thinking } from "./desk-types";

// The Desk names the models people know; the Agent Room calls agy by its CLI's name, Antigravity.
export const DESK_NAMES: Record<AgentId, string> = { codex: "Codex", claude: "Claude", agy: "Gemini" };

const COLORS = ["#6ea8fe", "#f2c14e", "#7fb069", "#e58fb1", "#8fd3d1", "#ff9d5c"];
// A main path keeps its colour for life, and its sub paths share it.
export const colorOf = (path: Pick<DeskPath, "id" | "parent" | "kind">) =>
  path.kind === "mix" ? "#c9a0dc" : COLORS[parseInt((path.parent ?? path.id).slice(-6), 16) % COLORS.length] ?? COLORS[0];

export type PathTreeView = { mains: { path: DeskPath; subs: DeskPath[] }[]; mixes: DeskPath[]; archived: DeskPath[] };

export function treeOf(paths: DeskPath[]): PathTreeView {
  const active = paths.filter(p => !p.archived);
  // A sub path whose main path cannot be read stands on its own, so it never disappears.
  const isMain = (p: DeskPath) => p.kind === "path" && !paths.some(o => o.id === p.parent);
  return {
    mains: active.filter(isMain).map(path => ({ path, subs: active.filter(p => p.parent === path.id) })),
    mixes: active.filter(p => p.kind === "mix"),
    archived: paths.filter(p => p.archived),
  };
}

// "Work / Tasks" for a sub path.
export function fullName(path: Pick<DeskPath, "name" | "parent">, paths: DeskPath[]): string {
  const parent = paths.find(p => p.id === path.parent);
  return parent ? `${parent.name} / ${path.name}` : path.name;
}

const SENTENCES: Record<string, string> = { "at its limit": "was at its limit", "not installed": "is not installed" };
const AS_IT_IS = ["timed out", "gave no answer", "asked for a stronger model", "ran a command Hub does not allow"];
const whyNot = ({ agent, why }: { agent: AgentId; why: string }) =>
  `${DESK_NAMES[agent]} ${SENTENCES[why] ?? (AS_IT_IS.includes(why) ? why : `failed: ${why.replace(/\.$/, "")}`)}.`;

// Who answered, how strong a model it was, and why an AI that comes first did not.
export function answeredBy(message: DeskMessage): string {
  const who = message.from === "you" || message.from === "hub" ? [] : [`${DESK_NAMES[message.from]}, ${message.level}${message.auto ? " (picked by Auto)" : ""}`];
  const tried = (message.tried ?? []).map(whyNot);
  return [who.length && tried.length ? `${who[0]}.` : who[0], ...tried].filter(Boolean).join(" ");
}

// True when the last question has no answer and nobody is working on one: an error, or Hub closed meanwhile.
export function unanswered(messages: DeskMessage[], thinking: Thinking | null): boolean {
  const last = messages.at(-1);
  return !thinking && Boolean(last && (last.from === "you" || last.failed));
}
