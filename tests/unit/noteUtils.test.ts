import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildLinkIndex, extractLinks, extractTags, findMentionLine, getBacklinks, hasSameTopology, linksFromProperties, nextAvailableTitle, normalizeLinkKey, recomputeLinkRefsForNotes, recomputeLinkRefsForSubset, resolveLinkTarget, rewriteWikiLinkTitle, sliceHeadingSection, splitImageSize, tokenizeInlineRefs } from '../../src/lib/noteUtils';
import { Note } from '../../src/types';

const note = (overrides: Partial<Note>): Note => ({
  id: 'n1',
  title: 'A',
  content: '',
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
  folder: 'f1',
  tags: [],
  links: [],
  linkRefs: [],
  ...overrides,
});

describe('normalizeLinkKey', () => {
  it('trims, lowercases, and strips one trailing .md', () => {
    expect(normalizeLinkKey('  My Note.MD ')).toBe('my note');
    expect(normalizeLinkKey('Note.md.md')).toBe('note.md');
    expect(normalizeLinkKey('概述')).toBe('概述');
  });
});

describe('resolveLinkTarget', () => {
  const folders = [
    { id: 'f1', name: 'Projects' },
    { id: 'f2', name: 'Archive' },
    { id: 'f3', name: 'Projects/Sub' },
  ];

  it('matches titles case-insensitively', () => {
    const index = buildLinkIndex([note({ id: 'a', title: 'My Note', folder: 'f1' })], folders);
    expect(resolveLinkTarget('my note', index)).toBe('a');
  });

  it('tolerates a trailing .md suffix', () => {
    const index = buildLinkIndex([note({ id: 'a', title: 'Note', folder: 'f1' })], folders);
    expect(resolveLinkTarget('Note.md', index)).toBe('a');
  });

  it('prefers a literal "Note.md" title over suffix stripping', () => {
    const index = buildLinkIndex([
      note({ id: 'plain', title: 'Note', folder: 'f1' }),
      note({ id: 'literal', title: 'Note.md', folder: 'f1' }),
    ], folders);
    expect(resolveLinkTarget('Note.md', index)).toBe('literal');
    expect(resolveLinkTarget('Note', index)).toBe('plain');
  });

  it('resolves [[folder/Note]] path links against folder names', () => {
    const index = buildLinkIndex([
      note({ id: 'p', title: 'Note', folder: 'f1' }),
      note({ id: 'x', title: 'Note', folder: 'f2' }),
    ], folders);
    expect(resolveLinkTarget('Archive/Note', index)).toBe('x');
    expect(resolveLinkTarget('projects/note', index)).toBe('p');
  });

  it('matches nested folder paths on the full dirname', () => {
    const index = buildLinkIndex([note({ id: 's', title: 'Note', folder: 'f3' })], folders);
    expect(resolveLinkTarget('Projects/Sub/Note', index)).toBe('s');
  });

  it('leaves path links with an unknown dirname unresolved (no basename fallback)', () => {
    const index = buildLinkIndex([note({ id: 'a', title: 'Note', folder: 'f1' })], folders);
    expect(resolveLinkTarget('Nowhere/Note', index)).toBeNull();
    // Known folder, but the note is not in it — also unresolved.
    expect(resolveLinkTarget('Archive/Note', index)).toBeNull();
  });

  it('resolves duplicate titles to the root-level note regardless of source', () => {
    const index = buildLinkIndex([
      note({ id: 'root', title: 'A', folder: '' }),
      note({ id: 'nested', title: 'A', folder: 'f1' }),
    ], folders);
    expect(resolveLinkTarget('A', index)).toBe('root');
  });

  it('breaks remaining duplicate ties by stable (folder name, id) order', () => {
    const index = buildLinkIndex([
      note({ id: 'zzz', title: 'A', folder: 'f2' }), // Archive
      note({ id: 'aaa', title: 'A', folder: 'f1' }), // Projects
    ], folders);
    // 'archive' < 'projects', so the Archive note wins regardless of input order.
    expect(resolveLinkTarget('A', index)).toBe('zzz');
  });

  it('returns null for unknown titles and empty targets', () => {
    const index = buildLinkIndex([note({ id: 'a', title: 'Note', folder: 'f1' })], folders);
    expect(resolveLinkTarget('Missing', index)).toBeNull();
    expect(resolveLinkTarget('  ', index)).toBeNull();
  });

  it('resolves ./relative paths against the source note folder', () => {
    // Source folder "Projects" + "./Sub/Note.md" resolves to "Projects/Sub".
    const index = buildLinkIndex([note({ id: 's', title: 'Note', folder: 'f3' })], folders);
    expect(resolveLinkTarget('./Sub/Note.md', index, 'f1')).toBe('s');
    // Without source context the explicit-relative path cannot resolve.
    expect(resolveLinkTarget('./Sub/Note.md', index)).toBeNull();
  });

  it('resolves plain relative paths after trying vault-absolute first', () => {
    const index = buildLinkIndex([
      note({ id: 'nested', title: 'Note', folder: 'f3' }), // Projects/Sub
    ], folders);
    // No vault-absolute "Sub" folder, so it falls back to source-relative Projects/Sub.
    expect(resolveLinkTarget('Sub/Note.md', index, 'f1')).toBe('nested');
  });

  it('gives vault-absolute paths precedence over relative ones', () => {
    const withArchiveSub = [...folders, { id: 'f4', name: 'Projects/Archive' }];
    const index = buildLinkIndex([
      note({ id: 'abs', title: 'Note', folder: 'f2' }),  // Archive (vault-absolute)
      note({ id: 'rel', title: 'Note', folder: 'f4' }),  // Projects/Archive (relative match)
    ], withArchiveSub);
    expect(resolveLinkTarget('Archive/Note', index, 'f1')).toBe('abs');
    expect(resolveLinkTarget('./Archive/Note', index, 'f1')).toBe('rel');
  });

  it('resolves ../ against the source folder and rejects escapes above root', () => {
    const index = buildLinkIndex([note({ id: 'p', title: 'Note', folder: 'f1' })], folders);
    // From Projects/Sub, "../Note.md" → Projects/Note.md
    expect(resolveLinkTarget('../Note.md', index, 'f3')).toBe('p');
    // From root, "../Note.md" escapes the vault → unresolved.
    expect(resolveLinkTarget('../Note.md', index, '')).toBeNull();
  });

  it('resolves relative links from a root-level note as vault paths', () => {
    const index = buildLinkIndex([note({ id: 's', title: 'Note', folder: 'f3' })], folders);
    expect(resolveLinkTarget('./Projects/Sub/Note.md', index, '')).toBe('s');
  });
});

