import localforage from 'localforage';
import { Note, Folder, Attachment, NoteSnapshot, VaultPendingOperation } from '../types';

const MAX_SNAPSHOTS_PER_NOTE = 60;
// Exponential-decay retention: kept snapshots are spaced at least
// BASE_SPACING_MS × 2^depth apart, so history is dense recently and sparse hours back.
const DECAY_BASE_SPACING_MS = 30_000;

const notesStore = localforage.createInstance({
  name: 'redaction-diary-notes-db',
  storeName: 'notes'
});

const foldersStore = localforage.createInstance({
  name: 'redaction-diary-folders-db',
  storeName: 'folders'
});

const workspaceStore = localforage.createInstance({
  name: 'redaction-diary-workspace-db',
  storeName: 'workspace'
});

const attachmentsStore = localforage.createInstance({
  name: 'redaction-diary-attachments-db',
  storeName: 'attachments'
});

const historyStore = localforage.createInstance({
  name: 'redaction-diary-history-db',
  storeName: 'history'
});

const VAULT_PENDING_OPERATIONS_KEY = 'vault-pending-operations';
let vaultOperationQueue: Promise<void> = Promise.resolve();

function enqueueVaultOperationMutation(task: () => Promise<void>): Promise<void> {
  const result = vaultOperationQueue.then(task);
  vaultOperationQueue = result.catch(() => undefined);
  return result;
}

interface NoteBatchStore {
  getItem<T>(key: string): Promise<T | null>;
  setItem<T>(key: string, value: T): Promise<T>;
  removeItem(key: string): Promise<void>;
}

function notesEqual(a: Note, b: Note): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Sequential batch write with restore-style rollback: a failed write puts every
 * overwritten key back to its previous value (and removes keys that did not
 * exist before), so a failed import can never destroy pre-existing notes.
 * Exported for unit tests; production callers use storage.saveNotes.
 */
export async function saveNotesBatch(
  store: NoteBatchStore,
  notes: Note[],
  previousById?: ReadonlyMap<string, Note>,
): Promise<void> {
  const written: Array<{ id: string; previous: Note | null }> = [];
  try {
    for (const n of notes) {
      const previous = previousById
        ? (previousById.get(n.id) ?? null)
        : await store.getItem<Note>(`note:${n.id}`);
      if (previous && notesEqual(previous, n)) continue;
      await store.setItem(`note:${n.id}`, n);
      written.push({ id: n.id, previous });
    }
  } catch {
    const rollback = await Promise.allSettled(
      written.map(({ id, previous }) =>
        previous ? store.setItem(`note:${id}`, previous) : store.removeItem(`note:${id}`)
      )
    );
    const rollbackFailures = rollback.filter(r => r.status === 'rejected').length;
    if (rollbackFailures > 0) {
      // Partial writes remain; surface explicitly so the user can reset or restore.
      throw new Error(
        `Import failed after writing ${written.length}/${notes.length} notes, and ${rollbackFailures} rollback operation(s) also failed. Storage is in an inconsistent state — please reset the workspace and restore from backup.`
      );
    }
    throw new Error(
      `Import failed after writing ${written.length}/${notes.length} notes (rolled back). Storage may be full.`
    );
  }
}

