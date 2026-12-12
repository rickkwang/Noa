import { beforeEach, describe, expect, it, vi } from 'vitest';

const makeNote = () => ({
  id: 'n1',
  title: 'Trash Me',
  content: 'Body',
  createdAt: '2024-01-01T00:00:00.000Z',
  updatedAt: '2024-01-01T00:00:00.000Z',
  folder: '',
  tags: [],
  links: [],
  linkRefs: [],
  attachments: [
    {
      id: 'a1',
      noteId: 'n1',
      filename: 'diagram.png',
      mimeType: 'image/png',
      size: 3,
      createdAt: '2024-01-01T00:00:00.000Z',
    },
  ],
});

function createReactHarness() {
  const states: any[] = [];
  const refs: Array<{ current: unknown }> = [];
  let stateIndex = 0;
  let refIndex = 0;

  return {
    react: {
      useState<T>(initial: T | (() => T)) {
        const idx = stateIndex++;
        if (!(idx in states)) {
          states[idx] = typeof initial === 'function'
            ? (initial as () => T)()
            : initial;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          states[idx] = typeof next === 'function'
            ? (next as (prev: T) => T)(states[idx])
            : next;
        };
        return [states[idx], setState] as const;
      },
      useRef<T>(initial: T) {
        const idx = refIndex++;
        if (!(idx in refs)) {
          refs[idx] = { current: initial };
        }
        return refs[idx] as { current: T };
      },
      useEffect() {
        // no-op for unit harness
      },
      useCallback<T extends (...args: any[]) => any>(fn: T) {
        return fn;
      },
    },
    resetRender() {
      stateIndex = 0;
      refIndex = 0;
    },
    seedFolders(folders: unknown[]) {
      states[5] = folders;
      refs[4].current = folders;
    },
  };
}

async function setup() {
  vi.resetModules();

  const saveNote = vi.fn(async () => undefined);
  const deleteNote = vi.fn(async () => undefined);
  const pruneOrphanedAttachments = vi.fn(async () => undefined);
  const storageMock = {
    retainedAttachmentIds: new Set<string>(),
    saveNote,
    deleteNote,
    saveSnapshot: vi.fn(async () => undefined),
    pruneSnapshots: vi.fn(async () => undefined),
    pruneOrphanedAttachments,
    deleteSnapshotsForNote: vi.fn(async () => undefined),
    deleteAttachmentBlobsByNoteId: vi.fn(async () => undefined),
    pruneOrphanedNotes: vi.fn(async () => undefined),
    saveNotes: vi.fn(async () => undefined),
    saveFolders: vi.fn(async () => undefined),
    saveWorkspaceName: vi.fn(async () => undefined),
    clearAll: vi.fn(async () => undefined),
    verifyAccess: vi.fn(async () => undefined),
    migrateFromLocalStorage: vi.fn(async () => false),
    migrateToPerNoteStorage: vi.fn(async () => undefined),
    getWorkspaceName: vi.fn(async () => null),
    getFolders: vi.fn(async () => null),
    getNotes: vi.fn(async () => null),
  };
  const harness = createReactHarness();

  vi.doMock('react', () => harness.react);
  vi.doMock('../../src/lib/storage', () => ({ storage: storageMock }));

  const { useNotes } = await import('../../src/hooks/useNotes');
  const api = useNotes();
  return { api, saveNote, deleteNote, pruneOrphanedAttachments, harness, storageMock };
}

