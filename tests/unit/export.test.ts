import { describe, expect, it } from 'vitest';
import { noteToMarkdown } from '../../src/lib/export';
import { splitFrontmatter } from '../../src/lib/frontmatter';
import type { Note } from '../../src/types';

const note: Note = {
  id: 'export', title: 'Export', content: 'Body', folder: '',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  tags: [], links: [], linkRefs: [], source: 'obsidian-import',
  rawFrontmatter: 'status: old',
};

describe('noteToMarkdown frontmatter precedence', () => {
  it.each(['\n', '\r\n'] as const)('keeps an existing body frontmatter block and its line endings: %j', eol => {
    const content = `---${eol}status: new${eol}---${eol}New body`;
    const exported = noteToMarkdown({ ...note, content });
    expect(exported).toBe(content);
    expect(splitFrontmatter(exported)).toMatchObject({ rawBlock: 'status: new', body: 'New body', eol });
  });

  it('respects an intentionally empty body frontmatter block', () => {
    const content = '---\n---\nBody';
    expect(noteToMarkdown({ ...note, content })).toBe(content);
  });

  it('preserves out-of-band frontmatter when the body has no complete block', () => {
    const exported = noteToMarkdown({ ...note, content: '---\nunfinished', frontmatterEol: '\r\n' });
    expect(splitFrontmatter(exported)).toMatchObject({ rawBlock: 'status: old', body: '---\nunfinished', eol: '\r\n' });
  });

  it('leaves a native note without out-of-band metadata unchanged', () => {
    expect(noteToMarkdown({ ...note, rawFrontmatter: undefined })).toBe('Body');
  });
});