export const storage = {
  retainedAttachmentIds: new Set<string>(),
  importAttachmentIds: new Set<string>(),
  async verifyAccess(): Promise<void> {
    await workspaceStore.setItem('__healthcheck__', 'ok');
    await workspaceStore.removeItem('__healthcheck__');
  },
  async saveNote(note: Note): Promise<void> {
    await notesStore.setItem(`note:${note.id}`, note);
  },

  async deleteNote(id: string): Promise<void> {
    await notesStore.removeItem(`note:${id}`);
  },

  async getNotes(): Promise<Note[] | null> {
    const notes: Note[] = [];
    await notesStore.iterate<Note, void>((value, key) => {
      if (key.startsWith('note:')) {
        notes.push(value);
      }
    });
    return notes.length > 0 ? notes : null;
  },

  // Sequential so a failed import can roll back without a partial state.
  async saveNotes(notes: Note[], previousById?: ReadonlyMap<string, Note>): Promise<void> {
    return saveNotesBatch(notesStore, notes, previousById);
  },

  async saveWorkspace(notes: Note[], folders?: Folder[], name?: string, checkUnchanged?: () => void, prune = false): Promise<void> {
    const previousNotes = await this.getNotes() ?? [];
    const previousById = new Map(previousNotes.map(note => [note.id, note]));
    const previousFolders = await this.getFolders();
    const previousName = await this.getWorkspaceName();
    const nextIds = new Set(notes.map(note => note.id));
    try {
      await this.saveNotes(notes, previousById);
      if (folders !== undefined) await this.saveFolders(folders);
      if (name !== undefined) await this.saveWorkspaceName(name);
      for (const note of previousNotes) {
        if (prune && !nextIds.has(note.id)) await this.deleteNote(note.id);
      }
      checkUnchanged?.();
    } catch (error) {
      const previousIds = new Set(previousNotes.map(note => note.id));
      const rollback = await Promise.allSettled([
        ...previousNotes.map(note => this.saveNote(note)),
        ...notes.filter(note => !previousIds.has(note.id)).map(note => this.deleteNote(note.id)),
        previousFolders === null ? foldersStore.removeItem('all-folders') : this.saveFolders(previousFolders),
        previousName === null ? workspaceStore.removeItem('workspace-name') : this.saveWorkspaceName(previousName),
      ]);
      if (rollback.some(result => result.status === 'rejected')) {
        throw new Error('Workspace replacement failed and could not be fully rolled back. Restore from backup.');
      }
      throw error;
    }
  },

  async clearHistory(): Promise<void> {
    await historyStore.clear();
  },

  async getFolders(): Promise<Folder[] | null> {
    return foldersStore.getItem<Folder[]>('all-folders');
  },

  async saveFolders(folders: Folder[]): Promise<void> {
    await foldersStore.setItem('all-folders', folders);
  },

  async getWorkspaceName(): Promise<string | null> {
    return workspaceStore.getItem<string>('workspace-name');
  },

  async saveWorkspaceName(name: string): Promise<void> {
    await workspaceStore.setItem('workspace-name', name);
  },

  async getVaultPendingOperations(): Promise<VaultPendingOperation[]> {
    await vaultOperationQueue;
    return (await workspaceStore.getItem<VaultPendingOperation[]>(VAULT_PENDING_OPERATIONS_KEY)) ?? [];
  },

  async upsertVaultPendingOperation(operation: VaultPendingOperation): Promise<void> {
    await this.upsertVaultPendingOperations([operation]);
  },

  async upsertVaultPendingOperations(operations: readonly VaultPendingOperation[]): Promise<void> {
    if (operations.length === 0) return;
    await enqueueVaultOperationMutation(async () => {
      const current = (await workspaceStore.getItem<VaultPendingOperation[]>(VAULT_PENDING_OPERATIONS_KEY)) ?? [];
      const incomingKeys = new Set(operations.map((operation) => operation.key));
      const next = [
        ...current.filter((item) => !incomingKeys.has(item.key)),
        ...operations,
      ];
      await workspaceStore.setItem(VAULT_PENDING_OPERATIONS_KEY, next);
    });
  },

  async removeVaultPendingOperation(key: string): Promise<void> {
    await enqueueVaultOperationMutation(async () => {
      const current = (await workspaceStore.getItem<VaultPendingOperation[]>(VAULT_PENDING_OPERATIONS_KEY)) ?? [];
      const next = current.filter((item) => item.key !== key);
      if (next.length === 0) {
        await workspaceStore.removeItem(VAULT_PENDING_OPERATIONS_KEY);
      } else {
        await workspaceStore.setItem(VAULT_PENDING_OPERATIONS_KEY, next);
      }
    });
  },

  async pruneOrphanedNotes(validIds: string[]): Promise<void> {
    try {
      const validSet = new Set(validIds);
      const keysToDelete: string[] = [];
      await notesStore.iterate<Note, void>((_value, key) => {
        if (key.startsWith('note:')) {
          const id = key.slice(5);
          if (!validSet.has(id)) keysToDelete.push(key);
        }
      });
      // allSettled, not all: one failed removeItem must not strand later orphans,
      // which would resurrect on next load.
      const results = await Promise.allSettled(keysToDelete.map(k => notesStore.removeItem(k)));
      const failed = results.filter(r => r.status === 'rejected').length;
      if (failed > 0) {
        console.error(`[Noa] pruneOrphanedNotes: ${failed}/${keysToDelete.length} deletions failed`);
      }
    } catch (err) {
      console.error('Error pruning orphaned notes:', err);
    }
  },

  async clearAll(): Promise<void> {
    await Promise.all([
      notesStore.clear(),
      foldersStore.clear(),
      workspaceStore.clear(),
      attachmentsStore.clear(),
      historyStore.clear(),
    ]);
  },

  // Attachment Blob storage
  async saveAttachmentBlob(attachmentId: string, blob: Blob): Promise<void> {
    await attachmentsStore.setItem(`blob:${attachmentId}`, blob);
  },

  async getAttachmentBlob(attachmentId: string): Promise<Blob | null> {
    try {
      return await attachmentsStore.getItem<Blob>(`blob:${attachmentId}`);
    } catch {
      return null;
    }
  },

  async deleteAttachmentBlob(attachmentId: string): Promise<void> {
    if (this.retainedAttachmentIds.has(attachmentId) || this.importAttachmentIds.has(attachmentId)) return;
    await attachmentsStore.removeItem(`blob:${attachmentId}`);
  },

  /** Ids of every attachment blob currently in storage (cheap keys() sweep, no blob reads). */
  async listAttachmentBlobIds(): Promise<string[]> {
    const keys = await attachmentsStore.keys();
    return keys.filter((key) => key.startsWith('blob:')).map((key) => key.slice(5));
  },

  async deleteAttachmentBlobsByNoteId(noteId: string, attachments: Attachment[], allNotes?: Note[]): Promise<void> {
    const noteAttachments = attachments.filter(a => a.noteId === noteId);
    // If a full note list is provided, only delete blobs not referenced by other notes.
    const toDelete = allNotes
      ? noteAttachments.filter(att =>
          !allNotes.some(n => n.id !== noteId && n.attachments?.some(a => a.id === att.id))
        )
      : noteAttachments;
    await Promise.allSettled(toDelete.map(a => this.deleteAttachmentBlob(a.id)));
  },

  async pruneOrphanedAttachments(validAttachmentIds: Set<string>, candidateIds: ReadonlySet<string>): Promise<void> {
    // A blob being uploaded may not have a note reference yet. Only consider
    // attachments owned by the notes this operation removed or replaced.
    const toDelete = [...candidateIds].filter(id => !validAttachmentIds.has(id));
    await Promise.all(toDelete.map(id => this.deleteAttachmentBlob(id)));
  },

  // Version history
  async saveSnapshot(snapshot: NoteSnapshot): Promise<void> {
    const key = `history:${snapshot.noteId}:${snapshot.savedAt}`;
    await historyStore.setItem(key, snapshot);
  },

  async getSnapshots(noteId: string): Promise<NoteSnapshot[]> {
    const snapshots: NoteSnapshot[] = [];
    await historyStore.iterate<NoteSnapshot, void>((value) => {
      if (value.noteId === noteId) {
        snapshots.push(value);
      }
    });
    snapshots.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    return snapshots;
  },

  async deleteSnapshot(noteId: string, savedAt: string): Promise<void> {
    await historyStore.removeItem(`history:${noteId}:${savedAt}`);
  },

  // Keep the newest snapshot plus an exponentially-spaced tail, capped at MAX_SNAPSHOTS_PER_NOTE.
  async pruneSnapshots(noteId: string): Promise<void> {
    const snapshots = await this.getSnapshots(noteId);
    if (snapshots.length === 0) return;
    // snapshots are pre-sorted newest-first.
    const kept: NoteSnapshot[] = [snapshots[0]];
    let lastKeptTs = Date.parse(snapshots[0].savedAt);
    let depth = 0;
    for (let i = 1; i < snapshots.length; i++) {
      const ts = Date.parse(snapshots[i].savedAt);
      if (Number.isNaN(ts)) continue;
      const minGap = DECAY_BASE_SPACING_MS * Math.pow(2, depth);
      if (lastKeptTs - ts >= minGap) {
        kept.push(snapshots[i]);
        lastKeptTs = ts;
        depth += 1;
        if (kept.length >= MAX_SNAPSHOTS_PER_NOTE) break;
      }
    }
    const keepSet = new Set(kept.map(s => s.savedAt));
    const toDelete = snapshots.filter(s => !keepSet.has(s.savedAt));
    if (toDelete.length === 0) return;
    await Promise.allSettled(
      toDelete.map(s => historyStore.removeItem(`history:${s.noteId}:${s.savedAt}`))
    );
  },

  async deleteSnapshotsForNote(noteId: string): Promise<void> {
    const keys: string[] = [];
    await historyStore.iterate<NoteSnapshot, void>((value, key) => {
      if (value.noteId === noteId) keys.push(key);
    });
    await Promise.allSettled(keys.map(k => historyStore.removeItem(k)));
  },

  async getStorageEstimate(): Promise<{ usage: number; quota: number } | null> {
    try {
      if (!navigator.storage?.estimate) return null;
      const est = await navigator.storage.estimate();
      if (est.usage == null || est.quota == null) return null;
      return { usage: est.usage, quota: est.quota };
    } catch {
      return null;
    }
  }
};
