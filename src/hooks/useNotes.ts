import { useState, useEffect, useCallback, useRef, type MutableRefObject } from 'react';
import { STORAGE_KEYS } from '../constants/storageKeys';
import { fromStorageError } from '../lib/appErrors';
import {
  inferAttachmentMimeType,
} from '../lib/attachmentUtils';
import { normalizeAndValidateNotes } from '../lib/dataIntegrity';
import { recordErrorSnapshot } from '../lib/errorSnapshots';
import { serializeNoteForVault } from '../lib/fileSystemStorage';
import { tagsFromProperties } from '../lib/frontmatterProperties';
import { clearRescuedNotes, mergeRescuedNotes, parkRescuedNotes, peekRescuedNotes, peekRescuedPendingDeletes, setRescuedPendingDeletes, unparkRescuedNote } from '../lib/importRescue';
import { sortNotesByRecent } from '../lib/noteSort';
import { buildLinkIndex, extractLinks, extractTags, linksFromProperties, nextAvailableTitle, recomputeLinkRefsForNotes, recomputeLinkRefsForSubset, resolveLinkTarget, rewriteWikiLinkTarget, rewriteWikiLinkTitle } from '../lib/noteUtils';
import { addRecentNoteId, loadRecentNoteIds, saveRecentNoteIds } from '../lib/recentNotes';
import { lsGet, lsGetJson, lsSet } from '../lib/safeLocalStorage';
import { storage } from '../lib/storage';
import { toggleTaskInNoteContent } from '../lib/taskParser';
import { builtinTemplates, applyTemplate, formatDate } from '../lib/templates';
import { matchesVaultSyncedExpectation } from '../lib/vaultImportReconciliation';
import { buildRenamedFolderList, computeFolderIdsToDelete } from '../lib/vaultOps';
import { buildWelcomeNotes, createWelcomeFolder, WELCOME_NOTE_ID } from '../lib/welcomeNotes';
import { pickInitialActiveNoteId, VAULT_ROOT_FOLDER_ID } from '../lib/workspaceOwnership';
import {
  AppSettings,
  Attachment,
  Folder,
  GlobalTask,
  Note,
  NoteSnapshot,
  VaultSyncedNoteExpectation,
} from '../types';
import { useDailyNotes } from './useDailyNotes';
import { useNoteImport, type LoadErrorState } from './useNoteImport';

const LAST_ACTIVE_NOTE_KEY = STORAGE_KEYS.LAST_ACTIVE_NOTE;
const MAX_SAVE_INTERVAL_MS = 2_000;
const MAX_SNAPSHOT_INTERVAL_MS = 5 * 60_000; // 5 minutes
/** useTabs persists the strip; null when it never has (or the value is unreadable). */
function readSavedOpenTabIds(): string[] | null {
  const ids = lsGetJson<unknown>(STORAGE_KEYS.OPEN_TABS);
  return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ids : null;
}

function markVaultDirty(note: Note, previous: Note): Note {
  if (note.origin !== 'vault') return note;
  if (previous.vaultDirty) {
    return previous.vaultBaseText === undefined
      ? { ...note, vaultDirty: true }
      : { ...note, vaultDirty: true, vaultBaseText: previous.vaultBaseText };
  }
  return {
    ...note,
    vaultDirty: true,
    vaultBaseText: previous.vaultBaseText ?? serializeNoteForVault(previous),
  };
}

