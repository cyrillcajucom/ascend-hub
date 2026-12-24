import { AGENT_IDS } from './parse.mjs';
import { fullness, NEAR_FULL } from './quota.mjs';

// How strong an answer a message needs, and which model gives it. Key order is the order to try.
export const LEVELS = ['quick', 'normal', 'hard'];
export const DEFAULT_MODELS = {
  quick: { codex: { model: 'gpt-5.6-luna', effort: 'low' }, claude: { model: 'haiku' }, agy: { model: 'gemini-4-hydrogen-low' } },
  normal: { claude: { model: 'sonnet' }, codex: { model: 'gpt-6-astra', effort: 'low' }, agy: { model: 'gemini-4-neon-medium' } },
  hard: { claude: { model: 'opus' }, codex: { model: 'gpt-6-astra', effort: 'high' }, agy: { model: 'gemini-4-carbon-high' } },
};

// Both become command-line arguments, so neither may start with a dash or hold anything a shell reads.
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,59}$/;
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// settings.json may name other models; the AIs it names are tried first. A mistake there keeps the default and warns.
export function cleanModelTable(override, warn) {
  if (override === undefined) return DEFAULT_MODELS;
  if (!isObject(override)) {
    warn('settings.json: "models" must be an object of levels; using the defaults.');
    return DEFAULT_MODELS;
  }
  const table = { ...DEFAULT_MODELS };
  for (const [level, choices] of Object.entries(override)) {
    if (!LEVELS.includes(level)) { warn(`settings.json: unknown model level "${level}" ignored.`); continue; }
    if (!isObject(choices)) { warn(`settings.json: models for "${level}" must be an object of AIs; using the defaults.`); continue; }
    const row = {};
    for (const [agent, choice] of Object.entries(choices)) {
      if (!AGENT_IDS.includes(agent)) { warn(`settings.json: unknown AI "${agent}" in models for "${level}" ignored.`); continue; }
      const { model, effort } = isObject(choice) ? choice : {};
      const valid = typeof model === 'string' && MODEL_NAME.test(model) && (effort === undefined || EFFORTS.includes(effort));
      if (!valid) warn(`settings.json: the ${level} model for "${agent}" is not valid; using ${DEFAULT_MODELS[level][agent].model}.`);
      row[agent] = valid ? { model, ...(effort ? { effort } : {}) } : DEFAULT_MODELS[level][agent];
    }
    table[level] = { ...row, ...Object.fromEntries(Object.entries(DEFAULT_MODELS[level]).filter(([agent]) => !row[agent])) };
  }
  return table;
}

const HARD_WORDS = /\b(plan|design|architecture|debate|refactor|debug|root cause|trade-?offs?|strategy)\b/i;

// sources: how many other paths the answer needs. code: the path works on a project folder.
export function pickLevel(text, { sources = 0, code = false } = {}) {
  if (text.length > 1500 || (text.length > 60 && HARD_WORDS.test(text))) return 'hard';
  return text.length > 240 || sources > 0 || code ? 'normal' : 'quick';
}

// The allowed AIs in the order to try them. One that is offline, at its limit or nearly full goes last, never away:
// the last reading can be wrong, and a try costs less than no answer.
export function agentOrder(level, table, allowed, { quotaOf, stateOf, coolingUntil = {}, now = Date.now() } = {}) {
  const trouble = agent => {
    if (stateOf?.(agent) === 'offline') return 3;
    if ((coolingUntil[agent] ?? 0) > now) return 2;
    return fullness(quotaOf?.(agent), now) >= NEAR_FULL ? 1 : 0;
  };
  return Object.keys(table[level]).filter(agent => allowed.includes(agent)).sort((a, b) => trouble(a) - trouble(b));
}

export function withModel(settings, agentId, { model, effort }) {
  return { ...settings, agents: { ...settings.agents, [agentId]: { ...settings.agents[agentId], model, effort } } };
}