describe('recomputeLinkRefsForNotes', () => {
  it('resolves each link to exactly one note, Obsidian-style', () => {
    const notes = [
      note({ id: 'a', title: 'A', folder: '', links: ['B', 'Dup'] }),
      note({ id: 'b', title: 'B', folder: '', links: [] }),
      note({ id: 'd1', title: 'Dup', folder: '', links: [] }),
      note({ id: 'd2', title: 'Dup', folder: 'f1', links: [] }),
    ];
    const withRefs = recomputeLinkRefsForNotes(notes, [{ id: 'f1', name: 'Projects' }]);
    const a = withRefs.find((n) => n.id === 'a');
    // Duplicate title: the root-level note wins and the other id is not added.
    expect(a?.linkRefs).toEqual(['b', 'd1']);
  });

  it('drops unresolved links from linkRefs', () => {
    const withRefs = recomputeLinkRefsForNotes([
      note({ id: 'a', title: 'A', links: ['Missing'] }),
    ]);
    expect(withRefs[0].linkRefs).toEqual([]);
  });
});

describe('recomputeLinkRefsForSubset', () => {
  it('matches a full rebuild and preserves the identity of notes whose refs do not change for generated workspaces', () => {
    const text = fc.string({ minLength: 1, maxLength: 8 });
    const noteSeeds = fc.array(fc.record({ title: text, links: fc.array(text, { maxLength: 3 }) }), { maxLength: 12 });
    const folderSeeds = fc.array(fc.string({ minLength: 1, maxLength: 8 }), { maxLength: 4 });
    const subsets = fc.subarray(Array.from({ length: 12 }, (_, index) => index));

    fc.assert(fc.property(noteSeeds, folderSeeds, subsets, (seeds, folderNames, subset) => {
      const folders = folderNames.map((name, index) => ({ id: `f${index}`, name }));
      const targetIds = new Set(subset.filter((index) => index < seeds.length).map((index) => `n${index}`));
      const baseNotes = seeds.map((seed, index) => note({
        id: `n${index}`,
        title: seed.title,
        folder: folders.length > 0 ? folders[index % folders.length].id : '',
        links: seeds.length > 1
          ? [...seed.links, seeds[(index + 1) % seeds.length].title]
          : seed.links,
      }));
      const notes = recomputeLinkRefsForNotes(baseNotes, folders).map((current, index) => {
        if (!targetIds.has(current.id) || seeds.length < 2) return current;
        return { ...current, links: [...current.links, seeds[(index + 2) % seeds.length].title] };
      });
      const actual = recomputeLinkRefsForSubset(notes, targetIds, folders);
      const expected = recomputeLinkRefsForNotes(notes, folders);

      expect(actual.map((current) => current.linkRefs)).toEqual(expected.map((current) => current.linkRefs));
      // A note is copied only when it is in the subset and its links now resolve differently.
      actual.forEach((current, index) => {
        const changed = JSON.stringify(current.linkRefs) !== JSON.stringify(notes[index].linkRefs);
        expect(current === notes[index]).toBe(!changed);
        if (changed) expect(targetIds.has(current.id)).toBe(true);
      });
    }));
  });
});