export function useNotes(settings?: AppSettings, vaultWorkspaceRef?: MutableRefObject<boolean>) {
  const [isLoaded, setIsLoaded] = useState(false);
  const [loadError, setLoadError] = useState<LoadErrorState | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [workspaceName, setWorkspaceName] = useState('Default Workspace');
  const [folders, setFolders] = useState<Folder[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [activeNoteId, setActiveNoteId] = useState('');
  const [recentNoteIds, setRecentNoteIds] = useState<string[]>(loadRecentNoteIds);
  const isDataReady = isLoaded && loadError === null;
  const [workspaceRevision, setWorkspaceRevision] = useState(0);

  // Per-note save and snapshot timers (snapshot: 30s idle, 5min forced)
  const saveTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const snapshotTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // When each note's pending snapshot window opened (for max-interval enforcement)
  const snapshotFirstScheduled = useRef<Map<string, number>>(new Map());

  // Latest notes, read by debounced callbacks to avoid stale closures.
  const notesRef = useRef<Note[]>([]);
  useEffect(() => { notesRef.current = notes; }, [notes]);

  const foldersRef = useRef(folders);
  useEffect(() => { foldersRef.current = folders; }, [folders]);
  // When each note's unsaved typing began, so that typing without a pause is still saved every few seconds.
  const saveFirstScheduled = useRef<Map<string, number>>(new Map());
  const folderWriteQueue = useRef(Promise.resolve());
  const queueFolderWrite = useCallback((write: () => Promise<void>) => {
    const pending = folderWriteQueue.current.then(write);
    folderWriteQueue.current = pending.catch(() => {});
    return pending;
  }, []);

  const deletedNotesRef = useRef(new Map<string, Note>());
  const workspaceRevisionRef = useRef(0);
  const getRetainedAttachmentIds = useCallback(() => new Set(
    [...deletedNotesRef.current.values()].flatMap((note) => (note.attachments ?? []).map((attachment) => attachment.id)),
  ), []);

  // Import mutex: while a vault/backup import is running, debounceSave defers
  // its writes into a queue instead of firing timers. This prevents:
  //  (1) concurrent writes to the same note from user edits and import batch
  //  (2) user edits made during import being silently overwritten when
  //      handleImportData calls setNotes(withRefs) at the end.
  // Deferred notes are flushed and rescued after the import transaction.
  const isImportingRef = useRef(false);
  const deferredSavesRef = useRef<Map<string, Note>>(new Map());
  const activeNoteWrites = useRef(new Set<Promise<void>>());
  const pendingSingleDeletes = useRef(new Set<string>());
  const pendingSingleDeleteNeedsSave = useRef(new Set<string>());
  // Track whether a note being deleted needs a save if its deletion fails.
  const deletingFolderNotes = useRef(new Map<string, boolean>());
  const writeNote = useCallback(async (note: Note) => {
    if (pendingSingleDeletes.current.has(note.id)) {
      pendingSingleDeleteNeedsSave.current.add(note.id);
      return false;
    }
    if (deletingFolderNotes.current.has(note.id)) {
      deletingFolderNotes.current.set(note.id, true);
      return false;
    }
    const write = storage.saveNote(note);
    activeNoteWrites.current.add(write);
    try { await write; }
    finally { activeNoteWrites.current.delete(write); }
    return true;
  }, []);

  const scheduleSnapshot = useCallback((note: Note) => {
    const noteId = note.id;
    const existing = snapshotTimers.current.get(noteId);

    if (!snapshotFirstScheduled.current.has(noteId)) {
      snapshotFirstScheduled.current.set(noteId, Date.now());
    }

    const firstScheduledAt = snapshotFirstScheduled.current.get(noteId)!;
    const elapsed = Date.now() - firstScheduledAt;
    const delay = Math.max(0, Math.min(30_000, MAX_SNAPSHOT_INTERVAL_MS - elapsed));

    if (existing) clearTimeout(existing);
    const t = setTimeout(async () => {
      // Release the timer before storage I/O, so a new edit owns a fresh window.
      snapshotTimers.current.delete(noteId);
      snapshotFirstScheduled.current.delete(noteId);
      const latest = notesRef.current.find(n => n.id === noteId) ?? note;
      const snapshot: NoteSnapshot = {
        noteId: latest.id,
        content: latest.content,
        title: latest.title,
        savedAt: new Date().toISOString(),
      };
      try {
        await storage.saveSnapshot(snapshot);
        await storage.pruneSnapshots(latest.id);
      } catch {
        // Snapshot failure is non-fatal, ignore silently
      }
    }, delay);
    snapshotTimers.current.set(noteId, t);
  }, []);

  const debounceSave = useCallback((note: Note) => {
    const noteId = note.id;
    if (deletingFolderNotes.current.has(noteId)) {
      deletingFolderNotes.current.set(noteId, true);
      return;
    }
    // During an import, queue the latest version instead of scheduling a write (see isImportingRef).
    if (isImportingRef.current) {
      deferredSavesRef.current.set(noteId, note);
      return;
    }
    const existing = saveTimers.current.get(noteId);
    if (existing) clearTimeout(existing);
    else saveFirstScheduled.current.delete(noteId);
    const firstScheduledAt = saveFirstScheduled.current.get(noteId) ?? Date.now();
    saveFirstScheduled.current.set(noteId, firstScheduledAt);
    const t = setTimeout(async () => {
      saveFirstScheduled.current.delete(noteId);
      // Prefer the ref so an older closure never overwrites newer content.
      const latest = notesRef.current.find(n => n.id === noteId) ?? note;
      try {
        if (await writeNote(latest)) {
          if (notesRef.current.find(n => n.id === noteId) === latest) unparkRescuedNote(noteId);
          scheduleSnapshot(latest);
        }
      } catch {
        const current = notesRef.current.find(n => n.id === noteId);
        if (current) parkRescuedNotes([current]);
        setSaveError('Failed to save note. Storage may be full.');
        // Snapshots live in a separate store; preserving the edit there keeps
        // it recoverable even when the primary note write keeps failing.
        try {
          await storage.saveSnapshot({
            noteId: latest.id,
            content: latest.content,
            title: latest.title,
            savedAt: new Date().toISOString(),
          });
          await storage.pruneSnapshots(latest.id);
        } catch { /* both stores failed; error already surfaced */ }
      }
      if (saveTimers.current.get(noteId) === t) saveTimers.current.delete(noteId);
    }, Math.max(0, Math.min(500, firstScheduledAt + MAX_SAVE_INTERVAL_MS - Date.now())));
    saveTimers.current.set(noteId, t);
  }, [scheduleSnapshot, writeNote]);

  const sameStringArray = useCallback((a: string[] = [], b: string[] = []) => {
    if (a.length !== b.length) return false;
    return a.every((value, index) => value === b[index]);
  }, []);

  const collectNotesWithChangedLinkRefs = useCallback((nextNotes: Note[], previousNotes: Note[]): Note[] => {
    const previousById = new Map(previousNotes.map((note) => [note.id, note]));
    return nextNotes.filter((note) => {
      const previous = previousById.get(note.id);
      if (!previous) return true;
      return !sameStringArray(previous.linkRefs ?? [], note.linkRefs ?? []);
    });
  }, [sameStringArray]);

  const syncLinkRefs = useCallback((nextNotes: Note[], previousNotes?: Note[], changedIds?: Set<string>, foldersOverride?: Folder[]) => {
    // Folder names participate in [[folder/Note]] resolution; the override lets
    // folder-mutating handlers recompute against the not-yet-committed list.
    const activeFolders = foldersOverride ?? foldersRef.current;
    const withRefs = changedIds
      ? recomputeLinkRefsForSubset(nextNotes, changedIds, activeFolders)
      : recomputeLinkRefsForNotes(nextNotes, activeFolders);
    if (!previousNotes) return withRefs;
    const previousById = new Map(previousNotes.map((note) => [note.id, note]));
    withRefs.forEach((note) => {
      const previous = previousById.get(note.id);
      if (!previous || !sameStringArray(previous.linkRefs ?? [], note.linkRefs ?? [])) {
        debounceSave(note);
      }
    });
    return withRefs;
  }, [debounceSave, sameStringArray]);

  // Guards flushAllPendingSaves, which awaits writes sequentially and may outlive the mount.
  const isMountedRef = useRef(true);

  /* eslint-disable react-hooks/exhaustive-deps */
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      saveTimers.current.forEach(t => clearTimeout(t));
      saveTimers.current.clear();
      snapshotTimers.current.forEach(t => clearTimeout(t));
      snapshotTimers.current.clear();
      snapshotFirstScheduled.current.clear();
    };
  }, []);
  /* eslint-enable react-hooks/exhaustive-deps */

  const getIsImporting = useCallback(() => isImportingRef.current, []);

  const flushAllPendingSaves = useCallback(async (_currentNotes?: Note[], beforeClose = false) => {
    if (beforeClose && isImportingRef.current) {
      setSaveError('Import is still running. Wait for it to finish before closing Noa.');
      throw new Error('Import is still running');
    }
    await Promise.allSettled([...activeNoteWrites.current]);
    // Snapshot pending ids and their notes before awaiting, so a late debounceSave can't race the loop.
    const pending = new Set([
      ...saveTimers.current.keys(),
      ...peekRescuedNotes().map(note => note.id),
    ]);
    const notesToFlush: Note[] = [];
    for (const id of pending) {
      clearTimeout(saveTimers.current.get(id));
      saveTimers.current.delete(id);
      const note = notesRef.current.find(n => n.id === id);
      if (note) notesToFlush.push(note);
    }
    // Unload cannot await IndexedDB; retain a synchronous recovery copy first.
    parkRescuedNotes(notesToFlush);
    let failed = false;
    for (const note of notesToFlush) {
      // Abort if unmounted mid-flush: cleanup already cleared timers.
      if (!isMountedRef.current) return;
      try {
        if (await writeNote(note) && notesRef.current.find(n => n.id === note.id) === note) {
          unparkRescuedNote(note.id);
        }
      } catch {
        failed = true;
        const latest = notesRef.current.find(n => n.id === note.id);
        if (!latest) continue;
        const rescued = parkRescuedNotes([latest]);
        setSaveError(rescued
          ? 'Failed to save note. Edits were set aside for recovery; save again to retry.'
          : 'Failed to save note. Copy your text before closing Noa.');
        try {
          await storage.saveSnapshot({ noteId: latest.id, title: latest.title,
            content: latest.content, savedAt: new Date().toISOString() });
          await storage.pruneSnapshots(latest.id);
        } catch { /* rescue copy and error reporting already handled above */ }
      }
    }
    if (beforeClose) {
      if (failed) throw new Error('Notes could not be saved');
      if (
        isImportingRef.current
        || saveTimers.current.size > 0
        || activeNoteWrites.current.size > 0
        || peekRescuedNotes().some(note => notesRef.current.some(current => current.id === note.id))
      ) {
        await flushAllPendingSaves(undefined, true);
      }
    }
  }, [writeNote]);

  const flushOnPageHide = useCallback(() => {
    // The browser can unload before a pending IndexedDB operation settles.
    const pending = new Map(deferredSavesRef.current);
    for (const note of notesRef.current) {
      if (saveTimers.current.has(note.id) && !pending.has(note.id)) pending.set(note.id, note);
    }
    parkRescuedNotes([...pending.values()].filter(note =>
      !pendingSingleDeletes.current.has(note.id) && !deletingFolderNotes.current.has(note.id)));
    if (!isImportingRef.current) void flushAllPendingSaves();
  }, [flushAllPendingSaves]);

  const applyEmptyWorkspace = useCallback(async (name: string) => {
    deletedNotesRef.current.clear();
    storage.retainedAttachmentIds = getRetainedAttachmentIds();
    workspaceRevisionRef.current += 1;
    deletingFolderNotes.current.clear();
    setWorkspaceRevision(workspaceRevisionRef.current);
    const initialFolders = [
      { id: 'diary', name: 'diaries', source: 'noa' as const },
      { id: 'essay', name: 'essays', source: 'noa' as const },
    ];
    setFolders(initialFolders);
    setNotes([]);
    setWorkspaceName(name);
    setActiveNoteId('');
    await storage.saveFolders(initialFolders);
    await storage.saveWorkspaceName(name);
  }, [getRetainedAttachmentIds]);

  // Bootstrap effect reads these via ref to avoid re-running when their
  // identities change (they depend on debounceSave, which changes every render).
  const syncLinkRefsRef = useRef(syncLinkRefs);
  const collectChangedRef = useRef(collectNotesWithChangedLinkRefs);
  useEffect(() => { syncLinkRefsRef.current = syncLinkRefs; }, [syncLinkRefs]);
  useEffect(() => { collectChangedRef.current = collectNotesWithChangedLinkRefs; }, [collectNotesWithChangedLinkRefs]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const loadData = async () => {
      try {
        await storage.verifyAccess();
        await storage.migrateFromLocalStorage();
        await storage.migrateToPerNoteStorage();

        const [savedWorkspace, savedFolders, savedNotes] = await Promise.all([
          storage.getWorkspaceName(),
          storage.getFolders(),
          storage.getNotes(),
        ]);

        if (signal.aborted) return;

        if (savedWorkspace) setWorkspaceName(savedWorkspace);

        const loadedFolders: Folder[] = savedFolders !== null
          ? savedFolders
          : [
            { id: 'diary', name: 'diaries', source: 'noa' },
            { id: 'essay', name: 'essays', source: 'noa' }
          ];
        setFolders(loadedFolders);

        // Edits an import could not write to IndexedDB, parked in localStorage.
        // Read before the empty check: if that same failure left the store
        // empty, these are the only surviving copy of the user's text and must
        // not be passed over in favour of the welcome note.
        const rescued = peekRescuedNotes();
        const pendingDeletes = peekRescuedPendingDeletes();

        if ((savedNotes && savedNotes.length > 0) || rescued.length > 0) {
          // Trusted path (our own cache): keep vault origin so mirror rows keep write-through.
          const { notes: normalized, report } = normalizeAndValidateNotes(savedNotes ?? [], { preserveVaultMetadata: true });
          if (!report.ok) {
            throw new Error(
              report.issues.find((issue) => issue.level === 'error')?.message ??
              'Data integrity check failed while loading notes.',
            );
          }
          const withRescued = mergeRescuedNotes(normalized, rescued, pendingDeletes);
          // foldersRef hasn't committed yet at this point — pass the loaded
          // folders explicitly or [[folder/Note]] path links resolve against [].
          const withRefs = syncLinkRefsRef.current(withRescued, undefined, undefined, loadedFolders);
          const persistById = new Map(
            collectChangedRef.current(withRefs, withRescued).map((note) => [note.id, note]),
          );
          // Rescued edits live only in localStorage until this write lands; force-persist them.
          const rescuedIds = new Set(rescued.map((note) => note.id));
          for (const note of withRefs) {
            if (rescuedIds.has(note.id)) persistById.set(note.id, note);
          }
          if (persistById.size > 0) {
            await storage.saveNotes(Array.from(persistById.values()));
          }
          const sorted = sortNotesByRecent(withRefs);
          setNotes(sorted);
          setActiveNoteId(pickInitialActiveNoteId(sorted, loadedFolders, lsGet(LAST_ACTIVE_NOTE_KEY), readSavedOpenTabIds()));
        } else if (savedFolders !== null) {
          setNotes([]);
          setActiveNoteId('');
        } else {
          const welcomeFolder = createWelcomeFolder();
          const welcomeNotes = buildWelcomeNotes(welcomeFolder.id);
          const dailyFolderId = crypto.randomUUID();
          const dateFormat = 'YYYY-MM-DD';
          const todayStr = formatDate(dateFormat);
          const dailyTemplate = builtinTemplates.find(t => t.id === 'daily') ?? builtinTemplates[0];
          const dailyNote: Note = {
            id: crypto.randomUUID(),
            title: todayStr,
            content: applyTemplate(dailyTemplate, todayStr, dateFormat),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            folder: dailyFolderId,
            tags: ['daily'],
            links: [],
            linkRefs: [],
            source: 'noa',
          };
          const initialFolders = [
            welcomeFolder,
            { id: 'diary', name: 'diaries', source: 'noa' as const },
            { id: 'essay', name: 'essays', source: 'noa' as const },
            { id: dailyFolderId, name: 'Daily Notes', source: 'noa' as const }
          ];
          const initialNotes = syncLinkRefsRef.current([...welcomeNotes, dailyNote], undefined, undefined, initialFolders);
          setFolders(initialFolders);
          setNotes(initialNotes);
          setActiveNoteId(WELCOME_NOTE_ID);
          await storage.saveFolders(initialFolders);
          await storage.saveNotes(initialNotes);
        }
        if (rescued.length > 0 || pendingDeletes.size > 0) clearRescuedNotes();
        setLoadError(null);
      } catch (error) {
        if (signal.aborted) return;
        const appError = fromStorageError(error);
        setLoadError({ code: appError.code, message: appError.userMessage });
        recordErrorSnapshot({
          at: new Date().toISOString(),
          operation: 'app_bootstrap',
          code: appError.code,
          message: appError.rawMessage || appError.userMessage,
          suggestedAction: appError.suggestedAction,
        });
      } finally {
        if (!signal.aborted) setIsLoaded(true);
      }
    };
    loadData();
    return () => { controller.abort(); };
  }, [loadAttempt]);

  useEffect(() => {
    if (!isDataReady) return;
    const t = setTimeout(() => storage.saveWorkspaceName(workspaceName), 500);
    return () => clearTimeout(t);
  }, [workspaceName, isDataReady]);

  useEffect(() => {
    if (!isDataReady) return;
    const revision = workspaceRevisionRef.current;
    const t = setTimeout(() => {
      void queueFolderWrite(async () => {
        if (revision === workspaceRevisionRef.current) await storage.saveFolders(foldersRef.current);
      });
    }, 500);
    return () => clearTimeout(t);
  }, [folders, isDataReady, queueFolderWrite]);

  const handleUpdateNote = useCallback((id: string, content: string) => {
    const updatedAt = new Date().toISOString();
    const updateTarget = (note: Note) => markVaultDirty({
      ...note,
      content,
      updatedAt,
      // Obsidian notes own their tags via frontmatter; don't re-derive from body
      ...(note.source === 'obsidian-import'
        ? {}
        : { links: extractLinks(content), tags: extractTags(content) }),
    }, note);

    // Update notesRef synchronously: React may defer the updater, and an overlapping save must not persist stale content.
    const eagerPrevious = notesRef.current;
    const eagerCurrent = eagerPrevious.find((note) => note.id === id);
    const eagerNext = eagerCurrent ? updateTarget(eagerCurrent) : undefined;
    if (eagerCurrent && eagerNext) {
      const eagerUpdated = eagerPrevious.map((note) => note.id === id ? eagerNext : note);
      notesRef.current = sameStringArray(eagerCurrent.links ?? [], eagerNext.links ?? [])
        ? eagerUpdated
        : recomputeLinkRefsForSubset(eagerUpdated, new Set([id]), foldersRef.current);
    }

    setNotes(prev => {
      let nextNote: Note | undefined;
      let prevLinks: string[] | undefined;
      const updated = prev.map(n => {
        if (n.id !== id) return n;
        prevLinks = n.links;
        nextNote = n === eagerCurrent && eagerNext ? eagerNext : updateTarget(n);
        return nextNote;
      });
      if (!nextNote) return prev;
      // Unchanged wikilink set can't alter any linkRefs; skip the rebuild on this per-keystroke path.
      if (sameStringArray(prevLinks ?? [], nextNote.links ?? [])) {
        debounceSave(nextNote);
        return updated;
      }
      const withRefs = syncLinkRefs(updated, prev, new Set([id]));
      const note = withRefs.find(n => n.id === id);
      if (note) debounceSave(note);
      return withRefs;
    });
  }, [debounceSave, syncLinkRefs, sameStringArray]);

  // Vault/imported notes keep frontmatter out of band; the `tags` property owns imported notes' tags.
  const handleUpdateFrontmatter = useCallback((id: string, rawFrontmatter: string | undefined): Note | undefined => {
    const current = notesRef.current.find((note) => note.id === id);
    if (!current) return undefined;
    const patchFor = (note: Note) => {
      if (note.source !== 'obsidian-import') return { rawFrontmatter };
      const previousPropertyLinks = new Set(linksFromProperties(note.rawFrontmatter ?? ''));
      const nextPropertyLinks = linksFromProperties(rawFrontmatter ?? '');
      const bodyLinks = new Set(extractLinks(note.content));
      return {
        rawFrontmatter,
        links: [...new Set([
          ...note.links.filter((target) => !previousPropertyLinks.has(target) || bodyLinks.has(target)),
          ...nextPropertyLinks,
        ])],
        tags: tagsFromProperties(rawFrontmatter ?? ''),
      };
    };
    const next = markVaultDirty({ ...current, ...patchFor(current), updatedAt: new Date().toISOString() }, current);
    const eagerUpdated = notesRef.current.map((note) => note.id === id ? next : note);
    const eagerWithRefs = syncLinkRefs(eagerUpdated, notesRef.current, new Set([id]));
    notesRef.current = eagerWithRefs;
    setNotes(prev => {
      const updated = prev.map((note) => note.id === id
        ? markVaultDirty({ ...note, ...patchFor(note), updatedAt: next.updatedAt }, note)
        : note);
      const withRefs = syncLinkRefs(updated, prev, new Set([id]));
      const updatedNote = withRefs.find((note) => note.id === id);
      if (updatedNote) debounceSave(updatedNote);
      return withRefs;
    });
    return eagerWithRefs.find((note) => note.id === id);
  }, [debounceSave, syncLinkRefs]);

  const handleSaveNote = useCallback((note: Note, update?: (current: Note) => Note) => {
    setNotes(prev => {
      const previous = prev.find((item) => item.id === note.id);
      if (update && !previous) return prev;
      const nextNote = markVaultDirty({ ...(update ? update(previous!) : note), updatedAt: new Date().toISOString() }, previous ?? note);
      const updated = prev.map(n => n.id === note.id ? nextNote : n);
      debounceSave(nextNote);
      return updated;
    });
  }, [debounceSave]);

  const handleRenameNote = useCallback((id: string, newTitle: string) => {
    setNotes(prev => {
      const oldNote = prev.find(n => n.id === id);
      if (!oldNote) return prev;
      const oldTitle = oldNote.title;
      const linkIndex = buildLinkIndex(prev, foldersRef.current);
      // Sanitize newTitle so embedded "]]", "|" or "#" cannot break wiki-link syntax.
      const safeNewTitle = newTitle
        .replace(/\]\]/g, '] ]')
        .replace(/\|/g, ' ')
        .replace(/#/g, ' ');
      const updated = prev.map(n => {
        const isRenamed = n.id === id;
        // Link-text rewriting is a Noa-owned convenience. Never mutate vault
        // file content as a side effect of a rename: Obsidian owns those files,
        // and cross-domain links are intentionally resolution-only.
        const canRewrite = oldNote.origin !== 'vault' && n.origin !== 'vault';
        const shouldRewrite = (target: string) => resolveLinkTarget(target, linkIndex, n.folder) === id;
        const updatedContent = canRewrite
          ? rewriteWikiLinkTitle(n.content, oldTitle, safeNewTitle, shouldRewrite)
          : n.content;
        const updatedRawFrontmatter = canRewrite && n.source === 'obsidian-import' && n.rawFrontmatter !== undefined
          ? rewriteWikiLinkTitle(n.rawFrontmatter, oldTitle, safeNewTitle, shouldRewrite)
          : n.rawFrontmatter;
        let nextLinks = n.links;
        if (canRewrite && n.source === 'obsidian-import') {
          nextLinks = n.links.map((target) => shouldRewrite(target)
            ? rewriteWikiLinkTarget(target, oldTitle, safeNewTitle)
            : target);
        }
        const linksChanged = nextLinks.some((target, index) => target !== n.links[index]);
        if (updatedContent === n.content && updatedRawFrontmatter === n.rawFrontmatter && !linksChanged) {
          return isRenamed ? markVaultDirty({ ...n, title: newTitle, updatedAt: new Date().toISOString() }, n) : n;
        }
        // For native notes, re-extract links from the rewritten content. For
        // Obsidian-imported notes, preserve frontmatter-owned links and update
        // only targets that resolved to the renamed note.
        if (n.source !== 'obsidian-import') nextLinks = extractLinks(updatedContent);
        const rewritten = {
          ...n,
          content: updatedContent,
          links: nextLinks,
          ...(n.rawFrontmatter === undefined ? {} : { rawFrontmatter: updatedRawFrontmatter }),
          updatedAt: new Date().toISOString(),
        };
        // The renamed note's own [[OldTitle]] self-links follow the rename too, as in Obsidian.
        return isRenamed ? markVaultDirty({ ...rewritten, title: newTitle }, n) : rewritten;
      });
      // syncLinkRefs separately saves notes whose linkRefs changed.
      const prevById = new Map(prev.map(n => [n.id, n]));
      updated.forEach(n => {
        const p = prevById.get(n.id);
        if (!p || n.updatedAt !== p.updatedAt) debounceSave(n);
      });
      const withRefs = syncLinkRefs(updated, prev);
      return withRefs;
    });
  }, [debounceSave, syncLinkRefs]);

  const setActiveNoteIdWithRecent = useCallback((id: string) => {
    setActiveNoteId(id);
    if (!id) return;
    lsSet(LAST_ACTIVE_NOTE_KEY, id);
    setRecentNoteIds(prev => {
      const next = addRecentNoteId(prev, id);
      saveRecentNoteIds(next);
      return next;
    });
  }, []); // addRecentNoteId / saveRecentNoteIds are module-level pure functions, not reactive

  const handleCreateNote = useCallback((folderId: string, initialContent: string = '', title?: string) => {
    const targetFolder = folders.find((folder) => folder.id === folderId);
    // A note created inside a vault folder is vault-owned from the start; the
    // caller writes its file through the normal vault update path.
    const atVaultRoot = folderId === VAULT_ROOT_FOLDER_ID;
    const inVault = atVaultRoot || targetFolder?.origin === 'vault';
    const noteFolder = atVaultRoot ? '' : folderId;
    const newNote: Note = {
      id: crypto.randomUUID(),
      // Number default titles ("New Note 1") against every stored note: links
      // resolve by title over all rows (see syncLinkRefs), so a duplicate could
      // take over an existing [[New Note]] link. The global set is a superset of
      // the vault folder's file names, so the vault writer never needs an id suffix.
      // An explicit title (an unresolved [[link]]) is kept exactly, or the link
      // would never resolve to the note it just created.
      title: title ?? nextAvailableTitle('New Note', notesRef.current.map((n) => n.title)),
      content: initialContent,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      folder: noteFolder,
      tags: extractTags(initialContent),
      links: extractLinks(initialContent),
      linkRefs: [],
      source: 'noa',
      ...(inVault ? { origin: 'vault' as const, vaultDirty: true } : {}),
    };
    if (inVault) newNote.vaultBaseText = serializeNoteForVault(newNote);
    // Eager, so a second create before the next render sees this title as taken.
    notesRef.current = [...notesRef.current, newNote];
    setNotes(prev => {
      const next = syncLinkRefs([...prev, newNote], prev);
      // syncLinkRefs schedules the new row through debounceSave, including the import mutex.
      notesRef.current = next;
      return next;
    });
    setActiveNoteIdWithRecent(newNote.id);
    return newNote.id;
  }, [folders, setActiveNoteIdWithRecent, syncLinkRefs]);

  const handleDuplicateNote = useCallback((id: string) => {
    const source = notesRef.current.find((note) => note.id === id);
    // A vault row is a live cache of a disk file; a copy would have no file behind it.
    if (!source || source.origin === 'vault') return undefined;
    const now = new Date().toISOString();
    const copy: Note = {
      id: crypto.randomUUID(),
      title: `${source.title || 'Untitled'} copy`,
      content: source.content,
      createdAt: now,
      updatedAt: now,
      folder: source.folder,
      tags: [...source.tags],
      links: [...source.links],
      linkRefs: [],
      source: source.source,
      attachments: source.attachments ? [...source.attachments] : undefined,
      rawFrontmatter: source.rawFrontmatter,
      frontmatterEol: source.frontmatterEol,
    };
    setNotes(prev => {
      return syncLinkRefs([...prev, copy], prev);
    });
    setActiveNoteIdWithRecent(copy.id);
    return copy.id;
  }, [setActiveNoteIdWithRecent, syncLinkRefs]);

  const handleMoveNote = useCallback((id: string, folderId: string) => {
    setNotes(prev => {
      const target = prev.find((note) => note.id === id);
      if (!target || target.folder === folderId) return prev;
      const noteIsVault = target.origin === 'vault';
      if (folderId) {
        const targetFolder = folders.find((folder) => folder.id === folderId);
        if (!targetFolder) return prev;
        if ((targetFolder.origin === 'vault') !== noteIsVault) return prev;
      }
      const nextNote = markVaultDirty({ ...target, folder: folderId, updatedAt: new Date().toISOString() }, target);
      const updated = prev.map((note) => (note.id === id ? nextNote : note));
      void writeNote(nextNote).catch(() => {
        parkRescuedNotes([notesRef.current.find(note => note.id === id) ?? nextNote]);
        setSaveError('Failed to move note. Storage may be full.');
      });
      // Full recompute: moving a note between folders changes which
      // [[folder/Note]] path links resolve in OTHER notes, not just this one.
      return syncLinkRefs(updated, prev);
    });
  }, [folders, syncLinkRefs, writeNote]);

  const handleImportNote = useCallback(async (title: string, content: string, folderId: string = 'diary', attachmentFile?: File | null) => {
    const targetFolder = folders.find((folder) => folder.id === folderId);
    if (targetFolder?.origin === 'vault') {
      setSaveError('Cannot import files directly into the connected vault.');
      return;
    }
    const newNote: Note = {
      id: crypto.randomUUID(),
      title,
      content,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      folder: folderId,
      tags: extractTags(content),
      links: extractLinks(content),
      linkRefs: [],
      source: 'noa',
    };

    if (!attachmentFile) {
      let created: Note = newNote;
      setNotes(prev => {
        const next = syncLinkRefs([...prev, newNote], prev);
        created = next.find((n) => n.id === newNote.id) ?? newNote;
        return next;
      });
      try {
        await storage.saveNote(created);
      } catch {
        setSaveError('Failed to save note. Storage may be full.');
        return;
      }
      setActiveNoteIdWithRecent(newNote.id);
      return;
    }

    void (async () => {
      const attachmentId = crypto.randomUUID();
      const mimeType = inferAttachmentMimeType(attachmentFile);
      const attachment: Attachment = {
        id: attachmentId,
        noteId: newNote.id,
        filename: attachmentFile.name,
        mimeType,
        size: attachmentFile.size,
        createdAt: new Date().toISOString(),
        vaultPath: `attachments/${newNote.id}/${attachmentId}-${attachmentFile.name}`,
      };
      const noteWithAttachment: Note = {
        ...newNote,
        content: content || (mimeType.startsWith('image/') ? `![[attachments/${newNote.id}/${attachmentId}-${attachmentFile.name}]]` : `Attached file: ${attachmentFile.name}`),
        attachments: [attachment],
      };
      try {
        // Complete all storage ops before updating state — prevents note appearing then disappearing on error
        await storage.saveAttachmentBlob(attachmentId, attachmentFile);
        await storage.saveNote(noteWithAttachment);
        setNotes(prev => syncLinkRefs([...prev, noteWithAttachment], prev));
        setActiveNoteIdWithRecent(noteWithAttachment.id);
      } catch {
        // Rollback blob if it was saved before note save failed
        try { await storage.deleteAttachmentBlob(attachmentId); } catch { /* best effort */ }
        setSaveError('Failed to save attachment. Storage may be full.');
      }
    })();
  }, [folders, setActiveNoteIdWithRecent, syncLinkRefs]);

  const handleNavigateToNoteById = useCallback((id: string) => {
    setActiveNoteIdWithRecent(id);
  }, [setActiveNoteIdWithRecent]);

  const handleNavigateToNote = useCallback((title: string) => {
    // Always read from notesRef so we see the latest state even during rapid updates.
    const existing = notesRef.current.find(n => n.title === title);
    if (existing) {
      setActiveNoteIdWithRecent(existing.id);
      return;
    }
    const newNote: Note = {
      id: crypto.randomUUID(),
      title,
      content: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      folder: foldersRef.current.find(
        (folder) => folder.origin !== 'vault' && (folder.source ?? 'noa') === 'noa',
      )?.id ?? 'diary',
      tags: [],
      links: [],
      linkRefs: [],
      source: 'noa',
    };
    // Resolve the id inside the updater (StrictMode may run it twice; trust the latest prev).
    const resolvedRef = { id: newNote.id };
    setNotes(prev => {
      // Reuse an existing same-title note. On a StrictMode re-run the collision is newNote
      // itself; return prev untouched to avoid redundant debounceSaves.
      const collision = prev.find(n => n.title === title);
      if (collision) {
        resolvedRef.id = collision.id;
        return prev;
      }
      resolvedRef.id = newNote.id;
      return syncLinkRefs([...prev, newNote], prev);
    });
    // Read the final id from the updater — guaranteed set synchronously inside setNotes.
    setActiveNoteIdWithRecent(resolvedRef.id);
  }, [notesRef, setActiveNoteIdWithRecent, syncLinkRefs, foldersRef]);


  const getUndoableNotes = useCallback((deleted: Note[]) => deleted
    .map((note) => deletedNotesRef.current.get(note.id))
    .filter((note): note is Note => Boolean(note)), []);

  const discardDeletedNotes = useCallback((deleted: Note[]) => {
    for (const note of deleted) deletedNotesRef.current.delete(note.id);
    storage.retainedAttachmentIds = getRetainedAttachmentIds();
    const candidateIds = new Set(deleted.flatMap((note) => (note.attachments ?? []).map((attachment) => attachment.id)));
    if (candidateIds.size === 0 || isImportingRef.current) return;
    const validIds = getRetainedAttachmentIds();
    for (const note of notesRef.current) for (const attachment of note.attachments ?? []) validIds.add(attachment.id);
    void storage.pruneOrphanedAttachments(validIds, candidateIds).catch(() => {});
  }, [getRetainedAttachmentIds]);

  const handleDeleteNote = useCallback(async (id: string): Promise<boolean> => {
    if (isImportingRef.current || pendingSingleDeletes.current.has(id) || deletingFolderNotes.current.has(id)) return false;
    const note = notesRef.current.find((item) => item.id === id);
    const revision = workspaceRevisionRef.current;
    pendingSingleDeletes.current.add(id);
    if (saveTimers.current.has(id)) pendingSingleDeleteNeedsSave.current.add(id);
    setRescuedPendingDeletes([id], true);
    try {
      const pendingWrites = Promise.allSettled([...activeNoteWrites.current]);
      const deleting = pendingWrites.then(() => storage.deleteNote(id));
      activeNoteWrites.current.add(deleting);
      try { await deleting; }
      finally { activeNoteWrites.current.delete(deleting); }
    } catch {
      setRescuedPendingDeletes([id], false);
      const needsSave = pendingSingleDeleteNeedsSave.current.delete(id);
      setSaveError('Failed to delete note.');
      if (needsSave) {
        const latest = notesRef.current.find((item) => item.id === id);
        if (latest) debounceSave(latest);
      }
      return false;
    } finally {
      pendingSingleDeletes.current.delete(id);
    }
    pendingSingleDeleteNeedsSave.current.delete(id);
    if (revision !== workspaceRevisionRef.current) return false;
    if (note && note.origin !== 'vault') {
      deletedNotesRef.current.set(id, note);
      storage.retainedAttachmentIds = getRetainedAttachmentIds();
    }
    // A deliberately deleted note must not resurface from the import rescue
    // parking lot on next launch.
    unparkRescuedNote(id);
    setRescuedPendingDeletes([id], false);
    // Cancel pending save/snapshot so the note can't be re-written after deletion.
    const pending = saveTimers.current.get(id);
    if (pending) {
      clearTimeout(pending);
      saveTimers.current.delete(id);
    }
    const pendingSnap = snapshotTimers.current.get(id);
    if (pendingSnap) {
      clearTimeout(pendingSnap);
      snapshotTimers.current.delete(id);
      snapshotFirstScheduled.current.delete(id);
    }
    if (note?.origin !== 'vault') void storage.deleteSnapshotsForNote(id).catch(() => {});
    notesRef.current = notesRef.current.filter((item) => item.id !== id);
    setNotes(prev => {
      const next = syncLinkRefs(prev.filter(n => n.id !== id), prev);
      notesRef.current = next;
      return next;
    });
    if (note?.origin === 'vault') discardDeletedNotes([note]);
    setRecentNoteIds(prev => prev.filter(rid => rid !== id));
    return true;
  }, [debounceSave, discardDeletedNotes, getRetainedAttachmentIds, syncLinkRefs]);

  /**
   * Session Undo for the delete notice: put restored notes back into storage and
   * the live list. External vault snapshots and notes still present are skipped.
   */
  const handleRestoreNotes = useCallback(async (restored: Note[], revision = workspaceRevisionRef.current): Promise<Note[]> => {
    if (revision !== workspaceRevisionRef.current || isImportingRef.current) return [];
    const missing = restored.filter((note) => note.origin !== 'vault' && !notesRef.current.some((existing) => existing.id === note.id));
    if (missing.length === 0) return [];
    const saved: Note[] = [];
    try {
      for (const note of missing) {
        if (revision !== workspaceRevisionRef.current || isImportingRef.current) break;
        const restoredNote = note.folder && !foldersRef.current.some((folder) => folder.id === note.folder && folder.origin !== 'vault')
          ? { ...note, folder: '' }
          : note;
        if (await writeNote(restoredNote)) saved.push(restoredNote);
      }
    } catch {
      setSaveError('Failed to restore some deleted notes. Storage may be full.');
    }
    if (saved.length === 0 || revision !== workspaceRevisionRef.current) return [];
    notesRef.current = [...notesRef.current, ...saved.filter((note) => !notesRef.current.some((item) => item.id === note.id))];
    setNotes((prev) => {
      const next = [...prev, ...saved.filter((note) => !prev.some((existing) => existing.id === note.id))];
      const withRefs = syncLinkRefs(next, prev);
      notesRef.current = withRefs;
      return withRefs;
    });
    return saved;
  }, [syncLinkRefs, writeNote]);

  const handleCreateFolder = useCallback((parentFolderId?: string) => {
    const parent = parentFolderId ? folders.find((folder) => folder.id === parentFolderId) : null;
    const inVault = parent?.origin === 'vault' || parentFolderId === VAULT_ROOT_FOLDER_ID;
    const desiredPath = parent ? `${parent.name}/New Folder` : 'New Folder';
    const siblingPrefix = parent ? `${parent.name}/` : '';
    const existingNames = new Set(
      folders.filter((folder) => (folder.origin === 'vault') === inVault).map((folder) => folder.name),
    );

    let nextPath = desiredPath;
    let suffix = 2;
    while (existingNames.has(nextPath)) {
      const leaf = `New Folder ${suffix}`;
      nextPath = parent ? `${siblingPrefix}${leaf}` : leaf;
      suffix += 1;
    }

    const newFolder: Folder = {
      id: crypto.randomUUID(),
      name: nextPath,
      source: 'noa',
      ...(inVault ? { origin: 'vault' as const } : {}),
    };
    setFolders(prev => [...prev, newFolder]);
    return newFolder.name;
  }, [folders]);

  const handleRenameFolder = useCallback(async (id: string, name: string): Promise<void> => {
    const prev = foldersRef.current;
    const target = prev.find((folder) => folder.id === id);
    if (!target) return;
    const oldPath = target.name;
    const nextPath = name.trim() || 'Untitled Folder';
    const nextFolders = buildRenamedFolderList(prev, id, oldPath, nextPath, target.origin === 'vault');
    try {
      // Structural vault recovery uses the persisted folder list to decide
      // whether a prepared rename actually reached local state. Persist it
      // before exposing the mutation or starting the filesystem operation.
      await storage.saveFolders(nextFolders);
    } catch (error) {
      setSaveError('Failed to rename folder. Storage may be full.');
      throw error;
    }
    setFolders(nextFolders);
    // Folder names participate in [[folder/Note]] resolution — refresh refs
    // against the renamed list (foldersRef only updates after commit).
    setNotes(notesPrev => syncLinkRefs(notesPrev, notesPrev, undefined, nextFolders));
  }, [syncLinkRefs]);

  const handleDeleteFolder = useCallback(async (id: string): Promise<{
    deletedNoteIds: string[];
    foldersDeleted: boolean;
  }> => {
    const revision = workspaceRevisionRef.current;
    const currentFolders = foldersRef.current;
    const currentNotes = notesRef.current;
    const folderIdsToDelete = computeFolderIdsToDelete(currentFolders, id);
    const toDelete = currentNotes.filter(n => folderIdsToDelete.has(n.folder));
    if (isImportingRef.current || toDelete.some(note => deletingFolderNotes.current.has(note.id) || pendingSingleDeletes.current.has(note.id))) {
      return { deletedNoteIds: [], foldersDeleted: false };
    }
    const deletingIds = toDelete.map(note => note.id);
    setRescuedPendingDeletes(deletingIds, true);
    const pendingWrites = Promise.allSettled([...activeNoteWrites.current]);
    const results = await Promise.allSettled(
      toDelete.map(async (note) => {
        const { id } = note;
        deletingFolderNotes.current.set(id, saveTimers.current.has(id));
        clearTimeout(saveTimers.current.get(id));
        saveTimers.current.delete(id);
        const deleting = pendingWrites.then(() => storage.deleteNote(id));
        activeNoteWrites.current.add(deleting);
        try {
          await deleting;
          if (revision !== workspaceRevisionRef.current) return id;
          clearTimeout(snapshotTimers.current.get(id));
          snapshotTimers.current.delete(id);
          snapshotFirstScheduled.current.delete(id);
          if (note.origin !== 'vault') void storage.deleteSnapshotsForNote(id).catch(() => {});
          unparkRescuedNote(id);
          return id;
        } catch (error) {
          if (revision === workspaceRevisionRef.current) {
            const needsSave = deletingFolderNotes.current.get(id);
            deletingFolderNotes.current.delete(id);
            if (needsSave) debounceSave(notesRef.current.find(current => current.id === id) ?? note);
          }
          throw error;
        } finally {
          activeNoteWrites.current.delete(deleting);
        }
      })
    );
    if (revision !== workspaceRevisionRef.current) return { deletedNoteIds: [], foldersDeleted: false };
    setRescuedPendingDeletes(deletingIds, false);
    const deletedIds = results
      .filter((result): result is PromiseFulfilledResult<string> => result.status === 'fulfilled')
      .map((result) => result.value);
    const failedCount = results.length - deletedIds.length;
    let foldersDeleted = false;
    if (deletedIds.length > 0 || failedCount === 0) {
      const deletedSet = new Set(deletedIds);
      setRecentNoteIds(prev => prev.filter((noteId) => !deletedSet.has(noteId)));
      // Single setNotes call avoids a redundant syncLinkRefs pass.
      const removeFolders = failedCount === 0;
      setNotes(prev => {
        if (revision !== workspaceRevisionRef.current) return prev;
        const next = syncLinkRefs(
          prev.filter(n => !deletedSet.has(n.id) && !(removeFolders && folderIdsToDelete.has(n.folder))),
          prev,
        );
        notesRef.current = next;
        deletedIds.forEach(noteId => deletingFolderNotes.current.delete(noteId));
        return next;
      });
      if (removeFolders) {
        const removeDeletedFolders = (current: Folder[]) => current.filter(folder => !folderIdsToDelete.has(folder.id));
        try {
          // A prepared folder delete is replayed only when the persisted local
          // folder list proves that the local mutation completed.
          await queueFolderWrite(async () => {
            if (revision !== workspaceRevisionRef.current || isImportingRef.current) return;
            const saving = storage.saveFolders(removeDeletedFolders(foldersRef.current));
            activeNoteWrites.current.add(saving);
            try {
              await saving;
              if (revision !== workspaceRevisionRef.current) return;
              foldersRef.current = removeDeletedFolders(foldersRef.current);
              setFolders(removeDeletedFolders);
              foldersDeleted = true;
            } finally {
              activeNoteWrites.current.delete(saving);
            }
          });
        } catch {
          setSaveError('Notes were deleted, but the folder could not be removed from local storage. Please try again.');
        }
      }
    }
    if (revision !== workspaceRevisionRef.current) return { deletedNoteIds: [], foldersDeleted: false };
    if (failedCount > 0) {
      setSaveError(`Failed to delete ${failedCount} note(s) in folder. Please try again.`);
    }
    if (deletedIds.length > 0) {
      const deletedSet = new Set(deletedIds);
      const remaining = notesRef.current.filter(n => !deletedSet.has(n.id));
      const validIds = new Set(
        remaining.flatMap(n => (n.attachments ?? []).map(a => a.id))
      );
      const candidateIds = new Set(toDelete.filter(n => deletedSet.has(n.id)).flatMap(n => (n.attachments ?? []).map(a => a.id)));
      storage.pruneOrphanedAttachments(validIds, candidateIds).catch(() => {});
    }
    return { deletedNoteIds: deletedIds, foldersDeleted };
  }, [debounceSave, queueFolderWrite, syncLinkRefs]);

  const { handleOpenDailyNote } = useDailyNotes({
    notesRef,
    settings,
    foldersRef,
    setFolders,
    setNotes,
    setActiveNoteIdWithRecent,
    vaultWorkspaceRef,
  });

  const handleToggleTask = useCallback((task: GlobalTask): { noteId: string; content: string } | undefined => {
    const targetNote = notesRef.current.find(n => n.id === task.noteId);
    if (!targetNote) return undefined;
    const { updatedContent, updated: didUpdate } = toggleTaskInNoteContent(targetNote.content, task);
    if (!didUpdate) return undefined;
    const updatedAt = new Date().toISOString();
    const applyToggle = (current: Note[]) => {
      const updated = current.map(n =>
        n.id === task.noteId
          ? markVaultDirty({ ...n, content: updatedContent, updatedAt,
              ...(n.source === 'obsidian-import' ? {} : { links: extractLinks(updatedContent), tags: extractTags(updatedContent) }) }, n)
          : n
      );
      return syncLinkRefs(updated, current, new Set([task.noteId]));
    };
    const eager = applyToggle(notesRef.current);
    notesRef.current = eager;
    const updatedNote = eager.find(n => n.id === task.noteId);
    if (updatedNote) debounceSave(updatedNote);
    setNotes(prev => {
      const next = applyToggle(prev);
      notesRef.current = next;
      return next;
    });
    // Returned so the caller can write the toggle through to the vault —
    // storage-only mutations get reverted by the next disk-authoritative scan.
    return { noteId: task.noteId, content: updatedContent };
  }, [debounceSave, syncLinkRefs]);

  const onWorkspaceReplaced = useCallback(() => {
    deletedNotesRef.current.clear();
    storage.retainedAttachmentIds = getRetainedAttachmentIds();
    workspaceRevisionRef.current += 1;
    deletingFolderNotes.current.clear();
    setWorkspaceRevision(workspaceRevisionRef.current);
    saveTimers.current.forEach(clearTimeout);
    saveTimers.current.clear();
    snapshotTimers.current.forEach(clearTimeout);
    snapshotTimers.current.clear();
    snapshotFirstScheduled.current.clear();
    void storage.clearHistory().catch(() => setSaveError('Could not clear old note history.'));
    setActiveNoteId('');
    setRecentNoteIds([]);
    saveRecentNoteIds([]);
    for (const key of [STORAGE_KEYS.LAST_ACTIVE_NOTE, STORAGE_KEYS.OPEN_TABS, STORAGE_KEYS.DAILY_FOLDER_ID]) {
      try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
    }
  }, [getRetainedAttachmentIds]);

  const { handleImportData, importBackupFromRecovery } = useNoteImport({
    notesRef,
    isImportingRef,
    deferredSavesRef,
    setNotes,
    setFolders,
    setWorkspaceName,
    setSaveError,
    setLoadError,
    syncLinkRefs,
    flushAllPendingSaves,
    onWorkspaceReplaced,
  });

  const retryInitialization = useCallback(() => {
    setIsLoaded(false);
    setLoadError(null);
    setLoadAttempt((v) => v + 1);
  }, []);

  const resetWorkspaceFromRecovery = useCallback(async () => {
    try {
      await storage.clearAll();
      // A deliberate wipe also voids parked import edits — they belong to the
      // workspace that was just erased and must not resurface on next launch.
      clearRescuedNotes();
      await applyEmptyWorkspace('Recovered Workspace');
      setLoadError(null);
    } catch (error) {
      const appError = fromStorageError(error);
      setLoadError({ code: appError.code, message: appError.userMessage });
    }
  }, [applyEmptyWorkspace]);

  const clearWorkspaceAfterDisconnect = useCallback(async (): Promise<string[]> => {
    // Read latest state via refs — otherwise stale closures miss notes/folders
    // the user created right before invoking disconnect.
    const currentFolders = foldersRef.current;
    const currentNotes = notesRef.current;
    const vaultNotes = currentNotes.filter((note) => note.origin === 'vault');
    const vaultNoteIds = new Set(vaultNotes.map((note) => note.id));

    // Disconnect must not cancel pending saves for Noa-owned notes. Only cache
    // rows being removed lose their pending save/snapshot timers.
    for (const noteId of vaultNoteIds) {
      const pendingSave = saveTimers.current.get(noteId);
      if (pendingSave) clearTimeout(pendingSave);
      saveTimers.current.delete(noteId);
      const pendingSnapshot = snapshotTimers.current.get(noteId);
      if (pendingSnapshot) clearTimeout(pendingSnapshot);
      snapshotTimers.current.delete(noteId);
      snapshotFirstScheduled.current.delete(noteId);
    }

    const results = await Promise.allSettled(
      vaultNotes.map(async (note) => {
        if (note.attachments?.length) {
          await storage.deleteAttachmentBlobsByNoteId(note.id, note.attachments, currentNotes);
        }
        await storage.deleteNote(note.id);
        storage.deleteSnapshotsForNote(note.id).catch(() => {});
        return note.id;
      }),
    );

    const deletedNoteIds = results
      .filter((result): result is PromiseFulfilledResult<string> => result.status === 'fulfilled')
      .map((result) => result.value);
    const deletedNoteIdsSet = new Set(deletedNoteIds);
    const failedCount = results.length - deletedNoteIds.length;

    // deleteAttachmentBlobsByNoteId above judges "still referenced" against the
    // pre-deletion snapshot, so a blob shared by two vault notes survives both
    // deletes. Prune against the post-deletion list to catch those orphans.
    const survivingAttachmentIds = new Set(
      currentNotes
        .filter((note) => !deletedNoteIdsSet.has(note.id))
        .flatMap((note) => (note.attachments ?? []).map((a) => a.id)),
    );
    const candidateIds = new Set(vaultNotes.filter(n => deletedNoteIdsSet.has(n.id)).flatMap(n => (n.attachments ?? []).map(a => a.id)));
    storage.pruneOrphanedAttachments(survivingAttachmentIds, candidateIds).catch(() => {});

    const remainingVaultNotes = vaultNotes.filter((note) => !deletedNoteIdsSet.has(note.id));
    const vaultFolders = currentFolders.filter((folder) => folder.origin === 'vault');
    const vaultFolderById = new Map(vaultFolders.map((folder) => [folder.id, folder]));
    const vaultFolderByName = new Map(vaultFolders.map((folder) => [folder.name, folder]));

    const keptVaultFolderIds = new Set<string>();
    for (const note of remainingVaultNotes) {
      const directFolder = vaultFolderById.get(note.folder);
      if (!directFolder) continue;
      const segments = directFolder.name.split('/').filter(Boolean);
      let currentPath = '';
      for (const segment of segments) {
        currentPath = currentPath ? `${currentPath}/${segment}` : segment;
        const matched = vaultFolderByName.get(currentPath);
        if (matched) keptVaultFolderIds.add(matched.id);
      }
    }

    const nextFolders = currentFolders.filter((folder) => {
      if (folder.origin !== 'vault') return true;
      return keptVaultFolderIds.has(folder.id);
    });
    const nextNotes = currentNotes.filter((note) => !deletedNoteIdsSet.has(note.id));

    if (deletedNoteIds.length > 0 || vaultFolders.length > 0) {
      const nextNotesWithRefs = syncLinkRefs(nextNotes, currentNotes, undefined, nextFolders);
      setFolders(nextFolders);
      setNotes(nextNotesWithRefs);
      setRecentNoteIds((prev) => {
        const next = prev.filter((id) => !deletedNoteIdsSet.has(id));
        saveRecentNoteIds(next);
        return next;
      });
      setActiveNoteId((prev) => (prev && deletedNoteIdsSet.has(prev) ? (nextNotesWithRefs[0]?.id ?? '') : prev));
      await storage.saveFolders(nextFolders);
    }

    if (failedCount > 0) {
      const message = 'Failed to remove some vault cache notes. The vault remains connected; retry sync before disconnecting again.';
      setSaveError(message);
      throw new Error(message);
    }

    // Reset workspace name only after every vault cache row was removed. If a
    // delete failed, keeping the vault identity makes the retry path explicit.
    const DEFAULT_WORKSPACE = 'Default Workspace';
    setWorkspaceName(DEFAULT_WORKSPACE);
    await storage.saveWorkspaceName(DEFAULT_WORKSPACE);
    setSaveError(null);
    return deletedNoteIds;
  }, [syncLinkRefs]);

  const restoreSnapshot = useCallback(async (snapshot: NoteSnapshot): Promise<void> => {
    const currentNote = notesRef.current.find(n => n.id === snapshot.noteId);
    if (!currentNote) return;

    // Save current state first so the restore can be undone.
    const beforeSnapshot: NoteSnapshot = {
      noteId: currentNote.id,
      content: currentNote.content,
      title: currentNote.title,
      savedAt: new Date().toISOString(),
    };
    try {
      await storage.saveSnapshot(beforeSnapshot);
      await storage.pruneSnapshots(currentNote.id);
    } catch { /* non-fatal */ }

    // Re-derive links/tags so graph and search stay consistent.
    const restoredAt = new Date().toISOString();
    const applyRestore = (current: Note[]) => {
      const updated = current.map((note) => note.id === currentNote.id
        ? markVaultDirty({
            ...note,
            content: snapshot.content,
            updatedAt: restoredAt,
            ...(note.source === 'obsidian-import'
              ? {}
              : { links: extractLinks(snapshot.content), tags: extractTags(snapshot.content) }),
          }, note)
        : note);
      return syncLinkRefs(updated, current, new Set([currentNote.id]));
    };
    const eager = applyRestore(notesRef.current);
    notesRef.current = eager;
    const restoredNote = eager.find((note) => note.id === currentNote.id);
    setNotes(prev => {
      const next = applyRestore(prev);
      notesRef.current = next;
      return next;
    });
    try {
      if (restoredNote) await writeNote(restoredNote);
    } catch {
      const latest = notesRef.current.find(note => note.id === currentNote.id);
      if (latest) parkRescuedNotes([latest]);
      setSaveError('Failed to save restored note. Storage may be full.');
    }
  }, [syncLinkRefs, writeNote]);

  const markVaultNotesSynced = useCallback((expectations: VaultSyncedNoteExpectation[]) => {
    if (expectations.length === 0) return;
    const expectedById = new Map(expectations.map((expectation) => [expectation.id, expectation]));
    const persistedIds = new Set<string>();
    const acknowledge = (current: Note[]) => current.map((note) => {
        const expectation = expectedById.get(note.id);
        if (!expectation || !note.vaultDirty || !matchesVaultSyncedExpectation(note, expectation)) return note;
        const {
          vaultDirty: _vaultDirty,
          vaultBaseText: _vaultBaseText,
          ...syncedNote
        } = note;
        const confirmedNote = expectation.confirmedVaultBaseText === undefined
          ? syncedNote
          : { ...syncedNote, vaultBaseText: expectation.confirmedVaultBaseText };
        if (!persistedIds.has(note.id)) {
          persistedIds.add(note.id);
          void storage.saveNote(confirmedNote).catch(() => {
            // Keeping a stale dirty marker in IndexedDB is conservative: the next
            // launch rewrites the same note instead of risking data loss.
          });
        }
        return confirmedNote;
      });

    // Update the ref immediately so an authoritative import starting this turn doesn't rebase conflict rows.
    notesRef.current = acknowledge(notesRef.current);
    setNotes((prev) => {
      const next = acknowledge(prev);
      notesRef.current = next;
      return next;
    });
  }, []);

  const advanceVaultNoteBaseline = useCallback(async (id: string, vaultBaseText: string, vaultPath?: string) => {
    let advancedNote: Note | undefined;
    const advance = (current: Note[]) => current.map((note) => {
      if (note.id !== id || note.origin !== 'vault' || !note.vaultDirty) return note;
      const advanced = { ...note, vaultBaseText, ...(vaultPath ? { vaultPath } : {}) };
      advancedNote = advanced;
      return advanced;
    });
    notesRef.current = advance(notesRef.current);
    setNotes((prev) => {
      const next = advance(prev);
      notesRef.current = next;
      return next;
    });
    if (advancedNote) {
      await storage.saveNote(advancedNote).catch(() => {
        // The in-memory baseline still prevents a false conflict this run.
        // A failed cache write remains conservative after restart.
      });
    }
  }, []);

  const getNoteSnapshots = useCallback((noteId: string) => storage.getSnapshots(noteId), []);

  return {
    isLoaded,
    isDataReady,
    loadError,
    saveError,
    setSaveError,
    clearSaveError: () => setSaveError(null),
    flushAllPendingSaves,
    flushOnPageHide,
    workspaceName,
    setWorkspaceName,
    folders,
    notes,
    activeNoteId,
    setActiveNoteId: setActiveNoteIdWithRecent,
    recentNoteIds,
    handleUpdateNote,
    handleSaveNote,
    handleUpdateFrontmatter,
    handleRenameNote,
    handleCreateNote,
    handleDuplicateNote,
    handleMoveNote,
    handleImportNote,
    handleNavigateToNote,
    handleNavigateToNoteById,
    handleDeleteNote,
    handleRestoreNotes,
    getUndoableNotes,
    discardDeletedNotes,
    workspaceRevision,
    handleCreateFolder,
    handleRenameFolder,
    handleDeleteFolder,
    handleOpenDailyNote: handleOpenDailyNote as (targetDate?: string, canCreate?: () => boolean) => { noteId: string; created: boolean } | undefined,
    handleToggleTask,
    handleImportData,
    getIsImporting,
    retryInitialization,
    resetWorkspaceFromRecovery,
    clearWorkspaceAfterDisconnect,
    importBackupFromRecovery,
    getNoteSnapshots,
    restoreSnapshot,
    markVaultNotesSynced,
    advanceVaultNoteBaseline,
  };
}
