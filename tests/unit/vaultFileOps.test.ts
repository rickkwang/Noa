import { describe, expect, it } from 'vitest';
import { deleteNoteFile, getVaultIdentity, scanDirectory, scanNoteFileStats, serializeNoteForVault, writeNote } from '../../src/lib/fileSystemStorage';
import { checkExternalVaultChanges, mergeScannedNotes, replayVaultPendingOperation, resetVaultStatSnapshot, syncFolderDelete, syncFolderRename, syncNoteCreate, syncNoteDelete, syncNoteMove, syncNoteRename, syncNoteUpdate, syncVaultNoteSnapshot, resolveVaultEditConflict, VaultWriteConflictError } from '../../src/services/fileSyncService';
import type { Note } from '../../src/types';
import { createMemRoot, listPaths, readFileText, resolvePath } from './helpers/memfs';

const makeNote = (overrides: Partial<Note> = {}): Note => ({
  id: 'a1a1a1a1-0000-4000-8000-000000000001',
  title: 'Sample',
  content: '# Sample',
  createdAt: '2026-04-09T12:00:00.000Z',
  updatedAt: '2026-04-09T12:00:00.000Z',
  folder: '',
  tags: [],
  links: [],
  linkRefs: [],
  source: 'obsidian-import',
  // Notes written to disk are vault-origin by definition; kept-local tests
  // override this to undefined to model a Noa-owned note.
  origin: 'vault',
  ...overrides,
});

// Cast helper: the mock implements the subset of FileSystemDirectoryHandle
// that fileSystemStorage actually touches.
const asFsHandle = (root: ReturnType<typeof createMemRoot>) =>
  root as unknown as FileSystemDirectoryHandle;

describe('external vault change detection', () => {
  it('detects empty directory creation and removal', async () => {
    const root = createMemRoot();
    resetVaultStatSnapshot();
    expect(await checkExternalVaultChanges(asFsHandle(root))).toBe(false);
    await root.getDirectoryHandle('Empty', { create: true });
    expect(await checkExternalVaultChanges(asFsHandle(root))).toBe(true);
    resetVaultStatSnapshot();
    expect(await checkExternalVaultChanges(asFsHandle(root))).toBe(false);
    await root.removeEntry('Empty');
    expect(await checkExternalVaultChanges(asFsHandle(root))).toBe(true);
    resetVaultStatSnapshot();
  });

  it('detects changed note size with preserved mtime and attachment changes', async () => {
    const root = createMemRoot();
    const note = await root.getFileHandle('Note.md', { create: true });
    note.getFile = async () => new File(['old'], 'Note.md', { lastModified: 1000 });
    const attachments = await root.getDirectoryHandle('attachments', { create: true });
    const image = await attachments.getFileHandle('image.png', { create: true });
    image.getFile = async () => new File(['image'], 'image.png', { lastModified: 1000 });
    resetVaultStatSnapshot();
    expect(await checkExternalVaultChanges(asFsHandle(root))).toBe(false);
    note.getFile = async () => new File(['longer note'], 'Note.md', { lastModified: 1000 });
    expect(await checkExternalVaultChanges(asFsHandle(root))).toBe(true);
    resetVaultStatSnapshot();
    expect(await checkExternalVaultChanges(asFsHandle(root))).toBe(false);
    image.getFile = async () => new File(['other'], 'image.png', { lastModified: 2000 });
    expect(await checkExternalVaultChanges(asFsHandle(root))).toBe(true);
    resetVaultStatSnapshot();
  });
});

describe('vault identity', () => {
  it('persists one identity per vault root', async () => {
    const first = asFsHandle(createMemRoot());
    const second = asFsHandle(createMemRoot());

    const firstId = await getVaultIdentity(first);
    expect(await getVaultIdentity(first)).toBe(firstId);
    expect(await getVaultIdentity(second)).not.toBe(firstId);
  });
});

async function writeRawFile(root: ReturnType<typeof createMemRoot>, path: string, content: string) {
  const segments = path.split('/').filter(Boolean);
  const fileName = segments.pop();
  if (!fileName) throw new Error('Missing filename');
  let dir = root;
  for (const segment of segments) {
    dir = await dir.getDirectoryHandle(segment, { create: true });
  }
  const file = await dir.getFileHandle(fileName, { create: true });
  const writable = await file.createWritable();
  await writable.write(content);
  await writable.close();
}

describe('deleteNoteFile with duplicate titles', () => {
  it('deletes the file owned by the note id, not the same-titled sibling', async () => {
    const root = createMemRoot();
    const noteA = makeNote({ id: 'a1a1a1a1-0000-4000-8000-000000000001', content: 'note A' });
    const noteB = makeNote({ id: 'b2b2b2b2-0000-4000-8000-000000000002', content: 'note B' });

    await writeNote(asFsHandle(root), noteA, []);
    await writeNote(asFsHandle(root), noteB, []);

    // Collision handling gives B a suffixed filename.
    expect(await readFileText(root, 'Sample.md')).toBe('note A');
    expect(await readFileText(root, 'Sample_b2b2b2b2.md')).toBe('note B');

    await deleteNoteFile(asFsHandle(root), noteB, []);

    // A's file must survive; only B's file may be removed.
    expect(await readFileText(root, 'Sample.md')).toBe('note A');
    expect(resolvePath(root, 'Sample_b2b2b2b2.md')).toBeNull();
  });

  it('does not delete an untracked sibling when a legacy manifest path is missing', async () => {
    const root = createMemRoot();
    const note = makeNote();
    await writeRawFile(root, '.noa/manifest.json', JSON.stringify({ version: 1, notes: {
      'Sample_a1a1a1a1.md': { id: note.id, createdAt: note.createdAt, source: note.source },
    } }));
    await writeRawFile(root, 'Sample.md', 'unrelated external work');

    await syncNoteDelete(asFsHandle(root), note, []);

    expect(await readFileText(root, 'Sample.md')).toBe('unrelated external work');
  });

  it('falls back to title heuristics without touching paths owned by other notes', async () => {
    const root = createMemRoot();
    const noteA = makeNote({ id: 'a1a1a1a1-0000-4000-8000-000000000001', content: 'note A' });
    await writeNote(asFsHandle(root), noteA, []);

    // A note that was never written through writeNote (no manifest entry).
    const unmanaged = makeNote({ id: 'c3c3c3c3-0000-4000-8000-000000000003' });
    await deleteNoteFile(asFsHandle(root), unmanaged, []);

    expect(await readFileText(root, 'Sample.md')).toBe('note A');
  });

  it('does not fall back to an unrelated title match when an exact vaultPath is known', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'Existing.md', 'user-owned body');
    const stale = makeNote({
      id: 'stale-note',
      title: 'Existing',
      vaultPath: 'Missing.md',
    });

    const removed = await deleteNoteFile(asFsHandle(root), stale, []);

    expect(removed).toBeNull();
    expect(await readFileText(root, 'Existing.md')).toBe('user-owned body');
  });
});

describe('recoverable vault deletion', () => {
  it('keeps exact deleted bytes in .trash, leaves attachments, and excludes trash from scans', async () => {
    const root = createMemRoot();
    const original = '\uFEFF# Original\r\n\r\n![[../assets/image.png]]\r\n';
    await writeRawFile(root, 'Docs/Original.md', original);
    await writeRawFile(root, 'assets/image.png', 'shared image');
    const { notes, folders } = await scanDirectory(asFsHandle(root), []);
    await syncNoteDelete(asFsHandle(root), notes[0], folders);
    expect(resolvePath(root, 'Docs/Original.md')).toBeNull();
    const trash = listPaths(root).filter(path => path.startsWith('.trash/') && path.endsWith('.md'));
    expect(trash).toHaveLength(1);
    expect(new Uint8Array(await (await (resolvePath(root, trash[0]) as { getFile(): Promise<File> }).getFile()).arrayBuffer())).toEqual(new TextEncoder().encode(original));
    expect(await readFileText(root, 'assets/image.png')).toBe('shared image');
    expect((await scanDirectory(asFsHandle(root), [])).notes).toEqual([]);
    await writeRawFile(root, 'Docs/Original.md', original + 'second');
    const rescanned = await scanDirectory(asFsHandle(root), []);
    await syncNoteDelete(asFsHandle(root), rescanned.notes[0], rescanned.folders);
    expect(listPaths(root).filter(path => path.startsWith('.trash/') && path.endsWith('.md'))).toHaveLength(2);
    expect(new Uint8Array(await (await (resolvePath(root, trash[0]) as { getFile(): Promise<File> }).getFile()).arrayBuffer())).toEqual(new TextEncoder().encode(original));
  });

  it('does not remove the original when writing the trash copy fails', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'Original.md', 'keep me');
    const { notes, folders } = await scanDirectory(asFsHandle(root), []);
    const getDirectoryHandle = root.getDirectoryHandle.bind(root);
    root.getDirectoryHandle = async (name, opts) => {
      if (name === '.trash') throw new DOMException('read only', 'NotAllowedError');
      return getDirectoryHandle(name, opts);
    };
    await expect(syncNoteDelete(asFsHandle(root), notes[0], folders)).rejects.toThrow();
    expect(await readFileText(root, 'Original.md')).toBe('keep me');
  });
});

