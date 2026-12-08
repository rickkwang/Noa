import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recomputeLinkRefsForNotes } from '../../src/lib/noteUtils';
import {
  hasVaultRows,
  pickInitialActiveNoteId,
  selectNoaOwnedWorkspace,
  VAULT_ROOT_FOLDER_ID,
} from '../../src/lib/workspaceOwnership';
import type { Folder, Note } from '../../src/types';

function createReactHarness() {
  const states: any[] = [];
  const refs: Array<{ current: unknown }> = [];
  const prevDeps: Array<unknown[] | undefined> = [];
  let stateIndex = 0;
  let refIndex = 0;
  let effectIndex = 0;

  return {
    react: {
      useState<T>(initial: T | (() => T)) {
        const idx = stateIndex++;
        if (!(idx in states)) {
          states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx]) : next;
        };
        return [states[idx], setState] as const;
      },
      useRef<T>(initial: T) {
        const idx = refIndex++;
        if (!(idx in refs)) refs[idx] = { current: initial };
        return refs[idx] as { current: T };
      },
      useEffect(effect: () => void | (() => void), deps?: unknown[]) {
        const idx = effectIndex++;
        // Run single-dep ref-sync effects (notesRef / foldersRef) when their state changes,
        // without firing mount-only bootstrap I/O effects.
        if (deps && deps.length === 1 && Array.isArray(deps[0])) {
          const prev = prevDeps[idx];
          if (!prev || prev[0] !== deps[0]) {
            prevDeps[idx] = [...deps];
            effect();
          }
        }
      },
      useCallback<T extends (...args: any[]) => any>(fn: T) {
        return fn;
      },
    },
    resetRender() {
      stateIndex = 0;
      refIndex = 0;
      effectIndex = 0;
    },
  };
}

function makeNote(overrides: Partial<Note> & { id: string; title: string }): Note {
  return {
    content: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    folder: '',
    tags: [],
    links: [],
    linkRefs: [],
    ...overrides,
  };
}

describe('vault ownership vs obsidian-import provenance invariants', () => {
  it('always includes obsidian-import local notes and excludes origin=vault across every source/origin combination', () => {
    const sources: Array<Note['source']> = [undefined, 'noa', 'obsidian-import'];
    const origins: Array<Note['origin']> = [undefined, 'vault'];
    const notes: Note[] = [];
    const folders: Folder[] = [];

    let idx = 0;
    for (const source of sources) {
      for (const origin of origins) {
        idx += 1;
        notes.push(makeNote({ id: `n-${idx}`, title: `Note ${idx}`, source, origin }));
        folders.push({ id: `f-${idx}`, name: `Folder ${idx}`, source, origin });
      }
    }

    const owned = selectNoaOwnedWorkspace(notes, folders);
    expect(owned.notes.every((n) => n.origin !== 'vault')).toBe(true);
    expect(owned.folders.every((f) => f.origin !== 'vault')).toBe(true);

    const localObsidian = notes.find((n) => n.source === 'obsidian-import' && n.origin !== 'vault')!;
    const vaultObsidian = notes.find((n) => n.source === 'obsidian-import' && n.origin === 'vault')!;
    const vaultNoa = notes.find((n) => n.source === 'noa' && n.origin === 'vault')!;

    expect(owned.notes.map((n) => n.id)).toContain(localObsidian.id);
    expect(owned.notes.map((n) => n.id)).not.toContain(vaultObsidian.id);
    expect(owned.notes.map((n) => n.id)).not.toContain(vaultNoa.id);
  });

  it('never selects a hidden Noa note on launch while vault rows are present', () => {
    const localNote = makeNote({ id: 'local-1', title: 'Local Secret', source: 'obsidian-import' });
    const vaultNote = makeNote({ id: 'vault-1', title: 'Vault Visible', origin: 'vault' });

    expect(hasVaultRows([localNote], [])).toBe(false);
    expect(hasVaultRows([localNote, vaultNote], [])).toBe(true);
    expect(pickInitialActiveNoteId([localNote, vaultNote], [], 'local-1', ['local-1'])).toBe('');
    expect(pickInitialActiveNoteId([localNote, vaultNote], [], 'local-1', null)).toBe('vault-1');
  });
});

