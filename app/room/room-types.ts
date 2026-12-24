export type AgentId = "codex" | "claude" | "agy";
export const AGENT_IDS: AgentId[] = ["codex", "claude", "agy"];
export const AGENT_NAMES: Record<AgentId, string> = { codex: "Codex", claude: "Claude", agy: "Antigravity" };

// wear: the role sets (frontend, security, ...) each agent wears in this session.
export type Roles = { orchestrator: AgentId; coders: AgentId[]; reviewer: AgentId | null; wear?: Partial<Record<AgentId, string[]>> };
export const DEFAULT_ROLES: Roles = { orchestrator: "codex", coders: ["claude", "agy"], reviewer: null };

export type Stage = "discuss" | "roles" | "gate-roles" | "plan" | "gate-plan" | "build" | "gate-race" | "finish" | "docs" | "gate-result"
  | "opening" | "critique" | "verdict" | "done" | "rejected" | "stopped";
export type PageLine = { text: string; files: string[] };
export type SessionMode = "build" | "debate";
export const TERMINAL_STAGES: Stage[] = ["done", "rejected", "stopped"];
export const BOARD_STAGES: Stage[] = ["build", "gate-race", "finish", "docs", "gate-result", "done", "rejected", "stopped"];

// built and waiting only exist in a team: ready to be merged, and waiting for the owner's answer.
export type TaskStatus = "pending" | "running" | "review" | "built" | "waiting" | "done" | "skipped";
export type CheckResult = { ok: boolean; code: number | null; ms: number; output: string };
// The optional lint and coverage commands after a task's checks; information only, never blocking the task.
export type LintResult = { ok: boolean; code: number | null; ms: number; summary: string };
export type CoverageResult = { ok: boolean; ms: number; percent: number | null };
// race: every coder attempts the task in its own worktree; raced: how that went and which attempt was kept.
// pick and pending: the judge's choice and the passing attempts while the race gate waits for the owner.
export type RaceResult = { attempts: { agent: AgentId; ok: boolean; commit: string | null; why: string }[]; winner: AgentId | null; reason: string;
  pick?: AgentId; pending?: { base: string; attempts: { agent: AgentId; branch: string; commit: string; check: CheckResult | null }[] } };
export type PlanTask = { id: number; title: string; assignee: AgentId; description: string; status: TaskStatus; attempts: number; commit: string | null; notes: string; check?: CheckResult; lint?: LintResult; coverage?: CoverageResult; race?: boolean; raced?: RaceResult; after?: number[]; role?: string; repo?: string;
  // In a team: the files only this part may change, what another AI found in it, its rounds, and what it needs the owner for.
  owns?: string[]; rounds?: number; held?: { kind: string; reason: string };
  look?: { agent: AgentId; ok: boolean; notes: string; skipped?: undefined } | { agent?: undefined; skipped: string };
  // The skill folders each agent opened while working on or reviewing this task (Antigravity's reads are not reported).
  skillsRead?: Partial<Record<AgentId, string[]>> };
export type Message = {
  at: string; from: AgentId | "room"; text: string;
  seq?: number; to?: AgentId[]; kind?: "assign" | "subagent" | "ask"; by?: AgentId; sub?: string;
  // The plan task it is about, and the question it asks or answers.
  task?: number; ask?: number;
  usage?: { tokens: number; costUsd: number | null };
};
export type Availability = { state: "checking" | "ready" | "offline"; detail?: string };
export type RepoChoice = { dir: string; check: string };
// An MCP server from room settings; missing lists its variables that have no value yet.
export type ConnectorChoice = { id: string; name: string; description: string; missing: string[] };
export type QuotaWindow = { usedPercent: number | null; resetsAt: string | null } | null;
export type AgentQuota = { fiveHour: QuotaWindow; weekly: QuotaWindow; seenAt?: string } | null;
export type RoomStatus = {
  online: true; agents: Record<AgentId, Availability>; folders?: string[]; repos?: RepoChoice[]; buildsRoot?: string; connectors?: ConnectorChoice[];
  quota?: Partial<Record<AgentId, AgentQuota>>; quotaWarning?: string | null;
};

// What a team's plan will take: the parts that run together, step by step, and a rough time and use from this PC's own builds.
export type PlanPreview = { steps: number[][]; turns: number; minutes: [number, number] | null; tokens: Partial<Record<AgentId, number>> | null; builds: number; room: string };

