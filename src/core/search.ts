import { stripTaskMarkers } from '../lib/taskParser';
import { Folder, Note } from '../types';
import { fuzzyScore, longestFuzzyRun } from './fuzzy';

interface ParsedQuery {
  tags: string[];
  exactPhrases: string[];
  keywords: string[];
  folder?: string;
  before?: Date;
  after?: Date;
}

export const parseQuery = (queryString: string, caseSensitive: boolean = false): ParsedQuery => {
  const tags: string[] = [];
  const exactPhrases: string[] = [];
  const keywords: string[] = [];
  const normalize = (s: string) => caseSensitive ? s : s.toLowerCase();
  let folder: string | undefined;
  let before: Date | undefined;
  let after: Date | undefined;

  // Extract tags: tag:#xxx or tag:xxx (supports nested tags like tag:parent/child)
  let currentQuery = queryString.replace(/tag:(#?[\w\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af/-]+)/gi, (_, tag) => {
    tags.push(normalize(tag.replace('#', '')));
    return '';
  });

  // Extract in:folder operator
  currentQuery = currentQuery.replace(/\bin:([\w\u4e00-\u9fa5/\-_.]+)/gi, (_, f) => {
    folder = normalize(f);
    return '';
  });

  // Extract before:/after: operators (local time, so the boundary matches what was typed)
  currentQuery = currentQuery.replace(/\bbefore:(\d{4}-\d{2}-\d{2})\b/gi, (_, d) => {
    const [y, mo, day] = d.split('-').map(Number);
    before = new Date(y, mo - 1, day, 23, 59, 59, 999);
    return '';
  });
  currentQuery = currentQuery.replace(/\bafter:(\d{4}-\d{2}-\d{2})\b/gi, (_, d) => {
    const [y, mo, day] = d.split('-').map(Number);
    after = new Date(y, mo - 1, day, 0, 0, 0, 0);
    return '';
  });

  // Extract exact phrases: "xxx"
  currentQuery = currentQuery.replace(/"([^"]+)"/g, (_, phrase) => {
    exactPhrases.push(normalize(phrase));
    return '';
  });

  // Extract keywords
  currentQuery.split(/\s+/).forEach(word => {
    if (word.trim()) {
      keywords.push(normalize(word));
    }
  });

  return { tags, exactPhrases, keywords, folder, before, after };
};

