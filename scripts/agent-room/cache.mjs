import { EXECUTIVE } from './brain.mjs';

// Answers to general questions, used again without an AI. The chats already keep every answer with its date, so there is no
// second store: a path that is deleted takes its answers with it.
// shortcut: questions match by their words, in English only; compare meanings with a language model if too few repeats are found.

export const SAVED_DAYS = 30;

const STARTS = /^(?:what|whats|why|how|when|where|who|which|is|are|does|do|can|explain|define|difference)\b/i;
// Words that make an answer depend on who asks, on what was said before or on the day.
const DEPENDS = /\b(?:i|me|my|we|our|us|this|that|these|those|them|today|tonight|tomorrow|yesterday|now|current|currently|latest|newest|recent|recently|news|price|weather)\b/i;
// Signs carry the meaning in code and sums, and the key has no signs: only the usual ones around and inside words are fine.
const SIGNS = /[^\p{L}\p{N}\s.,?!'’"“”():;#+/–-]|(?<![\p{L}\p{N}])[-–:;/]|\/(?!\p{L})|\p{N}\s*[-–:/]\s*\p{N}/u;
const escaped = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// True for a question that stands on its own and has enough words of its own to be told from others. names: the owner's paths.
export function isGeneral(text, names) {
  const said = text.trim();
  const words = said.split(/\s+/).length;
  if (said.includes('\n') || words < 3 || words > 60 || !STARTS.test(said) || SIGNS.test(said)) return false;
  const rest = said.replace(/^how (?:do|can) i\b/i, 'how');
  if (DEPENDS.test(rest) || names.some(name => new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name)}(?![\\p{L}\\p{N}])`, 'iu').test(rest))) return false;
  const about = aboutOf(said);
  const own = about.filter(w => !SMALL.has(w) && w !== DIFFERENCE && w !== 'between');
  // "What does with do", "difference between in and on": the small words are the question here, and small words are mostly left out of the key.
  const small = /\bwhat (?:does|do|did) ['"“]?([\p{L}\p{N}]+)['"”]? (?:do|mean|work)\b/iu.exec(said)?.[1].toLowerCase();
  return own.length >= (about.includes(DIFFERENCE) ? 2 : 1) && !(small && (FILLER.has(small) || SMALL.has(small)));
}

const KIND = /\b(?:why|when|where|who|which|how many|how long)\b/i;
const FILLER = new Set(('a an the is are was were be do does did i me my can could should would how what whats to of it its '
  + 'this that please tell explain describe give show simply explained meaning mean means tips way best some any you your there about many').split(' '));
// Small words that stay in the key, because another one can make another question.
const SMALL = new Set('in on for with and or who why when where which'.split(' '));
const DIFFERENCE = 'differenc'; // as it is in a key
const ARTICLES = ['a', 'an', 'the'];
const ENDING = /ing$|ies$|(?<=ss|x|ch|sh|z)es$|(?<=[^su])s$|ed$/;

// One word in its plain form. A short name such as CSS, iOS or red is no plural and no verb.
function stem(word) {
  const plain = word.replace(ENDING, end => (end === 'ies' ? 'y' : ''));
  return (plain.length > (word.endsWith('s') ? 2 : 3) ? plain : word).replace(/(?<=\p{L}{3})e$/u, '');
}

// What a question is about: its words in their order, without the ones that only make the sentence. A small word written large (IT, OR) is a name,
// and an "a" that follows a noun or another article is one too (vitamin A, an A record).
function aboutOf(text) {
  const words = text.replace(/[^\p{L}\p{N}#+. ]+/gu, ' ').replace(/\.(?=\s|$)/g, ' ').split(/\s+/).filter(Boolean);
  const loud = !/\p{Ll}/u.test(text);
  return words.flatMap((word, i) => {
    const low = word.toLowerCase();
    const before = words[i - 1]?.toLowerCase();
    const named = !loud && i > 0 && word === word.toUpperCase() && /\p{L}/u.test(word) && low !== 'i';
    const letter = low === 'a' && before && (ARTICLES.includes(before) || !(FILLER.has(before) || SMALL.has(before)));
    if (FILLER.has(low) && !named && !letter) return [];
    return [named ? low : stem(low)];
  });
}

// The same for one question in other words: its kind (what and how are one), then what it is about.
export const questionKey = text => `${KIND.exec(text)?.[0].toLowerCase() ?? 'what'}: ${aboutOf(text).join(' ')}`;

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