describe('useNotes session Undo support', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
      clear: vi.fn(),
    });
  });

  it('restores a missing note, saving it back to storage and returning it', async () => {
    const { api, saveNote } = await setup();
    const note = makeNote();

    const restored = await api.handleRestoreNotes([note]);

    expect(restored).toEqual([note]);
    expect(saveNote).toHaveBeenCalledWith(note);
  });

  it('skips notes that were never deleted', async () => {
    const { api } = await setup();
    const note = makeNote();

    await api.handleRestoreNotes([note]);
    const second = await api.handleRestoreNotes([note]);

    expect(second).toEqual([]);
  });

  it('never restores an external vault snapshot through local Undo', async () => {
    const { api, saveNote } = await setup();
    const note = { ...makeNote(), origin: 'vault' as const, vaultPath: 'Trash Me.md' };
    expect(await api.handleRestoreNotes([note])).toEqual([]);
    expect(saveNote).not.toHaveBeenCalled();
  });

  it('restores into the root when the original folder no longer exists', async () => {
    const { api } = await setup();
    const note = { ...makeNote(), folder: 'removed-folder' };
    expect((await api.handleRestoreNotes([note]))[0].folder).toBe('');
  });

  it('keeps shared attachments retained through a folder deletion', async () => {
    const { api, pruneOrphanedAttachments, harness, storageMock } = await setup();
    harness.seedFolders([{ id: 'copies', name: 'copies' }]);
    const first = makeNote();
    const copy = { ...makeNote(), id: 'copy', folder: 'copies' };
    await api.handleRestoreNotes([first, copy]);
    await api.handleDeleteNote(first.id);
    await api.handleDeleteFolder('copies');
    expect(pruneOrphanedAttachments).toHaveBeenCalled();
    expect(storageMock.retainedAttachmentIds.has('a1')).toBe(true);
  });

  it('cleans up snapshots only for notes actually deleted with their folder', async () => {
    const { api, deleteNote, harness, storageMock } = await setup();
    harness.seedFolders([{ id: 'copies', name: 'copies' }]);
    const first = { ...makeNote(), folder: 'copies' };
    const second = { ...first, id: 'n2', attachments: [] };
    await api.handleRestoreNotes([first, second]);
    api.handleUpdateNote(first.id, 'surviving edit');
    api.handleUpdateNote(second.id, 'deleted edit');
    await vi.advanceTimersByTimeAsync(500);
    deleteNote.mockRejectedValueOnce(new Error('disk error'));

    expect(await api.handleDeleteFolder('copies')).toEqual({
      deletedNoteIds: [second.id],
      foldersDeleted: false,
    });
    await vi.advanceTimersByTimeAsync(30_000);

    expect(storageMock.saveSnapshot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      noteId: first.id,
      content: 'surviving edit',
    }));
    expect(storageMock.deleteSnapshotsForNote).toHaveBeenCalledExactlyOnceWith(second.id);
  });

  it('waits for an in-flight autosave before committing a single-note deletion', async () => {
    const { api, deleteNote, saveNote } = await setup();
    await api.handleRestoreNotes([makeNote()]);
    let finishSave!: () => void;
    saveNote.mockImplementationOnce(() => new Promise<undefined>(resolve => { finishSave = () => resolve(undefined); }));
    api.handleUpdateNote('n1', 'pending edit');
    await vi.advanceTimersByTimeAsync(500);

    const deleting = api.handleDeleteNote('n1');
    await Promise.resolve();
    expect(deleteNote).not.toHaveBeenCalled();

    finishSave();
    expect(await deleting).toBe(true);
    expect(deleteNote).toHaveBeenCalledWith('n1');
  });

  it('keeps autosave from recreating a deleted note while another folder deletion is pending', async () => {
    const { api, deleteNote, harness, saveNote } = await setup();
    harness.seedFolders([{ id: 'copies', name: 'copies' }]);
    const first = { ...makeNote(), folder: 'copies' };
    const second = { ...first, id: 'n2', attachments: [] };
    await api.handleRestoreNotes([first, second]);
    saveNote.mockClear();
    let failSecondDelete!: (error: Error) => void;
    deleteNote.mockResolvedValueOnce(undefined).mockImplementationOnce(() => new Promise((_, reject) => {
      failSecondDelete = reject;
    }));
    api.handleUpdateNote(first.id, 'pending edit for deleted note');
    const deleting = api.handleDeleteFolder('copies');
    await vi.advanceTimersByTimeAsync(500);
    api.handleUpdateNote(second.id, 'edit while deleting');
    await vi.advanceTimersByTimeAsync(500);
    const writesWhileDeleting = saveNote.mock.calls.length;

    failSecondDelete(new Error('disk error'));
    expect(await deleting).toEqual({ deletedNoteIds: [first.id], foldersDeleted: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(writesWhileDeleting).toBe(0);
    expect(saveNote).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: second.id,
      content: 'edit while deleting',
    }));
  });

  it('does not start attachment expiry while a deletion batch is still waiting', async () => {
    const { api, pruneOrphanedAttachments } = await setup();
    const note = makeNote();
    await api.handleRestoreNotes([note]);
    await api.handleDeleteNote(note.id);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pruneOrphanedAttachments).not.toHaveBeenCalled();
  });

  it('invalidates a pending restore after recovery resets the workspace', async () => {
    const { api } = await setup();
    const note = makeNote();
    await api.handleRestoreNotes([note]);
    await api.handleDeleteNote(note.id);
    await api.resetWorkspaceFromRecovery();
    expect(await api.handleRestoreNotes([note], 0)).toEqual([]);
    expect(await api.handleRestoreNotes([note], 1)).toEqual([note]);
  });

  it('flush waits for an in-flight restore before an import can replace the store', async () => {
    const { api, saveNote } = await setup();
    let release!: () => void;
    const pending = new Promise<undefined>((resolve) => { release = () => resolve(undefined); });
    saveNote.mockReturnValueOnce(pending);
    const restoring = api.handleRestoreNotes([makeNote()]);
    let flushed = false;
    const flushing = api.flushAllPendingSaves().then(() => { flushed = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(flushed).toBe(false);
    release();
    await Promise.all([restoring, flushing]);
    expect(flushed).toBe(true);
  });

  it('keeps successfully restored attachments live when a later restore fails', async () => {
    const { api, saveNote, pruneOrphanedAttachments } = await setup();
    const first = makeNote();
    const second = { ...makeNote(), id: 'n2', attachments: [] };
    await api.handleRestoreNotes([first, second]);
    await api.handleDeleteNote(first.id);
    await api.handleDeleteNote(second.id);
    saveNote.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('quota'));

    expect(await api.handleRestoreNotes([first, second])).toEqual([first]);
    api.discardDeletedNotes([first, second]);
    const [validIds] = pruneOrphanedAttachments.mock.calls[0] as unknown as [Set<string>];
    expect(validIds.has('a1')).toBe(true);
  });

  it('defers attachment pruning so an undo inside the window keeps the blobs', async () => {
    const { api, pruneOrphanedAttachments } = await setup();
    const note = makeNote();

    await api.handleRestoreNotes([note]);
    await api.handleDeleteNote(note.id);
    expect(pruneOrphanedAttachments).not.toHaveBeenCalled();

    await api.handleRestoreNotes([note]);
    api.discardDeletedNotes([note]);

    expect(pruneOrphanedAttachments).toHaveBeenCalledTimes(1);
    const [validIds, candidateIds] = pruneOrphanedAttachments.mock.calls[0] as unknown as [Set<string>, Set<string>];
    expect(validIds.has('a1')).toBe(true);
    expect(candidateIds.has('a1')).toBe(true);
  });

  it('prunes attachments when the Undo window is explicitly discarded', async () => {
    const { api, pruneOrphanedAttachments } = await setup();
    const note = makeNote();

    await api.handleRestoreNotes([note]);
    await api.handleDeleteNote(note.id);
    api.discardDeletedNotes([note]);

    expect(pruneOrphanedAttachments).toHaveBeenCalledTimes(1);
    const [validIds, candidateIds] = pruneOrphanedAttachments.mock.calls[0] as unknown as [Set<string>, Set<string>];
    expect(validIds.has('a1')).toBe(false);
    expect(candidateIds.has('a1')).toBe(true);
  });
});
