import { bench, describe } from 'vitest';
import { SearchEngine } from '../../src/core/search';
import { hasSameTopology } from '../../src/lib/noteUtils';
import type { Folder, Note } from '../../src/types';

const makeWorkspace = (size: number): { notes: Note[]; folders: Folder[] } => {
  const folders = Array.from({ length: Math.max(1, Math.ceil(size / 50)) }, (_, index) => ({
    id: `folder-${index}`,
    name: `Folder ${index}`,
  }));
  const notes = Array.from({ length: size }, (_, index) => ({
    id: `note-${index}`,
    title: `Note ${index}`,
    content: `A repeatable body with needle ${index}.\n`.repeat(20),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    folder: folders[index % folders.length].id,
    tags: [`tag-${index % 20}`],
    links: [`Note ${(index + 1) % size}`],
    linkRefs: [`note-${(index + 1) % size}`],
  }));
  return { notes, folders };
};

for (const size of [100, 1_000, 10_000]) {
  const { notes, folders } = makeWorkspace(size);
  const edited = notes.map((note, index) => index === 0
    ? { ...note, content: `${note.content}x`, updatedAt: '2026-01-01T00:00:00.001Z' }
    : note);
  const searchEngine = new SearchEngine(notes);

  describe(`${size} notes`, () => {
    bench('content-edit topology comparison', () => {
      hasSameTopology(notes, edited, folders, folders);
    });

    bench('content-edit search reindex', () => {
      searchEngine.updateNotes(edited);
    });

    bench('search after content-edit reindex', () => {
      searchEngine.updateNotes(edited);
      searchEngine.search('needle 1');
    });
  });
}
