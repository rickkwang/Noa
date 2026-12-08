# Noa

Local-first Markdown notebook (single-user, single-window; do not design for multi-tab coherence unless asked).

## Domain invariants
- **Ownership vs provenance**: `source === 'obsidian-import'` owns tags/links via frontmatter (never re-extract from body). `origin === 'vault'` is a live disk cache (excluded from backup/export via `selectNoaOwnedWorkspace`).
- **Single workspace**: when a vault is connected, UI must consume `workspaceNotes`/`workspaceFolders` (never raw `notes`/`folders`) and creates target `VAULT_ROOT_FOLDER_ID`.
- **New vault notes**: persist via `syncNoteOnCreate`, never `syncNoteOnUpdate` (missing file triggers external-edit conflict); clear `vaultPath` when duplicating.
- **Refs & links**: read `notesRef`/`foldersRef` inside async/debounced callbacks; call `syncLinkRefs` after title/link mutations.
- **Privacy & desktop**: mark non-active note/folder/tag/vault labels `data-capture-redact`; macOS builds are unsigned (never claim signed); new Electron permissions require `electron/permissionPolicy.cjs` + test.
