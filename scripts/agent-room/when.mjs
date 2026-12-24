// Reads "remind me Friday 4pm to submit the log" by plain rules. Only forms with one clear meaning are read; anything
// else gives null and is left to the AI. The clock rules are the same as in Vision's own reminders.
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const MONTH = `(${MONTHS.map(m => `${m}|${m.slice(0, 3)}`).join('|')})`;
const CLOCK = /(?:^|\s)(?:at\s+(\d{1,2}(?::\d{2})?\s?(?:am|pm)?|noon)|(\d{1,2}(?::\d{2})?\s?(?:am|pm)|\d{1,2}:\d{2}))(?=\s|$)/;
const DAY_MONTH = new RegExp(`^(?:on )?(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MONTH}(?: (\\d{4}))?$`);
const MONTH_DAY = new RegExp(`^(?:on )?${MONTH} (\\d{1,2})(?:st|nd|rd|th)?,?(?: (\\d{4}))?$`);
const ISO_DAY = /^(?:on )?(\d{4})-(\d{2})-(\d{2})$/;
const AFTER = /^in (an?|one|half an|\d{1,4}) (minutes?|mins?|hours?|hrs?|days?|weeks?)$/;
const MAX_AHEAD = 366 * 24 * 60 * 60_000;
// After one of these words the day belongs to the task: "tickets for Friday", "the first Monday".
const OPEN_END = /\b(?:for|by|before|until|till|due|from|since|after|of|about|with|the|a|this|next|last|past|every|each|other|first|second|third|and|or|to|on|at|in|than|is|are|was)$/i;
const DEFAULT_HOUR = 10;

const plusDays = (d, days) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days);
const at = (day, { hour, minute }) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);

// sure: the text says which half of the day it means.
function readClock(text) {
  if (text === 'noon') return { hour: 12, minute: 0, sure: true };
  const [, h, m = '0', half] = /^(\d{1,2})(?::(\d{2}))?\s?(am|pm)?$/.exec(text);
  const hour = Number(h);
  if (Number(m) > 59 || (half ? hour < 1 || hour > 12 : hour > 23)) return null;
  return { hour: half ? hour % 12 + (half === 'pm' ? 12 : 0) : hour, minute: Number(m), sure: Boolean(half) || hour >= 12 || h.startsWith('0') };
}

const later = clock => ({ ...clock, hour: clock.hour + 12 });
// On a named day, "at 4" means the afternoon.
const byDay = clock => (!clock.sure && clock.hour >= 1 && clock.hour <= 6 ? later(clock) : clock);
const halves = clock => (clock.sure ? [clock] : [clock, later(clock)]);

function readDate(day, now) {
  const iso = ISO_DAY.exec(day);
  const dm = DAY_MONTH.exec(day);
  const md = MONTH_DAY.exec(day);
  if (!iso && !dm && !md) return null;
  const month = name => MONTHS.findIndex(m => m.startsWith(name.slice(0, 3)));
  const [y, m, d] = iso ? [iso[1], iso[2] - 1, iso[3]] : dm ? [dm[3], month(dm[2]), dm[1]] : [md[3], month(md[1]), md[2]];
  return clock => (y ? [Number(y)] : [now.getFullYear(), now.getFullYear() + 1])
    .map(year => new Date(year, m, d)).filter(date => date.getMonth() === m).map(date => at(date, clock)).find(t => t > now);
}

// { at, repeat } for a phrase that is only a time, such as "every friday at 4pm".
function readWhen(phrase, now) {
  const text = phrase.toLowerCase().replace(/\b([ap])\.m\.?(?=\s|$)/g, '$1m');
  const found = CLOCK.exec(text);
  const clock = found ? readClock((found[1] ?? found[2]).trim()) : null;
  if (found && !clock) return null;
  const day = found ? `${text.slice(0, found.index)} ${text.slice(found.index + found[0].length)}`.replace(/\s+/g, ' ').trim() : text;
  const named = clock ? byDay(clock) : { hour: DEFAULT_HOUR, minute: 0 };
  const firstDay = fits => Array.from({ length: 8 }, (_, i) => at(plusDays(now, i), named)).find(t => t > now && fits(t.getDay()));
  const once = time => (time && time > now && time - now <= MAX_AHEAD ? { at: time, repeat: 'once' } : null);

  if (!day) return clock && once([...halves(clock).map(c => at(now, c)), at(plusDays(now, 1), named)].find(t => t > now));
  if (day === 'today') return once((clock ? halves(clock) : [named]).map(c => at(now, c)).find(t => t > now));
  if (day === 'tonight') {
    const evening = clock ? halves(clock).at(-1) : { hour: 20, minute: 0 };
    return evening.hour < 17 ? null : once(at(now, evening));
  }
  if (day === 'tomorrow') return once(at(plusDays(now, now.getHours() < 4 ? 0 : 1), named)); // after midnight it is still the coming day
  if (day === 'every day' || day === 'daily') return { at: firstDay(() => true), repeat: 'daily' };
  if (day === 'every weekday') return { at: firstDay(d => d > 0 && d < 6), repeat: 'weekdays' };
  const [, every, name] = /^(every |on |this )?(\w+)$/.exec(day) ?? [];
  const weekday = WEEKDAYS.findIndex(w => w === name || (name?.length === 3 && !['sat', 'sun'].includes(name) && w.startsWith(name)));
  if (weekday >= 0) return { at: firstDay(d => d === weekday), repeat: every === 'every ' ? 'weekly' : 'once' };
  const ahead = clock ? null : AFTER.exec(day);
  if (ahead) {
    const count = ahead[1] === 'half an' ? 0.5 : Number(ahead[1]) || (/^\d/.test(ahead[1]) ? 0 : 1);
    const unit = ahead[2][0];
    if (count === 0.5 && unit !== 'h') return null;
    if (unit === 'm' || unit === 'h') return once(new Date(now.getTime() + count * (unit === 'h' ? 60 : 1) * 60_000));
    return once(at(plusDays(now, count * (unit === 'w' ? 7 : 1)), { hour: now.getHours(), minute: now.getMinutes() }));
  }
  return once(readDate(day, now)?.(named));
}

// "call the bank tomorrow at 9": the longest time phrase at the end, and what stands before it.
function timeAtEnd(text, now) {
  const words = text.split(' ');
  for (let i = 1; i < words.length; i++) {
    const when = readWhen(words.slice(i).join(' '), now);
    const what = words.slice(0, i).join(' ');
    if (when) return OPEN_END.test(what) ? null : { what, when };
  }
  return null;
}

export function readReminder(text, now) {
  const said = text.replace(/\s+/g, ' ').trim().replace(/[.!]+$/, '');
  const [, rest] = /^remind me (.+)$/i.exec(said) ?? [];
  if (!rest) return null;
  const [, first, after] = /^(.+?) to (.+)$/i.exec(rest) ?? [];
  const found = /^to /i.test(rest) ? timeAtEnd(rest.slice(3), now) : first && !timeAtEnd(after, now) ? { what: after, when: readWhen(first, now) } : null;
  if (!found?.when || /[.!?;]\s/.test(found.what)) return null;
  if (found.when.repeat === 'once' && /\b(?:every|each|daily|weekly|monthly)\b/i.test(found.what)) return null;
  return { text: found.what, ...found.when };
}
