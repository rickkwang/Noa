import fc from 'fast-check';
import Fuse, { type Expression } from 'fuse.js';
import { describe, expect, it } from 'vitest';
import { SearchEngine } from '../../src/core/search';
import type { Note } from '../../src/types';

// Note search ranks exactly as Fuse.js does with these options, at a fraction of the cost. Fuse stays as the oracle.
const fuseOrder = (notes: Note[], keywords: string[], isCaseSensitive: boolean) => new Fuse(notes, {
  keys: ['title', 'content'], includeMatches: true, threshold: 0.3, ignoreLocation: true, isCaseSensitive,
}).search({ $and: keywords.map((k): Expression => ({ $or: [{ title: k }, { content: k }] })) }).map((r) => r.item.id);

const letters = fc.constantFrom(...'abcdefghijA笔记');
const keyword = fc.oneof(
  { weight: 4, arbitrary: fc.string({ unit: letters, minLength: 1, maxLength: 14 }) },
  { weight: 1, arbitrary: fc.string({ unit: letters, minLength: 28, maxLength: 70 }) },
);
// Where to delete, insert or replace a character, so most texts hold a near miss of a keyword.
const edit = fc.record({ at: fc.nat(70), drop: fc.nat(1), add: fc.oneof(fc.constant(''), letters) });
const fragment = fc.oneof(
  { weight: 1, arbitrary: fc.string({ unit: letters, maxLength: 8 }).map((text) => () => text) },
  { weight: 3, arbitrary: fc.tuple(fc.nat(2), fc.array(edit, { maxLength: 4 })).map(([pick, edits]) => (words: string[]) => (
    edits.reduce((word, { at, drop, add }) => {
      const i = at % (word.length + 1);
      return word.slice(0, i) + add + word.slice(i + drop);
    }, words[pick % words.length])
  )) },
);
const body = fc.tuple(fc.array(fragment, { maxLength: 4 }), fc.constantFrom(' ', '', '\n'));

describe('fuzzy search ranking', () => {
  it('returns the same notes in the same order as Fuse', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ title: body, content: body }), { minLength: 1, maxLength: 8 }),
      fc.array(keyword, { minLength: 1, maxLength: 3 }),
      fc.boolean(),
      (bodies, words, caseSensitive) => {
        const keywords = words.map((w) => (caseSensitive ? w : w.toLowerCase()));
        const write = ([parts, separator]: [((words: string[]) => string)[], string]) => parts.map((part) => part(keywords)).join(separator);
        const notes = bodies.map(({ title, content }, i): Note => ({
          id: String(i), title: write(title), content: write(content),
          createdAt: '', updatedAt: '', folder: '', tags: [], links: [], linkRefs: [],
        }));
        expect(new SearchEngine(notes, caseSensitive, true).search(keywords.join(' ')).map((r) => r.note.id))
          .toEqual(fuseOrder(notes, keywords, caseSensitive));
      },
    ), { numRuns: 4000 });
  });
});
