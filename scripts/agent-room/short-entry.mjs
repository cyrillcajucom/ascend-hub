import { readEntry } from './trackers.mjs';
import { readReminder } from './when.mjs';

const MAX_SHORT = 300;
// "task 2 is done" and "task is too big" talk about a task. After a colon everything is the task itself.
const ABOUT_A_TASK = /^(?:#?\d+ (?:(?:is|was) )?(?:done|finished|ready)|is|are|was|were|has|had|can|should|will|does)\b/i;

// A message with one clear meaning, read by plain rules so it costs no AI: "task ...", "bug ...", "done ...",
// "remind me ...", "correct ..." or a tracker entry. Null when it is anything else, and an AI answers it.
export function readShort(text, { path, findTasks, now }) {
  const said = text.trim();
  if (said.includes('\n') || said.length > MAX_SHORT || said.endsWith('?')) return null;
  const [, word, mark, rest] = /^(task|bug|done)(:| )\s*(\S.*)$/i.exec(said) ?? [];
  const type = word?.toLowerCase();
  if ((type === 'task' || type === 'bug') && mark === ' ' && ABOUT_A_TASK.test(rest)) return null;
  if (type === 'task' || (type === 'bug' && path.repo)) return { type, text: rest };
  if (type === 'done') {
    const matches = findTasks(rest);
    return matches.length ? { type, matches } : null;
  }
  const reminder = readReminder(said, now);
  if (reminder) return { type: 'remind', text: reminder.text, at: reminder.at.toISOString(), repeat: reminder.repeat };
  const [, kcal] = path.tracker === 'calories' ? /^correct (?:it |that )?(?:to )?(\d{1,5}) ?(?:kcal)?$/i.exec(said) ?? [] : [];
  if (kcal) return { type: 'correct', kcal: Number(kcal) };
  const values = path.tracker ? readEntry(path.tracker, said) : null;
  return values && { type: 'log', values };
}
