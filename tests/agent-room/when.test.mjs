import assert from 'node:assert/strict';
import test from 'node:test';
import { readReminder } from '../../scripts/agent-room/when.mjs';

const NOW = new Date(2026, 11, 22, 14, 0); // Tuesday
const pad = n => String(n).padStart(2, '0');
const local = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const read = (text, now = NOW) => {
  const r = readReminder(text, now);
  return r && [r.text, local(r.at), r.repeat];
};

const CASES = [
  ['remind me Friday 4pm to submit the log', 'submit the log', '2026-12-25T16:00', 'once'],
  ['remind me to call the bank tomorrow at 9', 'call the bank', '2026-12-23T09:00', 'once'],
  ['remind me in 20 minutes to stretch', 'stretch', '2026-12-22T14:20', 'once'],
  ['remind me in an hour to stretch', 'stretch', '2026-12-22T15:00', 'once'],
  ['remind me to water the plants in 3 days', 'water the plants', '2026-12-25T14:00', 'once'],
  ['remind me at 9 to lock up', 'lock up', '2026-12-22T21:00', 'once'],
  ['remind me at 9am to lock up', 'lock up', '2026-12-23T09:00', 'once'],
  ['remind me to lock up at 16:30', 'lock up', '2026-12-22T16:30', 'once'],
  ['Remind me tonight to pack', 'pack', '2026-12-22T20:00', 'once'],
  ['remind me tonight at 9:30 to pack', 'pack', '2026-12-22T21:30', 'once'],
  ['remind me at 4 tomorrow to pack', 'pack', '2026-12-23T16:00', 'once'],
  ['remind me tomorrow at 04:30 to leave', 'leave', '2026-12-23T04:30', 'once'],
  ['remind me on 5 January at 10:00 to renew it', 'renew it', '2027-01-05T10:00', 'once'],
  ['remind me to renew it on January 5th', 'renew it', '2027-01-05T10:00', 'once'],
  ['remind me on 2027-02-01 at noon to renew it', 'renew it', '2027-02-01T12:00', 'once'],
  ['remind me Friday to send the report', 'send the report', '2026-12-25T10:00', 'once'],
  ['remind me on Tuesday at 4pm to send Alex the Report.', 'send Alex the Report', '2026-12-22T16:00', 'once'],
  ['remind me on Tuesday to send the report', 'send the report', '2026-12-29T10:00', 'once'],
  ['remind me Friday to send the report by Monday', 'send the report by Monday', '2026-12-25T10:00', 'once'],
  ['remind me every day at 8 to drink water', 'drink water', '2026-12-23T08:00', 'daily'],
  ['remind me every weekday at 8:30 to write the log', 'write the log', '2026-12-23T08:30', 'weekdays'],
  ['remind me to send the report every friday at 4pm', 'send the report', '2026-12-25T16:00', 'weekly'],
];

for (const [text, what, at, repeat] of CASES) test(`"${text}"`, () => assert.deepEqual(read(text), [what, at, repeat]));

test('anything else is left to the AI', () => {
  for (const text of [
    'remind me to buy milk', 'remind me tomorrow at 25:00 to eat', 'remind me about it', 'remind me on 31 February to pay', 'remind me yesterday to call',
    'remind me today to call', 'remind me on 3 March 2025 to call', 'remind me tomorrow to', 'remind me to tomorrow', 'do remind me tomorrow to call',
    // The day belongs to the task, or a word before it changes its meaning.
    'remind me to buy tickets for Friday', 'remind me to ask about next Friday', 'remind me to clean up every other Friday', 'remind me to call on the first Monday',
    // More than one time, or more than one sentence.
    'remind me Friday to send the report at 4pm', 'remind me tomorrow to call. Also add milk to the list',
  ]) assert.equal(read(text), null, text);
});

test('after midnight, "tomorrow" is still the coming day', () => {
  assert.equal(read('remind me tomorrow at 9 to call', new Date(2026, 11, 23, 1, 0))[1], '2026-12-23T09:00');
});