describe('syncNoteRename', () => {
  it('pauses external conflicts without creating extra Markdown files', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base' });
    await writeNote(asFsHandle(root), note, []);
    await writeRawFile(root, 'Sample.md', 'external edit');
    const error = await syncNoteUpdate(asFsHandle(root), note, 'Noa edit', []).catch(error => error);
    expect(error).toBeInstanceOf(VaultWriteConflictError);
    expect(error.pending).toMatchObject({ note: { content: 'Noa edit' }, diskText: 'external edit' });
    expect(await readFileText(root, 'Sample.md')).toBe('external edit');
    expect(listPaths(root).filter(path => path.endsWith('.md'))).toEqual(['Sample.md']);
  });

  it.each([false, true])('resolves only after choosing a version (keep Noa: %s)', async keepLocal => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base' });
    await writeNote(asFsHandle(root), note, []);
    await writeRawFile(root, 'Sample.md', 'external edit');
    const error = await syncNoteUpdate(asFsHandle(root), note, 'Noa edit', []).catch(error => error);
    await resolveVaultEditConflict(asFsHandle(root), error, error.pending.note, [], keepLocal);
    expect(await readFileText(root, 'Sample.md')).toBe(keepLocal ? 'Noa edit' : 'external edit');
    expect(listPaths(root).filter(path => path.endsWith('.md'))).toEqual(['Sample.md']);
  });

  it.each(['choice', 'recovery'] as const)('preserves frontmatter-only edits during %s', async mode => {
    const root = createMemRoot();
    const original = makeNote({ content: 'Same body', rawFrontmatter: 'status: base' });
    await writeNote(asFsHandle(root), original, []);
    const local = { ...original, rawFrontmatter: 'status: local', vaultDirty: true,
      vaultBaseText: serializeNoteForVault(original) };
    if (mode === 'choice') {
      await writeRawFile(root, 'Sample.md', '---\nstatus: external\n---\nSame body');
      const conflict = await syncNoteUpdate(asFsHandle(root), local, local.content, []).catch(error => error);
      expect(conflict).toBeInstanceOf(VaultWriteConflictError);
      await resolveVaultEditConflict(asFsHandle(root), conflict, local, [], true);
    } else {
      expect(await syncVaultNoteSnapshot(asFsHandle(root), local, [])).toBeNull();
    }
    expect(await readFileText(root, 'Sample.md')).toBe(serializeNoteForVault(local));
  });

  it('asks again if the disk changes while the choice is open', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base' });
    await writeNote(asFsHandle(root), note, []);
    await writeRawFile(root, 'Sample.md', 'external edit');
    const error = await syncNoteUpdate(asFsHandle(root), note, 'Noa edit', []).catch(error => error);
    await writeRawFile(root, 'Sample.md', 'newer external edit');
    await expect(resolveVaultEditConflict(asFsHandle(root), error, error.pending.note, [], true))
      .rejects.toMatchObject({ pending: { diskText: 'newer external edit' } });
    expect(await readFileText(root, 'Sample.md')).toBe('newer external edit');
  });

  it('cancels a conflicting rename while keeping the chosen content at the original path', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base' });
    await writeNote(asFsHandle(root), note, []);
    await writeRawFile(root, 'Sample.md', 'external edit');
    const error = await syncNoteRename(asFsHandle(root), note, 'Renamed', []).catch(error => error);
    await resolveVaultEditConflict(asFsHandle(root), error, error.pending.note, [], true);
    expect(await readFileText(root, 'Sample.md')).toBe('common base');
    expect(listPaths(root).filter(path => path.endsWith('.md'))).toEqual(['Sample.md']);
  });

  it('uses the first debounced edit as the disk baseline during rapid typing', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base' });
    await writeNote(asFsHandle(root), note, []);

    const first = syncNoteUpdate(asFsHandle(root), note, 'first edit', []);
    const second = syncNoteUpdate(
      asFsHandle(root),
      { ...note, content: 'first edit', vaultDirty: true },
      'second edit',
      [],
    );
    await Promise.all([first, second]);

    expect(await readFileText(root, 'Sample.md')).toBe('second edit');
    expect(listPaths(root).filter((path) => path.includes('Noa conflict'))).toEqual([]);
  });

  it.each(['What?.md', 'Projects?/What?.md'])('updates the original vault path without creating a duplicate: %s', async (path) => {
    const root = createMemRoot();
    await writeRawFile(root, path, 'version A');
    const { notes, folders } = await scanDirectory(asFsHandle(root), []);

    await syncNoteUpdate(asFsHandle(root), notes[0], 'version B', folders);

    expect(await readFileText(root, path)).toBe('version B');
    expect(listPaths(root).filter((entry) => entry.endsWith('.md'))).toEqual([path]);
    const rescanned = await scanDirectory(asFsHandle(root), folders);
    expect(rescanned.notes).toHaveLength(1);
    expect(rescanned.notes[0]).toMatchObject({ id: notes[0].id, title: 'What?', content: 'version B' });
  });

  it.each([false, true])('advances a successful slow write baseline for queued typing (external edit: %s)', async (externalEdit) => {
    const root = createMemRoot();
    const note = makeNote({ id: crypto.randomUUID(), content: 'version A', vaultBaseText: 'version A' });
    await writeNote(asFsHandle(root), note, []);
    const file = await root.getFileHandle('Sample.md');
    const createWritable = file.createWritable.bind(file);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const writing = new Promise<void>((resolve) => { started = resolve; });
    let delayed = false;
    file.createWritable = async () => {
      const writable = await createWritable();
      return { ...writable, close: async () => {
        await writable.close();
        if (!delayed) {
          delayed = true;
          started();
          await gate;
        }
      } };
    };
    const writeB = syncNoteUpdate(asFsHandle(root), note, 'version B', []);
    await writing;
    const writeC = syncNoteUpdate(asFsHandle(root), { ...note, content: 'version B', vaultDirty: true }, 'version C', []);
    if (externalEdit) await writeRawFile(root, 'Sample.md', 'external work');
    release();
    await writeB;

    if (externalEdit) {
      await expect(writeC).rejects.toThrow('Vault conflict');
      expect(await readFileText(root, 'Sample.md')).toBe('external work');
    } else {
      await writeC;
      expect(await readFileText(root, 'Sample.md')).toBe('version C');
      expect(listPaths(root).filter((entry) => entry.includes('Noa conflict'))).toEqual([]);
    }
  });

  it('leaves final baseline persistence to the sync acknowledgement', async () => {
    const root = createMemRoot();
    const note = makeNote({ id: crypto.randomUUID(), content: 'version A' });
    await writeNote(asFsHandle(root), note, []);
    const advanced: string[] = [];

    await syncNoteUpdate(asFsHandle(root), note, 'version B', [], (_id, text) => { advanced.push(text); });

    expect(await readFileText(root, 'Sample.md')).toBe('version B');
    expect(advanced).toEqual([]);
  });

  it('retains the original disk baseline across a failed write and later edit', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base' });
    await writeNote(asFsHandle(root), note, []);
    const file = resolvePath(root, 'Sample.md');
    expect(file?.kind).toBe('file');
    const fileHandle = file as NonNullable<typeof file> & {
      createWritable: () => Promise<unknown>;
    };
    const createWritable = fileHandle.createWritable.bind(fileHandle);
    fileHandle.createWritable = async () => {
      throw new DOMException('blocked', 'NotAllowedError');
    };

    await expect(syncNoteUpdate(asFsHandle(root), note, 'first edit', []))
      .rejects.toThrow();
    fileHandle.createWritable = createWritable;

    await syncNoteUpdate(
      asFsHandle(root),
      { ...note, content: 'first edit', vaultDirty: true },
      'second edit',
      [],
    );

    expect(await readFileText(root, 'Sample.md')).toBe('second edit');
    expect(listPaths(root).filter((path) => path.includes('Noa conflict'))).toEqual([]);
  });

  it('uses the retained update baseline when a failed edit is followed by a rename', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base' });
    await writeNote(asFsHandle(root), note, []);
    const file = resolvePath(root, 'Sample.md');
    expect(file?.kind).toBe('file');
    const fileHandle = file as NonNullable<typeof file> & {
      createWritable: () => Promise<unknown>;
    };
    const createWritable = fileHandle.createWritable.bind(fileHandle);
    fileHandle.createWritable = async () => {
      throw new DOMException('blocked', 'NotAllowedError');
    };

    await expect(syncNoteUpdate(asFsHandle(root), note, 'local edit', []))
      .rejects.toThrow();
    fileHandle.createWritable = createWritable;

    await syncNoteRename(
      asFsHandle(root),
      { ...note, content: 'local edit', vaultDirty: true },
      'Renamed',
      [],
    );

    expect(resolvePath(root, 'Sample.md')).toBeNull();
    expect(await readFileText(root, 'Renamed.md')).toBe('local edit');
    expect(listPaths(root).filter((path) => path.includes('Noa conflict'))).toEqual([]);
  });

  it('does not manufacture a conflict when Markdown landed before a later write step failed', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base' });
    await writeNote(asFsHandle(root), note, []);
    const manifest = resolvePath(root, '.noa/manifest.json');
    expect(manifest?.kind).toBe('file');
    const manifestHandle = manifest as NonNullable<typeof manifest> & {
      createWritable: () => Promise<unknown>;
    };
    const createWritable = manifestHandle.createWritable.bind(manifestHandle);
    manifestHandle.createWritable = async () => {
      throw new DOMException('manifest blocked', 'NotAllowedError');
    };

    await expect(syncNoteUpdate(asFsHandle(root), note, 'local edit', []))
      .rejects.toThrow();
    expect(await readFileText(root, 'Sample.md')).toBe('local edit');
    manifestHandle.createWritable = createWritable;

    await syncNoteUpdate(
      asFsHandle(root),
      { ...note, content: 'local edit', vaultDirty: true },
      'local edit',
      [],
    );

    expect(await readFileText(root, 'Sample.md')).toBe('local edit');
    expect(listPaths(root).filter((path) => path.includes('Noa conflict'))).toEqual([]);
  });

  it('advances the accepted baseline when B lands before failure and queued C follows', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'version A' });
    await writeNote(asFsHandle(root), note, []);
    const manifest = resolvePath(root, '.noa/manifest.json');
    expect(manifest?.kind).toBe('file');
    const manifestHandle = manifest as NonNullable<typeof manifest> & {
      createWritable: () => Promise<unknown>;
    };
    const createWritable = manifestHandle.createWritable.bind(manifestHandle);
    let releaseManifestFailure: (() => void) | undefined;
    let markManifestStarted: (() => void) | undefined;
    const manifestStarted = new Promise<void>((resolve) => { markManifestStarted = resolve; });
    const manifestFailureReleased = new Promise<void>((resolve) => { releaseManifestFailure = resolve; });
    manifestHandle.createWritable = async () => {
      markManifestStarted?.();
      await manifestFailureReleased;
      throw new DOMException('manifest blocked', 'NotAllowedError');
    };
    const advanced: Array<{ id: string; text: string }> = [];

    const writeB = syncNoteUpdate(
      asFsHandle(root),
      note,
      'version B',
      [],
      (id, text) => { advanced.push({ id, text }); },
    );
    await manifestStarted;
    expect(await readFileText(root, 'Sample.md')).toBe('version B');
    const writeC = syncNoteUpdate(
      asFsHandle(root),
      { ...note, content: 'version B', vaultDirty: true, vaultBaseText: 'version A' },
      'version C',
      [],
    );
    releaseManifestFailure?.();
    await expect(writeB).rejects.toThrow();
    manifestHandle.createWritable = createWritable;
    await writeC;

    expect(advanced).toEqual([{ id: note.id, text: 'version B' }]);
    expect(await readFileText(root, 'Sample.md')).toBe('version C');
    expect(listPaths(root).filter((path) => path.includes('Noa conflict'))).toEqual([]);
  });

  it('flushes a pending content update before renaming so the old path cannot reappear', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'old content' });
    await writeNote(asFsHandle(root), note, []);

    const pendingUpdate = syncNoteUpdate(asFsHandle(root), note, 'latest content', []);
    await syncNoteRename(asFsHandle(root), { ...note, content: 'latest content' }, 'Renamed', []);
    await pendingUpdate;

    expect(resolvePath(root, 'Sample.md')).toBeNull();
    expect(await readFileText(root, 'Renamed.md')).toBe('latest content');
  });

  it('does not rename over an external content edit', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base' });
    await writeNote(asFsHandle(root), note, []);
    await writeRawFile(root, 'Sample.md', 'external edit');

    await expect(syncNoteRename(asFsHandle(root), note, 'Renamed', []))
      .rejects.toThrow('Vault conflict');

    expect(await readFileText(root, 'Sample.md')).toBe('external edit');
    expect(resolvePath(root, 'Renamed.md')).toBeNull();
    expect(listPaths(root).filter(path => path.includes('Noa conflict'))).toEqual([]);
  });

  it('cancels a pending content update when deletion supersedes it', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'old content' });
    await writeNote(asFsHandle(root), note, []);

    const pendingUpdate = syncNoteUpdate(asFsHandle(root), note, 'late content', []);
    await syncNoteDelete(asFsHandle(root), note, []);
    await pendingUpdate;

    expect(resolvePath(root, 'Sample.md')).toBeNull();
  });

  it('does not delete a vault file that changed externally after Noa last read it', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base' });
    await writeNote(asFsHandle(root), note, []);
    await writeRawFile(root, 'Sample.md', 'external edit before delete');

    await expect(syncNoteDelete(asFsHandle(root), note, []))
      .rejects.toThrow('Vault conflict');

    expect(await readFileText(root, 'Sample.md')).toBe('external edit before delete');
  });

  it('checks the fallback vaultPath before deleting through a stale manifest', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'common base', vaultPath: 'Sample.md' });
    await writeNote(asFsHandle(root), note, []);
    await writeRawFile(root, '.noa/manifest.json', JSON.stringify({
      version: 1,
      notes: {
        'Renamed.md': {
          id: note.id,
          createdAt: note.createdAt,
          source: note.source,
        },
      },
    }));
    await writeRawFile(root, 'Sample.md', 'external edit at fallback path');

    await expect(syncNoteDelete(asFsHandle(root), note, []))
      .rejects.toThrow('Vault conflict');

    expect(await readFileText(root, 'Sample.md')).toBe('external edit at fallback path');
  });

  it('keeps the vault attachments directory of the renamed note', async () => {
    const root = createMemRoot();
    const note = makeNote();
    await writeNote(asFsHandle(root), note, []);

    // Simulate a previously synced attachment on disk.
    const attachmentsDir = await root.getDirectoryHandle('attachments', { create: true });
    const noteDir = await attachmentsDir.getDirectoryHandle(note.id, { create: true });
    const file = await noteDir.getFileHandle('photo.png', { create: true });
    const writable = await file.createWritable();
    await writable.write('binary');
    await writable.close();

    await syncNoteRename(asFsHandle(root), note, 'Renamed', []);

    expect(await readFileText(root, 'Renamed.md')).toBe('# Sample');
    expect(resolvePath(root, 'Sample.md')).toBeNull();
    expect(await readFileText(root, `attachments/${note.id}/photo.png`)).toBe('binary');
  });

  it('renames a duplicate-titled note without touching its sibling file', async () => {
    const root = createMemRoot();
    const noteA = makeNote({ id: 'a1a1a1a1-0000-4000-8000-000000000001', content: 'note A' });
    const noteB = makeNote({ id: 'b2b2b2b2-0000-4000-8000-000000000002', content: 'note B' });
    await writeNote(asFsHandle(root), noteA, []);
    await writeNote(asFsHandle(root), noteB, []);

    await syncNoteRename(asFsHandle(root), noteB, 'Unique Title', []);

    expect(await readFileText(root, 'Sample.md')).toBe('note A');
    expect(resolvePath(root, 'Sample_b2b2b2b2.md')).toBeNull();
    expect(await readFileText(root, 'Unique Title.md')).toBe('note B');
  });

  it.each(['rename', 'move'] as const)('does not %s a same-titled sibling when the exact source was deleted externally', async (operation) => {
    const root = createMemRoot();
    const first = makeNote({ content: 'same body' });
    const second = makeNote({ id: 'b2b2b2b2-0000-4000-8000-000000000002', content: 'same body' });
    await writeNote(asFsHandle(root), first, []);
    await writeNote(asFsHandle(root), second, []);
    const { notes } = await scanDirectory(asFsHandle(root), []);
    const target = notes.find((note) => note.id === second.id)!;
    await root.removeEntry(target.vaultPath!);

    const result = operation === 'rename'
      ? syncNoteRename(asFsHandle(root), target, 'Renamed', [])
      : syncNoteMove(asFsHandle(root), target, { ...target, folder: 'destination' }, [{ id: 'destination', name: 'Destination', origin: 'vault' }]);
    await expect(result).rejects.toThrow('Vault conflict');
    expect(await readFileText(root, 'Sample.md')).toBe('same body');
  });

  it('keeps managed attachments available for restoration after deletion', async () => {
    const root = createMemRoot();
    const note = makeNote();
    await writeNote(asFsHandle(root), note, []);
    const attachmentsDir = await root.getDirectoryHandle('attachments', { create: true });
    const noteDir = await attachmentsDir.getDirectoryHandle(note.id, { create: true });
    await noteDir.getFileHandle('photo.png', { create: true });

    await deleteNoteFile(asFsHandle(root), note, []);

    expect(resolvePath(root, `attachments/${note.id}/photo.png`)?.kind).toBe('file');
    expect(resolvePath(root, 'Sample.md')).toBeNull();
    expect(listPaths(root).filter(path => path.startsWith('.trash/') && path.endsWith('Sample.md'))).toHaveLength(1);
  });

  it('does not overwrite an unmanaged vault file with the requested target title', async () => {
    const root = createMemRoot();
    const note = makeNote({ title: 'Original', content: 'managed body' });
    await writeNote(asFsHandle(root), note, []);
    await writeRawFile(root, 'Existing.md', 'user-owned body');

    await syncNoteRename(asFsHandle(root), note, 'Existing', []);

    expect(await readFileText(root, 'Existing.md')).toBe('user-owned body');
    expect(resolvePath(root, 'Original.md')).toBeNull();
    const managedPath = listPaths(root).find((path) => /^Existing_[0-9a-f]{8}\.md$/.test(path));
    expect(managedPath).toBeDefined();
    expect(await readFileText(root, managedPath as string)).toBe('managed body');
  });
});

