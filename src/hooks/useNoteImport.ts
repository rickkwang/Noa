import { useCallback } from 'react';
import type React from 'react';
import { AttachmentImportConflictError, fromImportError, fromStorageError } from '../lib/appErrors';
import {
  findInvalidAttachmentPayload,
  mergeAttachmentPayloads,
  type ImportedNote,
} from '../lib/attachmentUtils';
import { normalizeAndValidateNotes } from '../lib/dataIntegrity';
import { clearRescuedNotes, parkRescuedNotes, STORAGE_STALL_TIMEOUT_MS, withTimeout } from '../lib/importRescue';
import { prepareImportedNotes } from '../lib/importUtils';
import { extractLinks, extractTags } from '../lib/noteUtils';
import { storage } from '../lib/storage';
import { reconcileConcurrentImportEdits } from '../lib/vaultImportReconciliation';
import { stripVaultMetadataFromImportedFolders } from '../lib/workspaceOwnership';
import { AppErrorCode, Folder, Note } from '../types';

export interface LoadErrorState {
  code: AppErrorCode;
  message: string;
}

interface UseNoteImportOptions {
  notesRef: React.RefObject<Note[]>;
  isImportingRef: React.RefObject<boolean>;
  deferredSavesRef: React.RefObject<Map<string, Note>>;
  setNotes: React.Dispatch<React.SetStateAction<Note[]>>;
  setFolders: React.Dispatch<React.SetStateAction<Folder[]>>;
  setWorkspaceName: React.Dispatch<React.SetStateAction<string>>;
  setSaveError: React.Dispatch<React.SetStateAction<string | null>>;
  setLoadError: React.Dispatch<React.SetStateAction<LoadErrorState | null>>;
  syncLinkRefs: (nextNotes: Note[], previousNotes?: Note[], changedIds?: Set<string>, foldersOverride?: Folder[]) => Note[];
  flushAllPendingSaves: () => Promise<void>;
  onWorkspaceReplaced?: () => void;
}

