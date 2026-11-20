import Fuse, { type Expression, type FuseResult } from 'fuse.js';
import { stripTaskMarkers } from '../lib/taskParser';
import { Folder, Note } from '../types';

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
  note: Note;
  titleSnippet: string;
  contentSnippet: string;
}

const CACHE_MAX_SIZE = 100;

export class SearchEngine {
  private fuse: Fuse<Note>;
  private notes: Note[];
  private folders: Folder[];
  private caseSensitive: boolean;
  private fuzzySearch: boolean;
  private notesVersion: number;
  private cache: Map<string, SearchResult[]>;

  constructor(notes: Note[], caseSensitive: boolean = false, fuzzySearch: boolean = true, folders: Folder[] = []) {
    this.notes = notes;
    this.folders = folders;
    this.caseSensitive = caseSensitive;
    this.fuzzySearch = fuzzySearch;
    this.notesVersion = 1;
    this.cache = new Map();
    this.fuse = new Fuse(notes, {
      keys: ['title', 'content'],
      includeMatches: true,
      threshold: 0.3,
      ignoreLocation: true,
      isCaseSensitive: caseSensitive,
    });
  }

  public updateNotes(notes: Note[], caseSensitive?: boolean, fuzzySearch?: boolean, folders?: Folder[]) {
    this.notes = notes;
    if (folders !== undefined) this.folders = folders;
    if (fuzzySearch !== undefined) this.fuzzySearch = fuzzySearch;
    if (caseSensitive !== undefined && caseSensitive !== this.caseSensitive) {
      this.caseSensitive = caseSensitive;
      this.fuse = new Fuse(notes, {
        keys: ['title', 'content'],
        includeMatches: true,
        threshold: 0.3,
        ignoreLocation: true,
        isCaseSensitive: caseSensitive,
      });
    } else {
      this.fuse.setCollection(notes);
    }
    this.notesVersion += 1;
    this.cache.clear();
  }

