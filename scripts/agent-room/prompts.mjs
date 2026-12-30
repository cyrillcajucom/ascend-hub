import { AGENT_IDS } from './parse.mjs';
import { skillIndex } from './skills.mjs';

export const AGENT_NAMES = { codex: 'Codex', claude: 'Claude', agy: 'Antigravity' };
export const MAX_PROMPT_CHARS = 28_000;
export const DEBATE_STAGES = new Set(['opening', 'critique', 'verdict']);

const CAPABILITIES = {
  codex: 'can edit files and run any command inside the project folder',
  claude: 'can edit files and run only node, npm, npx, git status, git diff and git log',
  agy: 'can edit files and run any command inside the project folder',
};

const cap = (text, max) => (String(text).length > max ? `${String(text).slice(0, max)}\n[truncated]` : String(text));

export function rolesOf(agent, roles) {
  if (!roles) return [];
  return [roles.orchestrator === agent && 'orchestrator', roles.coders.includes(agent) && 'coder', roles.reviewer === agent && 'reviewer'].filter(Boolean);
}

export function transcriptTail(messages, { maxMessages = 20, maxChars = 12_000 } = {}) {
  const lines = [];
  let used = 0;
  for (const message of messages.slice(-maxMessages).reverse()) {
    const line = `${message.from === 'room' ? 'ROOM' : AGENT_NAMES[message.from].toUpperCase()}: ${message.text}`;
    if (used + line.length > maxChars) {
      // Keep at least the newest message, cut to fit.
      if (lines.length === 0 && maxChars > 20) lines.unshift(`${line.slice(0, maxChars - 12)} [truncated]`);
      break;
    }
    lines.unshift(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

// While answers are judged they have letters instead of names, so that nobody favours itself or a maker.
// They stand in the order of their letters: the order in which the AIs spoke would give them away.
function withLetters(messages, letters, maxChars) {
  const seen = new Set();
  const parts = messages.map(m => {
    const first = !seen.has(m.from);
    seen.add(m.from);
    return { order: (first ? '0' : '1') + letters[m.from], head: `Answer ${letters[m.from]}${first ? '' : ' about the others'}:`, text: m.raw ?? m.text };
  }).sort((a, b) => a.order.localeCompare(b.order));
  const room = Math.floor(maxChars / Math.max(1, parts.length)) - 50; // the head and the note that it was cut
  return parts.map(p => `${p.head}\n${cap(p.text, Math.max(0, room))}`).join('\n\n');
}

// The owner reads the names again.
export function withNames(text, letters = {}) {
  const names = Object.fromEntries(Object.entries(letters).map(([id, letter]) => [letter, AGENT_NAMES[id]]));
  const one = '[A-C](?![\\w#+])';
  const said = new RegExp(`\\b(?:[Aa]nswers?|ANSWERS?)\\s+(${one}(?:(?:\\s*,)?\\s*(?:,|and|or|&|/)\\s*${one})*)`, 'g');
  return String(text).replace(said, (all, list) => (list.match(/\b[A-C]\b/g).every(l => names[l]) ? list.replace(/\b[A-C]\b/g, l => names[l]) : all));
}

// The role sets the owner turned on, one line each, with the agents wearing them.
// Always-on sets are habits for everyone, not roles, so they are never offered here.
function setLines(roleSets, roles) {
  return roleSets.filter(s => !s.always).map(s => {
    const worn = AGENT_IDS.filter(id => roles?.wear?.[id]?.includes(s.id)).map(id => AGENT_NAMES[id]);
    return `- ${s.id} (${s.name}): ${s.prompt}${worn.length ? ` Worn by: ${worn.join(', ')}.` : ''}`;
  }).join('\n');
}

// A role set's prompt, its skills, and a reminder that the room's rules come first.
function roleRules(setId, roleSets) {
  const set = setId && roleSets.find(s => s.id === setId);
  if (!set) return '';
  const head = `ROLE: ${set.name}. ${set.prompt}`;
  if (!set.skills.length) return head;
  return `${head}\nSKILLS for this role. Before you start, read the SKILL.md of each one that applies to this task:\n${skillIndex(set)}\n${ROOM_WINS}`;
}

const ROOM_WINS = "The skills are guidance; where one conflicts with the room's rules below, the room's rules win.";

// The always-on sets' skills, for every coder task whatever its role.
function generalRules(roleSets, role) {
  const indexes = roleSets.filter(s => s.always && s.id !== role && s.skills.length).map(s => skillIndex(s));
  return indexes.length ? `GENERAL SKILLS for every task. Read the SKILL.md of each one that applies before you start:\n${indexes.join('\n')}` : '';
}

// The code review always runs with a reviewer; security and design reviews come with their role sets.
const REVIEW_PASSES = {
  code: { head: t => `You are the reviewer. Review task ${t.id}: ${t.title}`, fail: 'the task is not done correctly' },
  security: {
    head: t => `You are the security reviewer. Review task ${t.id}: ${t.title}, for security flaws only: injection, unsafe input handling, leaked secrets, missing auth or access checks, unsafe dependencies.`,
    fail: 'you find a security flaw',
  },
  design: {
    head: t => `You are the design reviewer. Review the interface changes of task ${t.id}: ${t.title}, for layout, hierarchy, accessibility and visual polish.`,
    fail: 'the interface needs changes',
  },
};

// A plan several coders build at once: what they share comes first, then parts with files of their own, then one that joins them.
function teamPlanRules(team, coders, { size, room }, sets) {
  const [one, two = one, three = one] = coders;
  const example = { tasks: [
    { title: 'Connections', assignee: one, owns: ['package.json', 'src/shared/'], description: 'Install what is needed. Write src/shared/planets.js: export const planets, an array of { name: string, size: number, color: "#rrggbb" }, with three real entries. Check: npm test.' },
    { title: 'Scene', assignee: two, owns: ['src/scene/'], after: [1], description: 'Export createScene(canvas, planets) from src/scene/index.js. Import planets only from src/shared/planets.js. Tests in src/scene/. Check: npm test.' },
    { title: 'Controls', assignee: three, owns: ['src/controls/'], after: [1], description: 'Export createControls(root, { onSpeed(value: number 0 to 10) }) from src/controls/index.js. Tests in src/controls/. Check: npm test.' },
    { title: 'Join', assignee: one, owns: ['.'], after: [2, 3], description: 'Connect the scene and the controls in src/app/ and index.html, and test that they work together. Check: npm test.' },
  ], options: ['Give the data its own part', 'Leave out the controls'] };
  return [
    `You are the orchestrator of a team. Several coders build this at the same time, each in its own copy of the project, up to ${size} at once. Split the owner's task into parts that never touch each other's files.`,
    `The coders are:\n${team}\nPlan around what each coder can run, and give the parts to different coders.${room ? ` Room left in their subscriptions: ${room}. Give more to those with more room.` : ''}`,
    '1. Start with one part called Connections, which runs alone. It writes real files with the exact names, sizes, types and data that the other parts import, and it owns every shared file (package.json, lock files, settings) and installs what is needed. When the parts share nothing, leave Connections out: the parts then start at once.',
    '2. Then plan 2 to 6 parts of about the same size. Each has its own folder and its own tests, and waits only for what it really needs ("after").',
    '3. End with one part called Join, which waits for all the others, connects them and owns the files where the app starts, or "." for everything. When nothing has to be connected, leave Join out: the room runs the checks on the whole anyway.',
    'A small task needs fewer parts. A part that only waits for another saves no time: put it into that one. Every part must change files: one that only looks, checks or reports is refused.',
    'Every part needs "owns": the files and folders only this part may change, 1 to 12 paths from the project\'s own folder, without patterns such as *.js. Two parts that can run at the same time never own the same file. The room takes out what a part changes elsewhere.',
    'In each description say exactly what the part imports, what it exports, and how to check it. The coders do not see each other\'s work until it is merged.',
    `Reply with one fenced json block, 1 to 20 tasks. "after" lists earlier task numbers:\n\`\`\`json\n${JSON.stringify(example, null, 1)}\n\`\`\``,
    'options lists 2 to 4 short changes the owner might want instead (each under 160 characters). If the owner asked for changes in the conversation, apply them.',
    sets ? `Role sets:\n${sets}\nGive each task that fits a set a "role" with that set's id, and assign it to an agent who wears that set when there is one. Leave "role" out for other tasks.` : '',
    'Do not edit files.',
  ].filter(Boolean).join('\n');
}

// A look at one part by an AI that did not write it. It gets the change and what the part had to do, not the talk around it.
function lookRules(agent, { task, look, check, diff, questions }, roleSets) {
  return [
    `You are ${AGENT_NAMES[agent]}. Another AI wrote one part of a project. Look at it before it is merged.`,
    `Part ${task.id}: ${task.title}`,
    cap(task.description, 2000),
    task.owns ? `It owns: ${task.owns.join(', ')}. The other parts are built by others and may still be missing.` : '',
    look.files.length ? `It builds on these files, which are merged. Open the ones it uses and compare names, sizes, types and data: ${look.files.join(', ')}` : '',
    talkRules({ task: { id: task.id }, questions }),
    roleRules(look.set, roleSets),
    check ? `Checks passed: ${check}` : '',
    'Look for real problems only: bugs, something in the description that is missing, names or data that do not fit the files it builds on. Leave out style, taste and anything another part has to do.',
    'You may read the files in this folder. Do not edit files or run commands that change anything. Reply with one fenced json block:',
    '```json\n{"verdict": "ok", "notes": ""}\n```',
    'Use "changes" when there is a real problem; the notes then say in which file, what goes wrong and what should happen instead.',
    `\nTHE CHANGE:\n${diff}`,
  ].filter(Boolean).join('\n');
}

// The next message in a conversation that already knows the task.
function goOnRules({ task, ownerNotes, questions }) {
  return [
    `Go on with task ${task.id}: ${task.title}. Your earlier work is still in this folder.`,
    task.notes ? `It was not accepted: ${cap(task.notes, 4000)}\nFix that.` : '',
    talkRules({ task, questions }),
    task.owns ? `You still own only: ${task.owns.join(', ')}.` : '',
    ownerNotes?.length ? `The owner's notes, newest last. Follow them:\n${ownerNotes.map(n => `- ${cap(n.text, 1000)}`).join('\n')}` : '',
    'Do not run git commit; the room commits for you. When you are done, reply with a short summary of what you changed.',
  ].filter(Boolean).join('\n');
}

// Who said it, for the AI that reads the answer.
const answeredBy = q => (q.by === 'owner' ? 'the owner' : q.by === 'executive' ? "the owner's notes" : AGENT_NAMES[q.by] ?? 'the room');

// What this part asked and what was promised in its name. It has to keep to both.
function talkRules({ task, questions = [] }) {
  const asked = questions.filter(q => q.task === task.id);
  const promised = questions.filter(q => q.to === task.id && q.by);
  return [
    ...(asked.length ? ['Questions about this part and their answers. Keep to them:', ...asked.map(q => `- ${q.question}\n  ${answeredBy(q)}: ${q.answer}`)] : []),
    ...(promised.length ? ['You promised other parts this. Keep to it, exactly:', ...promised.map(q => `- ${q.question}\n  ${q.answer}`)] : []),
    task.told ?? '',
  ].filter(Boolean).join('\n');
}

// How a part of a team can ask. Its own question ends its turn; the answer comes back into the same work.
function askRules(others) {
  return [`If you cannot go on without something that only ${others ? 'another part or the owner' : 'the owner'} can say, save your work and end your message with this block:`,
    `\`\`\`json\n{"ask": {"to": ${others ? others : '"owner"'}, "question": "…"}}\n\`\`\``,
    `${others ? '"to" is the number of a part, or "owner" for what only the owner can decide. ' : ''}You get the answer and go on here. At most two questions in a round; decide small things yourself and name them in your summary.`].join('\n');
}

// One question from another part, answered by the AI that has the part it is about.
function answerRules(agent, { task, target, question, questions = [], team, ownerNotes }) {
  const where = target.status === 'done' ? 'It is finished and merged; look in this folder.' : target.copy ? 'It is being built; this folder is its unfinished copy.' : 'It has not started. You will build it, so decide now.';
  return [
    `You are ${AGENT_NAMES[agent]}. A team builds a project in parts at the same time. Another part asks about part ${target.id}, ${target.title}. ${where}`,
    cap(target.description, 2000),
    target.owns ? `It owns: ${target.owns.join(', ')}` : '',
    ...(team ? ['All parts:', ...team.tasks.map(t => `- part ${t.id}, ${t.title}${t.owns ? `: ${t.owns.join(', ')}` : ''}`)] : []),
    questions.length ? `Already answered in this team. Do not contradict it:\n${questions.map(q => `- ${q.question}\n  ${answeredBy(q)}: ${cap(q.answer, 500)}`).join('\n')}` : '',
    ownerNotes?.length ? `The owner's notes, newest last:\n${ownerNotes.map(n => `- ${cap(n.text, 1000)}`).join('\n')}` : '',
    'You may read the files in this folder. Do not edit files or run commands that change anything.',
    'Answer in at most 120 words, with the exact names, sizes and files. If it is not decided yet, decide it: the part has to keep to your answer.',
    `\nPart ${task.id}, ${task.title}, asks: ${question}`,
  ].filter(Boolean).join('\n');
}

// What a part may change, and who has the rest.
function ownRules(task, tasks) {
  if (!task.owns) return '';
  const rest = tasks.filter(t => t.id !== task.id && t.owns);
  return [`You own only: ${task.owns.join(', ')}. Change nothing else: the room takes such changes out and sends the work back.`,
    ...(rest.length ? ['The other parts:', ...rest.map(t => `- part ${t.id}, ${t.title}: ${AGENT_NAMES[t.assignee]} owns ${t.owns.join(', ')}`)] : []),
  ].join('\n');
}

const rolesExample = ([one, two = one, three = null]) => ({ orchestrator: one, coders: [two], reviewer: three, options: [`Make ${AGENT_NAMES[two]} the orchestrator`, `Let ${AGENT_NAMES[three ?? one]} code too`] });

function stageRules(stage, agent, roles, extra, roleSets = []) {
  const coders = roles?.coders ?? [];
  const sets = setLines(roleSets, roles);
  const agents = extra.agents ?? AGENT_IDS;
  const count = ['no', 'one', 'two', 'three'];
  const listed = agents.map(id => `${AGENT_NAMES[id]} (${id})`);
  const everyone = listed.length > 1 ? `${listed.slice(0, -1).join(', ')} and ${listed.at(-1)}` : listed[0];
  const team = coders.map(id => `- ${AGENT_NAMES[id]} (${id}) ${CAPABILITIES[id]}`).join('\n');
  switch (stage) {
    case 'discuss':
      return [
        `You are in a planning discussion with ${count[agents.length - 1]} other AI coding agent${agents.length === 2 ? '' : 's'}: ${everyone}.`,
        "Discuss how to build the owner's task and who should take which role:",
        '- orchestrator: plans the work, assigns tasks, writes the final summary (read-only)',
        '- coder: edits files in the project (one or more agents)',
        "- reviewer: optional, reviews each task's changes (read-only)",
        'One agent may hold several roles. What each agent can do when coding:',
        ...agents.map(id => `- ${AGENT_NAMES[id]} ${CAPABILITIES[id]}`),
        'You are read-only now: do not edit files or run commands that change anything.',
        sets ? `The owner turned on these role sets, specialist roles an agent can wear:\n${sets}\nAlso agree which agent wears which set.` : '',
        'Keep your message under 200 words. When you agree with the current proposal, end your message with [READY].',
      ].filter(Boolean).join('\n');
    case 'roles':
      return 'Write the roles the discussion agreed on (or your best proposal) as one fenced json block and nothing else:\n```json\n' + JSON.stringify(rolesExample(agents)) + `\n\`\`\`\nUse the agent ids ${agents.join(', ')}. reviewer may be null. options lists 2 to 4 short changes the owner might want instead (each under 160 characters). If the owner asked for changes in the conversation, apply them. Do not edit files.`
        + (sets ? `\nAlso add "wear", saying which agent wears which role set, for example "wear": {"claude": ["${roleSets[0].id}"]}. The role sets are:\n${sets}` : '');
    case 'plan':
      if (extra.team) return teamPlanRules(team, coders, extra.team, sets);
      return `You are the orchestrator. Break the owner's task into 1 to 20 small tasks that coders do one at a time, in order.\nThe coders are:\n${team}\nPlan around what each coder can run. Reply with one fenced json block:\n\`\`\`json\n{"tasks": [{"title": "short title", "assignee": "${coders[0] ?? 'claude'}", "description": "what to do and how to check it"}], "options": ["Merge tasks 1 and 2", "Add a test task"]}\n\`\`\`\noptions lists 2 to 4 short changes the owner might want instead (each under 160 characters). If the owner asked for changes in the conversation, apply them.\n${extra.repos?.length ? 'Several repos: give every task "repo" with one id from REPOSITORIES. A task changes only its own repo, so split work that spans repos into one task per repo.\n' : ''}${coders.length > 1 && !extra.repos?.length ? 'For at most one hard task where approaches may differ, add "race": true: every coder then attempts it in parallel and the best attempt is kept. Races cost one attempt per coder, so use them sparingly.\n' : ''}${sets ? `Role sets:\n${sets}\nGive each task that fits a set a "role" with that set's id, and assign it to an agent who wears that set when there is one. Leave "role" out for other tasks.\n` : ''}Do not edit files.`;
    case 'build':
      return [
        `You are a coder. You ${CAPABILITIES[agent]}.`,
        `Do ONLY task ${extra.task.id}: ${extra.task.title}`,
        cap(extra.task.description, 2000),
        ownRules(extra.task, extra.team?.tasks ?? []),
        extra.team ? talkRules(extra) : '',
        extra.team ? askRules(extra.team.tasks.find(t => t.id !== extra.task.id)?.id) : '',
        ...(extra.task.tried ?? []).map(t => `${AGENT_NAMES[t.agent]} tried this twice before you and it was not accepted:\n${t.failures.map((f, i) => `${i + 1}. ${cap(f, 1500)}`).join('\n')}\nFind out why before you go on; a different approach may be better.`),
        extra.unfinished ? 'This folder already holds unfinished work on this task. Look at it first, keep what is good and go on from there.' : '',
        extra.task.notes ? `Your previous attempt was not accepted: ${cap(extra.task.notes, 4000)}\nFix that.` : '',
        extra.task.advice?.length ? `ADVICE from the other agents before you started. Weigh it; you decide and you act:\n${extra.task.advice.map(a => `- ${AGENT_NAMES[a.agent]}: ${cap(a.text, 1500)}`).join('\n')}` : '',
        roleRules(extra.task.role, roleSets),
        generalRules(roleSets, extra.task.role),
        generalRules(roleSets, extra.task.role) && !roleRules(extra.task.role, roleSets).includes(ROOM_WINS) ? ROOM_WINS : '',
        extra.live ? `The room is running the app at ${extra.live} to show it live; do not start another copy on that port. Use that URL to look at your changes.` : '',
        'Work only inside the current folder. Do not run git commit; the room commits for you.',
        'When you are done, reply with a short summary of what you changed.',
      ].filter(Boolean).join('\n');
    case 'advise':
      return [
        `You are an adviser. ${AGENT_NAMES[extra.task.assignee]} will do task ${extra.task.id}: ${extra.task.title}`,
        cap(extra.task.description, 2000),
        'Do not edit files or run commands that change anything. Read what you need, then advise in at most 8 short bullet points: the approach, the files to touch, the pitfalls, and how to check the result.',
        'Reply with the advice only.',
      ].join('\n');
    case 'review': {
      const pass = REVIEW_PASSES[extra.pass?.kind ?? 'code'];
      const skills = roleRules(extra.pass?.set, roleSets);
      const shot = extra.screenshot?.file
        ? `A screenshot of the app after this task (1280x800) is at ${extra.screenshot.file}. Open it and judge what is visible as well as the diff.\n`
        : extra.screenshot?.error ? `The app preview could not be captured (${cap(extra.screenshot.error, 300)}), so judge from the diff.\n` : '';
      return `${pass.head(extra.task)}\n${cap(extra.task.description, 2000)}\n${skills ? `${skills}\n` : ''}${shot}${extra.check ? `Checks passed: ${extra.check}\n` : ''}Do not edit files. Reply with one fenced json block:\n\`\`\`json\n{"verdict": "ok", "notes": ""}\n\`\`\`\nUse "changes" with clear notes if ${pass.fail}.\n\nDIFF:\n${cap(extra.diff, 8000)}`;
    }
    case 'judge':
      return [
        `You judge a race. Every coder attempted task ${extra.task.id} (${extra.task.title}) on its own, and every attempt below passed the checks.`,
        cap(extra.task.description, 2000),
        'Pick the attempt to keep: correct first, then simplest and easiest to maintain. Do not edit files. Reply with one fenced json block:',
        `\`\`\`json\n{"winner": "${extra.attempts[0].agent}", "reason": "one sentence"}\n\`\`\``,
        ...extra.attempts.map(a => `\nATTEMPT BY ${AGENT_NAMES[a.agent].toUpperCase()} (${a.agent}): ${cap(a.summary, 500)}\nDIFF:\n${cap(a.diff, Math.floor(12_000 / extra.attempts.length))}`),
      ].join('\n');
    case 'progress':
      return [
        `You are the orchestrator. Task ${extra.task.id} (${extra.task.title}) has failed ${extra.task.attempts} time${extra.task.attempts === 1 ? '' : 's'}; ${AGENT_NAMES[extra.task.assignee]} is its coder.`,
        "Keep-going mode is on: the owner wants this task finished without waiting for them, while the session's budget lasts.",
        'Decide whether one more round is likely to succeed. Failures that get smaller or change mean progress; the same failure again and again means stuck.',
        'The latest failures, oldest first:',
        ...(extra.task.failures ?? []).map((f, i) => `${i + 1}. ${cap(f, 1500)}`),
        'Do not edit files. Reply with one fenced json block:',
        '```json\n{"verdict": "continue", "note": "one sentence telling the coder what to try next"}\n```',
        'Use "stuck" when another round would repeat the same failure.',
      ].join('\n');
    case 'arbiter':
      return [
        `You resolve a merge conflict. You ${CAPABILITIES[agent]}.`,
        `Task ${extra.task.id} (${extra.task.title}) was built in parallel with other tasks. Merging it on top of the work merged before it conflicted in: ${extra.files.join(', ')}.`,
        'Those files now hold git conflict markers. Between <<<<<<< and ======= is the code already merged; between ======= and >>>>>>> is this task\'s change.',
        'Edit only those files so both changes work together, keeping the intent of each, and remove every conflict marker line.',
        'Do not run git commit, git merge, git checkout or git reset; the room commits for you. The checks and the review run on your result.',
        `What task ${extra.task.id} was for:`,
        cap(extra.task.description, 2000),
        'When you are done, reply with a short summary of how you resolved each file.',
      ].join('\n');
    case 'reassign':
      return `You are the orchestrator. Task ${extra.task.id} (${extra.task.title}) failed twice with ${AGENT_NAMES[extra.task.assignee]}. Last reason: ${cap(extra.reason, 2000)}\nThe coders are:\n${team}\nReply with one fenced json block, either {"action": "reassign", "to": "<coder id>"} with a different coder, or {"action": "skip"}.`;
    case 'finish':
      return 'You are the orchestrator. All tasks are finished or skipped. Write the project summary in Markdown: what was built, how to run it, and what was skipped. Do not edit files.\n'
        + 'Then add one fenced json block {"memory": ["..."]} with 0 to 5 short notes for future sessions in this project: decisions, gotchas or commands that work. '
        + 'Only include a note if it would change how an agent works here; the owner approves each one.\n'
        + 'If this work made something in the project\'s own docs wrong, add to the same json block "docs": [{"file": "docs/use.md", "wrong": "one sentence"}]. '
        + 'Only what you checked in the code; leave it out when nothing is wrong. Another turn corrects them.\n'
        + pageRules(extra.page)
        + 'If this session worked out a procedure that would help agents in other projects too, add to the same json block "skill": '
        + '{"name": "short name", "description": "one sentence on when to use it", "body": "the steps in Markdown"}. '
        + 'Leave "skill" out unless it is clearly reusable; the owner decides whether to keep it.';
    case 'docs':
      return docsRules(extra);
    case 'opening':
      return [
        `This is a debate between ${count[agents.length]} AI agents. Answer the owner's question on your own, without seeing the other agents' answers.`,
        extra.letters ? 'The others will judge your answer without knowing whose it is. Do not say which AI you are.' : '',
        'You may read files in the current folder to ground your answer in the real code. You are read-only: Do not edit files or run commands that change anything.',
        'Give a clear position, your main reasons and the risks. Keep it under 400 words.',
        extra.diff ? '' : 'End with your answer in one to five words, as a fenced json block:\n```json\n{"pick": "one to five words"}\n```',
      ].filter(Boolean).join('\n');
    case 'critique':
      return [
        'This is the critique round of a debate. The opening answers (and any earlier critiques) are in the conversation below.',
        extra.letters ? `Nobody is told who wrote which answer. Yours is Answer ${extra.letters[agent]}. Always write "Answer A" in full, never the letter alone, and do not guess who is who.` : '',
        `Critique the other ${agents.length > 2 ? 'two answers' : 'answer'}: what is wrong, missing or risky, and what is better than yours. Then state whether you keep or revise your own position, and why.`,
        'You are read-only: Do not edit files or run commands that change anything. Keep it under 400 words.',
      ].filter(Boolean).join('\n');
    case 'verdict':
      return [
        extra.agreed ? `All picked the same answer on their own (${extra.agreed}), so there was no critique round. Say so, keep it short, and name the risks they saw.` : '',
        'You are the judge of this debate. Read the whole conversation below and write the combined answer for the owner in Markdown, with exactly these sections:',
        '## Where they agree',
        '## Where they disagree',
        '## Only one said',
        '## Recommendation',
        'Under "Only one said" goes what a single answer saw and no other took up, right or wrong; write "Nothing" when there is none.',
        extra.letters
          ? 'Nobody is told who wrote which answer, and one of them may be yours. Judge only what they say, do not guess who is who, and say which answer argued what, always in full as "Answer A", never the letter alone.'
          : 'Be fair to every agent, including yourself, and say who argued what.',
        'Reply with the Markdown only. Do not edit files.',
      ].filter(Boolean).join('\n');
    default:
      throw new Error(`Unknown stage ${stage}`);
  }
}

// The owner's page about what the project can do. The room checks every claim against the files, so the names must be exact.
function pageRules(page) {
  if (!page) return '';
  const numbered = (title, lines) => (lines.length ? `${title}\n${lines.map((l, i) => `${i + 1}. ${l.text}`).join('\n')}\n` : '');
  return 'Always add "page" to the same json block, for the owner\'s page about what this project can do: '
    + '{"added": [{"text": "You can ...", "files": ["src/a.js"]}], "changed": [{"text": "...", "files": ["src/b.js"], "was": 1}], "removed": [{"text": "...", "files": ["src/c.js"], "was": 2}], "problems": [{"text": "...", "files": []}], "fixed": [1]}. '
    + 'Write what a person can see or do, not which functions exist, one short sentence each. Every added, changed and removed line names at least one file of this list, spelled the same. '
    + 'A line that is on the page now carries its number as "was"; known problems that are solved go in "fixed" by their number. Leave out what did not change.\n'
    + `THE FILES THIS BUILD CHANGED:\n${cap(page.changed.map(f => `- ${f.status} ${f.path}`).join('\n'), 4000)}\n`
    + numbered('ON THE PAGE NOW:', page.items) + numbered('KNOWN PROBLEMS:', page.problems);
}

function docsRules({ files, stale, noticed, readme, wrong = [], changed }) {
  return [
    'You are the orchestrator. The build is finished and checked. Correct what it made wrong in the docs, in place.',
    stale.length ? `WRONG NOW (found by the room: these names are gone from the code):\n${stale.map(s => `- ${s.file} line ${s.line}: ${s.word}`).join('\n')}` : '',
    noticed.length ? `NOTICED WHEN THE SUMMARY WAS WRITTEN (look in the code before you change anything):\n${noticed.map(n => `- ${n.file}: ${n.wrong}`).join('\n')}` : '',
    readme ? 'There is no README.md yet. Write one of at most a page: what this is, how to start it, how to use it, and how to run its checks if it has any.' : '',
    wrong.length ? `YOUR LAST VERSION NAMES COMMANDS THAT CANNOT WORK, because the script or the file does not exist:\n${wrong.map(w => `- ${w.file} line ${w.line}: ${w.command}`).join('\n')}` : '',
    `THE FILES THIS SESSION CHANGED:\n${cap(changed.map(f => `- ${f.status} ${f.path}`).join('\n'), 4000)}`,
    `Change only these files: ${files.join(', ')}. The room puts everything else back.`,
    "Change as few lines as you can, keep the writer's words and style, and write only what you checked in the code. Every command you name must work.",
    'Do not run git commit, git checkout or git reset; the room commits for you.',
    'Reply with one short sentence for each change.',
  ].filter(Boolean).join('\n');
}

// Extra rules a session template adds to the plan and build prompts.
function templateRules(stage, extra) {
  if (extra.template === 'bugfix' && stage === 'plan') {
    return 'This is a bug fix. Task 1 must only add an automated test that reproduces the bug and fails now. The later tasks fix the bug so that test, and every other check, passes.';
  }
  if (extra.template === 'bugfix' && stage === 'build' && extra.task?.id === 1) {
    return 'Only add the failing test that reproduces the bug. Do not fix the bug in this task; the checks must fail after it.';
  }
  if (extra.template === 'refactor' && ['plan', 'build', 'review'].includes(stage)) {
    return 'This is a refactor. Behaviour must not change, and every existing check must stay green.';
  }
  return '';
}

export function buildPrompt({ stage, agent, roles, task, planText = '', transcript = [], extra = {}, memory = [], roleSets = [] }) {
  // One already has everything else, the other must not see it.
  if (extra.goOn) return `Room stage: ${stage}\n${goOnRules(extra)}`;
  if (extra.look) return `Room stage: ${stage}\n${lookRules(agent, extra, roleSets)}`;
  if (extra.goesOn) return `Room stage: ${stage}\n${docsRules(extra)}`; // the same talk that wrote the summary
  if (stage === 'answer') return `Room stage: ${stage}\n${answerRules(agent, extra)}`;
  const mine = rolesOf(agent, roles);
  const letters = (stage === 'critique' || stage === 'verdict') && extra.letters;
  const fixed = [
    `Room stage: ${stage}`,
    letters ? 'You are one of the AI agents in the Ascend Agent Room.' : `You are ${AGENT_NAMES[agent]} (${agent}) in the Ascend Agent Room${mine.length ? `, roles: ${mine.join(', ')}` : ''}.`,
    '',
    stageRules(stage, agent, roles, extra, roleSets),
    templateRules(stage, extra),
    memory.length ? `\nPROJECT MEMORY (owner-approved notes from earlier sessions):\n${cap(memory.map(n => `- ${n}`).join('\n'), 3000)}` : '',
    '',
    DEBATE_STAGES.has(stage) ? 'QUESTION:' : 'OWNER TASK:',
    cap(task, 4000),
    extra.attached ?? '',
    extra.repos?.length ? `\nREPOSITORIES in this session (id: folder; the first is the main one, where the room keeps its own files):\n${extra.repos.map(r => `- ${r.id}: ${r.dir}`).join('\n')}` : '',
    extra.connectors?.length ? `\nMCP CONNECTORS for this session (Claude and Codex have their tools; ${AGENT_NAMES.agy} does not): ${extra.connectors.map(c => `${c.name} (${c.id})${c.description ? `: ${c.description}` : ''}`).join('; ')}` : '',
    extra.ownerNotes?.length ? `\nOWNER NOTES, added while the session runs (newest last). Follow them:\n${extra.ownerNotes.map(n => `- ${cap(n.text, 1000)}`).join('\n')}` : '',
    planText ? `\nPLAN.md:\n${cap(planText, 6000)}` : '',
    extra.diff && (stage === 'opening' || stage === 'critique') ? `\nPULL REQUEST DIFF:\n${cap(extra.diff, 12_000)}` : '',
  ].join('\n');
  if (letters && transcript.length) return `${fixed}\n\nCONVERSATION SO FAR:\n${withLetters(transcript, letters, MAX_PROMPT_CHARS - fixed.length - 40)}`;
  const tail = transcriptTail(transcript, { maxChars: Math.max(0, Math.min(12_000, MAX_PROMPT_CHARS - fixed.length - 40)) });
  return tail ? `${fixed}\n\nCONVERSATION SO FAR:\n${tail}` : fixed;
}
