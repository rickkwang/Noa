import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { useDailyNotes } from '../../src/hooks/useDailyNotes';
import { storage } from '../../src/lib/storage';
import { formatDate } from '../../src/lib/templates';
import type { Folder, Note } from '../../src/types';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each([null, 'vault-daily'])('keeps a new daily note local when the saved folder is %s', savedId => {
  vi.stubGlobal('localStorage', { getItem: () => savedId, setItem: vi.fn() });
  vi.spyOn(storage, 'saveNote').mockResolvedValue(undefined);
  let notes: Note[] = [];
  let folders: Folder[] = [{ id: 'vault-daily', name: 'Daily Notes', origin: 'vault' }];
  let openDaily!: () => { noteId: string; created: boolean } | undefined;
  function Harness() {
    openDaily = useDailyNotes({
      notesRef: { current: notes }, foldersRef: { current: folders },
      setNotes: value => { notes = typeof value === 'function' ? value(notes) : value; },
      setFolders: value => { folders = typeof value === 'function' ? value(folders) : value; },
      setActiveNoteIdWithRecent: vi.fn(),
    }).handleOpenDailyNote;
    return null;
  }
  renderToString(createElement(Harness));
  const opened = openDaily();
  expect(notes).toHaveLength(1);
  // `created` gates the template fill, so it must be true here and false on reopen.
  expect(opened).toEqual({ noteId: notes[0].id, created: true });
  expect(notes[0].folder).not.toBe('vault-daily');
  expect(folders.find(folder => folder.id === notes[0].folder)).toMatchObject({ name: 'Daily Notes' });
  expect(storage.saveNote).toHaveBeenCalledWith(notes[0]);
});

it("reports an existing daily note as not created, so opening it doesn't edit it", () => {
  vi.stubGlobal('localStorage', { getItem: () => 'daily', setItem: vi.fn() });
  const saveNote = vi.spyOn(storage, 'saveNote').mockResolvedValue(undefined);
  const today: Note = {
    id: 'today', title: formatDate('YYYY-MM-DD'), content: "## Today's Focus\n- [ ]\n", folder: 'daily',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', tags: ['daily'], links: [], linkRefs: [],
  };
  const setNotes = vi.fn();
  let openDaily!: () => { noteId: string; created: boolean } | undefined;
  function Harness() {
    openDaily = useDailyNotes({
      notesRef: { current: [today] }, foldersRef: { current: [{ id: 'daily', name: 'Daily Notes' }] },
      setNotes, setFolders: vi.fn(), setActiveNoteIdWithRecent: vi.fn(),
    }).handleOpenDailyNote;
    return null;
  }
  renderToString(createElement(Harness));
  expect(openDaily()).toEqual({ noteId: 'today', created: false });
  expect(setNotes).not.toHaveBeenCalled();
  expect(saveNote).not.toHaveBeenCalled();
});

it('uses local calendar time rather than UTC for daily note titles', () => {
  // Simulate a UTC+1 wall-clock instant (2026-07-15 00:30 local == 2026-07-14T23:30:00.000Z UTC)
  // so local and UTC dates always diverge even when tests run on TZ=UTC CI runners.
  const RealDate = Date;
  class OffsetMockDate extends RealDate {
    constructor(...args: any[]) {
      if (args.length === 0) {
        super('2026-07-14T23:30:00.000Z');
      } else {
        super(...(args as [string | number | Date]));
      }
    }
    override getFullYear() { return 2026; }
    override getMonth() { return 6; }
    override getDate() { return 15; }
    override getHours() { return 0; }
    override getMinutes() { return 30; }
  }
  vi.stubGlobal('Date', OffsetMockDate);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.spyOn(storage, 'saveNote').mockResolvedValue(undefined);

  let notes: Note[] = [];
  let folders: Folder[] = [];
  let openDaily!: () => { noteId: string; created: boolean } | undefined;
  function Harness() {
    openDaily = useDailyNotes({
      notesRef: { current: notes },
      foldersRef: { current: folders },
      setNotes: value => { notes = typeof value === 'function' ? value(notes) : value; },
      setFolders: value => { folders = typeof value === 'function' ? value(folders) : value; },
      setActiveNoteIdWithRecent: vi.fn(),
    }).handleOpenDailyNote;
    return null;
  }

  renderToString(createElement(Harness));
  const opened = openDaily();
  expect(opened?.created).toBe(true);
  // Local calendar date is 2026-07-15 while toISOString() is 2026-07-14T23:30:00.000Z.
  expect(new Date().toISOString().slice(0, 10)).toBe('2026-07-14');
  expect(notes[0].title).toBe('2026-07-15');
});

it('prevents duplicate creation when invoked rapidly before the microtask mutex releases', () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  const saveNote = vi.spyOn(storage, 'saveNote').mockResolvedValue(undefined);

  let notes: Note[] = [];
  let folders: Folder[] = [];
  let openDaily!: () => { noteId: string; created: boolean } | undefined;
  function Harness() {
    openDaily = useDailyNotes({
      notesRef: { current: notes },
      foldersRef: { current: folders },
      setNotes: value => { notes = typeof value === 'function' ? value(notes) : value; },
      setFolders: value => { folders = typeof value === 'function' ? value(folders) : value; },
      setActiveNoteIdWithRecent: vi.fn(),
    }).handleOpenDailyNote;
    return null;
  }

  renderToString(createElement(Harness));
  const first = openDaily();
  const second = openDaily();

  expect(first?.created).toBe(true);
  expect(second).toBeUndefined();
  expect(notes).toHaveLength(1);
  expect(folders).toHaveLength(1);
  expect(saveNote).toHaveBeenCalledTimes(1);
});
