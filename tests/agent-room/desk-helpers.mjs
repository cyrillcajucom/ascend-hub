import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DeskActions } from '../../scripts/agent-room/brain-actions.mjs';
import { DeskChat } from '../../scripts/agent-room/brain-chat.mjs';
import { Brain, EXECUTIVE } from '../../scripts/agent-room/brain.mjs';
import { Reminders } from '../../scripts/agent-room/reminders.mjs';
import { Tasks } from '../../scripts/agent-room/tasks.mjs';
import { Trackers } from '../../scripts/agent-room/trackers.mjs';
import { fakeRunTurn, json, tempRoom, testSettings } from './helpers.mjs';

// Work / Tasks and Projects / Hub, with made-up AIs. respond: see fakeRunTurn.
export function desk(respond, options = {}) {
  const { buildsRoot } = tempRoom();
  const settings = { ...testSettings(buildsRoot), ...options.settings };
  const brain = new Brain(settings);
  const calls = [];
  const lists = new Tasks(brain);
  const reminders = new Reminders(brain);
  const trackers = new Trackers(brain, settings);
  const started = []; // what the Agent Room was asked to start
  const room = { start: body => started.push(body), folders: () => ['D:\\code'], status: () => 'It is idle.' };
  const chatOn = b => new DeskChat({ brain: b, settings, runTurn: fakeRunTurn(respond, calls), actions: new DeskActions({ brain: b, tasks: lists, reminders, trackers, room }), ...options.room });
  const work = brain.create({ name: 'Work' });
  const tasks = brain.create({ name: 'Tasks', parent: work.id });
  const projects = brain.create({ name: 'Projects' });
  const hub = brain.create({ name: 'Hub', parent: projects.id });
  const executive = { id: EXECUTIVE };
  const snapshot = want => Object.fromEntries(brain.list().filter(want).flatMap(p => readdirSync(brain.file(p.id)).map(f => [`${p.name}/${f}`, readFileSync(brain.file(p.id, f), 'utf8')])));
  const chat = chatOn(brain);
  // Asks and waits; gives back the path's newest message.
  const ask = async (path, text, level) => { chat.ask(path.id, { text, level }); await chat.settled(path.id); return brain.chat(path.id).at(-1); };
  const act = (path, message, n, what) => chat.act(path.id, { message: message.id, n, do: what }).actions.find(a => a.n === n);
  return { settings, brain, calls, chat, chatOn, work, tasks, projects, hub, executive, started, snapshot, ask, act, lists, tasksOf: path => lists.list(path.id), reminders, trackers };
}

export const actions = (...list) => ({ text: json({ actions: list }) });

// Vision's food diary with its tables exactly as Vision creates them. Gives back a reader.
export function makeDiary(settings, sql = `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE food (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, day TEXT NOT NULL, description TEXT NOT NULL, kcal INTEGER NOT NULL, source TEXT NOT NULL);
  CREATE TABLE water (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, day TEXT NOT NULL, ml INTEGER NOT NULL);`) {
  mkdirSync(settings.visionData, { recursive: true });
  const run = work => {
    const db = new DatabaseSync(join(settings.visionData, 'nutrition.db'));
    try { return work(db); } finally { db.close(); }
  };
  run(db => db.exec(sql));
  return query => run(db => db.prepare(query).all().map(row => ({ ...row })));
}