// Snippets read as prose: drop Markdown syntax (headings, list/quote markers, table rules and pipes, emphasis, link
// targets) and fold line breaks, so the visible window is spent on words rather than `##` and `|---|`.
const toSnippetText = (markdown: string): string => markdown
  .replace(/^\s*(```|~~~).*$/gm, '')
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2')
  .replace(/^\s*\|?[\s:|-]*-[\s:|-]*$/gm, '')
  .replace(/^\s{0,3}(#{1,6}\s+|>\s?|(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)/gm, '')
  .replace(/\*\*|__|~~|`/g, '')
  .replace(/\s*\|\s*/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

export interface SearchResult {
  readonly note: Note;
  readonly titleSnippet: string;
  readonly contentSnippet: string;
}

const SNIPPET_LENGTH = 120;

// What matching needs from a note, derived once per note object. Every edit makes a new Note, so identity is the key.
interface IndexedNote {
  title: string;
  content: string;
  titleNorm?: number;
  contentNorm?: number;
}

// Shorter fields rank higher: 1 / √words, to three decimals.
function fieldNorm(text: string): number {
  let words = 0;
  let inWord = false;
  for (let i = 0; i < text.length; i += 1) {
    const isSpace = text.charCodeAt(i) === 32;
    if (!isSpace && !inWord) words += 1;
    inWord = !isSpace;
  }
  return Math.round(1000 / Math.sqrt(words)) / 1000;
}

const EMPTY_INDEX: IndexedNote = { title: '', content: '' };

export class SearchEngine {
  // Dropped with the engine, so the lowercased copies only exist while a search is open.
  private index = new WeakMap<Note, IndexedNote>();

  constructor(
    private notes: Note[],
    private caseSensitive: boolean = false,
    private fuzzySearch: boolean = true,
    private folders: Folder[] = [],
  ) {}

  public updateNotes(notes: Note[], caseSensitive?: boolean, fuzzySearch?: boolean, folders?: Folder[]) {
    this.notes = notes;
    if (folders !== undefined) this.folders = folders;
    if (fuzzySearch !== undefined) this.fuzzySearch = fuzzySearch;
    if (caseSensitive !== undefined && caseSensitive !== this.caseSensitive) {
      this.caseSensitive = caseSensitive;
      this.index = new WeakMap();
    }
  }

  public search(queryString: string): SearchResult[] {
    const { tags, exactPhrases, keywords, folder, before, after } = parseQuery(queryString, this.caseSensitive);
    const folderIds = folder
      ? new Set(this.folders.filter((f) => this.normalize(f.name) === folder).map((f) => f.id))
      : null;

    let matched = this.notes.filter((note) => (
      (!folderIds || folderIds.has(note.folder))
      && (!before || new Date(note.updatedAt) <= before)
      && (!after || new Date(note.updatedAt) >= after)
      && tags.every((tag) => note.tags?.some((own) => this.normalize(own) === tag))
      && exactPhrases.every((phrase) => this.contains(note, phrase))
    ));

    if (keywords.length > 0) {
      if (this.fuzzySearch) {
        const scored: { note: Note; score: number }[] = [];
        for (const note of matched) {
          const score = this.score(note, keywords);
          if (score !== null) scored.push({ note, score });
        }
        // Array sort is stable, so equal scores keep the workspace's order.
        matched = scored.sort((a, b) => a.score - b.score).map((entry) => entry.note);
      } else {
        matched = matched.filter((note) => keywords.every((keyword) => this.contains(note, keyword)));
      }
    }

    const terms = [...exactPhrases, ...keywords];
    return matched.map((note) => new LazySearchResult(note, () => this.snippets(note, terms, keywords)));
  }

  private normalize(text: string): string {
    return this.caseSensitive ? text : text.toLowerCase();
  }

  private indexed(note: Note): IndexedNote {
    let entry = this.index.get(note);
    if (!entry) {
      entry = { title: this.normalize(note.title), content: this.normalize(note.content) };
      this.index.set(note, entry);
    }
    return entry;
  }

  private contains(note: Note, term: string): boolean {
    const entry = this.indexed(note);
    return entry.title.includes(term) || entry.content.includes(term);
  }

  // Lower is better; null when some keyword is in neither field. Each matching field multiplies in its own score,
  // weighted by how short the field is, so a hit in a title outranks one in a long body.
  private score(note: Note, keywords: string[]): number | null {
    const entry = this.indexed(note);
    let total = 1;
    for (const keyword of keywords) {
      const title = fuzzyScore(entry.title, keyword);
      const content = fuzzyScore(entry.content, keyword);
      if (title === null && content === null) return null;
      if (title !== null) total *= Math.pow(title || Number.EPSILON, 0.5 * (entry.titleNorm ??= fieldNorm(note.title)));
      if (content !== null) total *= Math.pow(content || Number.EPSILON, 0.5 * (entry.contentNorm ??= fieldNorm(note.content)));
    }
    return total;
  }

  // Literal occurrences are highlighted in preference to the fuzzy run, which is a fallback for misspellings.
  private snippets(note: Note, terms: string[], keywords: string[]): { title: string; content: string } {
    const { title, content } = note;
    const entry = this.index.get(note) ?? EMPTY_INDEX;
    const hasLiteral = (text: string) => terms.some((term) => this.normalize(text).includes(term));
    const fuzzyRange = (text: string) => this.fuzzySearch
      ? longestFuzzyRun(text, keywords.filter((keyword) => fuzzyScore(text, keyword) !== null))
      : null;
    const display = toSnippetText(stripTaskMarkers(content));
    let contentSnippet: string;
    if (display !== content || hasLiteral(display)) {
      contentSnippet = this.literalSnippet(display, terms);
    } else {
      const range = fuzzyRange(entry.content);
      contentSnippet = range ? this.rangeSnippet(content, range) : plainSnippet(content);
    }
    const titleRange = hasLiteral(title) ? null : fuzzyRange(entry.title);
    return {
      title: titleRange ? highlight(title, [titleRange]) : this.highlightTerms(title, terms),
      content: contentSnippet,
    };
  }

  // Ranges are collected against the original text (then merged) so one term can't match inside another's markers.
  private highlightTerms(text: string, terms: string[]): string {
    const ranges: [number, number][] = [];
    for (const term of terms) {
      if (!term) continue;
      const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), this.caseSensitive ? 'g' : 'gi');
      for (const match of text.matchAll(regex)) ranges.push([match.index, match.index + match[0].length - 1]);
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const [start, end] of ranges) {
      const last = merged[merged.length - 1];
      if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    return highlight(text, merged);
  }

  private literalSnippet(text: string, terms: string[]): string {
    const normalized = this.normalize(text);
    const hits = terms.map((term) => normalized.indexOf(term)).filter((index) => index !== -1);
    if (hits.length === 0) return plainSnippet(text);
    const start = Math.max(0, Math.min(...hits) - 40);
    const end = Math.min(text.length, Math.min(...hits) + 80);
    return this.highlightTerms(ellipsize(text, start, end), terms);
  }

  private rangeSnippet(text: string, [from, to]: [number, number]): string {
    const start = Math.max(0, from - 40);
    const end = Math.min(text.length, from + 80);
    const body = highlight(text.slice(start, end), to <= end ? [[from - start, to - start]] : []);
    return (start > 0 ? '...' : '') + body + (end < text.length ? '...' : '');
  }
}

// Snippets scan the whole note, and only the rows on screen need them.
class LazySearchResult implements SearchResult {
  private built?: { title: string; content: string };
  constructor(readonly note: Note, private readonly build: () => { title: string; content: string }) {}
  get titleSnippet() { return (this.built ??= this.build()).title; }
  get contentSnippet() { return (this.built ??= this.build()).content; }
}

const ellipsize = (text: string, start: number, end: number): string =>
  (start > 0 ? '...' : '') + text.slice(start, end) + (end < text.length ? '...' : '');

const plainSnippet = (text: string): string => (text.trim() ? escapeHtml(ellipsize(text, 0, SNIPPET_LENGTH)) : '');

const escapeHtml = (text: string): string => text
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

// The text is escaped piece by piece, so the only tags in a snippet are the <b> pairs added here. HighlightedText
// turns those into React nodes; no raw HTML reaches the DOM.
function highlight(text: string, ranges: readonly [number, number][]): string {
  let result = '';
  let last = 0;
  for (const [start, end] of ranges) {
    result += `${escapeHtml(text.slice(last, start))}<b>${escapeHtml(text.slice(start, end + 1))}</b>`;
    last = end + 1;
  }
  return result + escapeHtml(text.slice(last));
}
