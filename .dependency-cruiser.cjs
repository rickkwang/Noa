// dependency-cruiser configuration.
//
// AST-level enforcement of the App.tsx / components → hooks → services/lib layering.
// AST resolution catches aliased imports, re-exports and dynamic import(), which a text scan would miss.
//
// Key rules:
//   1. App.tsx must NOT import directly from storage, sync, or data-integrity modules.
//   2. components/ must NOT import localforage, storage.ts, backupDirectoryStorage.ts, or fileSyncService.ts.
//   3. storage.ts is only imported by mutex-aware persistence hooks and fileSyncService.
//   4. lib/ and services/ must not reach back up into hooks/ or components/.
//   5. core/ must stay pure: no UI, hooks, services, localforage, or storage modules.

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  extends: 'dependency-cruiser/configs/recommended',

  forbidden: [
    // ─── App.tsx must go through hooks ───
    {
      name: 'app-shell-must-use-hooks',
      severity: 'error',
      from: { path: '^src/App\\.tsx$' },
      to: {
        path: [
          '^src/lib/fileSystemStorage\\.ts$',
          '^src/lib/dataIntegrity\\.ts$',
          '^src/lib/exportTimestamp\\.ts$',
          '^src/lib/export\\.ts$',
          '^src/lib/storage\\.ts$',
          '^src/lib/backupDirectoryStorage\\.ts$',
          '^src/services/fileSyncService\\.ts$',
          '^src/services/autoBackupService\\.ts$',
        ],
      },
      comment:
        'App.tsx must not import storage/sync/data-integrity modules directly — go through hooks (useNotes, useFileSync, useDataTransfer, useAutoBackup).',
    },

    // ─── Components never touch storage/localforage/fileSyncService directly ───
    {
      name: 'components-no-direct-storage',
      severity: 'error',
      from: { path: '^src/components/' },
      to: {
        path: [
          '^node_modules/localforage/',
          '^src/lib/storage\\.ts$',
          '^src/lib/backupDirectoryStorage\\.ts$',
          '^src/services/fileSyncService\\.ts$',
        ],
      },
      comment:
        'Components must not access localforage, storage.ts, backupDirectoryStorage.ts, or fileSyncService.ts directly — route persistence and sync through domain hooks (useNotes, useFileSync, useAutoBackup).',
    },

    // ─── Storage access is restricted to lib/ and persistence hooks & fileSyncService ───
    {
      name: 'storage-access-owned-by-persistence-hooks',
      severity: 'error',
      from: {
        path: '^src/',
        pathNot: [
          '^src/lib/',
          '^src/hooks/useNotes\\.ts$',
          '^src/hooks/useNoteImport\\.ts$',
          '^src/hooks/useAttachments\\.ts$',
          '^src/hooks/useDataTransfer\\.ts$',
          '^src/hooks/useDailyNotes\\.ts$',
          '^src/hooks/useFileSync\\.ts$',
          '^src/hooks/useStorageEstimate\\.ts$',
          '^src/services/fileSyncService\\.ts$',
        ],
      },
      to: {
        path: '^src/lib/storage\\.ts$',
      },
      comment:
        'Direct storage.ts imports are restricted to mutex-aware persistence hooks (useNotes/useNoteImport/etc.) so note writes cannot bypass debounceSave and the import mutex.',
    },

    // ─── Override recommended's not-to-unresolvable to allow type-only and
    //     dynamic-import virtual modules that the static resolver can't follow. ───
    {
      name: 'not-to-unresolvable',
      severity: 'error',
      from: {},
      to: {
        couldNotResolve: true,
        pathNot: [
          '^vite/client$', // vite ambient type declaration
          '^mdast$', // @types/mdast type-only
          '^hast$', // @types/hast type-only (installed with react-markdown)
          '^mermaid$', // dynamic import('mermaid')
        ],
      },
    },

    // ─── No upward cycles: lib/ must not import from hooks/ or components/ ───
    {
      name: 'lib-no-upward-imports',
      severity: 'error',
      from: { path: '^src/lib/' },
      to: { path: ['^src/hooks/', '^src/components/'] },
      comment:
        'lib/ is the lowest layer; it must not reach back up into hooks/ or components/.',
    },

    // ─── services/ must not import from hooks/ or components/ ───
    {
      name: 'services-no-upward-imports',
      severity: 'error',
      from: { path: '^src/services/' },
      to: { path: ['^src/hooks/', '^src/components/'] },
    },

    // ─── core/ must stay pure: no UI, hooks, services, localforage, or storage I/O ───
    {
      name: 'core-stays-pure',
      severity: 'error',
      from: { path: '^src/core/' },
      to: {
        path: [
          '^src/hooks/',
          '^src/components/',
          '^src/services/',
          '^node_modules/localforage/',
          '^src/lib/storage\\.ts$',
          '^src/lib/fileSystemStorage\\.ts$',
          '^src/lib/backupDirectoryStorage\\.ts$',
        ],
      },
      comment: 'core/ must remain UI- and side-effect-free (no hooks, components, services, localforage, or storage modules).',
    },

    // ─── Orphan modules (not reachable from entry points) ───
    {
      name: 'no-orphans',
      severity: 'warn',
      from: { orphan: true, pathNot: ['^src/types\\.ts$', '^src/types/', '\\.d\\.ts$'] },
    },
  ],

  options: {
    doNotFollow: {
      path: [
        'node_modules',
        '^dist/',
        '^release/',
        '^output/',
        '^\\.worktrees/',
        // Type-only ambient modules — not real runtime dependencies
        '^src/vite-env\\.d\\.ts$',
        '^src/electron-env\\.d\\.ts$',
        '^src/web-apis\\.d\\.ts$',
      ],
    },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.json' },
    enhancedResolveOptions: {
      extensions: ['.ts', '.tsx', '.cjs', '.mjs', '.js', '.jsx'],
    },
    exoticRequireStrings: [],
  },
};
