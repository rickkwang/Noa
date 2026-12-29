import type { Page } from '@playwright/test';
import type { Folder, Note } from '../../src/types';
import { expect, test } from '../fixtures';

const localNote: Note = { id: 'local', title: 'Local Evidence', content: 'Local body survives Undo', folder: '',
  createdAt: '2026-01-01', updatedAt: '2026-01-01', tags: [], links: [], linkRefs: [] };

async function openWorkspace(page: Page, files: Record<string, string> | null, failDelete = false,
  local: { notes: Note[]; folders: Folder[] } = { notes: [localNote], folders: [] }) {
  await page.addInitScript(() => {
    localStorage.setItem('redaction-storage-notice-seen', '1');
    localStorage.setItem('app-settings', JSON.stringify({ corePlugins: { dailyNotes: false } }));
  });
  await page.route(/\/src\/main\.tsx(?:\?.*)?$/, (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `
      import React from '/node_modules/.vite/deps/react.js';
      import ReactDOM from '/node_modules/.vite/deps/react-dom_client.js';
      import { storage } from '/src/lib/storage.ts';
      import { persistHandle } from '/src/lib/fileSystemStorage.ts';
      import '/src/index.css';
      window.testStorage = storage;
      const files = ${JSON.stringify(files)};
      if (files) {
        const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Audit', { create: true });
        for (const [path, text] of Object.entries(files)) {
          const parts = path.split('/');
          let directory = root;
          for (const part of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(part, { create: true });
          const writable = await (await directory.getFileHandle(parts.at(-1), { create: true })).createWritable();
          await writable.write(text);
          await writable.close();
        }
        await persistHandle(root);
      } else {
        const local = ${JSON.stringify(local)};
        await storage.saveFolders(local.folders);
        for (const note of local.notes) {
          await storage.saveNote(note);
          for (const attachment of note.attachments ?? []) await storage.saveAttachmentBlob(attachment.id, new Blob(['abc']));
        }
        const deleteNote = storage.deleteNote.bind(storage);
        window.originalDeleteNote = deleteNote;
        storage.deleteNote = async (id) => {
          if (${failDelete}) throw new Error('Injected storage failure');
          await new Promise((resolve) => { window.finishDelete = resolve; });
          await deleteNote(id);
        };
      }
      const App = (await import('/src/App.tsx')).default;
      ReactDOM.createRoot(document.getElementById('root')).render(React.createElement(React.StrictMode, null, React.createElement(App)));
    `,
  }));
  await page.goto('/');
}

async function readVaultFile(page: Page, name: string) {
  return page.evaluate(async (filename) => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Audit');
    try { return await (await (await root.getFileHandle(filename)).getFile()).text(); }
    catch (error) { if ((error as DOMException).name === 'NotFoundError') return null; throw error; }
  }, name);
}

test('web reload recovers the newest edit while an earlier save is pending', async ({ page }) => {
  await openWorkspace(page, null);
  await page.getByTestId('sidebar-file-tree').getByText(localNote.title, { exact: true }).click();
  await page.evaluate(() => {
    (window as any).testStorage.saveNote = () => new Promise(resolve => { (window as any).heldSave = resolve; });
  });
  const editor = page.locator('.cm-content');
  await editor.fill('First edit waiting for storage');
  await page.waitForFunction(() => Boolean((window as any).heldSave));
  await editor.fill('Newest edit before reload');
  await page.unroute(/\/src\/main\.tsx(?:\?.*)?$/);
  await page.reload();
  await expect(editor).toContainText('Newest edit before reload');
});

test('web reload does not restore a deleted note whose delete callback is still pending', async ({ page }) => {
  await openWorkspace(page, null);
  const tree = page.getByTestId('sidebar-file-tree');
  await tree.getByText(localNote.title, { exact: true }).click();
  await page.evaluate(() => {
    const probe = window as any;
    probe.testStorage.saveNote = () => new Promise(resolve => { probe.heldSave = resolve; });
    probe.testStorage.deleteNote = async (id: string) => {
      await probe.originalDeleteNote(id);
      probe.deleteCommitted = true;
      await new Promise(() => {});
    };
  });
  await page.locator('.cm-content').fill('Pending edit on deleted note');
  await page.waitForFunction(() => Boolean((window as any).heldSave));
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'visibilityState');
  });
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('noa:rescued-import-edits') ?? '[]')))
    .toEqual([expect.objectContaining({ id: localNote.id })]);
  await tree.getByRole('button', { name: `Delete ${localNote.title}`, exact: true }).click();
  await page.getByText(/You can undo this right after deleting/).locator('..').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.evaluate(() => (window as any).heldSave?.());
  await page.waitForFunction(() => Boolean((window as any).deleteCommitted));
  await page.unroute(/\/src\/main\.tsx(?:\?.*)?$/);
  await page.reload();
  await expect(tree).toBeVisible();
  await expect(tree.getByText(localNote.title, { exact: true })).toHaveCount(0);
});