describe('vault first-write recovery', () => {
  it.each([false, true])('recovers a new draft in its folder (external same name: %s)', async (occupied) => {
    const root = createMemRoot();
    await root.getDirectoryHandle('Projects', { create: true });
    const folders = [{ id: 'projects', name: 'Projects', origin: 'vault' as const }];
    const draft = makeNote({ source: 'noa', folder: 'projects', vaultDirty: true, vaultBaseText: 'draft', content: 'draft' });
    if (occupied) await writeRawFile(root, 'Projects/Sample.md', 'external note');

    expect(await syncVaultNoteSnapshot(asFsHandle(root), draft, folders)).toBeNull();
    expect(await readFileText(root, 'Sample.md')).toBeNull();
    expect(await readFileText(root, occupied ? 'Projects/Sample_a1a1a1a1.md' : 'Projects/Sample.md')).toBe('draft');
    if (occupied) expect(await readFileText(root, 'Projects/Sample.md')).toBe('external note');
  });

  it('writes only one file when a manifest write fails and the create is retried', async () => {
    const root = createMemRoot();
    const handle = asFsHandle(root);
    await getVaultIdentity(handle);
    const manifest = await (await root.getDirectoryHandle('.noa')).getFileHandle('manifest.json');
    const openWritable = manifest.createWritable.bind(manifest);
    manifest.createWritable = async () => { throw new DOMException('denied', 'NotAllowedError'); };
    const draft = makeNote({ source: 'noa', vaultDirty: true });

    await expect(syncNoteCreate(handle, draft, [])).rejects.toThrow('denied');
    manifest.createWritable = openWritable;
    await syncNoteCreate(handle, draft, []);

    expect(listPaths(root).filter(path => path.endsWith('.md'))).toEqual(['Sample.md']);
    expect(await readFileText(root, 'Sample.md')).toBe(draft.content);
  });

  it('retries the same path after Markdown commits but manifest finalization fails', async () => {
    const root = createMemRoot();
    const handle = asFsHandle(root);
    await getVaultIdentity(handle);
    const manifest = await (await root.getDirectoryHandle('.noa')).getFileHandle('manifest.json');
    const openWritable = manifest.createWritable.bind(manifest);
    manifest.createWritable = async () => {
      if (await readFileText(root, 'Sample.md') === 'draft') throw new DOMException('denied', 'NotAllowedError');
      return openWritable();
    };
    const draft = makeNote({ source: 'noa', content: 'draft', vaultBaseText: 'draft', vaultDirty: true });

    let confirmed = draft;
    await expect(syncNoteCreate(handle, draft, [], (_id, vaultBaseText, vaultPath) => {
      confirmed = { ...draft, vaultBaseText, vaultPath };
    })).rejects.toThrow('denied');
    expect(confirmed.vaultPath).toBe('Sample.md');
    expect(await readFileText(root, 'Sample.md')).toBe('draft');
    manifest.createWritable = openWritable;
    expect(await syncVaultNoteSnapshot(handle, { ...confirmed, content: 'latest draft' }, [])).toBeNull();

    expect(listPaths(root).filter(path => path.endsWith('.md'))).toEqual(['Sample.md']);
    expect(await readFileText(root, 'Sample.md')).toBe('latest draft');
  });

  it('keeps a same-template external note independent after the first handle was denied', async () => {
    const root = createMemRoot();
    const draft = makeNote({ source: 'noa', content: 'template', vaultBaseText: 'template', vaultDirty: true });
    const open = root.getFileHandle.bind(root);
    root.getFileHandle = async (name, options) => {
      if (name === 'Sample.md' && options?.create) throw new DOMException('denied', 'NotAllowedError');
      return open(name, options);
    };
    await expect(syncNoteCreate(asFsHandle(root), draft, [])).rejects.toThrow('denied');
    root.getFileHandle = open;
    await writeRawFile(root, 'Sample.md', 'template');

    const external = (await scanDirectory(asFsHandle(root), [])).notes[0];
    expect(external.source).toBe('obsidian-import');
    expect(external.id).not.toBe(draft.id);
    await syncNoteCreate(asFsHandle(root), draft, []);
    await syncNoteUpdate(asFsHandle(root), draft, 'Noa edit', []);
    expect(await readFileText(root, 'Sample.md')).toBe('template');
    expect(await readFileText(root, 'Sample_a1a1a1a1.md')).toBe('Noa edit');
  });

  it('pauses rather than duplicating an empty file left before the stream opens', async () => {
    const root = createMemRoot();
    const handle = asFsHandle(root);
    const draft = makeNote({ source: 'noa', vaultDirty: true });
    const open = root.getFileHandle.bind(root);
    root.getFileHandle = async (name, options) => {
      const file = await open(name, options);
      if (name === 'Sample.md' && options?.create) {
        file.createWritable = async () => { throw new DOMException('denied', 'NotAllowedError'); };
      }
      return file;
    };
    await expect(syncNoteCreate(handle, draft, [])).rejects.toThrow('denied');
    root.getFileHandle = open;
    expect((await syncVaultNoteSnapshot(handle, draft, []))?.pending).toMatchObject({ diskText: '' });
    expect(listPaths(root).filter(path => path.endsWith('.md'))).toEqual(['Sample.md']);
  });

  it('pauses an unconfirmed publish after an external rename or replacement', async () => {
    const root = createMemRoot();
    const handle = asFsHandle(root);
    await getVaultIdentity(handle);
    const manifest = await (await root.getDirectoryHandle('.noa')).getFileHandle('manifest.json');
    const open = manifest.createWritable.bind(manifest);
    const draft = makeNote({ source: 'noa', content: 'draft', vaultBaseText: 'draft', vaultDirty: true });
    manifest.createWritable = async () => {
      if (await readFileText(root, 'Sample.md') === 'draft') throw new DOMException('denied', 'NotAllowedError');
      return open();
    };
    await expect(syncNoteCreate(handle, draft, [])).rejects.toThrow('denied');
    manifest.createWritable = open;
    await writeRawFile(root, 'Moved.md', 'draft');
    await root.removeEntry('Sample.md');

    const missing = await syncVaultNoteSnapshot(handle, draft, []);
    expect(missing?.pending).toMatchObject({ diskText: null });
    expect(listPaths(root).filter(path => path.endsWith('.md'))).toEqual(['Moved.md']);

    const external = '---\nid: external\nlinks: [keep]\n---\nOther note';
    await writeRawFile(root, 'Sample.md', external);
    const conflict = await syncVaultNoteSnapshot(handle, draft, []);
    expect(conflict?.pending).toMatchObject({ diskText: external });
    await resolveVaultEditConflict(handle, conflict!, draft, [], false);
    const scanned = (await scanDirectory(handle, [])).notes.find(note => note.title === 'Sample')!;
    expect(scanned.source).toBe('obsidian-import');
    await syncNoteUpdate(handle, scanned, 'Body edited', []);
    expect(await readFileText(root, 'Sample.md')).toBe(external.replace('Other note', 'Body edited'));
    expect(await readFileText(root, '.noa/manifest.json')).not.toContain(draft.id);
  });

  it('does not duplicate an unindexed legacy draft whose Markdown may already be on disk', async () => {
    const root = createMemRoot();
    const draft = makeNote({ source: 'noa', content: 'draft', vaultDirty: true, vaultBaseText: 'draft' });
    await writeRawFile(root, 'Sample.md', 'draft');
    const conflict = await syncVaultNoteSnapshot(asFsHandle(root), draft, []);
    expect(conflict?.pending).toMatchObject({ diskText: 'draft' });
    expect(listPaths(root).filter(path => path.endsWith('.md'))).toEqual(['Sample.md']);
  });

  it('cancels a rename when another file takes the destination during the write', async () => {
    const root = createMemRoot();
    await writeNote(asFsHandle(root), makeNote({ title: 'Old' }), []);
    const note = (await scanDirectory(asFsHandle(root), [])).notes[0];
    const open = root.getFileHandle.bind(root);
    root.getFileHandle = async (name, options) => {
      if (name === 'New.md' && options?.create) {
        root.getFileHandle = open;
        await writeRawFile(root, name, 'External note');
      }
      return open(name, options);
    };
    const conflict = await syncNoteRename(asFsHandle(root), note, 'New', []).catch(error => error);
    expect(conflict).toBeInstanceOf(VaultWriteConflictError);
    expect(conflict.pending).toBeUndefined();
    expect(await readFileText(root, 'Old.md')).toBe(note.content);
    expect(await readFileText(root, 'New.md')).toBe('External note');
  });

  it('does not acknowledge a create when the destination directory cannot be opened', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'Projects', 'replaced by external file');
    const folders = [{ id: 'projects', name: 'Projects', origin: 'vault' as const }];
    await expect(syncNoteCreate(asFsHandle(root), makeNote({ folder: 'projects' }), folders)).rejects.toThrow();
    expect(await readFileText(root, 'Projects')).toBe('replaced by external file');
  });

  it.each([false, true])('keeps an external write before commit (first write: %s)', async (creating) => {
    const root = createMemRoot();
    const handle = asFsHandle(root);
    const draft = makeNote({ id: crypto.randomUUID(), source: 'noa', content: 'base' });
    if (!creating) await writeNote(handle, draft, []);
    const openFile = root.getFileHandle.bind(root);
    root.getFileHandle = async (name, options) => {
      const file = await openFile(name, options);
      if (name !== 'Sample.md' || options?.create !== creating) return file;
      const openWritable = file.createWritable.bind(file);
      file.createWritable = async () => {
        const stream = await openWritable();
        return { ...stream, write: async (data) => {
          await stream.write(data);
          const external = await openWritable();
          await external.write('external write');
          await external.close();
        } };
      };
      return file;
    };

    const write = creating ? syncNoteCreate(handle, draft, []) : syncNoteUpdate(handle, draft, 'Noa edit', []);
    await expect(write).rejects.toMatchObject({
      conflictPath: 'Sample.md',
      pending: { diskText: 'external write' },
    });
    expect(await readFileText(root, 'Sample.md')).toBe('external write');
  });
});