describe('getBacklinks', () => {
  it('reports backlinks from resolved linkRefs after recompute', () => {
    const target = note({ id: 't', title: 'My Note' });
    const linker = note({ id: 'l', title: 'L', links: ['my note.MD'] });
    const withRefs = recomputeLinkRefsForNotes([target, linker]);
    expect(getBacklinks(target, withRefs).map((n) => n.id)).toEqual(['l']);
  });

  it('does not report a backlink when a duplicate-title link resolves to another note', () => {
    const root = note({ id: 'root', title: 'Dup', folder: '' });
    const nested = note({ id: 'nested', title: 'Dup', folder: 'f1' });
    const linker = note({ id: 'l', title: 'L', folder: '', links: ['Dup'] });
    const withRefs = recomputeLinkRefsForNotes([root, nested, linker], [{ id: 'f1', name: 'Projects' }]);
    // [[Dup]] resolves to the root note — the nested duplicate gets NO backlink.
    expect(getBacklinks(root, withRefs).map((n) => n.id)).toEqual(['l']);
    expect(getBacklinks(nested, withRefs)).toEqual([]);
  });
});

describe('hasSameTopology', () => {
  const before = note({ id: 'a', title: 'A', folder: 'f1', tags: ['work'], links: ['B'], linkRefs: ['b'] });

  it('accepts content and timestamp-only edits with freshly allocated arrays', () => {
    const after: Note = {
      ...before,
      content: 'Changed',
      updatedAt: '2024-01-02T00:00:00.000Z',
      tags: ['work'],
      links: ['B'],
      linkRefs: ['b'],
    };
    expect(hasSameTopology([before], [after])).toBe(true);
  });

  it.each([
    ['id', note({ ...before, id: 'other' })],
    ['title', note({ ...before, title: 'Other' })],
    ['folder', note({ ...before, folder: 'f2' })],
    ['tags', note({ ...before, tags: ['personal'] })],
    ['links', note({ ...before, links: ['C'] })],
    ['linkRefs', note({ ...before, linkRefs: ['c'] })],
    ['list order', note({ ...before, tags: ['first', 'second'], links: ['B'], linkRefs: ['b'] })],
  ])('detects %s changes', (_field, after) => {
    const original = _field === 'list order' ? { ...before, tags: ['second', 'first'] } : before;
    expect(hasSameTopology([original], [after])).toBe(false);
  });

  it('detects note additions, removals, and reordering', () => {
    const other = note({ id: 'b', title: 'B' });
    expect(hasSameTopology([before], [before, other])).toBe(false);
    expect(hasSameTopology([before, other], [other, before])).toBe(false);
  });

  it('compares folder ids, names, and order while ignoring other folder fields', () => {
    const folder = { id: 'f1', name: 'Projects', origin: 'vault' as const };
    expect(hasSameTopology([before], [before], [folder], [{ id: 'f1', name: 'Projects' }])).toBe(true);
    expect(hasSameTopology([before], [before], [folder], [{ id: 'f1', name: 'Archive' }])).toBe(false);
    expect(hasSameTopology([before], [before], [folder], [{ id: 'f2', name: 'Projects' }])).toBe(false);
    expect(hasSameTopology([before], [before], [folder, { id: 'f2', name: 'Archive' }], [{ id: 'f2', name: 'Archive' }, folder])).toBe(false);
  });
});

describe('nextAvailableTitle', () => {
  it('never generates a title that resolves to an existing note', () => {
    const existingTitle = fc.constantFrom('New Note', 'new note', 'New Note ', 'New Note.md', 'New Note 1', 'new note 2', 'Other');
    fc.assert(fc.property(fc.array(existingTitle, { maxLength: 10 }), (taken) => {
      const notes = taken.map((existingTitle, index) => note({ id: `n${index}`, title: existingTitle, folder: '' }));
      const nextTitle = nextAvailableTitle('New Note', taken);
      const withNewNote = [...notes, note({ id: 'new', title: nextTitle, folder: '' })];
      expect(resolveLinkTarget(nextTitle, buildLinkIndex(withNewNote))).toBe('new');
    }));
  });
});