test('JSON import preserves an existing attachment when an incoming ID collides', async ({ page }) => {
  const attachment = { id: 'shared-id', noteId: localNote.id, filename: 'evidence.txt',
    mimeType: 'text/plain', size: 3, createdAt: localNote.createdAt };
  await openWorkspace(page, null, false, { notes: [{ ...localNote, attachments: [attachment] }], folders: [] });
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Data', exact: true }).click();
  const importAttachment = async (id: string, content: string) => {
    const note = { ...localNote, id, title: id, attachments: [{
      ...attachment, noteId: id, dataBase64: Buffer.from(content).toString('base64'),
    }] };
    await page.locator('input[type=file][accept=".json"]').setInputFiles({
      name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ notes: [note] })),
    });
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  };
  await importAttachment('same attachment', 'abc');
  await expect(page.getByText(/Imported 1 notes/)).toBeVisible();
  await importAttachment('conflicting attachment', 'xyz');
  await expect(page.getByText(/Attachment ID conflict/)).toBeVisible();
  expect(await page.evaluate(async () => {
    const storage = (window as any).testStorage;
    return {
      bytes: await (await storage.getAttachmentBlob('shared-id')).text(),
      ids: (await storage.getNotes()).map((note: Note) => note.id).sort(),
    };
  })).toEqual({ bytes: 'abc', ids: [localNote.id, 'same attachment'] });
});

test('an attachment reused by a pending import survives detaching it from the original note', async ({ page }) => {
  const attachment = { id: 'shared-id', noteId: localNote.id, filename: 'evidence.txt',
    mimeType: 'text/plain', size: 3, createdAt: localNote.createdAt };
  await openWorkspace(page, null, false, { notes: [{ ...localNote, attachments: [attachment] }], folders: [] });
  const tree = page.getByTestId('sidebar-file-tree');
  await tree.getByText(localNote.title, { exact: true }).click();
  await page.getByTitle('Expand Attachments').click();
  await page.evaluate(() => {
    const probe = window as any;
    const read = probe.testStorage.getAttachmentBlob.bind(probe.testStorage);
    probe.testStorage.getAttachmentBlob = async (id: string) => {
      const blob = await read(id);
      if (id === 'shared-id' && !probe.releaseAttachmentRead) {
        await new Promise(resolve => { probe.releaseAttachmentRead = resolve; });
      }
      return blob;
    };
  });
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Data', exact: true }).click();
  const incoming = { ...localNote, id: 'incoming', title: 'Incoming', attachments: [{
    ...attachment, noteId: 'incoming', dataBase64: 'YWJj',
  }] };
  await page.locator('input[type=file][accept=".json"]').setInputFiles({
    name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ notes: [incoming] })),
  });
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.waitForFunction(() => Boolean((window as any).releaseAttachmentRead));
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await page.getByRole('button', { name: '✕', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(page.getByTitle('Insert reference: evidence.txt')).toHaveCount(0);
  await page.evaluate(() => (window as any).releaseAttachmentRead());
  await expect(tree.getByText('Incoming', { exact: true })).toBeVisible();
  expect(await page.evaluate(async () => (await (window as any).testStorage.getAttachmentBlob('shared-id'))?.text())).toBe('abc');
});