describe('syncVaultNoteSnapshot', () => {
  it.each(['What?.md', 'Projects?/What?.md'])('recovers content-only edits at the original path: %s', async (path) => {
    const root = createMemRoot();
    await writeRawFile(root, path, 'version A');
    const { notes, folders } = await scanDirectory(asFsHandle(root), []);

    const conflict = await syncVaultNoteSnapshot(asFsHandle(root), { ...notes[0], content: 'version B', vaultBaseText: 'version A', vaultDirty: true }, folders);

    expect(conflict).toBeNull();
    expect(await readFileText(root, path)).toBe('version B');
    expect(listPaths(root).filter((entry) => entry.endsWith('.md'))).toEqual([path]);
  });

  it('preserves both versions when recovering a dirty cache row over changed disk content', async () => {
    const root = createMemRoot();
    const original = makeNote({ title: 'Recovery', content: 'common base' });
    await writeNote(asFsHandle(root), original, []);
    await writeRawFile(root, 'Recovery.md', 'external edit');

    const conflict = await syncVaultNoteSnapshot(asFsHandle(root), {
      ...original,
      content: 'recovered Noa edit',
      vaultDirty: true,
    }, []);

    expect(conflict?.message).toContain('Vault conflict');
    expect(await readFileText(root, 'Recovery.md')).toBe('external edit');
    expect(listPaths(root).filter(path => path.includes('Noa conflict'))).toEqual([]);
  });

  it('writes the latest dirty snapshot and removes the obsolete vault path', async () => {
    const root = createMemRoot();
    const original = makeNote({ title: 'Old title', content: 'old content' });
    await writeNote(asFsHandle(root), original, []);

    const recovered = {
      ...original,
      title: 'Recovered title',
      content: 'latest local edit',
      vaultPath: 'Old title.md',
      vaultBaseText: 'old content',
      vaultDirty: true,
    };
    // Model a crash after the desired file landed but before obsolete-path
    // cleanup and the IndexedDB dirty marker were cleared.
    await writeNote(asFsHandle(root), recovered, []);
    await syncVaultNoteSnapshot(asFsHandle(root), recovered, []);

    expect(resolvePath(root, 'Old title.md')).toBeNull();
    expect(await readFileText(root, 'Recovered title.md')).toBe('latest local edit');
  });

  it.each(['rename', 'move'] as const)('preserves external work at the old path after interrupted %s cleanup', async (operation) => {
    const root = createMemRoot();
    const original = makeNote({ title: 'Old', content: 'baseline', vaultPath: 'Old.md', vaultBaseText: 'baseline' });
    await writeNote(asFsHandle(root), original, []);
    const folders = [{ id: 'destination', name: 'Destination', origin: 'vault' as const }];
    const recovered = { ...original, title: operation === 'rename' ? 'New' : 'Old', folder: operation === 'move' ? 'destination' : '', vaultDirty: true };
    const removeEntry = root.removeEntry.bind(root);
    root.removeEntry = async (name, options) => {
      if (name === 'Old.md') throw new DOMException('blocked', 'NotAllowedError');
      return removeEntry(name, options);
    };
    const result = operation === 'rename'
      ? syncNoteRename(asFsHandle(root), original, recovered.title, folders)
      : syncNoteMove(asFsHandle(root), original, recovered, folders);
    await expect(result).rejects.toThrow('blocked');
    root.removeEntry = removeEntry;
    await writeRawFile(root, 'Old.md', 'external new work');

    const conflict = await syncVaultNoteSnapshot(asFsHandle(root), recovered, folders);

    expect(await readFileText(root, 'Old.md')).toBe('external new work');
    expect(await readFileText(root, operation === 'rename' ? 'New.md' : 'Destination/Old.md')).toBe('baseline');
    expect(conflict?.message).toContain('Vault conflict');
  });

  it('recovers a dirty cache row after restart when disk still matches its persisted baseline', async () => {
    const root = createMemRoot();
    const original = makeNote({ title: 'Recovery', content: 'common base' });
    await writeNote(asFsHandle(root), original, []);

    const conflict = await syncVaultNoteSnapshot(asFsHandle(root), {
      ...original,
      content: 'recovered Noa edit',
      vaultDirty: true,
      vaultBaseText: 'common base',
    }, []);

    expect(conflict).toBeNull();
    expect(await readFileText(root, 'Recovery.md')).toBe('recovered Noa edit');
    expect(listPaths(root).filter((path) => path.includes('Noa conflict'))).toEqual([]);
  });
});