  public search(queryString: string, caseSensitive?: boolean): SearchResult[] {
    const isCaseSensitive = caseSensitive ?? this.caseSensitive;
    const normalize = (s: string) => isCaseSensitive ? s : s.toLowerCase();
    const cacheKey = `${this.notesVersion}|${isCaseSensitive ? 1 : 0}|${this.fuzzySearch ? 1 : 0}|${queryString}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      // Re-insert to mark as most-recently-used (Map preserves insertion order).
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return cached;
    }

    if (!queryString.trim()) {
      const allResults = this.notes.map(note => ({
        note,
        titleSnippet: note.title,
        contentSnippet: this.getSnippet(note.content, []),
      }));
      if (this.cache.size >= CACHE_MAX_SIZE) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(cacheKey, allResults);
      return allResults;
    }

    const { tags, exactPhrases, keywords, folder, before, after } = parseQuery(queryString, isCaseSensitive);

    let results: FuseResult<Note>[] = [];

    if (keywords.length > 0) {
      if (this.fuzzySearch) {
        results = this.fuse.search({
          $and: keywords.map((keyword): Expression => ({ $or: [{ title: keyword }, { content: keyword }] })),
        });
      } else {
        // Exact substring match
        results = this.notes
          .filter(note =>
            keywords.every(kw =>
              normalize(note.title).includes(kw) || normalize(note.content).includes(kw)
            )
          )
          .map((note) => ({ item: note } as FuseResult<Note>));
      }
    } else {
      results = this.notes.map((note) => ({ item: note } as FuseResult<Note>));
    }

    // Filter by tags first (strict match)
    if (tags.length > 0) {
      results = results.filter(({ item }) =>
        tags.every(tag => item.tags?.map(t => normalize(t)).includes(tag))
      );
    }

    // Filter by exact phrases (strict match)
    if (exactPhrases.length > 0) {
      results = results.filter(({ item }) =>
        exactPhrases.every(phrase =>
          normalize(item.title).includes(phrase) ||
          normalize(item.content).includes(phrase)
        )
      );
    }

    // Filter by in:folder
    if (folder) {
      const matchedFolderIds = new Set(this.folders
        .filter(f => normalize(f.name) === folder)
        .map(f => f.id));
      results = results.filter(({ item }) => matchedFolderIds.has(item.folder));
    }

    // Filter by before:/after: (based on updatedAt)
    if (before) {
      results = results.filter(({ item }) => new Date(item.updatedAt) <= before!);
    }
    if (after) {
      results = results.filter(({ item }) => new Date(item.updatedAt) >= after!);
    }

    // Literal occurrences win over Fuse's indices, which include scattered 1-char fuzzy fragments.
    const literalTerms = [...exactPhrases, ...keywords];
    const hasLiteral = (text: string) => literalTerms.some(term => normalize(text).includes(term));
    const mappedResults = results.map(result => {
      const fuseIndices = (key: string) => (result.matches ?? [])
        .filter((match) => match.key === key)
        .flatMap((match) => match.indices as readonly [number, number][]);

      const { title, content } = result.item;
      const displayContent = toSnippetText(stripTaskMarkers(content));
      return {
        note: result.item,
        titleSnippet: hasLiteral(title)
          ? this.highlightExact(title, literalTerms, isCaseSensitive)
          : this.highlightRanges(title, this.pickFuseRange(fuseIndices('title'))),
        contentSnippet: displayContent !== content || hasLiteral(displayContent)
          ? this.getSnippet(displayContent, literalTerms, isCaseSensitive)
          : this.getFuseSnippet(content, this.pickFuseRange(fuseIndices('content'))),
      };
    });
    // True LRU: evict the first (least-recently-used) key when over the cap.
    if (this.cache.size >= CACHE_MAX_SIZE) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(cacheKey, mappedResults);
    return mappedResults;
  }

  private createBoldMarkers(source: string): { open: string; close: string } {
    let open = '[[__NOA_B_OPEN__]]';
    let close = '[[__NOA_B_CLOSE__]]';
    while (source.includes(open) || source.includes(close)) {
      open = `${open}_`;
      close = `${close}_`;
    }
    return { open, close };
  }

  // Snippets use plain markers; HighlightedText builds React nodes, so no raw HTML reaches the DOM.
  private wrapBold(text: string, marker: { open: string; close: string }): string {
    return `${marker.open}${text}${marker.close}`;
  }

  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  private finalizeSnippet(text: string, marker: { open: string; close: string }): string {
    return this.escapeHtml(text)
      .replaceAll(marker.open, '<b>')
      .replaceAll(marker.close, '</b>');
  }

  // Ranges are collected against the original text (then merged) so one term can't match inside another's markers.
  private highlightExact(text: string, phrases: string[], caseSensitive: boolean = false): string {
    const flags = caseSensitive ? 'g' : 'gi';
    const ranges: [number, number][] = [];
    phrases.filter(Boolean).forEach(phrase => {
      const regex = new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
      for (const match of text.matchAll(regex)) {
        ranges.push([match.index, match.index + match[0].length - 1]);
      }
    });
    ranges.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    ranges.forEach(([start, end]) => {
      const last = merged[merged.length - 1];
      if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    });
    return this.highlightRanges(text, merged);
  }

  private getSnippet(content: string, phrases: string[], caseSensitive: boolean = false): string {
    content = toSnippetText(stripTaskMarkers(content));
    if (phrases.length === 0) {
      if (!content.trim()) return '';
      const plainSnippet = content.slice(0, 120) + (content.length > 120 ? '...' : '');
      return this.finalizeSnippet(plainSnippet, this.createBoldMarkers(plainSnippet));
    }

    const normalizedContent = caseSensitive ? content : content.toLowerCase();
    let bestIndex = -1;

    for (const phrase of phrases) {
      const idx = normalizedContent.indexOf(phrase);
      if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) bestIndex = idx;
    }

    if (bestIndex === -1) {
      if (!content.trim()) return '';
      const plainSnippet = content.slice(0, 120) + (content.length > 120 ? '...' : '');
      return this.finalizeSnippet(plainSnippet, this.createBoldMarkers(plainSnippet));
    }

    const start = Math.max(0, bestIndex - 40);
    const end = Math.min(content.length, bestIndex + 80);
    const snippet = (start > 0 ? '...' : '') + content.slice(start, end) + (end < content.length ? '...' : '');

    return this.highlightExact(snippet, phrases, caseSensitive);
  }

  // Fuzzy fallback noise rule: keep only the single longest Fuse range (earliest on ties), and only if it spans >= 2 chars.
  private pickFuseRange(indices: readonly [number, number][]): [number, number][] {
    let best: [number, number] | undefined;
    indices.forEach(([start, end]) => {
      if (end - start + 1 >= 2 && (!best || end - start > best[1] - best[0])) best = [start, end];
    });
    return best ? [best] : [];
  }

  private highlightRanges(text: string, indices: readonly [number, number][]): string {
    const marker = this.createBoldMarkers(text);
    let result = '';
    let lastIndex = 0;

    indices.forEach(([start, end]) => {
      result += text.slice(lastIndex, start);
      result += this.wrapBold(text.slice(start, end + 1), marker);
      lastIndex = end + 1;
    });
    result += text.slice(lastIndex);
    return this.finalizeSnippet(result, marker);
  }

  private getFuseSnippet(content: string, indices: readonly [number, number][]): string {
    if (indices.length === 0) {
      if (!content.trim()) return '';
      const plainSnippet = content.slice(0, 120) + (content.length > 120 ? '...' : '');
      return this.finalizeSnippet(plainSnippet, this.createBoldMarkers(plainSnippet));
    }

    const [firstMatchStart] = indices[0];
    const start = Math.max(0, firstMatchStart - 40);
    const end = Math.min(content.length, firstMatchStart + 80);

    const adjustedIndices = indices
      .filter(([s, e]) => s >= start && e <= end)
      .map(([s, e]) => [s - start, e - start] as [number, number]);

    const snippet = this.highlightRanges(content.slice(start, end), adjustedIndices);

    return (start > 0 ? '...' : '') + snippet + (end < content.length ? '...' : '');
  }
}