test('a slow folder deletion keeps a folder created while the delete waits', async ({ page }) => {
  await openWorkspace(page, null, false, {
    notes: [{ ...localNote, folder: 'trash' }], folders: [{ id: 'trash', name: 'Trash' }],
  });
  const tree = page.getByTestId('sidebar-file-tree');
  await tree.getByText('Trash', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByText(/All notes will be permanently deleted/).locator('../..').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForFunction(() => Boolean((window as any).finishDelete));
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await tree.getByRole('textbox').press('Enter');
  const names = () => page.evaluate(async () => (await (window as any).testStorage.getFolders()).map((folder: Folder) => folder.name));
  await expect.poll(names).toContain('New Folder');
  await page.evaluate(() => (window as any).finishDelete());
  await expect(tree.getByText('Trash', { exact: true })).toHaveCount(0);
  await expect(tree.getByText('New Folder', { exact: true })).toBeVisible();
  expect(await names()).toEqual(['New Folder']);
});

test('folder autosave waits for a pending folder deletion commit', async ({ page }) => {
  await openWorkspace(page, null, false, {
    notes: [{ ...localNote, folder: 'trash' }], folders: [{ id: 'trash', name: 'Trash' }],
  });
  const tree = page.getByTestId('sidebar-file-tree');
  await expect(tree.getByText('Trash', { exact: true })).toBeVisible();
  await page.clock.install();
  await page.evaluate(() => {
    const probe = window as any;
    const storage = probe.testStorage;
    storage.deleteNote = probe.originalDeleteNote;
    const saveFolders = storage.saveFolders.bind(storage);
    probe.folderWrites = [] as string[][];
    storage.saveFolders = async (folders: Folder[]) => {
      probe.folderWrites.push(folders.map(folder => folder.name));
      if (folders.length === 0) await new Promise(resolve => { probe.finishFolderCommit = resolve; });
      await saveFolders(folders);
    };
  });
  await tree.getByText('Trash', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByText(/All notes will be permanently deleted/).locator('../..').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForFunction(() => Boolean((window as any).finishFolderCommit));
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await tree.getByRole('textbox').press('Enter');
  await expect(tree.getByText('New Folder', { exact: true })).toBeVisible();
  await page.clock.runFor(550);
  const writes = await page.evaluate(() => (window as any).folderWrites);
  await page.evaluate(() => (window as any).finishFolderCommit());
  await expect(tree.getByText('Trash', { exact: true })).toHaveCount(0);
  expect(writes).not.toContainEqual(['Trash', 'New Folder']);
  await expect.poll(() => page.evaluate(async () => (await (window as any).testStorage.getFolders()).map((folder: Folder) => folder.name))).toEqual(['New Folder']);
});

test('a queued folder delete does not affect a replacement workspace', async ({ page }) => {
  const attachment = { id: 'reused-attachment', noteId: localNote.id, filename: 'evidence.txt',
    mimeType: 'text/plain', size: 3, createdAt: localNote.createdAt };
  await openWorkspace(page, null, false, {
    notes: [{ ...localNote, folder: 'reused', attachments: [attachment] },
      { ...localNote, id: 'another', title: 'Imported note' }],
    folders: [{ id: 'reused', name: 'Old folder' }],
  });
  const tree = page.getByTestId('sidebar-file-tree');
  await expect(tree.getByText('Old folder', { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const probe = window as any;
    probe.testStorage.deleteNote = probe.originalDeleteNote;
    const save = probe.testStorage.saveFolders.bind(probe.testStorage);
    probe.testStorage.saveFolders = async (folders: Folder[]) => {
      await save(folders);
      if (folders.some(folder => folder.name === 'New Folder') && !probe.releaseAutosave) {
        await new Promise(resolve => { probe.releaseAutosave = resolve; });
      }
    };
  });
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await page.waitForFunction(() => Boolean((window as any).releaseAutosave));
  await tree.getByText('Old folder', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByText(/All notes will be permanently deleted/).locator('../..').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.poll(() => page.evaluate(async () => (await (window as any).testStorage.getNotes()).map((note: Note) => note.id)))
    .toEqual(['another']);
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Data', exact: true }).click();
  const backup = { notes: [{ ...localNote, title: 'Imported note', folder: 'reused',
    attachments: [{ ...attachment, dataBase64: 'eHl6' }] }],
    folders: [{ id: 'reused', name: 'Imported folder' }] };
  await page.locator('input[type=file][accept=".json"]').setInputFiles({
    name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)),
  });
  await page.getByText('Overwrite all', { exact: true }).click();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(page.getByText(/Imported 1 notes/)).toBeVisible();
  await expect(tree.getByText('Imported folder', { exact: true })).toBeVisible();
  await page.evaluate(() => (window as any).releaseAutosave());
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  const names = () => page.evaluate(async () => (await (window as any).testStorage.getFolders()).map((folder: Folder) => folder.name));
  await expect.poll(names).toEqual(['Imported folder', 'New Folder']);
  expect(await page.evaluate(async () => (await (window as any).testStorage.getAttachmentBlob('reused-attachment'))?.text()))
    .toBe('xyz');
});

test('vault deletion has no snapshot Undo and keeps an externally recreated file', async ({ page }) => {
  await openWorkspace(page, { 'Evidence.md': 'Original evidence' });
  const tree = page.getByTestId('sidebar-file-tree');
  await tree.getByText('Evidence', { exact: true }).click();
  const noteId = await page.evaluate(async () => {
    const storage = (window as any).testStorage;
    const note = (await storage.getNotes()).find((item: Note) => item.title === 'Evidence');
    await storage.saveSnapshot({ noteId: note.id, title: note.title, content: 'Earlier evidence', savedAt: note.createdAt });
    return note.id as string;
  });
  await tree.getByRole('button', { name: 'Delete Evidence', exact: true }).click();
  await expect(page.getByText(/This will move/)).toContainText('Restore it using your file manager.');
  await page.getByText(/This will move|You can undo this right after deleting/).locator('..').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.poll(() => readVaultFile(page, 'Evidence.md')).toBeNull();
  const trashed = await page.evaluate(async () => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Audit');
    const trash = await root.getDirectoryHandle('.trash');
    const contents: string[] = [];
    for await (const [, entry] of trash.entries()) {
      if (entry.kind === 'directory') contents.push(await (await (await (entry as FileSystemDirectoryHandle).getFileHandle('Evidence.md')).getFile()).text());
    }
    return contents;
  });
  expect(trashed).toEqual(['Original evidence']);
  await expect.poll(() => page.evaluate(id => (window as any).testStorage.getSnapshots(id), noteId)).toEqual([]);
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(0);
  await page.evaluate(async () => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Audit');
    const writable = await (await root.getFileHandle('Evidence.md', { create: true })).createWritable();
    await writable.write('External recreation must survive');
    await writable.close();
  });
  await expect.poll(() => readVaultFile(page, 'Evidence.md')).toBe('External recreation must survive');
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(0);
});