describe('replayVaultPendingOperation', () => {
  it('replays a persisted note-delete tombstone after the local row is gone', async () => {
    const root = createMemRoot();
    const deleted = makeNote({ title: 'Delete me' });
    await writeNote(asFsHandle(root), deleted, []);

    await replayVaultPendingOperation(asFsHandle(root), {
      key: 'delete-note:1',
      entityKey: `note:${deleted.id}`,
      kind: 'delete-note',
      note: deleted,
      folders: [],
    }, []);

    expect(resolvePath(root, 'Delete me.md')).toBeNull();
  });

  it('replays a persisted folder rename using the desired folder snapshot', async () => {
    const root = createMemRoot();
    const folderId = 'folder-1';
    const originalFolders = [{ id: folderId, name: 'Old', origin: 'vault' as const }];
    const nextFolders = [{ id: folderId, name: 'New', origin: 'vault' as const }];
    const moved = makeNote({ folder: folderId, title: 'Inside' });
    await writeNote(asFsHandle(root), moved, originalFolders);

    await replayVaultPendingOperation(asFsHandle(root), {
      key: 'rename-folder:1',
      entityKey: `folder:${folderId}`,
      kind: 'rename-folder',
      folderId,
      previousName: 'Old',
      nextFolders,
    }, [moved]);

    expect(resolvePath(root, 'Old/Inside.md')).toBeNull();
    expect(await readFileText(root, 'New/Inside.md')).toBe('# Sample');

    const finalFolders = [{ id: folderId, name: 'Final', origin: 'vault' as const }];
    await replayVaultPendingOperation(asFsHandle(root), {
      key: 'rename-folder:2',
      entityKey: `folder:${folderId}`,
      kind: 'rename-folder',
      folderId,
      previousName: 'New',
      nextFolders: finalFolders,
    }, [moved]);

    expect(resolvePath(root, 'New/Inside.md')).toBeNull();
    expect(await readFileText(root, 'Final/Inside.md')).toBe('# Sample');
  });
});

describe('syncFolderRename', () => {
  const folderId = 'f1f1f1f1-0000-4000-8000-00000000000f';

  it('does not move a folder note over an external content edit', async () => {
    const root = createMemRoot();
    const oldFolders = [{ id: folderId, name: 'Old Folder', source: 'obsidian-import' as const, origin: 'vault' as const }];
    const note = makeNote({ folder: folderId, content: 'common base' });
    await writeNote(asFsHandle(root), note, oldFolders);
    await writeRawFile(root, 'Old Folder/Sample.md', 'external edit');
    const newFolders = [{ id: folderId, name: 'New Folder', source: 'obsidian-import' as const, origin: 'vault' as const }];

    await expect(syncFolderRename(
      asFsHandle(root),
      folderId,
      'Old Folder',
      newFolders,
      [note],
    )).rejects.toThrow('Vault conflict');

    expect(await readFileText(root, 'Old Folder/Sample.md')).toBe('external edit');
    expect(resolvePath(root, 'New Folder/Sample.md')).toBeNull();
    expect(listPaths(root).filter(path => path.includes('Noa conflict'))).toEqual([]);
  });

  it('moves managed notes but preserves files Noa does not track', async () => {
    const root = createMemRoot();
    const oldFolders = [{ id: folderId, name: 'Old Folder', source: 'obsidian-import' as const, origin: 'vault' as const }];
    const note = makeNote({ folder: folderId, content: 'managed note' });
    await writeNote(asFsHandle(root), note, oldFolders);

    // An untracked vault file living in the same folder (e.g. a PDF kept in Obsidian).
    const oldDir = resolvePath(root, 'Old Folder');
    expect(oldDir?.kind).toBe('directory');
    await (oldDir as ReturnType<typeof createMemRoot>).getFileHandle('reference.pdf', { create: true });

    const newFolders = [{ id: folderId, name: 'New Folder', source: 'obsidian-import' as const, origin: 'vault' as const }];
    await syncFolderRename(asFsHandle(root), folderId, 'Old Folder', newFolders, [note]);

    // Managed note moved to the renamed directory.
    expect(await readFileText(root, 'New Folder/Sample.md')).toBe('managed note');
    expect(resolvePath(root, 'Old Folder/Sample.md')).toBeNull();
    // Untracked file must survive in place.
    expect(resolvePath(root, 'Old Folder/reference.pdf')).not.toBeNull();
  });

  it('preserves a clean note exact-byte baseline while moving its folder', async () => {
    const root = createMemRoot();
    const originalText = [
      '---\r\n',
      `id: ${makeNote().id}\r\n`,
      'createdAt: 2026-04-09T12:00:00.000Z\r\n',
      'noaSource: noa\r\n',
      '---\r\n',
      'body from disk',
    ].join('');
    await writeRawFile(root, 'Old Folder/Exact.md', originalText);
    const oldFolders = [{ id: folderId, name: 'Old Folder', source: 'obsidian-import' as const, origin: 'vault' as const }];
    const { notes } = await scanDirectory(asFsHandle(root), oldFolders);
    const newFolders = [{ id: folderId, name: 'New Folder', source: 'obsidian-import' as const, origin: 'vault' as const }];

    await syncFolderRename(asFsHandle(root), folderId, 'Old Folder', newFolders, notes);

    expect(await readFileText(root, 'New Folder/Exact.md')).toBe(originalText);
    await syncNoteUpdate(asFsHandle(root), notes[0], 'edited after move', newFolders);
    expect(await readFileText(root, 'New Folder/Exact.md')).toContain('edited after move');
    expect(listPaths(root).filter((path) => path.includes('Noa conflict'))).toEqual([]);
  });

  it('removes the old directory tree when it only contained managed notes', async () => {
    const root = createMemRoot();
    const oldFolders = [{ id: folderId, name: 'Old Folder', source: 'obsidian-import' as const, origin: 'vault' as const }];
    const note = makeNote({ folder: folderId, content: 'managed note' });
    await writeNote(asFsHandle(root), note, oldFolders);

    const newFolders = [{ id: folderId, name: 'New Folder', source: 'obsidian-import' as const, origin: 'vault' as const }];
    await syncFolderRename(asFsHandle(root), folderId, 'Old Folder', newFolders, [note]);

    expect(await readFileText(root, 'New Folder/Sample.md')).toBe('managed note');
    expect(resolvePath(root, 'Old Folder')).toBeNull();
  });

  it('moves notes in nested subfolders and keeps untracked nested files', async () => {
    const root = createMemRoot();
    const childId = 'c1c1c1c1-0000-4000-8000-00000000000c';
    const oldFolders = [
      { id: folderId, name: 'Old Folder', source: 'obsidian-import' as const, origin: 'vault' as const },
      { id: childId, name: 'Old Folder/Child', source: 'obsidian-import' as const, origin: 'vault' as const },
    ];
    const nested = makeNote({ id: 'd4d4d4d4-0000-4000-8000-000000000004', folder: childId, content: 'nested note' });
    await writeNote(asFsHandle(root), nested, oldFolders);
    const childDir = resolvePath(root, 'Old Folder/Child');
    await (childDir as ReturnType<typeof createMemRoot>).getFileHandle('drawing.canvas', { create: true });

    const newFolders = [
      { id: folderId, name: 'New Folder', source: 'obsidian-import' as const, origin: 'vault' as const },
      { id: childId, name: 'New Folder/Child', source: 'obsidian-import' as const, origin: 'vault' as const },
    ];
    await syncFolderRename(asFsHandle(root), folderId, 'Old Folder', newFolders, [nested]);

    expect(await readFileText(root, 'New Folder/Child/Sample.md')).toBe('nested note');
    expect(resolvePath(root, 'Old Folder/Child/drawing.canvas')).not.toBeNull();
    expect(resolvePath(root, 'Old Folder/Child/Sample.md')).toBeNull();
  });
});

