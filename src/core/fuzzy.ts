// Approximate substring matching for note search. A pattern matches when some substring of the text is within
// MAX_ERROR_RATE × its length in edits (insert, delete, substitute).

const MAX_ERROR_RATE = 0.3;
// The automaton keeps one bit per pattern character in a 32-bit register; longer patterns are matched in pieces.
const MAX_BITS = 32;
// A literal hit still costs a little, so only a field equal to the pattern scores a perfect 0.
const LITERAL_SCORE = 0.001;

// Bit i of masks[c] is set when pattern[i] is the character c. Shared between scans and cleared after each one.
const masks = new Int32Array(65536);

function errorBudget(length: number): number {
  let budget = 0;
  while ((budget + 1) / length <= MAX_ERROR_RATE) budget += 1;
  return budget;
}

// A match with at most `budget` edits leaves one of budget + 1 pieces of the pattern untouched, so a text with none
// of the pieces can be skipped. Native substring search is far cheaper than the scan below.
function mayMatch(text: string, pattern: string, budget: number): boolean {
  const size = Math.floor(pattern.length / (budget + 1));
  for (let piece = 0; piece <= budget; piece += 1) {
    const from = piece * size;
    if (text.includes(pattern.slice(from, piece === budget ? undefined : from + size))) return true;
  }
  return false;
}

/** Fewest edits between `pattern` (at most 32 characters) and any substring of `text`, or null when over budget. */
function fewestErrors(text: string, pattern: string): number | null {
  if (text.includes(pattern)) return 0;
  let best = errorBudget(pattern.length);
  if (best === 0 || !mayMatch(text, pattern, best)) return null;

  for (let i = 0; i < pattern.length; i += 1) masks[pattern.charCodeAt(i)] |= 1 << i;
  const accept = 1 << (pattern.length - 1);
  // states[e]: which prefixes of the pattern end here with at most e edits (Wu–Manber). Up to e leading characters
  // can be dropped before any text is read.
  const states = new Int32Array(best + 1);
  for (let e = 0; e <= best; e += 1) states[e] = (1 << e) - 1;
  let found: number | null = null;
  for (let i = 0; i < text.length && best > 0; i += 1) {
    const mask = masks[text.charCodeAt(i)];
    let previousOld = states[0];
    states[0] = ((previousOld << 1) | 1) & mask;
    for (let e = 1; e <= best; e += 1) {
      const old = states[e];
      states[e] = (((old << 1) | 1) & mask) | ((previousOld | states[e - 1]) << 1) | previousOld | 1;
      previousOld = old;
      if (states[e] & accept) {
        // A literal match is already ruled out, so one edit cannot be beaten.
        found = e;
        best = e - 1;
        break;
      }
    }
  }
  for (let i = 0; i < pattern.length; i += 1) masks[pattern.charCodeAt(i)] = 0;
  return found;
}

/** How well `pattern` matches somewhere in `text`: 0 is the whole text, higher is worse, null is no match. */
export function fuzzyScore(text: string, pattern: string): number | null {
  if (!text.trim()) return null;
  if (text === pattern) return 0;
  if (pattern.length <= MAX_BITS) {
    const errors = fewestErrors(text, pattern);
    return errors === null ? null : Math.max(LITERAL_SCORE, errors / pattern.length);
  }
  let total = 0;
  let pieces = 0;
  let matched = false;
  for (let from = 0; from < pattern.length; from += MAX_BITS) {
    // The last piece is taken from the end, overlapping the one before it.
    const errors = fewestErrors(text, pattern.substr(Math.min(from, pattern.length - MAX_BITS), MAX_BITS));
    if (errors !== null) matched = true;
    total += errors === null ? 1 : Math.max(LITERAL_SCORE, errors / MAX_BITS);
    pieces += 1;
  }
  return matched ? total / pieces : null;
}

/**
 * The stretch of `text` to highlight for misspelled keywords: the longest run of characters that all occur in one of
 * them. Null when nothing longer than a single character stands out.
 */
export function longestFuzzyRun(text: string, keywords: string[]): [number, number] | null {
  let best: [number, number] | null = null;
  for (const keyword of keywords) {
    const alphabet = new Set(keyword);
    let start = -1;
    for (let i = 0; i <= text.length; i += 1) {
      if (i < text.length && alphabet.has(text.charAt(i))) {
        if (start === -1) start = i;
      } else if (start !== -1) {
        if (i - start >= 2 && (!best || i - 1 - start > best[1] - best[0])) best = [start, i - 1];
        start = -1;
      }
    }
  }
  return best;
}