describe('linksFromProperties', () => {
  it('extracts and deduplicates wikilinks from scalar and list property values', () => {
    expect(linksFromProperties('related: "[[Alpha]]"\nsee:\n  - "[[Beta]]"\n  - "[[Alpha|again]]"')).toEqual(['Alpha', 'Beta']);
  });
});

describe('rewriteWikiLinkTitle', () => {
  it('preserves path prefixes, aliases, headings, and Markdown suffixes', () => {
    expect(rewriteWikiLinkTitle('[[Alpha.md]] [[Work/Alpha|alias]] [[Work/Alpha#Heading]] | [[Work/Alpha\\|alias]] |', 'Alpha', 'Beta')).toBe(
      '[[Beta.md]] [[Work/Beta|alias]] [[Work/Beta#Heading]] | [[Work/Beta\\|alias]] |',
    );
  });
});

describe('extractLinks', () => {
  it('extracts plain wiki links', () => {
    expect(extractLinks('See [[Alpha]] and [[Beta]]')).toEqual(['Alpha', 'Beta']);
  });

  it('strips alias display text', () => {
    expect(extractLinks('[[Real Note|shown]]')).toEqual(['Real Note']);
  });

  it('strips table-escaped alias pipes', () => {
    // Table-escaped pipe form, as Obsidian writes it inside tables.
    expect(extractLinks('| [[Real Note\\|shown]] |')).toEqual(['Real Note']);
  });

  it('strips heading anchors', () => {
    expect(extractLinks('[[Note#Morning Routine]]')).toEqual(['Note']);
  });

  it('strips block-id anchors', () => {
    expect(extractLinks('[[Note#^abc123]]')).toEqual(['Note']);
  });

  it('strips anchor + alias combination', () => {
    expect(extractLinks('[[Note#Section|alias]]')).toEqual(['Note']);
  });

  it('deduplicates links across anchors', () => {
    expect(extractLinks('[[A#x]] and [[A#y]] and [[A]]')).toEqual(['A']);
  });

  it('drops empty link targets', () => {
    expect(extractLinks('[[#only-anchor]] [[ ]]')).toEqual([]);
  });

  it('extracts markdown-style internal links to .md files', () => {
    expect(extractLinks('| [Vibe-Coding-Skill](./Excerpts/Vibe-Coding-Skill.md) |')).toEqual(['./Excerpts/Vibe-Coding-Skill.md']);
    expect(extractLinks('[Self-Reflection](Self-Reflection.md)')).toEqual(['Self-Reflection.md']);
  });

  it('percent-decodes markdown link targets, tolerating malformed escapes', () => {
    expect(extractLinks('[Journal](./Journal%20📖.md)')).toEqual(['./Journal 📖.md']);
    // Malformed escape ("%泄") is left as-is rather than throwing.
    expect(extractLinks('[x](A%20B%泄露.md)')).toEqual(['A B%泄露.md']);
  });

  it('ignores external, anchor-only, and non-md markdown links', () => {
    expect(extractLinks('[web](https://example.com/a.md) [anchor](#h) [img](shot.png)')).toEqual([]);
  });

  it('strips #anchors from markdown link targets', () => {
    expect(extractLinks('[x](Note.md#section)')).toEqual(['Note.md']);
  });
});

describe('extractTags', () => {
  it('includes the frontmatter tags property alongside body tags', () => {
    expect(extractTags('---\ntags:\n  - Skill\n---\nBody #ai')).toEqual(['Skill', 'ai']);
  });

  it('ignores hashtags glued together without whitespace (requires boundary)', () => {
    // A hashtag needs start-of-string or whitespace before it, so "#tag1#tag2" is not split.
    expect(extractTags('#tag1#tag2')).toEqual([]);
  });

  it('still extracts separated tags at line start and after whitespace', () => {
    expect(extractTags('#tag1 #tag2\n中文 #标签')).toEqual(['tag1', 'tag2', '标签']);
  });
});

