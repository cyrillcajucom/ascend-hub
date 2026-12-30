import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AGENT_NAMES, buildPrompt } from '../../scripts/agent-room/prompts.mjs';
import { RoomSession } from '../../scripts/agent-room/session.mjs';
import { defaultTask } from '../../scripts/agent-room/tray.mjs';
import { canStart, decideWay, rolesForWay, wayByRule } from '../../scripts/agent-room/way.mjs';
import { fakeRunTurn, json, tempRoom, testSettings } from './helpers.mjs';

const states = (codex, claude, agy) => ({ codex: { state: codex }, claude: { state: claude }, agy: { state: agy } });

function room(respond, agents) {
  const { dataDir, buildsRoot } = tempRoom();
  const folder = join(buildsRoot, 'app');
  mkdirSync(folder, { recursive: true });
  const calls = [];
  const opts = { dataDir, settings: { ...testSettings(buildsRoot), debateFolders: [folder] }, runTurn: fakeRunTurn(respond, calls), agents };
  return { calls, folder, start: body => RoomSession.create(opts, body) };
}

test('the owner\'s own words decide without any AI', () => {
  assert.deepEqual(wayByRule('Work as a team: build a map site'), { way: 'team', text: 'build a map site', why: 'You asked for it.' });
  assert.deepEqual([wayByRule('SQLite or Supabase? Debate this').way, wayByRule('SQLite or Supabase? Debate this').text], ['debate', 'SQLite or Supabase?']);
  assert.equal(wayByRule('debate: REST or GraphQL').text, 'REST or GraphQL');
  assert.deepEqual([wayByRule('Rename the button, just do it').way, wayByRule('Rename the button, just do it').text], ['one', 'Rename the button']);
  assert.equal(wayByRule('Build a map site, work as a team, with a legend').text, 'Build a map site, with a legend');
  assert.equal(wayByRule('work as a team').text, '');
  assert.equal(wayByRule('Please work as a team to build a map site').text, 'build a map site');
  assert.equal(wayByRule('Build this:\n- a map\n  - with a legend\n\nWork as a team.').text, 'Build this:\n- a map\n  - with a legend', 'the rest stays as typed');
  assert.equal(wayByRule('Build this\nWork as a team.\n- a map\n- a legend').text, 'Build this\n- a map\n- a legend');
  assert.equal(wayByRule('Work as a team\n- a map\n- a legend').text, '- a map\n- a legend');
  assert.equal(wayByRule('Is it fast? Work as a team. Keep it small.').text, 'Is it fast? Keep it small.');
  for (const text of ['Build a debate timer', 'Add a page for the team', 'Make it work for a team of five', 'Do not work as a team here', "Don't debate this", 'Debate this, then work as a team',
    'Make a chess game with one AI opponent', "Build a forum where users can debate this week's news", "Debate this week's news", 'Fix the menu. You do not have to work as a team.',
    'Put our slogan on the page: Just do it.', 'SQLite or a server? Debate this\n\nDECIDED IN A DEBATE:\nSQLite.']) assert.equal(wayByRule(text), null, text);
});

test('an AI decides the rest, and when none can, one AI is the safe start', async () => {
  const asked = [];
  const ai = value => async prompt => { asked.push(prompt); return { text: json(value) }; };
  assert.deepEqual(await decideWay('Build a site', ai({ way: 'team', why: 'It splits well.', parts: ['Scene', 'Page', 7] })), { way: 'team', text: 'Build a site', why: 'It splits well.', parts: ['Scene', 'Page'] });
  assert.match(asked[0], /REQUEST: Build a site/);
  assert.equal((await decideWay('Work as a team: x', ai({ way: 'one' }))).way, 'team');
  assert.equal(asked.length, 1, 'clear words cost no turn');
  assert.equal((await decideWay('Build a site', ai({ way: 'team', parts: ['Only one'] }))).way, 'one', 'one part is no team');
  assert.equal((await decideWay('Build a site', ai({ way: 'war' }))).way, 'one');
  assert.equal((await decideWay('Build a site', async () => null)).way, 'one');
  assert.equal((await decideWay('Build a site', async () => ({ text: 'no json' }))).way, 'one');
  assert.equal((await decideWay('Build a site', async () => { throw new Error('x'); })).way, 'one');
});

