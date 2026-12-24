import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Brain } from '../../scripts/agent-room/brain.mjs';
import { readEntry, Trackers } from '../../scripts/agent-room/trackers.mjs';
import { tempRoom, testSettings } from './helpers.mjs';

const ms = local => new Date(local).getTime();
const FOOD = 'CREATE TABLE food (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, day TEXT NOT NULL, description TEXT NOT NULL, kcal INTEGER NOT NULL, source TEXT NOT NULL);';
const WATER = 'CREATE TABLE water (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, day TEXT NOT NULL, ml INTEGER NOT NULL);';

function room() {
  const settings = testSettings(tempRoom().buildsRoot);
  const brain = new Brain(settings);
  return { settings, brain, trackers: new Trackers(brain, settings), path: brain.create({ name: 'Projects' }), file: join(settings.visionData, 'nutrition.db') };
}

// The three tables exactly as Vision creates them.
function withDiary(sql = `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);${FOOD}${WATER}`) {
  const r = room();
  mkdirSync(r.settings.visionData, { recursive: true });
  const run = work => {
    const db = new DatabaseSync(r.file);
    try { return work(db); } finally { db.close(); }
  };
  run(db => db.exec(sql));
  return { ...r, db: query => run(db => db.prepare(query).all().map(row => ({ ...row }))) };
}

test('an entry is read the way people write it', () => {
  assert.deepEqual(readEntry('weight', 'weight 70.2'), { kg: 70.2 });
  assert.deepEqual(readEntry('weight', '70,2 kg'), { kg: 70.2 });
  assert.deepEqual(readEntry('gym', 'gym bench press 60kg 3x8'), { exercise: 'bench press', kg: 60, sets: 3, reps: 8 });
  assert.deepEqual(readEntry('gym', 'Bench press 3x8 at 62.5 kg'), { exercise: 'Bench press', kg: 62.5, sets: 3, reps: 8 });
  assert.deepEqual(readEntry('gym', 'pull ups 3 x 10'), { exercise: 'pull ups', kg: null, sets: 3, reps: 10 });
  assert.deepEqual(readEntry('calories', 'ate rice and egg 450 kcal'), { what: 'rice and egg', kcal: 450 });
  assert.deepEqual(readEntry('calories', 'I had 2 eggs, about 150 calories'), { what: '2 eggs', kcal: 150 });
  assert.deepEqual(readEntry('calories', 'water 500 ml'), { ml: 500 });
  assert.deepEqual(readEntry('calories', 'drank 1.5 l of water'), { ml: 1500 });
  for (const [kind, text] of [
    ['weight', 'weight loss tips'], ['weight', '900 kg'], ['weight', '70'], ['gym', 'how do I bench 60kg'], ['gym', 'how do I best do squats 3x5'], ['gym', 'squat 80kg 0x5'],
    ['calories', 'ate rice and egg'], ['calories', 'burned 300 kcal'], ['calories', 'ate 450 kcal'], ['calories', '500 ml'], ['calories', 'ate a horse 90000 kcal'], [null, 'weight 70'],
  ]) assert.equal(readEntry(kind, text), null, text);
});

test('calories go into the diary Vision keeps, in its own format', () => {
  const { trackers, path, db } = withDiary();
  const meal = trackers.add(path.id, 'calories', { what: 'rice and egg', kcal: 450 }, { now: ms('2026-12-22T12:30'), estimate: true });
  assert.deepEqual(db('select at, day, description, kcal, source from food'), [{ at: '2026-12-22T12:30:00', day: '2026-12-22', description: 'rice and egg', kcal: 450, source: 'ai' }]);
  assert.deepEqual([meal.text, meal.estimate], ['rice and egg, 450 kcal', true]);
  trackers.correct(path.id, 500, ms('2026-12-22T12:31'));
  assert.deepEqual(db('select kcal, source from food'), [{ kcal: 500, source: 'owner' }]);
  trackers.remove(path.id, 'calories', meal.ref);
  assert.deepEqual(db('select * from food'), []);
  assert.throws(() => trackers.remove(path.id, 'calories', meal.ref), { code: 'ENTRY_UNKNOWN' });
  assert.throws(() => trackers.correct(path.id, 500, ms('2026-12-22T12:31')), { code: 'ENTRY_UNKNOWN' });
});