describe('sliceHeadingSection', () => {
  const content = [
    'intro line',
    '# Top',
    'top body',
    '## Section A',
    'a body 1',
    'a body 2',
    '### Sub A1',
    'sub body',
    '## Section B',
    'b body',
  ].join('\n');

  it('slices from the heading to the next same-level heading', () => {
    expect(sliceHeadingSection(content, 'Section A')).toEqual(
      ['## Section A', 'a body 1', 'a body 2', '### Sub A1', 'sub body'].join('\n')
    );
  });

  it('includes deeper subsections but stops at higher-level headings', () => {
    expect(sliceHeadingSection(content, 'Sub A1')).toEqual(
      ['### Sub A1', 'sub body'].join('\n')
    );
  });

  it('runs to end of content when no later boundary exists', () => {
    expect(sliceHeadingSection(content, 'Section B')).toEqual(
      ['## Section B', 'b body'].join('\n')
    );
  });

  it('matches case-insensitively and trims whitespace', () => {
    expect(sliceHeadingSection(content, '  section a ')).toContain('a body 1');
  });

  it('returns null when the heading does not exist', () => {
    expect(sliceHeadingSection(content, 'Missing')).toBeNull();
  });

  it('supports CJK headings', () => {
    const zh = '# 概述\n正文\n# 结论\n结尾';
    expect(sliceHeadingSection(zh, '概述')).toEqual('# 概述\n正文');
  });

  it('ignores # lines inside fenced code and frontmatter', () => {
    const withCode = ['---', '# Setup', '---', '## Setup', '```bash', '# step 1', '```', 'after', '## Next'].join('\n');
    expect(sliceHeadingSection(withCode, 'Setup')).toEqual(['## Setup', '```bash', '# step 1', '```', 'after'].join('\n'));
    expect(sliceHeadingSection(withCode, 'step 1')).toBeNull();
  });
});

describe('tokenizeInlineRefs', () => {
  it('splits wikilinks and tags out of plain text', () => {
    expect(tokenizeInlineRefs('Write intro for [[Welcome to Noa]] #idea now')).toEqual([
      { kind: 'text', text: 'Write intro for ' },
      { kind: 'link', text: 'Welcome to Noa' },
      { kind: 'text', text: ' ' },
      { kind: 'tag', text: '#idea' },
      { kind: 'text', text: ' now' },
    ]);
  });

  it('shows the alias, else the page without its anchor', () => {
    expect(tokenizeInlineRefs('[[Plan|the plan]]')).toEqual([{ kind: 'link', text: 'the plan' }]);
    expect(tokenizeInlineRefs('[[Plan#Goals]]')).toEqual([{ kind: 'link', text: 'Plan' }]);
    expect(tokenizeInlineRefs('[[#Goals]]')).toEqual([{ kind: 'link', text: 'Goals' }]);
  });

  it('leaves links and tags inside code spans as plain text', () => {
    expect(tokenizeInlineRefs('Use `a #x [[Y]]` then #real')).toEqual([
      { kind: 'text', text: 'Use `a #x [[Y]]` then ' },
      { kind: 'tag', text: '#real' },
    ]);
  });

  it('keeps the tag boundary rules extractTags uses', () => {
    expect(tokenizeInlineRefs('issue#12 and #项目/子项')).toEqual([
      { kind: 'text', text: 'issue#12 and ' },
      { kind: 'tag', text: '#项目/子项' },
    ]);
  });
});

describe('splitImageSize', () => {
  it('reads Obsidian image sizes from the alt text and leaves other alts alone', () => {
    expect(splitImageSize('diagram|300')).toEqual({ alt: 'diagram', width: 300 });
    expect(splitImageSize('diagram|640x480')).toEqual({ alt: 'diagram', width: 640, height: 480 });
    expect(splitImageSize('250')).toEqual({ alt: '', width: 250 });
    expect(splitImageSize('Figure 2')).toEqual({ alt: 'Figure 2' });
  });
});

describe('nextAvailableTitle', () => {
  it('numbers duplicates case-insensitively', () => {
    expect(nextAvailableTitle('New Note', [])).toBe('New Note');
    expect(nextAvailableTitle('New Note', ['new note'])).toBe('New Note 1');
    expect(nextAvailableTitle('New Note', ['New Note', 'New Note 1'])).toBe('New Note 2');
  });
});

describe('findMentionLine', () => {
  it('returns the first linking line and a readable excerpt', () => {
    const content = '# Notes\n\nIntro text\n- [ ] read [[Target|the target]] soon\n> see [[Target]] again';
    expect(findMentionLine(content, 'Target')).toEqual({ lineIndex: 3, excerpt: 'read the target soon' });
  });

  it('matches case-insensitively, through anchors and path-style targets', () => {
    expect(findMentionLine('x\n## About [[folder/target#Setup]]', 'Target')).toEqual({ lineIndex: 1, excerpt: 'About folder/target' });
  });

  it('shows markdown links by their text', () => {
    expect(findMentionLine('see [the target](Target.md) here', 'Target')).toEqual({ lineIndex: 0, excerpt: 'see the target here' });
  });

  it('ignores code spans and returns null with no link', () => {
    expect(findMentionLine('use `[[Target]]` literally', 'Target')).toBeNull();
  });
});