describe('useNotes domain invariants (metadata provenance + linkRefs consistency)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  async function mountUseNotes(initialNotes: Note[], initialFolders: Folder[]) {
    const harness = createReactHarness();
    vi.doMock('react', () => harness.react);
    vi.doMock('../../src/lib/storage', () => ({
      storage: {
        getNotes: vi.fn().mockResolvedValue(initialNotes),
        getFolders: vi.fn().mockResolvedValue(initialFolders),
        getWorkspaceName: vi.fn().mockResolvedValue('Test Workspace'),
        saveNote: vi.fn().mockResolvedValue(undefined),
        saveNotes: vi.fn().mockResolvedValue(undefined),
        saveWorkspace: vi.fn().mockResolvedValue(undefined),
        saveFolders: vi.fn().mockResolvedValue(undefined),
        saveWorkspaceName: vi.fn().mockResolvedValue(undefined),
        deleteNote: vi.fn().mockResolvedValue(undefined),
        deleteSnapshotsForNote: vi.fn().mockResolvedValue(undefined),
        deleteAttachmentBlobsByNoteId: vi.fn().mockResolvedValue(undefined),
        listAttachmentBlobIds: vi.fn().mockResolvedValue([]),
        pruneOrphanedAttachments: vi.fn().mockResolvedValue(undefined),
        saveSnapshot: vi.fn().mockResolvedValue(undefined),
        pruneSnapshots: vi.fn().mockResolvedValue(undefined),
        getSnapshots: vi.fn().mockResolvedValue([]),
        clearHistory: vi.fn().mockResolvedValue(undefined),
      },
    }));

    const { useNotes } = await import('../../src/hooks/useNotes');
    const render = () => {
      harness.resetRender();
      return useNotes();
    };

    let api = render();
    await api.handleImportData(initialNotes, initialFolders, 'Test Workspace', true);
    api = render();
    return { render, getApi: () => render() };
  }

  it('preserves frontmatter tags and links on obsidian-import notes while re-extracting on noa notes', async () => {
    const obsidianNote = makeNote({
      id: 'obs-1',
      title: 'Obsidian Note',
      content: 'Original body',
      source: 'obsidian-import',
      tags: ['frontmatter-tag'],
      links: ['Frontmatter Target'],
    });
    const noaNote = makeNote({
      id: 'noa-1',
      title: 'Noa Note',
      content: 'Initial',
      source: 'noa',
      tags: [],
      links: [],
    });

    const { getApi } = await mountUseNotes([obsidianNote, noaNote], []);
    getApi().handleUpdateNote('obs-1', 'Edited body with #bodytag and [[Body Link]]');
    getApi().handleUpdateNote('noa-1', 'Edited body with #bodytag and [[Obsidian Note]]');

    const latest = getApi();
    const updatedObs = latest.notes.find((n) => n.id === 'obs-1')!;
    const updatedNoa = latest.notes.find((n) => n.id === 'noa-1')!;

    expect(updatedObs.tags).toEqual(['frontmatter-tag']);
    expect(updatedObs.links).toEqual(['Frontmatter Target']);
    expect(updatedNoa.tags).toEqual(['bodytag']);
    expect(updatedNoa.links).toEqual(['Obsidian Note']);
    expect(updatedNoa.linkRefs).toEqual(['obs-1']);
  });

  it('keeps linkRefs identical to recomputeLinkRefsForNotes across create, update, rename, move, duplicate, and vault create', async () => {
    const folders: Folder[] = [
      { id: 'f-work', name: 'Work' },
      { id: 'f-vault', name: 'VaultSub', origin: 'vault' },
    ];
    const seedNotes: Note[] = [
      makeNote({ id: 'a', title: 'Alpha', content: 'Links to [[Beta]] and [[Work/Gamma]]', links: ['Beta', 'Work/Gamma'] }),
      makeNote({ id: 'b', title: 'Beta', content: 'Links to [[Alpha]]', links: ['Alpha'] }),
    ];

    const { getApi } = await mountUseNotes(seedNotes, folders);

    const assertLinkRefsConsistent = (stage: string) => {
      const api = getApi();
      const expected = recomputeLinkRefsForNotes(api.notes, api.folders);
      const actualPairs = api.notes.map((n) => [n.id, n.linkRefs]);
      const expectedPairs = expected.map((n) => [n.id, n.linkRefs]);
      expect(actualPairs, `linkRefs diverged after ${stage}`).toEqual(expectedPairs);
    };

    assertLinkRefsConsistent('import');

    const gammaId = getApi().handleCreateNote('f-work', 'Back to [[Alpha]]', 'Gamma');
    assertLinkRefsConsistent('handleCreateNote');

    getApi().handleUpdateNote(gammaId, 'Updated link to [[Beta]]');
    assertLinkRefsConsistent('handleUpdateNote');

    getApi().handleRenameNote('b', 'Beta Renamed');
    assertLinkRefsConsistent('handleRenameNote');

    getApi().handleMoveNote(gammaId, '');
    assertLinkRefsConsistent('handleMoveNote');

    getApi().handleDuplicateNote('a');
    assertLinkRefsConsistent('handleDuplicateNote');

    const vaultRootId = getApi().handleCreateNote(VAULT_ROOT_FOLDER_ID, 'Vault [[Alpha]]', 'Vault Root Note');
    assertLinkRefsConsistent('handleCreateNote(VAULT_ROOT_FOLDER_ID)');
    expect(getApi().notes.find((n) => n.id === vaultRootId)).toMatchObject({
      origin: 'vault',
      folder: '',
      vaultDirty: true,
    });
  });
});
