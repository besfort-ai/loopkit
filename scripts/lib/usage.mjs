// What a run took, for programs: numbers and the name of a model, never text of a task. The names are those
// in a verdict and in a message that loop-mail returns. docs/unattended.md says what each one means.

const isAmount = (value) => Number.isFinite(value) && value >= 0;
const isCount = (value) => Number.isInteger(value) && value >= 0;

// For each field: its name in the header of a message and as an option of "loop-mail send", and what it may hold.
export const USAGE = {
  minutes: { key: 'minutes', valid: isAmount },
  attempts: { key: 'attempts', valid: isCount },
  costUsd: { key: 'cost-usd', valid: isAmount },
  // One word, as a model is named in the settings.
  model: { key: 'model', isWord: true, valid: (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9._:[\]-]{0,63}$/i.test(value) },
  lines: { key: 'lines', valid: isCount },
  rounds: { key: 'rounds', valid: isCount },
};

// Reads a value from text. Returns undefined when it is none that the field may hold.
export function readUsage(name, text) {
  const { isWord, valid } = USAGE[name];
  const value = isWord ? text : text?.trim() ? Number(text) : NaN;
  return valid(value) ? value : undefined;
}

// Only the fields that hold what they may.
export const usageOf = (data) => Object.fromEntries(Object.entries(USAGE).flatMap(([name, { valid }]) => (valid(data?.[name]) ? [[name, data[name]]] : [])));

// The options for "loop-mail send".
export const usageArgs = (data) => Object.entries(usageOf(data)).flatMap(([name, value]) => [`--${USAGE[name].key}`, String(value)]);

// Minutes since a time, to a tenth. Undefined when the time is none.
export function minutesSince(start) {
  const minutes = Math.round((Date.now() - Date.parse(start)) / 6000) / 10;
  return isAmount(minutes) ? minutes : undefined;
}