describe('manifest path consistency for folders with spaces', () => {
  it('writes manifest keys that match the real on-disk directory layout', async () => {
    const root = createMemRoot();
    const folders = [{ id: 'f1', name: 'My Notes', source: 'obsidian-import' as const, origin: 'vault' as const }];
    await writeNote(asFsHandle(root), makeNote({ folder: 'f1' }), folders);

    expect(await readFileText(root, 'My Notes/Sample.md')).toBe('# Sample');
    const manifest = JSON.parse((await readFileText(root, '.noa/manifest.json')) ?? '{}');
    expect(Object.keys(manifest.notes)).toEqual(['My Notes/Sample.md']);
  });

  it('scanDirectory reuses existing folders whose names contain spaces', async () => {
    const root = createMemRoot();
    const folders = [{ id: 'f1', name: 'My Notes', source: 'obsidian-import' as const, origin: 'vault' as const }];
    await writeNote(asFsHandle(root), makeNote({ folder: 'f1' }), folders);

    const { notes, folders: scannedFolders } = await scanDirectory(asFsHandle(root), folders);

    expect(scannedFolders).toEqual(folders);
    expect(notes).toHaveLength(1);
    expect(notes[0].folder).toBe('f1');
    // Manifest entry must resolve, so the note keeps its stable id across scans.
    expect(notes[0].id).toBe('a1a1a1a1-0000-4000-8000-000000000001');
  });

  it('scanDirectory restores Noa-native identity from Markdown frontmatter without a manifest', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'Inbox/Native.md', [
      '---',
      'id: restored-note',
      'createdAt: 2026-04-09T12:00:00.000Z',
      'noaSource: noa',
      'tags:',
      '  - work',
      '---',
      'Body',
    ].join('\n'));

    const { notes, folders } = await scanDirectory(asFsHandle(root), []);

    expect(folders.map((folder) => folder.name)).toEqual(['Inbox']);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      id: 'restored-note',
      title: 'Native',
      content: 'Body',
      createdAt: '2026-04-09T12:00:00.000Z',
      source: 'noa',
      tags: ['work'],
    });
    expect(notes[0].folder).toBe(folders[0].id);
  });

  it('reads ordinary vault images by root, relative and unique basename references without rewriting them', async () => {
    const root = createMemRoot();
    const content = '![[attachments/photo.png]]\n![photo](../attachments/photo.png)\n![[unique.png]]\n![[image.png]]';
    await writeRawFile(root, 'Notes/Note.md', content);
    await writeRawFile(root, 'attachments/photo.png', 'photo');
    await writeRawFile(root, 'assets/unique.png', 'unique');
    await writeRawFile(root, 'a/image.png', 'one');
    await writeRawFile(root, 'b/image.png', 'two');
    const { notes } = await scanDirectory(asFsHandle(root), []);
    expect(notes[0].attachments?.map(a => a.vaultPath).sort()).toEqual(['assets/unique.png', 'attachments/photo.png']);
    expect(notes[0].attachments?.every(a => a.dataBase64)).toBe(true);
    expect(serializeNoteForVault(notes[0])).toBe(content);
  });

  it('scanDirectory reads Noa-owned attachment payloads from the vault', async () => {
    const root = createMemRoot();
    const noteId = '11111111-1111-4111-8111-111111111111';
    const attachmentId = '22222222-2222-4222-8222-222222222222';
    await writeRawFile(root, 'Native.md', [
      '---',
      `id: ${noteId}`,
      'createdAt: 2026-04-09T12:00:00.000Z',
      'noaSource: noa',
      '---',
      `![[attachments/${noteId}/${attachmentId}-photo.png]]`,
    ].join('\n'));
    await writeRawFile(root, `attachments/${noteId}/${attachmentId}-photo.png`, 'hello');

    const { notes } = await scanDirectory(asFsHandle(root), []);

    expect(notes[0].attachments).toHaveLength(1);
    expect(notes[0].attachments?.[0]).toMatchObject({
      id: attachmentId,
      noteId,
      filename: 'photo.png',
      size: 5,
      dataBase64: 'aGVsbG8=',
      vaultPath: `attachments/${noteId}/${attachmentId}-photo.png`,
    });
  });

  it('scanDirectory skips re-reading attachment payloads whose blobs are already in storage', async () => {
    const root = createMemRoot();
    const noteId = '11111111-1111-4111-8111-111111111111';
    const attachmentId = '22222222-2222-4222-8222-222222222222';
    await writeRawFile(root, 'Native.md', [
      '---',
      `id: ${noteId}`,
      'createdAt: 2026-04-09T12:00:00.000Z',
      'noaSource: noa',
      '---',
      `![[attachments/${noteId}/${attachmentId}-photo.png]]`,
    ].join('\n'));
    await writeRawFile(root, `attachments/${noteId}/${attachmentId}-photo.png`, 'hello');

    const initial = await scanDirectory(asFsHandle(root), []);
    const cached = initial.notes[0].attachments![0];
    const { notes } = await scanDirectory(asFsHandle(root), [], {
      existingAttachmentBlobIds: new Set([attachmentId]),
      existingAttachments: new Map([[attachmentId, cached]]),
    });

    const attachment = notes[0].attachments?.[0];
    expect(attachment?.dataBase64).toBeUndefined();
    expect(attachment).toMatchObject({
      id: attachmentId,
      noteId,
      filename: 'photo.png',
      size: 5,
      vaultPath: `attachments/${noteId}/${attachmentId}-photo.png`,
    });
    await writeRawFile(root, `attachments/${noteId}/${attachmentId}-photo.png`, 'replacement image');
    const refreshed = await scanDirectory(asFsHandle(root), [], {
      existingAttachmentBlobIds: new Set([attachmentId]),
      existingAttachments: new Map([[attachmentId, cached]]),
    });
    expect(refreshed.notes[0].attachments?.[0].dataBase64).toBe(Buffer.from('replacement image').toString('base64'));
  });

  it('scanDirectory returns the current vault folder tree without stale cached folders', async () => {
    const root = createMemRoot();
    const staleFolders = [
      { id: 'old', name: 'Old Folder', source: 'obsidian-import' as const, origin: 'vault' as const },
      { id: 'keep', name: 'Keep Folder', source: 'obsidian-import' as const, origin: 'vault' as const },
    ];
    await writeRawFile(root, 'Keep Folder/Note.md', 'Body');

    const { folders } = await scanDirectory(asFsHandle(root), staleFolders);

    expect(folders.map((folder) => folder.name)).toEqual(['Keep Folder']);
    expect(folders[0].id).toBe('keep');
  });

  it('mergeScannedNotes drops stale cached folders no surviving note references', async () => {
    const root = createMemRoot();
    const staleFolders = [
      { id: 'old', name: 'Old Folder', source: 'obsidian-import' as const, origin: 'vault' as const },
      { id: 'keep', name: 'Keep Folder', source: 'obsidian-import' as const, origin: 'vault' as const },
    ];
    const localNote = makeNote({ id: 'local-only', folder: '', origin: undefined });
    await writeRawFile(root, 'Keep Folder/Note.md', 'Body');

    const result = await mergeScannedNotes(
      asFsHandle(root),
      [localNote],
      staleFolders,
    );

    expect(result.folders.map((folder) => folder.name)).toEqual(['Keep Folder']);
    // local-only is Noa-owned, so an authoritative vault refresh leaves it alone.
    expect(result.deletedNoteIds).toEqual([]);
    expect(result.notes).toHaveLength(2);
    expect(result.notes.some((n) => n.id === 'local-only')).toBe(true);
    expect(result.notes.find((n) => n.id !== 'local-only')?.folder).toBe('keep');
  });

  it('mergeScannedNotes keeps local folders that kept-local notes still reference', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'Vault Folder/Disk.md', 'disk note');
    const localFolders = [
      { id: 'lf-parent', name: 'Local' },
      { id: 'lf-child', name: 'Local/Drafts' },
    ];
    const localNote = makeNote({ id: 'local-note', folder: 'lf-child', source: 'noa', origin: undefined });

    const result = await mergeScannedNotes(
      asFsHandle(root),
      [localNote],
      localFolders,
    );

    // The kept-local note survives, so its folder chain (including ancestors)
    // must survive too — otherwise the cache would reference missing folder ids.
    expect(result.notes.some((n) => n.id === 'local-note')).toBe(true);
    expect(result.folders.map((folder) => folder.name).sort()).toEqual([
      'Local',
      'Local/Drafts',
      'Vault Folder',
    ]);
  });

  it('preserves empty Noa folders during a non-empty vault refresh', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'Vault Folder/Disk.md', 'disk note');
    const localFolders = [{ id: 'empty-local', name: 'Empty Local', source: 'noa' as const }];

    const result = await mergeScannedNotes(
      asFsHandle(root),
      [],
      localFolders,
    );

    expect(result.folders.map((folder) => folder.name).sort()).toEqual(['Empty Local', 'Vault Folder']);
  });

  it('drops stale vault folders from an empty vault but keeps Noa folders', async () => {
    const root = createMemRoot();
    const folders = [
      { id: 'local', name: 'Local', source: 'noa' as const },
      { id: 'stale-vault', name: 'Gone', origin: 'vault' as const },
    ];

    const result = await mergeScannedNotes(
      asFsHandle(root),
      [],
      folders,
    );

    expect(result.folders).toEqual([folders[0]]);
  });

  it('does not reuse a Noa-owned folder id for a same-named vault directory', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'Projects/Disk.md', 'disk note');
    const localFolder = { id: 'local-projects', name: 'Projects', source: 'noa' as const };

    const result = await mergeScannedNotes(
      asFsHandle(root),
      [makeNote({ id: 'local-note', folder: 'local-projects', source: 'noa', origin: undefined })],
      [localFolder],
    );

    const sameNamed = result.folders.filter((folder) => folder.name === 'Projects');
    expect(sameNamed).toHaveLength(2);
    expect(sameNamed).toContainEqual(localFolder);
    expect(sameNamed.some((folder) => folder.id !== localFolder.id && folder.origin === 'vault')).toBe(true);
    expect(result.notes.find((note) => note.id === 'local-note')?.folder).toBe(localFolder.id);
    expect(result.notes.find((note) => note.id !== 'local-note')?.folder).not.toBe(localFolder.id);
  });
});

describe('mergeScannedNotes with pending debounced writes', () => {
  it('flushes a pending debounced note write before scanning so authoritative merge keeps the latest edit', async () => {
    const root = createMemRoot();
    const note = makeNote({ id: 'a1a1a1a1-0000-4000-8000-0000000000f1', source: 'noa', content: 'old content' });
    await writeNote(asFsHandle(root), note, []);

    // Simulate a keystroke mid-debounce: disk still holds the old content.
    const pending = syncNoteUpdate(asFsHandle(root), note, 'fresh edit', []);

    const { notes } = await mergeScannedNotes(
      asFsHandle(root),
      [{ ...note, content: 'fresh edit' }],
      [],
    );
    await pending;

    expect(notes.find((n) => n.id === note.id)?.content).toBe('fresh edit');
  });
});

describe('folder lifecycle on disk', () => {
  it('removes a renamed folder left empty except for Finder metadata', async () => {
    const root = createMemRoot();
    const folderId = 'folder-1';
    const note = makeNote({ folder: folderId, title: 'IT-Learning' });
    await writeNote(asFsHandle(root), note, [{ id: folderId, name: 'Old', origin: 'vault' }]);
    await writeRawFile(root, 'Old/.DS_Store', 'Finder metadata');

    await syncFolderRename(asFsHandle(root), folderId, 'Old', [{ id: folderId, name: 'New', origin: 'vault' }], [note]);

    expect(resolvePath(root, 'New/IT-Learning.md')?.kind).toBe('file');
    expect(resolvePath(root, 'Old')).toBeNull();
  });

  it('syncFolderRename creates the new directory for an empty folder', async () => {
    const root = createMemRoot();
    await root.getDirectoryHandle('Old Name', { create: true });
    const folders = [{ id: 'f1', name: 'New Name', origin: 'vault' as const }];

    await syncFolderRename(asFsHandle(root), 'f1', 'Old Name', folders, []);

    expect(resolvePath(root, 'New Name')?.kind).toBe('directory');
    expect(resolvePath(root, 'Old Name')).toBeNull();
  });

  it('syncFolderDelete removes the empty directory so scans do not resurrect the folder', async () => {
    const root = createMemRoot();
    await root.getDirectoryHandle('Trashed', { create: true });

    await syncFolderDelete(asFsHandle(root), 'Trashed');

    expect(resolvePath(root, 'Trashed')).toBeNull();
  });

  it('syncFolderDelete keeps directories that still contain untracked files', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'Keep/untracked.pdf', 'binary');

    await syncFolderDelete(asFsHandle(root), 'Keep');

    expect(resolvePath(root, 'Keep/untracked.pdf')?.kind).toBe('file');
  });
});

