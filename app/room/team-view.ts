import { messageLine } from "./deck/deck-view";
import { AGENT_IDS, AGENT_NAMES, TERMINAL_STAGES, type AgentId, type Message, type PlanTask, type SessionView } from "./room-types";
import { formatTokens } from "./workflow-view";

// live: somebody works on it, you: it waits for the owner, wait: for something else, done: nothing left to do.
export type PartTone = "live" | "you" | "wait" | "done";
export type BoardPart = { id: number; title: string; agent: AgentId; state: string; tone: PartTone; last: string | null; since: string | null; look: string | null };

const list = (words: string[]) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : words[0] ?? "");

function lookLine(look: PlanTask["look"]): string | null {
  if (!look) return null;
  if (!look.agent) return `No second look: ${look.skipped}`;
  return look.ok ? `${AGENT_NAMES[look.agent]} found nothing to change` : `${AGENT_NAMES[look.agent]} asked for changes: ${look.notes}`;
}

function stateOf(task: PlanTask, session: SessionView, now: number): { state: string; tone: PartTone } {
  const say = (state: string, tone: PartTone) => ({ state, tone });
  const tasks = session.plan?.tasks ?? [];
  if (task.status === "done") return say("Done", "done");
  if (task.status === "skipped") return say("Skipped", "done");
  if (TERMINAL_STAGES.includes(session.stage)) return say("Not built", "done");
  const question = session.questions?.find(q => q.task === task.id && !q.answer && !q.closed);
  if (task.status === "waiting" || task.held || question?.waiting) return say("Waiting for you", "you");
  if (question) return say(question.to === "owner" ? "The Executive checks your notes" : `Asked ${tasks[question.to - 1]?.title ?? "another part"} a question`, "live");
  const looking = session.working?.find(w => w.task === task.id && w.activity === "second look");
  if (looking) return say(`${AGENT_NAMES[looking.agent]} looks at it`, "live");
  if (task.status === "built") return session.checking?.label.startsWith(`task ${task.id} `) ? say("Checks are running", "live") : say("Ready to merge", "wait");
  if (task.status !== "pending") return say("Working", "live");
  const needs = (task.after ?? []).map(id => tasks[id - 1]).filter(t => t && t.status !== "done" && t.status !== "skipped");
  if (needs.length) return say(`Waits for ${list(needs.map(t => t.title))}`, "wait");
  if (Date.parse(session.resting?.[task.assignee] ?? "") > now) return say(`Waits for ${AGENT_NAMES[task.assignee]}'s limit`, "wait");
  return say(task.rounds ? "Goes on with changes" : "Waits for a place", "wait");
}

// Every part of a team in plain words: who has it, what happens to it now, and the last thing said about it.
export function teamBoard(session: SessionView, now: number): BoardPart[] {
  return (session.plan?.tasks ?? []).map(task => {
    const last = session.transcript.findLast(m => m.task === task.id);
    const seat = session.working?.find(w => w.task === task.id);
    return {
      id: task.id, title: task.title, agent: task.assignee, ...stateOf(task, session, now),
      last: last ? messageLine(last).text : null, since: seat?.since ?? last?.at ?? null, look: lookLine(task.look),
    };
  });
}

// What the plan will take, for the plan gate. Empty for a plan without a preview (not a team's).
export function previewLines({ tasks, preview }: NonNullable<SessionView["plan"]>): string[] {
  if (!preview) return [];
  const steps = preview.steps.map((ids, i) => {
    const names = ids.map(id => tasks[id - 1]?.title ?? `part ${id}`).join(", ");
    const start = i === 0 ? (ids.length > 1 || preview.steps.length === 1 ? "" : "First ") : "Then ";
    return ids.length > 1 ? `${start ? `${start}together` : "Together"}: ${names}.` : `${start}${names}.`;
  });
  const used = AGENT_IDS.filter(id => preview.tokens?.[id]).map((id, i) => `${formatTokens(preview.tokens![id]!)}${i ? "" : " tokens"} for ${AGENT_NAMES[id]}`);
  return [
    steps.join(" "),
    preview.minutes ? `About ${preview.minutes[0]} to ${preview.minutes[1]} minutes and ${preview.turns} turns, from your last ${preview.builds} builds.`
      : `About ${preview.turns} turns. A time needs three finished builds to go by.`,
    ...(used.length ? [`About ${list(used)}.`] : []),
    ...(preview.room ? [`Room left: ${preview.room}.`] : []),
  ];
}

const MAX_TASK = 4000;
const DECIDED = "\n\nDECIDED IN A DEBATE:\n";

// What to build after a debate: its question, and what the judge recommended.
export function buildDraft({ task, answer }: Pick<SessionView, "task" | "answer">): string {
  const verdict = answer ?? "";
  const decision = (/^## Recommendation\s*\n([^]*?)(?=^## |(?![^]))/m.exec(verdict)?.[1] ?? verdict).trim().slice(0, 2400);
  return `${task.slice(0, MAX_TASK - DECIDED.length - decision.length)}${DECIDED}${decision}`;
}

export type ChatLine = { message: Message; answers: Message[] };

// The chat with every answer under its question: in a team others speak in between.
export function chatLines(messages: Message[]): ChatLine[] {
  const asked = new Map<number, ChatLine>();
  const lines: ChatLine[] = [];
  for (const message of messages) {
    const question = message.ask && message.kind !== "ask" ? asked.get(message.ask) : undefined;
    if (question) { question.answers.push(message); continue; }
    const line = { message, answers: [] };
    if (message.kind === "ask" && message.ask) asked.set(message.ask, line);
    lines.push(line);
  }
  return lines;
}
