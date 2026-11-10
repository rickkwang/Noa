import { describe, it, expect } from 'vitest';
import { parseQuery, SearchEngine } from '../../src/core/search';
import { Note } from '../../src/types';

const makeNote = (id: string, title: string, content: string, tags: string[] = []): Note => ({
  id,
  title,
  content,
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
  folder: '',
  tags,
  links: [],
  linkRefs: [],
});

describe('parseQuery', () => {
  it('parses plain keywords', () => {
    const { keywords, tags, exactPhrases } = parseQuery('hello world');
    expect(keywords).toEqual(['hello', 'world']);
    expect(tags).toHaveLength(0);
    expect(exactPhrases).toHaveLength(0);
  });

  it('parses tag: prefix', () => {
    const { tags } = parseQuery('tag:work');
    expect(tags).toContain('work');
  });

  it('parses tag:#xxx prefix', () => {
    const { tags } = parseQuery('tag:#project');
    expect(tags).toContain('project');
  });

  it('parses exact phrase', () => {
    const { exactPhrases } = parseQuery('"exact match"');
    expect(exactPhrases).toContain('exact match');
  });

  it('lowercases all by default', () => {
    const { keywords } = parseQuery('Hello WORLD');
    expect(keywords).toEqual(['hello', 'world']);
  });

  it('respects caseSensitive flag', () => {
    const { keywords } = parseQuery('Hello WORLD', true);
    expect(keywords).toEqual(['Hello', 'WORLD']);
  });

  it('combines tags and keywords', () => {
    const { keywords, tags } = parseQuery('tag:work meeting');
    expect(tags).toContain('work');
    expect(keywords).toContain('meeting');
  });
});

describe('SearchEngine', () => {
  it('matches misspellings only with fuzzy search and requires every keyword across fields', () => {
    const notes = [makeNote('1', 'Meeting', 'budget review'), makeNote('2', 'Meeting', 'holiday')];
    expect(new SearchEngine(notes, false, true).search('meetign budget').map(r => r.note.id)).toEqual(['1']);
    expect(new SearchEngine(notes, false, false).search('meetign budget')).toEqual([]);
  });
  const notes = [
    makeNote('1', 'Shopping List', 'buy milk and eggs', ['grocery']),
    makeNote('2', 'Work Notes', 'meeting with the team', ['work']),
    makeNote('3', 'Travel Plans', 'visit paris in spring', ['travel']),
  ];

  it('returns all notes for empty query', () => {
    const engine = new SearchEngine(notes);
    const results = engine.search('');
    expect(results).toHaveLength(3);
  });

  it('finds note by title keyword (fuzzy)', () => {
    const engine = new SearchEngine(notes);
    const results = engine.search('shopping');
    expect(results.some(r => r.note.id === '1')).toBe(true);
  });

  it('finds note by content keyword (fuzzy)', () => {
    const engine = new SearchEngine(notes);
    const results = engine.search('meeting');
    expect(results.some(r => r.note.id === '2')).toBe(true);
  });

  it('filters by folder and returns no matches when the folder does not exist', () => {
    const filed = { ...makeNote('filed', 'Filed', 'content'), folder: 'work' };
    const root = makeNote('root', 'Root', 'content');
    const engine = new SearchEngine([filed, root], false, false, [{ id: 'work', name: 'Work' }]);
    expect(engine.search('in:work').map(result => result.note.id)).toEqual(['filed']);
    expect(engine.search('in:missing')).toEqual([]);
    expect(new SearchEngine([root]).search('in:missing')).toEqual([]);
  });

  it('filters by tag', () => {
    const engine = new SearchEngine(notes);
    const results = engine.search('tag:travel');
    expect(results).toHaveLength(1);
    expect(results[0].note.id).toBe('3');
  });

  it('filters by exact phrase', () => {
    const engine = new SearchEngine(notes);
    const results = engine.search('"buy milk"');
    expect(results.some(r => r.note.id === '1')).toBe(true);
  });

  it('returns no results for non-matching query', () => {
    const engine = new SearchEngine(notes, false, false);
    const results = engine.search('xyzzyxyzzy');
    expect(results).toHaveLength(0);
  });

  it('updates notes collection', () => {
    const engine = new SearchEngine(notes);
    const newNote = makeNote('4', 'New Entry', 'fresh content');
    engine.updateNotes([...notes, newNote]);
    const results = engine.search('fresh');
    expect(results.some(r => r.note.id === '4')).toBe(true);
  });

  it('returns newly added notes after updateNotes', () => {
    const engine = new SearchEngine(notes);
    engine.search('travel');
    const newNote = makeNote('4', 'Travel Checklist', 'travel bags');
    engine.updateNotes([...notes, newNote]);
    const second = engine.search('travel');
    expect(second.some(r => r.note.id === '4')).toBe(true);
  });

  it('highlights only literal keyword occurrences, not scattered fuzzy fragments', () => {
    const welcome = makeNote('w', 'Welcome', '# Welcome to Noa Your private, local-first writing space. Quick start below.');
    const [result] = new SearchEngine([welcome], false, true).search('welcome');
    expect(result.contentSnippet.match(/<b>[^<]*<\/b>/g)).toEqual(['<b>Welcome</b>']);
    expect(result.titleSnippet).toBe('<b>Welcome</b>');
  });

  it('centers the snippet on the literal hit and keeps only the longest fuzzy range otherwise', () => {
    const long = makeNote('l', 'Long', `${'filler '.repeat(30)}the budget review`);
    const [literal] = new SearchEngine([long], false, true).search('budget');
    expect(literal.contentSnippet).toContain('<b>budget</b>');
    expect(literal.contentSnippet.startsWith('...')).toBe(true);

    const [fuzzy] = new SearchEngine([makeNote('m', 'Meeting', 'notes')], false, true).search('meetign');
    expect(fuzzy.titleSnippet.match(/<b>/g)).toHaveLength(1);
  });

  it('XSS guard: snippet does not inject executable script markers', () => {
    const xssNote = makeNote('x', 'Safe', '<script>alert(1)</script> note content');
    const engine = new SearchEngine([xssNote], false, false);
    const results = engine.search('"script"');
    const snippet = results[0]?.contentSnippet ?? '';
    // Snippets may carry only <b>/</b> markers; anything else must not reach the DOM.
    expect(snippet).not.toContain('<script>');
    expect(snippet).not.toContain('</script>');
    const unexpectedTags = snippet.match(/<(?!b>|\/b>)[^>]+>/g);
    expect(unexpectedTags).toBeNull();
  });
});