describe('vault manifest location and hidden entries', () => {
  it('writes the manifest into .noa/ instead of the vault root', async () => {
    const root = createMemRoot();
    await writeNote(asFsHandle(root), makeNote(), []);

    expect(resolvePath(root, '.noa/manifest.json')?.kind).toBe('file');
    expect(resolvePath(root, 'manifest.json')).toBeNull();
  });

  it.each(['{"project":"user metadata"}', 'not json', '{"version":99,"notes":{}}'])(
    'preserves an unrelated root manifest on connection and subsequent writes: %s',
    async (content) => {
      const root = createMemRoot();
      await writeRawFile(root, 'manifest.json', content);
      await getVaultIdentity(asFsHandle(root));
      expect(await readFileText(root, 'manifest.json')).toBe(content);
      await writeNote(asFsHandle(root), makeNote(), []);
      expect(await readFileText(root, 'manifest.json')).toBe(content);
    },
  );

  it('stops instead of replacing the manifest when it cannot be read', async () => {
    const root = createMemRoot();
    await writeNote(asFsHandle(root), makeNote(), []);
    const before = await readFileText(root, '.noa/manifest.json');
    const noaDir = await root.getDirectoryHandle('.noa');
    const manifest = await noaDir.getFileHandle('manifest.json');
    const getFile = manifest.getFile;
    manifest.getFile = async () => { throw new DOMException('busy', 'NotReadableError'); };

    const other = makeNote({ id: 'b2b2b2b2-0000-4000-8000-000000000002', title: 'Other' });
    await expect(writeNote(asFsHandle(root), other, [])).rejects.toThrow('busy');
    await expect(getVaultIdentity(asFsHandle(root))).rejects.toThrow('busy');
    await expect(scanDirectory(asFsHandle(root), [])).rejects.toThrow('busy');

    manifest.getFile = getFile;
    expect(await readFileText(root, '.noa/manifest.json')).toBe(before);
  });

  it.each(['{"version":1,"notes":{"Sample.md":{"id":"a1a1', 'null', '{"version":2,"notes":{}}'])(
    'keeps one copy of a damaged manifest before rebuilding it: %s',
    async (damaged) => {
      const root = createMemRoot();
      await writeRawFile(root, 'Sample.md', 'body');
      await writeRawFile(root, '.noa/manifest.json', damaged);
      await scanDirectory(asFsHandle(root), []);
      await writeNote(asFsHandle(root), makeNote({ id: 'b2b2b2b2-0000-4000-8000-000000000002', title: 'Other' }), []);

      const copies = listPaths(root).filter((path) => path.startsWith('.noa/manifest.damaged-'));
      expect(copies).toHaveLength(1);
      expect(await readFileText(root, copies[0])).toBe(damaged);
      expect(await readFileText(root, '.noa/manifest.json')).toContain('Other.md');
    },
  );

  it('scans a vault in which a file or folder has taken the name of the manifest', async () => {
    const root = createMemRoot();
    await writeRawFile(root, '.noa', 'a file');
    await writeRawFile(root, 'manifest.json/Sample.md', 'body');
    expect((await scanDirectory(asFsHandle(root), [])).notes.map((note) => note.vaultPath)).toEqual(['manifest.json/Sample.md']);
  });

  it('reads a legacy root manifest.json and preserves it when writing the hidden manifest', async () => {
    const root = createMemRoot();
    const note = makeNote({ id: 'a1a1a1a1-0000-4000-8000-0000000000a3' });
    await writeRawFile(root, 'Sample.md', 'legacy body');
    await writeRawFile(root, 'manifest.json', JSON.stringify({
      version: 1,
      notes: { 'Sample.md': { id: note.id, createdAt: note.createdAt, source: 'noa' } },
    }));

    const scan = await scanDirectory(asFsHandle(root), []);
    expect(scan.notes.map((n) => n.id)).toEqual([note.id]);

    const legacyManifest = await readFileText(root, 'manifest.json');
    await writeNote(asFsHandle(root), note, []);
    expect(resolvePath(root, '.noa/manifest.json')?.kind).toBe('file');
    expect(await readFileText(root, 'manifest.json')).toBe(legacyManifest);
  });

  it('ignores dot-directories like .noa during scans', async () => {
    const root = createMemRoot();
    await writeRawFile(root, '.noa/not-a-note.md', 'internal');

    const { notes, folders } = await scanDirectory(asFsHandle(root), []);

    expect(notes).toHaveLength(0);
    expect(folders).toHaveLength(0);
  });

  it('treats a root README.md as a normal note like Obsidian does', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'README.md', 'vault readme');

    const { notes } = await scanDirectory(asFsHandle(root), []);
    expect(notes.map((n) => n.title)).toEqual(['README']);

    const stats = await scanNoteFileStats(asFsHandle(root));
    expect([...stats.keys()]).toEqual(['README.md']);
  });
});

describe('vault origin marking and write guard', () => {
  it('marks scanned notes and folders as vault-origin', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'Projects/Idea.md', 'body');

    const { notes, folders } = await scanDirectory(asFsHandle(root), []);

    expect(notes[0].origin).toBe('vault');
    expect(notes[0].vaultPath).toBe('Projects/Idea.md');
    expect(folders.every((folder) => folder.origin === 'vault')).toBe(true);
  });

  it('marks newly-discovered vault folders as vault-origin', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'Fresh/Note.md', 'body');

    const { folders } = await scanDirectory(asFsHandle(root), []);

    expect(folders.length).toBeGreaterThan(0);
    expect(folders.every((folder) => folder.origin === 'vault')).toBe(true);
  });

  it('refuses to write a note that is not vault-origin (defense in depth)', async () => {
    const root = createMemRoot();
    // A Noa-owned note (no origin marker) must never reach the vault, even if a
    // stray caller invokes writeNote directly.
    const noaNote = makeNote({ id: 'noa-only', origin: undefined, content: 'private' });

    const result = await writeNote(asFsHandle(root), noaNote, []);

    expect(result).toBeNull();
    expect(resolvePath(root, 'Sample.md')).toBeNull();
    expect(resolvePath(root, '.noa/manifest.json')).toBeNull();
  });

  it('refuses to write a vault note into a Noa-owned folder', async () => {
    const root = createMemRoot();
    const note = makeNote({ folder: 'local-folder' });
    const localFolders = [{ id: 'local-folder', name: 'Private', source: 'noa' as const }];

    const result = await writeNote(asFsHandle(root), note, localFolders);

    expect(result).toBeNull();
    expect(resolvePath(root, 'Private/Sample.md')).toBeNull();
    expect(resolvePath(root, '.noa/manifest.json')).toBeNull();
  });

  it('refuses a structural move from the vault into a Noa-owned folder', async () => {
    const root = createMemRoot();
    const note = makeNote({ content: 'stay in vault' });
    await writeNote(asFsHandle(root), note, []);
    const localFolders = [{ id: 'local-folder', name: 'Private', source: 'noa' as const }];

    await syncNoteMove(
      asFsHandle(root),
      note,
      { ...note, folder: 'local-folder' },
      localFolders,
    );

    expect(await readFileText(root, 'Sample.md')).toBe('stay in vault');
    expect(resolvePath(root, 'Private/Sample.md')).toBeNull();
  });

  it('does not move a stale cache row over an external content edit', async () => {
    const root = createMemRoot();
    const sourceFolder = { id: 'source', name: 'Source', source: 'obsidian-import' as const, origin: 'vault' as const };
    const targetFolder = { id: 'target', name: 'Target', source: 'obsidian-import' as const, origin: 'vault' as const };
    const folders = [sourceFolder, targetFolder];
    const note = makeNote({ folder: sourceFolder.id, content: 'common base' });
    await writeNote(asFsHandle(root), note, folders);
    await writeRawFile(root, 'Source/Sample.md', 'external edit');

    await expect(syncNoteMove(
      asFsHandle(root),
      note,
      { ...note, folder: targetFolder.id },
      folders,
    )).rejects.toThrow('Vault conflict');

    expect(await readFileText(root, 'Source/Sample.md')).toBe('external edit');
    expect(resolvePath(root, 'Target/Sample.md')).toBeNull();
    expect(listPaths(root).filter(path => path.includes('Noa conflict'))).toEqual([]);
  });

  it('uses the retained update baseline when a failed edit is followed by a move', async () => {
    const root = createMemRoot();
    const sourceFolder = { id: 'source', name: 'Source', source: 'obsidian-import' as const, origin: 'vault' as const };
    const targetFolder = { id: 'target', name: 'Target', source: 'obsidian-import' as const, origin: 'vault' as const };
    const folders = [sourceFolder, targetFolder];
    const note = makeNote({ folder: sourceFolder.id, content: 'common base' });
    await writeNote(asFsHandle(root), note, folders);
    const file = resolvePath(root, 'Source/Sample.md');
    expect(file?.kind).toBe('file');
    const fileHandle = file as NonNullable<typeof file> & {
      createWritable: () => Promise<unknown>;
    };
    const createWritable = fileHandle.createWritable.bind(fileHandle);
    fileHandle.createWritable = async () => {
      throw new DOMException('blocked', 'NotAllowedError');
    };

    await expect(syncNoteUpdate(asFsHandle(root), note, 'local edit', folders))
      .rejects.toThrow();
    fileHandle.createWritable = createWritable;

    await syncNoteMove(
      asFsHandle(root),
      { ...note, content: 'local edit', vaultDirty: true },
      { ...note, content: 'local edit', folder: targetFolder.id, vaultDirty: true },
      folders,
    );

    expect(resolvePath(root, 'Source/Sample.md')).toBeNull();
    expect(await readFileText(root, 'Target/Sample.md')).toBe('local edit');
    expect(listPaths(root).filter((path) => path.includes('Noa conflict'))).toEqual([]);
  });

  it('ignores a stale manifest entry whose file was deleted outside Noa', async () => {
    const root = createMemRoot();
    await writeRawFile(root, '.noa/manifest.json', JSON.stringify({
      version: 1,
      notes: { 'Sample.md': { id: 'deleted-note', createdAt: '2026-04-09T12:00:00.000Z', source: 'noa' } },
    }));

    await writeNote(asFsHandle(root), makeNote({ source: 'noa', content: 'body' }), []);

    expect(listPaths(root).filter((path) => path.endsWith('.md'))).toEqual(['Sample.md']);
  });

  it('keeps writing an existing suffixed file instead of duplicating it at the preferred name', async () => {
    const root = createMemRoot();
    const note = makeNote({ id: '0af93cb9-0000-4000-8000-000000000000', source: 'noa', content: 'body' });
    await writeRawFile(root, '.noa/manifest.json', JSON.stringify({
      version: 1,
      notes: { 'Sample_0af93cb9.md': { id: note.id, createdAt: note.createdAt, source: 'noa' } },
    }));
    await writeRawFile(root, 'Sample_0af93cb9.md', 'body');

    await writeNote(asFsHandle(root), { ...note, content: 'edited' }, []);

    expect(listPaths(root).filter((path) => path.endsWith('.md'))).toEqual(['Sample_0af93cb9.md']);
    expect(await readFileText(root, 'Sample_0af93cb9.md')).toBe('edited');
  });

  it('uses vaultId rather than the namespaced cache id for disk identity', async () => {
    const root = createMemRoot();
    const note = makeNote({
      id: 'vault:shared-id',
      vaultId: 'shared-id',
      source: 'noa',
      content: 'body',
    });

    await writeNote(asFsHandle(root), note, []);

    expect(await readFileText(root, 'Sample.md')).toBe('body');
    const manifest = JSON.parse((await readFileText(root, '.noa/manifest.json')) ?? '{}');
    expect(manifest.notes['Sample.md']?.id).toBe('shared-id');
  });
});