export function useNoteImport({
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
}: UseNoteImportOptions) {
  const handleImportData = useCallback(async (importedNotes: ImportedNote[], importedFolders?: Folder[], newWorkspaceName?: string, shouldPrune = false, deletedNoteIds?: string[], mode: 'workspace' | 'vault' = 'workspace') => {
    const replacing = shouldPrune && mode === 'workspace';
    if (isImportingRef.current) throw new Error('Another import is already running.');
    isImportingRef.current = true;
    const candidateAttachmentIds = new Set(notesRef.current.flatMap(n => (n.attachments ?? []).map(a => a.id)));
    // Writes cannot be cancelled. A slow store must keep the lock until the
    // write/rollback settles, otherwise it can overwrite the next import.
    const stallMessage = 'Import is still waiting for local storage. Keep Noa open until it finishes.';
    let stalled = false;
    const stallNoticeTimer = setTimeout(() => {
      stalled = true;
      setSaveError(stallMessage);
    }, STORAGE_STALL_TIMEOUT_MS);
    const savedAttachmentIds: string[] = [];
    const reusedAttachmentIds = new Set<string>();
    const previousBlobs = new Map<string, Blob>();
    let preexistingBlobIds: ReadonlySet<string> | null = null;
    let committedWorkspace: { notes: Note[]; folders?: Folder[] } | undefined;
    try {
      // Acquire the lock before any I/O; the finally block always drains edits.
      preexistingBlobIds = new Set(await withTimeout(storage.listAttachmentBlobIds(), 'listAttachmentBlobIds'));
      await flushAllPendingSaves();

      const attachmentError = findInvalidAttachmentPayload(importedNotes);
      if (attachmentError) {
        throw new Error(attachmentError);
      }

      const importAttachments = importedNotes.flatMap((note) =>
        (note.attachments ?? [])
          .filter((attachment) => Boolean(attachment.dataBase64))
          .map((attachment) => ({
            id: attachment.id,
            mimeType: attachment.mimeType,
            dataBase64: attachment.dataBase64 as string,
          }))
      );

      // Pre-flight size check: base64 plus the Blob decode peaks near 2× the raw size; reject to avoid OOM on low-RAM devices.
      const IMPORT_TOTAL_RAW_LIMIT = 500 * 1024 * 1024; // 500 MB decoded
      const approxRawBytes = importAttachments.reduce(
        (sum, a) => sum + Math.floor(a.dataBase64.length * 0.75),
        0,
      );
      if (approxRawBytes > IMPORT_TOTAL_RAW_LIMIT) {
        throw new Error(
          `Import rejected: attachments total ~${Math.round(approxRawBytes / 1024 / 1024)}MB exceed the ${IMPORT_TOTAL_RAW_LIMIT / 1024 / 1024}MB safety limit. Split the backup into smaller parts.`,
        );
      }

      const attachmentsToWrite = mode === 'vault' ? importAttachments : [];
      if (mode === 'workspace') {
        const protectedIds = new Set(replacing ? [] : notesRef.current
          .flatMap(note => (note.attachments ?? []).map(attachment => attachment.id)));
        const payloadsById = new Map<string, string>();
        for (const attachment of importAttachments) {
          const { id, dataBase64 } = attachment;
          const earlier = payloadsById.get(id);
          if (earlier !== undefined) {
            if (earlier !== dataBase64 && atob(earlier) !== atob(dataBase64)) throw new AttachmentImportConflictError(id);
            continue;
          }
          payloadsById.set(id, dataBase64);
          if (!replacing && preexistingBlobIds.has(id) && (protectedIds.has(id) || storage.retainedAttachmentIds.has(id))) {
            reusedAttachmentIds.add(id);
            storage.importAttachmentIds.add(id);
            const previous = await storage.getAttachmentBlob(id);
            if (!previous) throw new Error('Could not read an existing attachment before import.');
            const incoming = atob(dataBase64);
            if (previous.size !== incoming.length
              || new Uint8Array(await previous.arrayBuffer()).some((byte, index) => byte !== incoming.charCodeAt(index))) {
              throw new AttachmentImportConflictError(id);
            }
            continue;
          }
          attachmentsToWrite.push(attachment);
        }
      }

      // Smaller batch size reduces peak memory usage for large attachments.
      const ATTACHMENT_BATCH_SIZE = 5;
      for (let i = 0; i < attachmentsToWrite.length; i += ATTACHMENT_BATCH_SIZE) {
        const batch = attachmentsToWrite.slice(i, i + ATTACHMENT_BATCH_SIZE);
        const batchResults = await Promise.allSettled(batch.map(async (attachment) => {
          const binary = atob(attachment.dataBase64);
          const bytes = new Uint8Array(binary.length);
          for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
          const blob = new Blob([bytes], { type: attachment.mimeType || 'application/octet-stream' });
          if (preexistingBlobIds?.has(attachment.id) && !previousBlobs.has(attachment.id)) {
            const previous = await storage.getAttachmentBlob(attachment.id);
            if (!previous) throw new Error('Could not read an existing attachment before import.');
            previousBlobs.set(attachment.id, previous);
          }
          await storage.saveAttachmentBlob(attachment.id, blob);
          return attachment.id;
        }));
        for (const r of batchResults) {
          if (r.status === 'fulfilled') savedAttachmentIds.push(r.value);
        }
        const failure = batchResults.find((result) => result.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
      }

      // Trust the origin marker: untrusted imports have it stripped upstream.
      const { notes: normalizedNotes, report } = normalizeAndValidateNotes(importedNotes, { preserveVaultMetadata: true });
      if (!report.ok) {
        throw new Error(report.issues.find((issue) => issue.level === 'error')?.message ?? 'Import integrity check failed.');
      }
      // On vault prune, rescue Noa-native notes created after mergeScannedNotes' snapshot, or they get deleted.
      // Dirty vault rows rebase over the stale scan; clean rows take the disk version.
      const mergedBase = replacing ? normalizedNotes : reconcileConcurrentImportEdits(
        normalizedNotes,
        notesRef.current,
        deferredSavesRef.current,
        shouldPrune,
        deletedNoteIds,
      );
      const withRefs = syncLinkRefs(mergedBase.map((note) => {
        // Obsidian-imported notes carry their own tags/links from frontmatter;
        // re-extracting from body content would overwrite them with wrong data.
        if ((note.source ?? 'noa') === 'obsidian-import') return note;
        return {
          ...note,
          tags: extractTags(note.content),
          links: extractLinks(note.content),
        };
      // setFolders(importedFolders) only lands after this runs — resolve
      // path links against the incoming folder list, not foldersRef.
      }), undefined, undefined, importedFolders ?? undefined);
      const checkReplacementEdits = () => {
        if (replacing && deferredSavesRef.current.size > 0) {
          throw new Error('Notes changed during replacement. Retry after saving your edits.');
        }
      };
      checkReplacementEdits();
      if (shouldPrune || importedFolders !== undefined || newWorkspaceName !== undefined) {
        await storage.saveWorkspace(withRefs, importedFolders, newWorkspaceName, checkReplacementEdits, shouldPrune);
      } else {
        await storage.saveNotes(withRefs);
      }
      committedWorkspace = { notes: withRefs, folders: importedFolders };
      if (replacing) {
        clearRescuedNotes();
        onWorkspaceReplaced?.();
      }
      if (replacing) notesRef.current = withRefs;
      // 清理孤立附件 Blob（best-effort，非关键路径）.
      // Use withRefs (the final merged state including rescued noa-native notes),
      // not importedNotes — otherwise attachments belonging to rescued local notes
      // would be flagged as orphans and deleted.
      const validIds = new Set(
        withRefs.flatMap((n) => (n.attachments ?? []).map((a) => a.id))
      );
      storage.pruneOrphanedAttachments(validIds, candidateAttachmentIds).catch((err) => {
        console.error('[Noa] Failed to prune orphaned attachments:', err);
      });
      // 所有 storage 写入成功后，更新 React state
      setNotes(withRefs);
      if (importedFolders) setFolders(importedFolders);
      if (newWorkspaceName) setWorkspaceName(newWorkspaceName);
    } catch (error) {
      const existingIds = preexistingBlobIds;
      const createdByThisImport = existingIds === null
        ? []
        : savedAttachmentIds.filter((attachmentId) => !existingIds.has(attachmentId));
      await Promise.allSettled([
        ...createdByThisImport.map((attachmentId) => storage.deleteAttachmentBlob(attachmentId)),
        ...Array.from(previousBlobs, ([id, blob]) => storage.saveAttachmentBlob(id, blob)),
      ]);
      throw error;
    } finally {
      // Flush queued edits BEFORE releasing the lock, or a concurrent debounceSave could overwrite them.
      // Write directly to storage, bypassing the 500ms debounce, since the edits are already seconds old.
      const queued: Note[] = [];
      const unsavedById = new Map<string, Note>();
      let reconciledNotes = committedWorkspace?.notes ?? notesRef.current;
      while (deferredSavesRef.current.size > 0) {
        const pendingById = new Map(deferredSavesRef.current);
        const previousById = new Map(reconciledNotes.map(note => [note.id, note]));
        // A new row can resolve links in imported notes, and imported rows/folders
        // can resolve its own links. Rebuild both directions before persisting.
        reconciledNotes = syncLinkRefs([
          ...reconciledNotes.map(note => pendingById.get(note.id) ?? note),
          ...Array.from(pendingById.values()).filter(note => !previousById.has(note.id)),
        ], undefined, undefined, committedWorkspace?.folders);
        const batch = reconciledNotes.filter(note => {
          if (pendingById.has(note.id)) return true;
          const previousRefs = previousById.get(note.id)?.linkRefs ?? [];
          return previousRefs.length !== note.linkRefs.length
            || previousRefs.some((id, index) => id !== note.linkRefs[index]);
        });
        for (const note of batch) {
          const pending = pendingById.get(note.id);
          if (pending && deferredSavesRef.current.get(note.id) !== pending) continue;
          queued.push(note);
          try {
            await storage.saveNote(note);
            unsavedById.delete(note.id);
          } catch (err) {
            unsavedById.set(note.id, note);
            console.error('[Noa] Failed to flush deferred edit for note:', note.id, err);
          } finally {
            // A newer edit that arrived during this write owns the next batch.
            if (pending && deferredSavesRef.current.get(note.id) === pending) deferredSavesRef.current.delete(note.id);
          }
        }
      }
      const unsaved = Array.from(unsavedById.values());
      if (unsaved.length > 0) {
        const plural = unsaved.length > 1 ? 's' : '';
        // localStorage is a different store from IndexedDB, so it is still
        // reachable in the case that brought us here.
        setSaveError(
          parkRescuedNotes(unsaved)
            ? `Could not save ${unsaved.length} edit${plural} made during import. They have been set aside and will be restored the next time Noa starts.`
            : `Could not save ${unsaved.length} edit${plural} made during import, and they could not be set aside either. Copy your text out of the editor before closing Noa.`,
        );
      }
      // setNotes(withRefs) ran before these edits were queued; re-apply them or state and storage diverge until reload.
      if (queued.length > 0) {
        const queuedById = new Map(queued.map((note) => [note.id, note]));
        setNotes((prev) => {
          const existingIds = new Set(prev.map(note => note.id));
          return [
            ...prev.map((note) => queuedById.get(note.id) ?? note),
            ...Array.from(queuedById.values()).filter(note => !existingIds.has(note.id)),
          ];
        });
      }
      for (const id of reusedAttachmentIds) storage.importAttachmentIds.delete(id);
      clearTimeout(stallNoticeTimer);
      if (stalled) setSaveError(current => current === stallMessage ? null : current);
      isImportingRef.current = false;
    }
  }, [deferredSavesRef, flushAllPendingSaves, isImportingRef, notesRef, setFolders, setNotes, setSaveError, setWorkspaceName, syncLinkRefs, onWorkspaceReplaced]);

  const importBackupFromRecovery = useCallback(async (file: File) => {
    try {
      const content = await file.text();
      let parsed: { notes?: ImportedNote[]; folders?: Folder[]; workspaceName?: string };
      try {
        parsed = JSON.parse(content) as { notes?: ImportedNote[]; folders?: Folder[]; workspaceName?: string };
      } catch {
        const appError = fromImportError('import_invalid_json', 'Error parsing backup file.');
        setLoadError({ code: appError.code, message: appError.userMessage });
        return;
      }
      if (!parsed.notes || !Array.isArray(parsed.notes)) {
        const appError = fromImportError('import_invalid_json', 'Invalid backup file.');
        setLoadError({ code: appError.code, message: appError.userMessage });
        return;
      }
      const rawNotes = parsed.notes as ImportedNote[];
      const { notes: normalizedNotes, report } = normalizeAndValidateNotes(rawNotes);
      if (!report.ok) {
        const appError = fromImportError('import_integrity_failed', 'Invalid backup payload.');
        setLoadError({ code: appError.code, message: appError.userMessage });
        return;
      }

      const rawById = new Map(rawNotes.map((note) => [note.id, note]));
      // prepareImportedNotes re-derives tags/links for noa-native notes only;
      // obsidian-import notes keep their frontmatter-derived values.
      const normalizedWithPayloads: ImportedNote[] = prepareImportedNotes(
        normalizedNotes.map((note) => mergeAttachmentPayloads(note, rawById.get(note.id))),
      );
      const attachmentError = findInvalidAttachmentPayload(normalizedWithPayloads);
      if (attachmentError) {
        setLoadError({ code: 'import_integrity_failed', message: attachmentError });
        return;
      }

      // Same rule as the Settings JSON import: a backup must not carry vault ownership markers.
      const importedFolders = Array.isArray(parsed.folders) ? stripVaultMetadataFromImportedFolders(parsed.folders) : [];
      await handleImportData(normalizedWithPayloads, importedFolders, parsed.workspaceName || 'Recovered Workspace', true);
      storage.clearLegacyLocalStorage();
      setLoadError(null);
    } catch (error) {
      const importErrorCode = error instanceof Error && error.message.startsWith('Attachment payload is invalid')
        ? 'import_integrity_failed'
        : error instanceof Error && error.message === 'Invalid backup payload.'
          ? 'import_integrity_failed'
          : error instanceof Error && error.message === 'Invalid backup file.'
            ? 'import_invalid_json'
            : null;
      const appError = importErrorCode
        ? fromImportError(importErrorCode, importErrorCode === 'import_invalid_json' ? 'Error parsing backup file.' : 'Import integrity check failed.')
        : fromStorageError(error);
      setLoadError({ code: appError.code, message: appError.userMessage });
    }
  }, [handleImportData, setLoadError]);

  return { handleImportData, importBackupFromRecovery };
}