test('the roles follow from the way and from who has the most room left', () => {
  assert.deepEqual(rolesForWay('one', ['agy', 'codex']), { roles: { orchestrator: 'agy', coders: ['agy'], reviewer: null }, team: false });
  assert.deepEqual(rolesForWay('team', ['agy', 'codex']), { roles: { orchestrator: 'agy', coders: ['agy', 'codex'], reviewer: null }, team: true });
  assert.equal(rolesForWay('team', []), null);
});

test('what can start with the AIs that are there', () => {
  const code = (body, ...s) => canStart(body, states(...s)).code ?? 'ok';
  assert.equal(code({ task: 't' }, 'ready', 'offline', 'offline'), 'ok');
  assert.equal(code({ task: 't' }, 'offline', 'offline', 'offline'), 'AGENTS_NOT_READY');
  assert.equal(code({ task: 't' }, 'ready', 'checking', 'ready'), 'STILL_CHECKING');
  assert.equal(code({ mode: 'debate' }, 'ready', 'offline', 'offline'), 'DEBATE_NEEDS_TWO');
  assert.equal(code({ mode: 'debate' }, 'ready', 'offline', 'ready'), 'ok');
  assert.equal(code({ mode: 'debate', agents: ['codex', 'claude'] }, 'ready', 'offline', 'ready'), 'DEBATE_NEEDS_TWO', 'only those the owner chose count');
  assert.equal(code({ mode: 'debate', agents: ['codex', 'agy'] }, 'ready', 'offline', 'ready'), 'ok');
  const roles = { orchestrator: 'codex', coders: ['claude'], reviewer: null };
  assert.equal(code({ roles }, 'ready', 'offline', 'ready'), 'ROLE_NOT_READY');
  assert.match(canStart({ roles }, states('ready', 'offline', 'ready')).message, /Claude/);
  assert.equal(code({ roles: { coders: 'claude' } }, 'ready', 'offline', 'ready'), 'ok', 'bad roles are refused with their own reason');
});

test('a session starts with the AIs that are ready and says who is missing', async () => {
  const { calls, start } = room(({ stage }) => ({ text: stage === 'roles' ? json({ orchestrator: 'codex', coders: ['agy'], reviewer: null }) : 'Fine. [READY]' }), ['agy', 'codex']);
  const session = start({ project: 'two', task: 't' });
  assert.deepEqual(session.state.agents, ['codex', 'agy']);
  assert.match(session.transcript[1].text, /Claude is not available/);
  await session.kick();
  assert.deepEqual(calls.map(c => `${c.agent}:${c.stage}`), ['codex:discuss', 'agy:discuss', 'codex:roles']);
  const rules = c => c.prompt.split('CONVERSATION SO FAR')[0];
  assert.match(rules(calls[0]), /with one other AI coding agent: Codex \(codex\) and Antigravity \(agy\)/);
  for (const c of calls) assert.doesNotMatch(rules(c), /claude/i);
  assert.equal(session.state.stage, 'gate-roles');
});

test('the first ready AI proposes the roles, and a missing AI cannot get one', async () => {
  let n = 0;
  const { calls, start } = room(({ stage }) => ({ text: stage === 'roles' ? json({ orchestrator: 'claude', coders: [n++ ? 'claude' : 'codex'], reviewer: null }) : '[READY]' }), ['claude', 'agy']);
  const session = start({ project: 'no-codex', task: 't' });
  await session.kick();
  assert.deepEqual(calls.filter(c => c.stage === 'roles').map(c => c.agent), ['claude', 'claude']);
  assert.match(calls.at(-1).prompt, /was rejected/);
  assert.deepEqual(session.state.roles.coders, ['claude']);
  const alone = room(() => ({ text: json({ orchestrator: 'agy', coders: ['agy'], reviewer: null }) }), ['agy']);
  await alone.start({ project: 'alone', task: 't' }).kick();
  assert.deepEqual(alone.calls.map(c => c.stage), ['roles'], 'one AI does not discuss with itself');
});