test('deleting a folder keeps the history of a surviving note with a prefixed ID', async ({ page }) => {
  const removed = { ...localNote, id: 'a', title: 'Remove me', folder: 'trash' };
  const survivor = { ...localNote, id: 'a:b', title: 'Keep me' };
  await openWorkspace(page, null, false, { notes: [removed, survivor], folders: [{ id: 'trash', name: 'Trash' }] });
  await page.getByTestId('sidebar-file-tree').getByText('Trash', { exact: true }).click({ button: 'right' });
  await page.evaluate(async ({ removed, survivor }) => {
    const storage = (window as any).testStorage;
    storage.deleteNote = (window as any).originalDeleteNote;
    for (const note of [removed, survivor]) {
      await storage.saveSnapshot({ noteId: note.id, title: note.title, content: note.content, savedAt: note.createdAt });
    }
  }, { removed, survivor });
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByText(/All notes will be permanently deleted/).locator('../..').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).testStorage.getSnapshots('a'))).toEqual([]);
  expect(await page.evaluate(() => (window as any).testStorage.getSnapshots('a:b'))).toEqual([
    expect.objectContaining({ noteId: 'a:b', content: survivor.content }),
  ]);
});

test('a refused Vault folder deletion preserves the recovered note history', async ({ page }) => {
  await openWorkspace(page, { 'Projects/Evidence.md': 'Original evidence' });
  const projects = page.getByTestId('sidebar-file-tree').getByText('Projects', { exact: true });
  await expect(projects).toBeVisible();
  const noteId = await page.evaluate(async () => {
    const storage = (window as any).testStorage;
    const note = (await storage.getNotes()).find((item: Note) => item.title === 'Evidence');
    await storage.saveSnapshot({ noteId: note.id, title: note.title, content: 'Earlier evidence', savedAt: note.createdAt });
    const remove = storage.deleteNote.bind(storage);
    storage.deleteNote = async (id: string) => {
      const vault = await (await navigator.storage.getDirectory()).getDirectoryHandle('Audit');
      const folder = await vault.getDirectoryHandle('Projects');
      const writable = await (await folder.getFileHandle('Evidence.md')).createWritable();
      await writable.write('External edit during local deletion');
      await writable.close();
      await remove(id);
    };
    return note.id as string;
  });
  await projects.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByText(/Those notes will be moved to .trash/).locator('../..').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText(/external file was kept/i).first()).toBeVisible();
  expect(await page.evaluate(async id => {
    const storage = (window as any).testStorage;
    const note = (await storage.getNotes()).find((item: Note) => item.id === id);
    const history = await storage.getSnapshots(id);
    return { content: note?.content, versions: history.map((snapshot: { content: string }) => snapshot.content) };
  }, noteId)).toEqual({ content: 'External edit during local deletion', versions: ['Earlier evidence'] });
});