test('water has its own table, and today shows both, the newest first', () => {
  const { trackers, path, db } = withDiary();
  trackers.add(path.id, 'calories', { what: 'soup', kcal: 300 }, { now: ms('2026-12-21T19:00') });
  trackers.add(path.id, 'calories', { what: 'rice', kcal: 200 }, { now: ms('2026-12-22T12:00') });
  const water = trackers.add(path.id, 'calories', { ml: 500 }, { now: ms('2026-12-22T13:00') });
  assert.deepEqual(db('select at, day, ml from water'), [{ at: '2026-12-22T13:00:00', day: '2026-12-22', ml: 500 }]);
  assert.deepEqual(trackers.today(path.id, 'calories', ms('2026-12-22T20:00')).map(e => [e.text, e.at]), [['water, 500 ml', new Date('2026-12-22T13:00').toISOString()], ['rice, 200 kcal', new Date('2026-12-22T12:00').toISOString()]]);
  assert.deepEqual(trackers.recent(path.id, 'calories').map(e => e.text), ['water, 500 ml', 'rice, 200 kcal', 'soup, 300 kcal']);
  trackers.remove(path.id, 'calories', water.ref);
  assert.equal(trackers.today(path.id, 'calories', ms('2026-12-22T20:00')).length, 1);
});

test('a diary that is missing or looks different is left alone', () => {
  const none = room();
  assert.match(none.trackers.problem('calories'), /Vision/);
  assert.throws(() => none.trackers.add(none.path.id, 'calories', { ml: 500 }, { now: Date.now() }), { code: 'TRACKER_UNAVAILABLE' });
  assert.deepEqual([none.trackers.recent(none.path.id, 'calories'), existsSync(none.file)], [[], false]);
  const other = withDiary(`${FOOD}CREATE TABLE water (id INTEGER PRIMARY KEY, at TEXT, day TEXT, liters REAL);`);
  assert.match(other.trackers.problem('calories'), /format/);
  assert.throws(() => other.trackers.add(other.path.id, 'calories', { what: 'rice', kcal: 200 }, { now: Date.now() }), { code: 'TRACKER_UNAVAILABLE' });
  assert.deepEqual(other.db('select * from food'), []);
  const { trackers } = withDiary();
  for (const kind of ['calories', 'gym', 'weight']) assert.equal(trackers.problem(kind), null, kind);
});

test('gym and weight stay in the path\'s own file, and a cut-off line costs only itself', () => {
  const { brain, trackers, path } = room();
  const squat = trackers.add(path.id, 'gym', { exercise: 'squat', kg: 80, sets: 3, reps: 5 }, { now: ms('2026-12-22T18:00'), sources: ['x'] });
  assert.deepEqual([squat.text, squat.sources], ['squat, 80 kg, 3x5', ['x']]);
  appendFileSync(brain.file(path.id, 'tracker.jsonl'), '\n{"ref": "e-1", "ki');
  trackers.add(path.id, 'gym', { exercise: 'pull ups', kg: null, sets: 3, reps: 10 }, { now: ms('2026-12-22T18:10') });
  trackers.add(path.id, 'weight', { kg: 70.2 }, { now: ms('2026-12-22T18:20') });
  assert.deepEqual(trackers.recent(path.id, 'gym').map(e => e.text), ['pull ups, 3x10', 'squat, 80 kg, 3x5']);
  assert.deepEqual(trackers.recent(path.id, 'weight').map(e => e.text), ['70.2 kg']);
  trackers.remove(path.id, 'gym', squat.ref);
  assert.deepEqual(trackers.today(path.id, 'gym', ms('2026-12-22T23:00')).map(e => e.text), ['pull ups, 3x10']);
  assert.throws(() => trackers.remove(path.id, 'gym', squat.ref), { code: 'ENTRY_UNKNOWN' });
  assert.equal(trackers.recent(path.id, 'gym', 0).length, 0);
});

test('values outside what a body can do are refused, also from an AI', () => {
  const { trackers, path } = withDiary();
  for (const [kind, values] of [['weight', { kg: 900 }], ['weight', {}], ['calories', { what: 'x', kcal: 0 }], ['calories', { what: '', kcal: 10 }], ['calories', { ml: 9000 }], ['gym', { exercise: 'x', sets: 3 }], ['steps', { n: 1 }], ['gym', null]]) {
    assert.throws(() => trackers.add(path.id, kind, values, { now: Date.now() }), { code: 'ENTRY_INVALID' }, JSON.stringify(values));
  }
});

test('a path has one tracker or none, and a mix has none', () => {
  const { brain, path } = room();
  assert.equal(path.tracker, null);
  assert.equal(brain.update(path.id, { tracker: 'gym' }).tracker, 'gym');
  assert.throws(() => brain.update(path.id, { tracker: 'steps' }), { code: 'PATH_TRACKER_INVALID' });
  assert.equal(brain.update(path.id, { tracker: null }).tracker, null);
  const mix = brain.create({ name: 'Both', kind: 'mix', looks: [path.id, brain.create({ name: 'Hub' }).id] });
  assert.throws(() => brain.update(mix.id, { tracker: 'gym' }), { code: 'PATH_TRACKER_INVALID' });
});