test('a chosen way goes straight to the plan', async () => {
  const respond = ({ agent }) => ({ text: json({ tasks: [{ title: 'A', assignee: agent, description: 'd', owns: ['a/'] }] }) });
  const team = room(respond, ['agy', 'codex']).start({ project: 'as-team', task: 't', way: 'team' });
  await team.kick();
  assert.deepEqual([team.state.stage, team.state.roles.orchestrator, team.state.roles.coders, team.state.team], ['gate-plan', 'agy', ['agy', 'codex'], { size: null }]);
  const one = room(respond, ['codex', 'agy']).start({ project: 'as-one', task: 't', way: 'one' });
  await one.kick();
  assert.deepEqual([one.state.stage, one.state.roles.coders, one.state.team], ['gate-plan', ['codex'], null]);
  assert.throws(() => room(respond, ['codex']).start({ project: 'war', task: 't', way: 'war' }), { code: 'WAY_INVALID' });
  assert.throws(() => room(respond, ['codex', 'agy']).start({ project: 'fix', task: 't', way: 'team', template: 'bugfix', check: 'node -e ""' }), { code: 'TEAM_NOT_HERE' });
});

test('a debate with two AIs names two, and a missing judge is replaced', async () => {
  const { calls, folder, start } = room(({ agent, stage }) => ({ text: `${agent} ${stage}` }), ['agy', 'claude']);
  const session = start({ mode: 'debate', question: 'q', folder });
  assert.equal(session.state.judge, 'agy');
  await session.kick();
  assert.deepEqual(calls.map(c => `${c.agent}:${c.stage}`), ['claude:opening', 'agy:opening', 'claude:critique', 'agy:critique', 'agy:verdict']);
  assert.match(calls[0].prompt, /between two AI agents\./);
  assert.match(calls[2].prompt, /Critique the other answer:/);
});

test('the owner chooses who takes part in a debate', async () => {
  const { calls, folder, start } = room(({ agent, stage }) => ({ text: `${agent} ${stage}` }), ['codex', 'claude', 'agy']);
  const session = start({ mode: 'debate', question: 'q', folder, agents: ['agy', 'claude'], judge: 'codex' });
  assert.deepEqual([session.state.agents, session.state.judge], [['claude', 'agy'], 'codex'], 'one that only judges gives no answer');
  assert.equal(session.transcript.some(m => /not available/.test(m.text)), false, 'nobody is missing');
  await session.kick();
  assert.deepEqual(calls.map(c => `${c.agent}:${c.stage}`), ['claude:opening', 'agy:opening', 'claude:critique', 'agy:critique', 'codex:verdict']);
  for (const agents of [['agy'], ['agy', 'agy'], ['agy', 'gpt'], 'agy', []]) assert.throws(() => start({ mode: 'debate', question: 'q', folder, agents }), { code: 'DEBATERS_INVALID' }, JSON.stringify(agents));
});

test('a program around the room can give an AI another name, and no sentence keeps the old one', () => {
  const { agy } = AGENT_NAMES;
  AGENT_NAMES.agy = 'Gemini';
  try {
    const none = canStart({ task: 't' }, states('offline', 'offline', 'offline')).message;
    assert.equal(none, 'No AI is ready. Sign in to at least one of Codex, Claude and Gemini.');
    const prompt = buildPrompt({ stage: 'plan', agent: 'codex', roles: { orchestrator: 'codex', coders: ['agy'], reviewer: null }, task: 't', transcript: [], extra: { connectors: [{ id: 'x', name: 'X' }] } });
    assert.match(prompt, /Gemini does not/);
    assert.doesNotMatch(prompt, /Antigravity/);
    assert.doesNotMatch(canStart({ task: 't' }, states('ready', 'checking', 'ready')).message, /Hub/);
  } finally { AGENT_NAMES.agy = agy; }
});

test('the tray understands the same words', () => {
  assert.deepEqual(defaultTask('Work as a team: build a map site'), { template: 'feature', task: 'build a map site', way: 'team' });
  assert.deepEqual(defaultTask('SQLite or Supabase? Debate this', ['D:\\code']), { mode: 'debate', question: 'SQLite or Supabase?', folder: 'D:\\code' });
});

test('a task that a debate already decided is not to be debated again', async () => {
  let asked = '';
  await decideWay('SQLite or a server?\n\nDECIDED IN A DEBATE:\nSQLite.', async prompt => { asked = prompt; return null; });
  assert.match(asked, /Never when the request says DECIDED IN A DEBATE\./);
});