test('referenced vault note and folder renames are blocked while unreferenced rename still works', async ({ page }) => {
  await openWorkspace(page, {
    'Index.md': '[[Projects/Target|Evidence]] and [evidence](Projects/Target.md)',
    'Projects/Target.md': 'Original target body',
    'Unused.md': 'Unreferenced body',
  });
  const tree = page.getByTestId('sidebar-file-tree');
  await tree.getByText('Projects', { exact: true }).click();
  await tree.getByText('Target', { exact: true }).click();
  await page.getByTitle('Double-click to rename').dblclick();
  const rename = page.locator('input').filter({ visible: true }).last();
  await rename.fill('Changed');
  await rename.press('Enter');
  await expect(page.getByRole('alert')).toContainText('would break existing vault links');
  await expect(page.getByTitle('Double-click to rename')).toHaveText('Target');
  await page.getByRole('alert').getByRole('button', { name: 'Dismiss' }).click();

  await tree.getByText('Projects', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  const folderRename = tree.locator('input');
  await folderRename.fill('Archive');
  await folderRename.press('Enter');
  await expect(page.getByRole('alert')).toContainText('would break existing vault links');
  await expect(tree.getByText('Projects', { exact: true })).toBeVisible();
  await expect.poll(() => readVaultFile(page, 'Index.md')).toBe('[[Projects/Target|Evidence]] and [evidence](Projects/Target.md)');
  await page.getByRole('alert').getByRole('button', { name: 'Dismiss' }).click();

  await tree.getByText('Unused', { exact: true }).click();
  await page.getByTitle('Double-click to rename').dblclick();
  await page.locator('input').filter({ visible: true }).last().fill('Renamed');
  await page.locator('input').filter({ visible: true }).last().press('Enter');
  await expect.poll(() => readVaultFile(page, 'Renamed.md')).toBe('Unreferenced body');
  await expect.poll(() => readVaultFile(page, 'Unused.md')).toBeNull();
});

for (const failDelete of [false, true]) {
  test(`local Undo waits for a successful deletion (storage failure: ${failDelete})`, async ({ page }) => {
    await openWorkspace(page, null, failDelete);
    const tree = page.getByTestId('sidebar-file-tree');
    await tree.getByText('Local Evidence', { exact: true }).click();
    await tree.getByText('Local Evidence', { exact: true }).locator('..').locator('..').getByRole('button', { name: 'Delete Local Evidence', exact: true }).click();
    await page.getByText(/This will move|You can undo this right after deleting/).locator('..').getByRole('button', { name: 'Delete', exact: true }).click();
    if (failDelete) {
      await expect(page.getByRole('alert')).toContainText('Failed to delete note');
      await expect(tree.getByText('Local Evidence', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(0);
      return;
    }
    await page.waitForFunction(() => typeof (window as any).finishDelete === 'function');
    await expect(page.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(0);
    await expect(tree.getByText('Local Evidence', { exact: true })).toBeVisible();
    await page.evaluate(() => (window as any).finishDelete());
    await expect(tree.getByText('Local Evidence', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(tree.getByText('Local Evidence', { exact: true })).toBeVisible();
    const saved = await page.evaluate(async () => {
      const path = '/src/lib/storage.ts';
      const { storage } = await import(path);
      return (await storage.getNotes()).find((note: any) => note.id === 'local');
    });
    expect(saved.content).toBe('Local body survives Undo');
  });
}


test('slow batch deletion retains attachments until Undo has actually expired', async ({ page }) => {
  const first = { ...localNote, attachments: [{ id: 'image', noteId: 'local', filename: 'image.png', mimeType: 'image/png', size: 3, createdAt: '2026-01-01' }] };
  await openWorkspace(page, null, false, { notes: [first, { ...localNote, id: 'second', title: 'Second' }], folders: [] });
  await page.getByTestId('sidebar-file-tree').getByText('Local Evidence', { exact: true }).waitFor();
  await page.clock.install();
  await page.evaluate(() => {
    const win = window as any;
    win.testStorage.deleteNote = async (id: string) => {
      if (id === 'second') await new Promise((resolve) => { win.finishSecondDelete = resolve; });
      return win.originalDeleteNote(id);
    };
  });
  const tree = page.getByTestId('sidebar-file-tree');
  await tree.getByText('Local Evidence', { exact: true }).click({ modifiers: ['ControlOrMeta'] });
  await tree.getByText('Second', { exact: true }).click({ modifiers: ['ControlOrMeta'] });
  await page.getByText('2 selected', { exact: true }).locator('..').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await page.waitForFunction(() => Boolean((window as any).finishSecondDelete));
  await page.clock.runFor(21_000);
  expect(await page.evaluate(async () => Boolean(await (window as any).testStorage.getAttachmentBlob('image')))).toBe(true);
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(0);
  await page.evaluate(() => (window as any).finishSecondDelete());
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(tree.getByText('Local Evidence', { exact: true })).toBeVisible();
  expect(await page.evaluate(async () => Boolean(await (window as any).testStorage.getAttachmentBlob('image')))).toBe(true);

  await tree.getByText('Local Evidence', { exact: true }).locator('..').locator('..').getByRole('button', { name: 'Delete Local Evidence', exact: true }).click();
  await page.getByText(/You can undo this right after deleting/).locator('..').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
  await page.clock.runFor(8000);
  await expect.poll(() => page.evaluate(async () => (window as any).testStorage.getAttachmentBlob('image'))).toBeNull();
});

test('workspace replacement invalidates the old Undo', async ({ page }) => {
  await openWorkspace(page, null);
  const tree = page.getByTestId('sidebar-file-tree');
  await tree.getByText('Local Evidence', { exact: true }).click();
  await page.clock.install();
  await tree.getByText('Local Evidence', { exact: true }).locator('..').locator('..').getByRole('button', { name: 'Delete Local Evidence', exact: true }).click();
  await page.getByText(/You can undo this right after deleting/).locator('..').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForFunction(() => Boolean((window as any).finishDelete));
  await page.evaluate(() => (window as any).finishDelete());
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Open settings', exact: true }).click();
  await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(page.getByText(/Workspace switched to/)).toBeVisible();
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toHaveCount(0);
  expect(await page.evaluate(async () => (await (window as any).testStorage.getNotes()) ?? [])).toEqual([]);
});

test('Undo falls back to the root after its original folder is deleted', async ({ page }) => {
  await openWorkspace(page, null, false, { notes: [{ ...localNote, folder: 'trash' }], folders: [{ id: 'trash', name: 'Trash' }] });
  const tree = page.getByTestId('sidebar-file-tree');
  await tree.getByText('Local Evidence', { exact: true }).click();
  await page.clock.install();
  await tree.getByText('Local Evidence', { exact: true }).locator('..').locator('..').getByRole('button', { name: 'Delete Local Evidence', exact: true }).click();
  await page.getByText(/You can undo this right after deleting/).locator('..').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForFunction(() => Boolean((window as any).finishDelete));
  await page.evaluate(() => (window as any).finishDelete());
  await expect(page.getByRole('button', { name: 'Undo', exact: true })).toBeVisible();
  await tree.getByText('Trash', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await page.getByText(/This cannot be undone/).locator('..').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(tree.getByText('Trash', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(tree.getByText('Local Evidence', { exact: true })).toBeVisible();
  expect(await page.evaluate(async () => (await (window as any).testStorage.getNotes())[0].folder)).toBe('');
});

test('switching notes in the same folder reveals a manually collapsed branch', async ({ page }) => {
  await openWorkspace(page, null, false, { notes: [{ ...localNote, folder: 'folder' }, { ...localNote, id: 'second', title: 'Second', folder: 'folder' }], folders: [{ id: 'folder', name: 'Folder' }] });
  const tree = page.getByTestId('sidebar-file-tree');
  await tree.getByText('Local Evidence', { exact: true }).click();
  const branch = tree.locator('div[style*="grid-template-rows"]').first();
  await expect(branch).toHaveCSS('grid-template-rows', /[1-9]/);
  await tree.getByText('Folder', { exact: true }).click();
  await expect(branch).toHaveCSS('grid-template-rows', '0px');
  await page.keyboard.press('ControlOrMeta+k');
  await page.getByPlaceholder('Type a command or note title...').fill('Second');
  await page.getByRole('option', { name: /^Second/ }).click();
  await expect(page.getByTitle('Double-click to rename')).toHaveText('Second');
  await expect(branch).toHaveCSS('grid-template-rows', /[1-9]/);
});

test('vault images import under desktop connect-src restrictions', async ({ page }) => {
  let cspApplied = false;
  await page.route('/', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'Content-Security-Policy': "connect-src 'self'" } });
    cspApplied = true;
  });
  await openWorkspace(page, {
    'Index.md': '# Images\n\n![Diagram](assets/diagram.svg)',
    'assets/diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
  });
  await page.getByTestId('sidebar-file-tree').getByText('Index', { exact: true }).click();
  await expect(page.getByRole('img', { name: 'Diagram', exact: true })).toBeVisible();
  await expect.poll(() => page.getByRole('img', { name: 'Diagram', exact: true }).evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(10);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(cspApplied).toBe(true);
});

test('cancelling a vault switch preserves the active folder and tabs', async ({ page }) => {
  await openWorkspace(page, { 'Evidence.md': 'Original evidence' });
  await page.getByTestId('sidebar-file-tree').getByText('Evidence', { exact: true }).click();
  await page.evaluate(() => {
    window.showDirectoryPicker = async () => { throw new DOMException('Cancelled', 'AbortError'); };
  });
  await page.locator('[data-vault-btn]').click();
  await page.getByRole('menuitem', { name: 'Switch vault folder…' }).click();
  await page.getByRole('menuitem', { name: 'Continue', exact: true }).click();
  await expect(page.locator('[data-vault-btn]')).toHaveText('Audit');
  await expect(page.getByRole('button', { name: 'Close Evidence tab' })).toBeVisible();
  await expect(page.locator('.cm-content')).toContainText('Original evidence');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

for (const keepLocal of [false, true]) {
  test(`vault edits pause for a choice without extra files (keep Noa: ${keepLocal})`, async ({ page }) => {
    await openWorkspace(page, { 'Evidence.md': 'Common base' });
    await page.getByTestId('sidebar-file-tree').getByText('Evidence', { exact: true }).click();
    await page.evaluate(async () => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Audit');
      const writable = await (await root.getFileHandle('Evidence.md')).createWritable();
      await writable.write('External version');
      await writable.close();
    });
    const editor = page.locator('.cm-content');
    await editor.click();
    await editor.press('ControlOrMeta+End');
    await editor.press('Enter');
    await page.keyboard.insertText('Noa version');
    const dialog = page.getByRole('dialog', { name: 'Choose a file version' });
    await expect(dialog).toContainText('Noa version');
    await expect(dialog).toContainText('External version');
    expect(await readVaultFile(page, 'Evidence.md')).toBe('External version');
    await page.unroute(/\/src\/main\.tsx(?:\?.*)?$/);
    await page.reload();
    await expect(dialog).toContainText('Noa version');
    await dialog.getByRole('button', { name: keepLocal ? 'Keep Noa edit' : 'Keep disk version', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(editor).toContainText(keepLocal ? 'Noa version' : 'External version');
    await expect.poll(() => readVaultFile(page, 'Evidence.md')).toBe(keepLocal ? 'Common base\nNoa version' : 'External version');
    const markdownPaths = await page.evaluate(async () => {
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Audit');
      const paths: string[] = [];
      for await (const [name, handle] of root.entries()) if (handle.kind === 'file' && name.endsWith('.md')) paths.push(name);
      return paths;
    });
    expect(markdownPaths).toEqual(['Evidence.md']);
    await page.reload();
    await expect(page.locator('.cm-content')).toContainText(keepLocal ? 'Noa version' : 'External version');
  });
}

test('a conflicted vault can regain folder access without losing its local edit', async ({ page }) => {
  await openWorkspace(page, { 'Evidence.md': 'Common base' });
  await page.getByTestId('sidebar-file-tree').getByText('Evidence', { exact: true }).click();
  await page.evaluate(async () => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Audit');
    const writable = await (await root.getFileHandle('Evidence.md')).createWritable();
    await writable.write('External version');
    await writable.close();
  });
  const editor = page.locator('.cm-content');
  await editor.click();
  await editor.press('ControlOrMeta+End');
  await page.keyboard.insertText('\nNoa edit');
  const dialog = page.getByRole('dialog', { name: 'Choose a file version' });
  await expect(dialog).toContainText('Noa edit');
  await page.evaluate(() => {
    let denied = true;
    const getFile = FileSystemFileHandle.prototype.getFile;
    FileSystemFileHandle.prototype.getFile = async function () {
      if (denied && this.name === 'Evidence.md') throw new DOMException('Access revoked', 'NotAllowedError');
      return getFile.call(this);
    };
    FileSystemDirectoryHandle.prototype.requestPermission = async () => {
      denied = false;
      return 'granted';
    };
  });
  await dialog.getByRole('button', { name: 'Keep Noa edit', exact: true }).click();
  await expect(dialog).toContainText('Folder access was denied');
  await dialog.getByRole('button', { name: 'Reconnect Folder', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Reconnect Folder', exact: true })).toHaveCount(0);
  await expect(dialog).toContainText('Noa edit');
  expect(await readVaultFile(page, 'Evidence.md')).toBe('External version');
  await dialog.getByRole('button', { name: 'Keep Noa edit', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => readVaultFile(page, 'Evidence.md')).toBe('Common base\nNoa edit');
  await expect(page.locator('[data-vault-btn]')).toHaveAttribute('title', /Synced/);
});

test('keeping a Noa property edit retains the selected frontmatter after reload', async ({ page }) => {
  await openWorkspace(page, { 'Evidence.md': '---\nstatus: base\n---\nSame body' });
  await page.getByTestId('sidebar-file-tree').getByText('Evidence', { exact: true }).click();
  await page.locator('.cm-editor .noa-properties').getByText('base', { exact: true }).click();
  const value = page.locator('.cm-editor .noa-properties').getByPlaceholder('Empty');
  await value.fill('local');
  await page.evaluate(async () => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Audit');
    const writable = await (await root.getFileHandle('Evidence.md')).createWritable();
    await writable.write('---\nstatus: external\n---\nSame body');
    await writable.close();
  });
  await value.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Choose a file version' });
  await expect(dialog).toContainText('status: local');
  await expect(dialog).toContainText('status: external');
  await dialog.getByRole('button', { name: 'Keep Noa edit', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => readVaultFile(page, 'Evidence.md')).toBe('---\nstatus: local\n---\nSame body');
  await page.unroute(/\/src\/main\.tsx(?:\?.*)?$/);
  await page.reload();
  await expect(page.locator('.cm-editor .noa-properties')).toContainText('local');
  await expect(page.locator('.cm-content')).toContainText('Same body');
});

test('a long folder mounts only the rows near the viewport and stays fully reachable', async ({ page }) => {
  const at = (index: number) => new Date(Date.UTC(2026, 0, 2) - index * 60_000).toISOString();
  const notes = Array.from({ length: 400 }, (_, index) => ({
    ...localNote, id: `n${index}`, title: `Row ${index}`, folder: 'long', createdAt: at(index), updatedAt: at(index), content: 'shared word',
  }));
  await openWorkspace(page, null, false, { notes, folders: [{ id: 'long', name: 'Long' }, { id: 'other', name: 'Other' }] });
  const tree = page.getByTestId('sidebar-file-tree');
  const rows = tree.getByRole('treeitem');
  const row = (index: number) => rows.filter({ hasText: new RegExp(`^Row ${index}$`) });
  const folder = tree.getByText('Long', { exact: true });
  await folder.waitFor();
  if (await rows.count() === 2) await folder.click();
  await expect(row(0)).toBeVisible();
  expect(await rows.count()).toBeLessThan(150);

  // Any scroll position shows real rows, and the gaps keep the list at its full height.
  await tree.evaluate((element) => { element.closest('.noa-sidebar-scroll')!.scrollTop = 200 * 30; });
  await expect(row(205)).toBeInViewport();
  expect(await rows.count()).toBeLessThan(150);
  await tree.evaluate((element) => { element.closest('.noa-sidebar-scroll')!.scrollTop = 1e6; });
  await expect(row(399)).toBeInViewport();

  await row(399).focus();
  for (const index of [398, 397, 396]) {
    await page.keyboard.press('ArrowUp');
    await expect(row(index)).toBeFocused();
  }
  await page.keyboard.press('Home');
  await expect(tree.getByRole('treeitem').first()).toBeFocused();
  await page.keyboard.press('End');
  for (let step = 0; step < 2; step += 1) await page.keyboard.press('ArrowUp');
  await expect(row(398)).toBeFocused();

  // Search counts every match but mounts them a page at a time.
  await page.getByPlaceholder('Search').fill('shared');
  await expect(page.getByText('400 results')).toBeVisible();
  const hits = page.getByTestId('search-result');
  expect(await hits.count()).toBeLessThan(150);
  const scroller = page.locator('.noa-sidebar-scroll');
  await expect.poll(async () => {
    await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    return hits.count();
  }, { intervals: [100] }).toBe(400);
});

test('the end of a very long note is drawn once parsing reaches it, without a key press', async ({ page }) => {
  const body = Array.from({ length: 30_000 }, (_, index) => `some **bold** and \`code\` ${index}\n`).join('\n');
  const content = `${body}\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nclosing **words**\n\nlast`;
  await openWorkspace(page, null, false, { notes: [{ ...localNote, content }], folders: [] });
  await page.getByTestId('sidebar-file-tree').getByText('Local Evidence', { exact: true }).click();
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+ArrowDown');
  await expect(editor.locator('.cm-line', { hasText: /^last$/ })).toBeInViewport();
  await expect(page.locator('.cm-lp-table')).toBeVisible();
  await expect(editor.getByText('closing words')).toBeVisible();
});

test('wrapped list lines start under the text of their item, and tabs keep their indent', async ({ page }) => {
  const words = 'word '.repeat(60).trim();
  const content = `first\n\n- parent\n  - spaces ${words}\n\t- tab ${words}`;
  await openWorkspace(page, null, false, { notes: [{ ...localNote, content }], folders: [] });
  await page.getByTestId('sidebar-file-tree').getByText('Local Evidence', { exact: true }).click();
  // Left edge of the item's text on its first row and on the row after it, from the left edge of the line.
  const lefts = (text: string) => page.locator('.cm-line', { hasText: text }).evaluate((line, word) => {
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode as Text;
      const start = node.data.indexOf(word);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, node.length);
      const rows = [...range.getClientRects()];
      return [rows[0].left, rows[1].left].map((left) => left - line.getBoundingClientRect().left);
    }
    throw new Error('Text not found');
  }, text);
  await expect(page.locator('.cm-lp-bullet')).toHaveCount(3);
  const [first, second] = await lefts('spaces');
  expect(Math.abs(first - second)).toBeLessThan(3);
  // Four columns for the tab against two for the spaces: about 9px more at the default size.
  expect((await lefts('tab'))[0]).toBeGreaterThan(first + 7);
});

test('a heading link reaches the end of a very long note', async ({ page }) => {
  const body = Array.from({ length: 30_000 }, (_, index) => `some **bold** and \`code\` ${index}\n`).join('\n');
  const content = `top\n\n[[#Last part]]\n\n${body}\n## Last part`;
  await openWorkspace(page, null, false, { notes: [{ ...localNote, content }], folders: [] });
  await page.getByTestId('sidebar-file-tree').getByText('Local Evidence', { exact: true }).click();
  await page.locator('.cm-lp-wikilink').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.locator('.cm-lp-h2', { hasText: 'Last part' })).toBeInViewport();
});