export type SessionView = {
  id: string;
  mode?: SessionMode;
  judge?: AgentId;
  answer?: string | null;
  project: string;
  projectDir: string;
  task: string;
  stage: Stage;
  roles: Roles | null;
  plan: { tasks: PlanTask[]; preview?: PlanPreview } | null;
  // The AIs that were ready when it started.
  agents?: AgentId[];
  // A team builds parts at once: size is what the owner chose, working the turns on parts that run now.
  team?: { size: number | null } | null;
  working?: { task: number; agent: AgentId; activity: string; since: string }[];
  questions?: { n: number; task: number; to: number | "owner"; question: string; answer: string | null; by: AgentId | "owner" | "executive" | null; at: string; waiting?: boolean; closed?: boolean }[];
  // Until when an AI rests after it hit a limit.
  resting?: Partial<Record<AgentId, string>>;
  // What every AI picked in a debate that ended early.
  agreed?: string | null;
  // retryAt: when a rate-limit pause resumes by itself (null once it waits for the owner).
  pause: { reason: string; at: string; kind?: "turns" | "minutes" | "rounds" | "baseline" | "guard" | "rate-limit" | "question" | "strays" | "stuck" | "nothing-ready" | "rewind"; files?: string[]; task?: number; agent?: AgentId; retryAt?: string | null } | null;
  limits?: { minutes: number; turns: number; rounds: number };
  template?: "feature" | "bugfix" | "refactor";
  models?: Partial<Record<AgentId, string>>;
  turns?: number;
  workMs?: number;
  usage?: Partial<Record<AgentId, { turns: number; tokens: number; costUsd: number }>>;
  active: {
    agent: AgentId; activity: string; since: string;
    subagents?: { id: string; label: string; tool: string | null; status: string }[];
    waiting?: boolean;
  } | null;
  transcript: Message[];
  stageLog?: { stage: Stage; at: string }[];
  repo?: { dir: string; branch: string; base: string; baseBranch: string; prUrl?: string } | null;
  check?: string | null;
  lint?: string | null;
  coverage?: string | null;
  checkRuns?: CheckRun[];
  wentWrong?: WentWrong | null;
  // What the owner said was wrong with a session they rejected or stopped.
  why?: string | null;
  ownerNotes?: { at: string; text: string }[];
  raceGate?: boolean;
  keepGoing?: boolean;
  advisers?: boolean;
  // Set while a check, lint or coverage command runs (label as in the Checks tab).
  checking?: { label: string; since: string } | null;
  // Several repos in one session: the extra repos, each with its own worktree and branch; finished after the result gate.
  extraRepos?: { id: string; dir: string; branch: string; worktree: string; finished?: "merge" | "pr" | "accept" | "reject"; prUrl?: string }[];
  // Set while the room shows the app live for a UI task; at changes with each capture.
  screen?: { task: number; agent: AgentId; at: string } | null;
  issue?: { number: number; title: string; url: string };
  pr?: { number: number; title: string; url: string; base: string; head: string; posted: string | null };
  raceTask?: number;
  // What the room did about docs this build made wrong: one line, what is still wrong, and a commit for each folder where something changed.
  // What this build puts on the project's page once it is approved; dropped: claims that no changed file shows.
  page?: { added: PageLine[]; changed: PageLine[]; removed: PageLine[]; problems: PageLine[]; fixed: string[]; dropped: string[] };
  docs?: { note?: string; report?: string[]; commits?: Record<string, string> };
  skillProposal?: { name: string; description: string; body: string } | null;
  attention?: { kind: "gate" | "pause" | "question"; n?: number; task?: number; gate?: "roles" | "plan" | "race" | "result"; summary: string; options: string[]; decisions: string[]; memory?: string[] } | null;
};

export function rolesOf(agent: AgentId, roles: Roles | null): string[] {
  if (!roles) return [];
  return [
    roles.orchestrator === agent ? "orchestrator" : null,
    roles.coders.includes(agent) ? "coder" : null,
    roles.reviewer === agent ? "reviewer" : null,
  ].filter((role): role is string => role !== null);
}

// The step that broke (scripts/agent-room/trouble.mjs), with what the checks said and the files behind it. guess: what a small
// model thinks, task 0 for "no task is wrong"; thinking: who is still at it. kept: the test case made of it.
export type WentWrong = {
  title: string;
  trouble: { n: number; at: string; kind: string; task?: number; agent?: AgentId; why: string };
  proof: { lines: string[]; files: { path: string; task: number | null }[] };
  guess: { task: number; cause: string; hint: string; by: AgentId } | null;
  thinking: AgentId | null;
  keepable: boolean;
  kept: string | null;
};

// One run of the session's check command; its full output is read on demand.
export type CheckRun = { n: number; at: string; label: string; command: string; ok: boolean; code: number | null; ms: number; chars: number };

// GET /api/room/scorecard: grades from saved sessions (scripts/agent-room/scorecard.mjs).
export type AgentCard = {
  coder: { tasks: number; firstTry: number; checksGreen: number; checksScored: number; stalls: number; reassignedAway: number; failures: number };
  reviewer: { tasks: number; roundsAsked: number; laterFailed: number };
  orchestrator: { sessions: number; done: number; rejected: number; revisions: number };
  tokens: number;
  tokensPerPass: number | null;
};
export type Scorecard = {
  window: { days: 7 | 30 | null; from: string | null; to: string };
  sessions: number;
  agents: Partial<Record<AgentId, AgentCard>>;
  byRole: Record<string, Partial<Record<AgentId, { tasks: number; firstTry: number }>>>;
  endings: { id: string; at: string | null; stage: "rejected" | "stopped"; lastStage: string | null; task: string }[];
  weekly: string[];
};