describe('vault files stay untouched on first connect', () => {
  it('carries exact non-canonical bytes into the first edit baseline', async () => {
    const root = createMemRoot();
    const originalText = [
      '---\r\n',
      `id: ${makeNote().id}\r\n`,
      'createdAt: 2026-04-09T12:00:00.000Z\r\n',
      'noaSource: noa\r\n',
      '---\r\n',
      'body from disk',
    ].join('');
    await writeRawFile(root, 'Exact.md', originalText);

    const { notes } = await scanDirectory(asFsHandle(root), []);
    expect(notes[0].vaultBaseText).toBe(originalText);

    await syncNoteUpdate(asFsHandle(root), notes[0], 'edited body', []);

    expect(await readFileText(root, 'Exact.md')).toContain('edited body');
    expect(listPaths(root).filter((path) => path.includes('Noa conflict'))).toEqual([]);
  });

  it('registers a manifest entry without rewriting a byte-identical obsidian file', async () => {
    const root = createMemRoot();
    const original = [
      '---',
      'id: 20240101',
      'links: [projects/alpha]',
      'aliases:',
      '  - Alpha',
      '---',
      'Body with ![[ spaced embed ]] and [[Other Note]]',
    ].join('\n');
    await writeRawFile(root, 'Alpha.md', original);
    await new Promise((r) => setTimeout(r, 10));

    const { notes } = await scanDirectory(asFsHandle(root), []);
    expect(notes).toHaveLength(1);
    const fileBefore = await (resolvePath(root, 'Alpha.md') as { getFile(): Promise<File> }).getFile();

    const written = await writeNote(asFsHandle(root), notes[0], []);

    expect(await readFileText(root, 'Alpha.md')).toBe(original);
    const fileAfter = await (resolvePath(root, 'Alpha.md') as { getFile(): Promise<File> }).getFile();
    expect(fileAfter.lastModified).toBe(fileBefore.lastModified);
    expect(written?.path).toBe('Alpha.md');
    const manifest = JSON.parse((await readFileText(root, '.noa/manifest.json')) ?? '{}');
    expect(manifest.notes['Alpha.md']?.id).toBe(notes[0].id);
  });

  it('keeps CRLF files byte-identical through scan and write-back', async () => {
    const root = createMemRoot();
    const original = '---\r\ntitle: Keep\r\ncreated: 2026-04-05\r\n---\r\nline one\r\nline two';
    await writeRawFile(root, 'Windows.md', original);

    const { notes } = await scanDirectory(asFsHandle(root), []);
    await writeNote(asFsHandle(root), notes[0], []);

    expect(await readFileText(root, 'Windows.md')).toBe(original);
  });

  it('preserves a UTF-8 BOM through a byte-preserving rename', async () => {
    const root = createMemRoot();
    const original = '\uFEFF# Sample\r\n\r\nBody\r\n';
    await writeRawFile(root, 'Sample.md', original);
    const { notes, folders } = await scanDirectory(asFsHandle(root), []);

    expect(notes[0].content).not.toContain('\uFEFF');
    expect(notes[0].vaultBaseText).toBe(original);

    await syncNoteRename(asFsHandle(root), notes[0], 'Renamed', folders);

    const renamed = resolvePath(root, 'Renamed.md');
    expect(renamed?.kind).toBe('file');
    const file = await (renamed as unknown as { getFile(): Promise<File> }).getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it('preserves a UTF-8 BOM when a structural dirty snapshot is recovered', async () => {
    const root = createMemRoot();
    const original = '\uFEFF# Sample\r\n\r\nBody\r\n';
    await writeRawFile(root, 'Sample.md', original);
    const { notes, folders } = await scanDirectory(asFsHandle(root), []);

    const conflict = await syncVaultNoteSnapshot(asFsHandle(root), {
      ...notes[0],
      title: 'Renamed',
      vaultDirty: true,
    }, folders);

    expect(conflict).toBeNull();
    const renamed = resolvePath(root, 'Renamed.md');
    expect(renamed?.kind).toBe('file');
    const file = await (renamed as unknown as { getFile(): Promise<File> }).getFile();
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it('keeps the exact local BOM payload while a structural conflict is paused', async () => {
    const root = createMemRoot();
    const original = '\uFEFF# Sample\r\n\r\nBody\r\n';
    await writeRawFile(root, 'Sample.md', original);
    const { notes, folders } = await scanDirectory(asFsHandle(root), []);
    await writeRawFile(root, 'Sample.md', 'external edit');
    const error = await syncNoteRename(asFsHandle(root), notes[0], 'Renamed', folders).catch(error => error);
    expect(error.pending.note.vaultBaseText).toBe(original);
    expect(await readFileText(root, 'Sample.md')).toBe('external edit');
    expect(listPaths(root).filter(path => path.endsWith('.md'))).toEqual(['Sample.md']);
  });



  it('keeps one-line CRLF frontmatter byte-identical through scan and write-back', async () => {
    const root = createMemRoot();
    const original = '---\r\ntitle: Keep\r\n---\r\nbody';
    await writeRawFile(root, 'Windows.md', original);

    const { notes } = await scanDirectory(asFsHandle(root), []);
    await writeNote(asFsHandle(root), notes[0], []);

    expect(await readFileText(root, 'Windows.md')).toBe(original);
  });

  it('does not adopt a user frontmatter id: as note identity', async () => {
    const root = createMemRoot();
    const withUserId = (body: string) => ['---', 'id: 123', '---', body].join('\n');
    await writeRawFile(root, 'One.md', withUserId('one'));
    await writeRawFile(root, 'Two.md', withUserId('two'));

    const { notes } = await scanDirectory(asFsHandle(root), []);

    // A user's own id: field (common in Zettelkasten templates) must not become
    // the note id — template-duplicated ids would collapse distinct notes.
    expect(notes).toHaveLength(2);
    expect(notes.every((n) => n.id !== '123')).toBe(true);
    expect(new Set(notes.map((n) => n.id)).size).toBe(2);
  });
});

describe('scan title collision-suffix stripping', () => {
  it('strips the suffix only when it mirrors the owning note id', async () => {
    const root = createMemRoot();
    const noteA = makeNote({ id: 'a1a1a1a1-0000-4000-8000-000000000001', content: 'note A' });
    const noteB = makeNote({ id: 'b2b2b2b2-0000-4000-8000-000000000002', content: 'note B' });
    await writeNote(asFsHandle(root), noteA, []);
    await writeNote(asFsHandle(root), noteB, []); // collision → Sample_b2b2b2b2.md

    const { notes } = await scanDirectory(asFsHandle(root), []);

    expect(notes.map((n) => n.title).sort()).toEqual(['Sample', 'Sample']);
  });

  it('keeps date-like suffixes in user filenames', async () => {
    const root = createMemRoot();
    await writeRawFile(root, 'journal_20240115.md', 'daily entry');

    const { notes } = await scanDirectory(asFsHandle(root), []);

    expect(notes[0].title).toBe('journal_20240115');
  });

  it('round-trips collision suffixes for non-UUID vault ids', async () => {
    const root = createMemRoot();
    const noteA = makeNote({ id: 'restored-note-a', content: 'note A' });
    const noteB = makeNote({ id: 'restored-note-b', content: 'note B' });
    await writeNote(asFsHandle(root), noteA, []);
    await writeNote(asFsHandle(root), noteB, []);

    const { notes } = await scanDirectory(asFsHandle(root), []);

    expect(notes.map((note) => note.title).sort()).toEqual(['Sample', 'Sample']);
  });
});

describe('writeNote churn avoidance', () => {
  it('keeps mtime of note file and manifest when nothing changed', async () => {
    const root = createMemRoot();
    const n = makeNote({ id: 'a1a1a1a1-0000-4000-8000-0000000000c7', source: 'noa' as const });

    const first = await writeNote(asFsHandle(root), n, []);
    const manifestBefore = await (resolvePath(root, '.noa/manifest.json') as { getFile(): Promise<File> }).getFile();
    await new Promise((r) => setTimeout(r, 10));

    const second = await writeNote(asFsHandle(root), n, []);
    const manifestAfter = await (resolvePath(root, '.noa/manifest.json') as { getFile(): Promise<File> }).getFile();

    expect(second?.path).toBe(first?.path);
    expect(second?.lastModified).toBe(first?.lastModified);
    expect(manifestAfter.lastModified).toBe(manifestBefore.lastModified);
  });
});
