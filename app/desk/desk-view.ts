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

export const mixName = (names: string[]) => names.join(" + ").slice(0, 40).replace(/\s*\+?\s*$/, "");

export const BOX = { width: 164, height: 46 };
const SUB_X = BOX.width + 50;
const MIX_X = SUB_X + BOX.width + 68; // room for the arrows that bend around the sub paths

export type MapView = { width: number; height: number; boxes: { id: string; x: number; y: number }[]; lines: { from: string; to: string; kind: "belongs" | "looks" }[] };

// Where each active path stands on the map: main paths left, each one centred on its sub paths, mixes right.
export function mapLayout(paths: DeskPath[]): MapView {
  const { mains, mixes } = treeOf(paths);
  const boxes: MapView["boxes"] = [];
  let y = 0;
  for (const { path, subs } of mains) {
    const top = y;
    for (const sub of subs) {
      boxes.push({ id: sub.id, x: SUB_X, y });
      y += 66;
    }
    if (!subs.length) y += 66;
    boxes.push({ id: path.id, x: 0, y: (top + y - 66) / 2 });
    y += 16;
  }
  mixes.forEach((mix, n) => boxes.push({ id: mix.id, x: MIX_X, y: n * 78 }));
  const drawn = (id: string) => boxes.some(b => b.id === id);
  return {
    width: mixes.length ? MIX_X + BOX.width + 8 : SUB_X + BOX.width + 54,
    height: Math.max(0, ...boxes.map(b => b.y + BOX.height)) + 10,
    boxes,
    lines: [
      ...mains.flatMap(m => m.subs.map(s => ({ from: s.id, to: m.path.id, kind: "belongs" as const }))),
      ...paths.filter(p => drawn(p.id)).flatMap(p => p.looks.filter(drawn).map(to => ({ from: p.id, to, kind: "looks" as const }))),
    ],
  };
}
