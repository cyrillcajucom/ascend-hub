import { EXECUTIVE } from './brain.mjs';

// Answers to general questions, used again without an AI. The chats already keep every answer with its date, so there is no
// second store: a path that is deleted takes its answers with it.
// shortcut: questions match by their words, in English only; compare meanings with a language model if too few repeats are found.

export const SAVED_DAYS = 30;

const STARTS = /^(?:what|whats|why|how|when|where|who|which|is|are|does|do|can|explain|define|difference)\b/i;
// Words that make an answer depend on who asks, on what was said before or on the day.
const DEPENDS = /\b(?:i|me|my|we|our|us|this|that|these|those|them|today|tonight|tomorrow|yesterday|now|current|currently|latest|newest|recent|recently|news|price|weather)\b/i;
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// True for a question that stands on its own. names: the owner's paths.
export function isGeneral(text, names) {
  const said = text.trim();
  const words = said.split(/\s+/).length;
  if (said.includes('\n') || words < 3 || words > 60 || !STARTS.test(said)) return false;
  const rest = said.replace(/^how (?:do|can) i\b/i, 'how');
  return !DEPENDS.test(rest) && !names.some(name => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name)}(?![\\p{L}\\p{N}])`, 'iu').test(rest));
}

const KIND = /\b(?:why|when|where|who|which|how many|how long)\b/i;
const FILLER = new Set(('a an the is are was were be do does did i me my can could should would how what whats which who why when where to of in on for with and or it its '
  + 'this that please tell explain describe give show simply explained meaning mean means tips way best some any you your there about many').split(' '));
const stem = word => word.replace(/(?:ing|ies|es|s|ed)$/, end => (end === 'ies' ? 'y' : '')) || word;

// The same for one question in other words: its kind (what and how are one), then what it is about, in its order.
export function questionKey(text) {
  const kind = KIND.exec(text)?.[0].toLowerCase() ?? 'what';
  const about = text.toLowerCase().replace(/[^\p{L}\p{N}#+. ]+/gu, ' ').replace(/\.(?=\s|$)/g, ' ').split(/\s+/).filter(w => w && !FILLER.has(w));
  return `${kind}: ${about.map(stem).join(' ')}`;
}

// The newest answer an AI gave to this question, in any chat: { path, message, question }. null when there is none, it is too
// old or it was not a general one.
export function savedAnswer(brain, text, now = Date.now()) {
  const paths = brain.list();
  const names = paths.map(p => p.name);
  if (!isGeneral(text, names)) return null;
  const key = questionKey(text);
  const found = [];
  for (const path of [EXECUTIVE, ...paths.filter(p => !p.archived).map(p => p.id)]) {
    const chat = brain.chat(path);
    const questions = new Map(chat.filter(m => m.from === 'you').map(m => [m.id, m.text]));
    for (const message of chat) {
      const question = questions.get(message.asked);
      if (question && isGeneral(question, names) && questionKey(question) === key) found.push({ path, message, question });
    }
  }
  const newest = found.sort((a, b) => Date.parse(a.message.at) - Date.parse(b.message.at)).at(-1);
  return newest?.message.general && now - Date.parse(newest.message.at) <= SAVED_DAYS * 24 * 60 * 60_000 ? newest : null;
}
