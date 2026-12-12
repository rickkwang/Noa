import { readFile } from 'node:fs/promises';
import { expect, test } from './fixtures';

interface ShadowLayer {
  alpha: number;
  offsetX: number;
  offsetY: number;
  blur: number;
  spread: number;
}

// Split only at depth-zero commas: rgba() inside each layer has commas too.
function parseShadowLayers(value: string): ShadowLayer[] {
  const chunks: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of value) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      chunks.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  chunks.push(current);
  return chunks.map((chunk) => {
    const color = /rgba?\(([^)]*)\)/.exec(chunk);
    if (!color) throw new Error(`shadow layer has no color: ${chunk}`);
    const channels = color[1].split(',').map((part) => parseFloat(part));
    const [offsetX, offsetY, blur, spread = 0] = chunk
      .replace(/rgba?\([^)]*\)/, '')
      .trim()
      .split(/\s+/)
      .map((length) => parseFloat(length));
    return { alpha: channels.length > 3 ? channels[3] : 1, offsetX, offsetY, blur, spread };
  });
}

// Asserts the shape rather than literal values, which get retuned: a rightward-only
// cast (any vertical offset seams against the titlebar), an edge hairline separate
// from the falloff, and a ramp that widens and softens layer by layer.
function expectPreviewShadowShape(value: string) {
  const layers = parseShadowLayers(value);
  expect(layers.length).toBeGreaterThanOrEqual(3);
  expect(layers.map((layer) => layer.offsetY)).toEqual(layers.map(() => 0));
  expect(layers.every((layer) => layer.alpha > 0 && layer.alpha < 0.2)).toBe(true);
  expect(layers[0]).toMatchObject({ offsetX: 0, blur: 0, spread: 1 });
  const falloff = layers.slice(1);
  falloff.forEach((layer, index) => {
    expect(layer.offsetX).toBeGreaterThan(index === 0 ? 0 : falloff[index - 1].offsetX);
    expect(layer.blur).toBeGreaterThan(index === 0 ? 0 : falloff[index - 1].blur);
    // Negative spread keeps each layer from bleeding above and below the sidebar edge.
    expect(layer.spread).toBeLessThan(0);
  });
}

async function waitForMarkerPersisted(page: import('@playwright/test').Page, marker: string) {
  await page.waitForFunction(
    async (target) => {
      const request = indexedDB.open('redaction-diary-notes-db');
      const db = await new Promise<IDBDatabase | null>((resolve) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      });
      if (!db) return false;

      const tx = db.transaction('notes', 'readonly');
      const store = tx.objectStore('notes');
      const entries = await new Promise<any[]>((resolve) => {
        const out: any[] = [];
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            resolve(out);
            return;
          }
          out.push({ key: cursor.key, value: cursor.value });
          cursor.continue();
        };
        cursorReq.onerror = () => resolve([]);
      });

      db.close();
      return entries.some((entry) =>
        String(entry?.key).startsWith('note:') &&
        typeof entry?.value?.content === 'string' &&
        entry.value.content.includes(target)
      );
    },
    marker,
    { timeout: 10_000 },
  );
}

async function openDataSettings(page: import('@playwright/test').Page) {
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Data' }).click();
}

// Freezes matching transitions as they start, so sampling can't race a fast
// transition on a slow CI frame.
async function armTransitionHold(page: import('@playwright/test').Page, selectors: string[]) {
  await page.evaluate((sels) => {
    const win = window as unknown as {
      __noaTransitionHoldSelectors?: string[] | null;
      __noaTransitionHoldArmed?: boolean;
    };
    win.__noaTransitionHoldSelectors = sels;
    if (win.__noaTransitionHoldArmed) return;
    win.__noaTransitionHoldArmed = true;
    document.addEventListener('transitionrun', (event) => {
      const active = (window as unknown as { __noaTransitionHoldSelectors?: string[] | null })
        .__noaTransitionHoldSelectors;
      if (!active) return;
      const target = event.target as HTMLElement | null;
      if (!target || !active.some((selector) => target.matches(selector))) return;
      target.getAnimations().forEach((animation) => {
        const timing = animation.effect?.getTiming();
        const duration = Number(timing?.duration ?? 0);
        const delay = Number(timing?.delay ?? 0);
        if (duration > 0) {
          animation.pause();
          animation.currentTime = duration / 2;
        } else if (delay > 0) {
          animation.pause();
        }
      });
    });
  }, selectors);
}

async function disarmTransitionHold(page: import('@playwright/test').Page) {
  await page.evaluate(() => {
    (window as unknown as { __noaTransitionHoldSelectors?: string[] | null })
      .__noaTransitionHoldSelectors = null;
  });
}

async function saveHistorySnapshotForNote(
  page: import('@playwright/test').Page,
  noteTitle: string,
  content: string,
) {
  await page.evaluate(async ({ title, snapshotContent }) => {
    type StoredNote = { id: string; title: string };

    const openDatabase = (name: string) => new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const notesDb = await openDatabase('redaction-diary-notes-db');
    const note = await new Promise<StoredNote | null>((resolve, reject) => {
      const transaction = notesDb.transaction('notes', 'readonly');
      const request = transaction.objectStore('notes').openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          resolve(null);
          return;
        }
        const value = cursor.value as Partial<StoredNote>;
        if (
          String(cursor.key).startsWith('note:') &&
          value.title === title &&
          typeof value.id === 'string'
        ) {
          resolve({ id: value.id, title });
          return;
        }
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
    });
    notesDb.close();
    if (!note) throw new Error(`Note "${title}" was not found.`);

    const savedAt = new Date().toISOString();
    const historyDb = await openDatabase('redaction-diary-history-db');
    await new Promise<void>((resolve, reject) => {
      const transaction = historyDb.transaction('history', 'readwrite');
      transaction.objectStore('history').put(
        { noteId: note.id, title: note.title, content: snapshotContent, savedAt },
        `history:${note.id}:${savedAt}`,
      );
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    historyDb.close();
  }, { title: noteTitle, snapshotContent: content });
}

test('new note flow creates and persists a note', async ({ page }) => {
  const marker = `e2e-note-${Date.now()}`;
  await page.goto('/');

  await page.getByTitle('New note').click();
  await page.locator('.cm-content').last().click();
  await page.keyboard.type(`# ${marker}\n\nThis note verifies the create flow.`);

  await waitForMarkerPersisted(page, marker);
  await page.reload();
  await waitForMarkerPersisted(page, marker);
});

test('search returns a note by title and content', async ({ page }) => {
  await page.goto('/');
  // The default view is Live Preview, where the title is the editor's inline title rather than a heading.
  await expect(page.locator('.cm-noa-inline-title', { hasText: 'Welcome to Noa' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Search notes' }).fill('"Welcome to Noa"');
  await expect(page.getByText(/^[1-9]\d* results?$/)).toBeVisible();
});

test('search result cards keep visible scroll chrome without changing horizontal rhythm', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Search notes' }).fill('"Welcome to Noa"');

  const resultRow = page.getByTestId('search-result').first();
  await expect(resultRow).toBeVisible();

  const layout = await resultRow.evaluate((element) => {
    const contentColumn = element.parentElement!;
    const scrollContainer = contentColumn.parentElement!.parentElement! as HTMLElement;
    const row = element.getBoundingClientRect();
    const column = contentColumn.getBoundingClientRect();
    const container = scrollContainer.getBoundingClientRect();
    return {
      left: row.left - column.left,
      right: column.right - row.right,
      // Anything past the scrollport is clipped, which flattens the right corner radius.
      overflowPastScrollport: row.right - (container.left + scrollContainer.clientWidth),
      scrollbarGutter: getComputedStyle(scrollContainer).scrollbarGutter,
      scrollbarWidth: getComputedStyle(scrollContainer).scrollbarWidth,
    };
  });

  // Gutter is reserved permanently so rows don't shift when the list overflows.
  expect(layout.scrollbarGutter).toBe('stable');
  // A visible scrollbar; 'none' would hide the thumb.
  expect(layout.scrollbarWidth).toBe('auto');
  expect(layout.left).toBe(8);
  expect(layout.right).toBe(8);
  expect(layout.overflowPastScrollport).toBeLessThanOrEqual(0);
});

test('clicking a search result opens that note', async ({ page }) => {
  const marker = `e2e-search-nav-${Date.now()}`;
  await page.goto('/');
  await expect(page.locator('.cm-noa-inline-title', { hasText: 'Welcome to Noa' })).toBeVisible();

  // Leave the Welcome note so navigating back to it is observable.
  await page.getByTitle('New note').click();
  await page.locator('.cm-content').last().click();
  await page.keyboard.type(`# ${marker}`);
  await expect(page.locator('.cm-noa-inline-title', { hasText: 'Welcome to Noa' })).toHaveCount(0);

  await page.getByRole('textbox', { name: 'Search notes' }).fill('"Welcome to Noa"');
  await expect(page.getByText(/^[1-9]\d* results?$/)).toBeVisible();

  // Click the result row, not the file tree (which also lists the note and would pass vacuously).
  const resultRow = page.getByTestId('search-result').first();
  await expect(resultRow).toBeVisible();
  await resultRow.click();
  await expect(page.locator('.cm-noa-inline-title', { hasText: 'Welcome to Noa' })).toBeVisible();
});

test('search survives focus leaving the search field', async ({ page }) => {
  await page.goto('/');
  const searchInput = page.getByRole('textbox', { name: 'Search notes' });

  await searchInput.fill('Welcome');
  await expect(page.getByText(/^[1-9]\d* results?$/)).toBeVisible();

  await page.locator('.cm-content').last().click();
  await expect(searchInput).toHaveValue('Welcome');
  await expect(page.getByText(/^[1-9]\d* results?$/)).toBeVisible();
});

test('expanding mobile search never scrolls its own icon sideways', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 720 });
  await page.goto('/');
  await expect(page.getByTitle('Search notes')).toBeVisible();

  // Browser focus-reveal would scroll the clipped shell mid-expand; peak scrollLeft detects it.
  const peakScroll = page.evaluate(() => {
    const shell = document.querySelector('button[title="Search notes"]')!.parentElement!;
    let peak = 0;
    const start = performance.now();
    return new Promise<number>((resolve) => {
      (function tick() {
        peak = Math.max(peak, shell.scrollLeft);
        if (performance.now() - start < 600) requestAnimationFrame(tick);
        else resolve(peak);
      })();
    });
  });

  await page.getByTitle('Search notes').click();
  expect(await peakScroll).toBe(0);

  // Suppressing the scroll must not drop the field's focus.
  await expect(page.getByRole('textbox', { name: 'Search notes' })).toBeFocused();
});

test('mobile search icon closes an open search field on a second click', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 720 });
  await page.goto('/');

  const searchButton = page.getByTitle('Search notes');
  const searchInput = page.getByRole('textbox', { name: 'Search notes' });
  await searchButton.click();
  await searchInput.fill('Welcome');
  await expect(page.getByText(/^[1-9]\d* results?$/)).toBeVisible();

  await searchButton.click();
  await expect(searchInput).toBeHidden();
  await expect(page.getByText(/^[1-9]\d* results?$/)).toHaveCount(0);
});

test('tab strip occupies the title-bar row instead of leaving a second header row', async ({ page }) => {
  await page.goto('/');

  const [tabBox, sidebarToggleBox, sidebarActionBox, rightPanelTabBox] = await Promise.all([
    page.locator('[data-tab-id]').first().boundingBox(),
    page.getByRole('button', { name: 'Toggle sidebar' }).boundingBox(),
    page.getByTitle('New note').boundingBox(),
    page.getByRole('button', { name: 'Panels' }).boundingBox(),
  ]);

  expect(tabBox).not.toBeNull();
  expect(sidebarToggleBox).not.toBeNull();
  expect(sidebarActionBox).not.toBeNull();
  expect(rightPanelTabBox).not.toBeNull();
  // The tab pill is centred on the same line as the sidebar toggle.
  expect(Math.abs((tabBox!.y + tabBox!.height / 2) - (sidebarToggleBox!.y + sidebarToggleBox!.height / 2))).toBeLessThanOrEqual(1);
  expect(sidebarActionBox!.y).toBeGreaterThanOrEqual(tabBox!.y + 24);
  // Panel menu shares the title-bar row.
  expect(rightPanelTabBox!.y).toBeLessThanOrEqual(tabBox!.y + 4);
});

test('right panel keeps Tasks as the penultimate tab', async ({ page }) => {
  await page.goto('/');

  await page.getByRole('button', { name: 'Panels' }).click();
  const items = page.locator('#noa-titlebar-panel-tabs [role="menuitemcheckbox"]');
  await expect(items).toHaveCount(5);
  const labels = await items.evaluateAll((buttons) => (
    buttons.map((button) => button.getAttribute('aria-label'))
  ));

  expect(labels).toEqual(['Backlinks', 'Outgoing', 'Graph', 'Tasks', 'Properties']);
});

test('lifted title-bar tab controls opt out of the native drag region', async ({ page }) => {
  await page.goto('/');

  const appRegion = async (locator: import('@playwright/test').Locator) =>
    locator.evaluate((element) => getComputedStyle(element).getPropertyValue('-webkit-app-region'));

  await expect(page.locator('[data-tab-id]').first()).toBeVisible();
  expect(await appRegion(page.locator('[data-tab-id]').first())).toBe('no-drag');
  expect(await appRegion(page.getByRole('button', { name: 'New tab' }))).toBe('no-drag');
});

test('Cmd+F with the sidebar collapsed opens it and focuses its search field', async ({ page }) => {
  await page.goto('/');
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');

  await page.keyboard.press('Meta+f');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('textbox', { name: 'Search notes' })).toBeFocused();
});

test('narrow desktop keeps the sidebar default stable on first pointer and keyboard resize', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 700 });
  await page.goto('/');

  const readSidebarWidth = () => page.evaluate(() =>
    Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--noa-sidebar-width')),
  );
  const separator = page.getByRole('separator', { name: 'Resize sidebar' });

  await expect.poll(readSidebarWidth).toBe(325);
  await expect(separator).toHaveAttribute('aria-valuemin', '325');
  const separatorBox = await separator.boundingBox();
  expect(separatorBox).not.toBeNull();
  await page.mouse.move(separatorBox!.x + separatorBox!.width / 2, separatorBox!.y + 20);
  await page.mouse.down();
  await page.mouse.move(300, separatorBox!.y + 20);
  await page.mouse.up();
  await expect.poll(readSidebarWidth).toBe(325);

  await page.reload();
  await expect.poll(readSidebarWidth).toBe(325);
  await separator.focus();
  await separator.press('ArrowRight');
  await expect.poll(readSidebarWidth).toBe(325);
});

test('hovering the collapsed sidebar toggle previews the sidebar in its expanded position without changing layout state', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  const sidebar = page.locator('.noa-sidebar-surface').first();
  const editor = page.locator('.cm-editor').first();

  const expandedSidebarBox = await sidebar.boundingBox();
  expect(expandedSidebarBox).not.toBeNull();
  const expandedSurface = page.locator('[data-sidebar-column-surface="true"]');
  await expect(expandedSurface).toBeVisible();
  expect(await expandedSurface.boundingBox()).toEqual({
    x: 0,
    y: 0,
    width: expandedSidebarBox!.width,
    height: 720,
  });
  expect(await sidebar.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe('rgb(248, 248, 246)');
  await expect.poll(() => expandedSurface.evaluate((surface) => (
    getComputedStyle(surface).backgroundColor
      === getComputedStyle(document.querySelector<HTMLElement>('.noa-sidebar-surface')!).backgroundColor
  ))).toBe(true);
  await toggle.click();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  const collapsedEditorBox = await editor.boundingBox();
  expect(collapsedEditorBox).not.toBeNull();

  // Preview needs a genuine leave-and-reenter; closing by click leaves the pointer on the toggle.
  await page.mouse.move(700, 400);
  await toggle.hover();
  await expect(page.locator('[data-sidebar-preview="true"]')).toBeVisible();
  const previewShell = page.locator('[data-sidebar-preview-shell="true"]');
  await expect(previewShell).toBeVisible();
  // Same floor as the docked sidebar (--bg-sidebar), so promotion has no colour step.
  await expect.poll(() => previewShell.evaluate((layer) => getComputedStyle(layer).backgroundColor))
    .toBe('rgb(248, 248, 246)');
  await expect.poll(() => sidebar.evaluate((element) => getComputedStyle(element).backgroundColor))
    .toBe('rgba(0, 0, 0, 0)');
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));

  const [previewShellBox, previewSidebarBox, previewEditorBox] = await Promise.all([
    previewShell.boundingBox(),
    sidebar.boundingBox(),
    editor.boundingBox(),
  ]);
  expect(previewShellBox).not.toBeNull();
  expect(previewSidebarBox).not.toBeNull();
  expect(previewEditorBox).not.toBeNull();
  expect(previewShellBox).toEqual({
    x: 0,
    y: 0,
    width: expandedSidebarBox!.width,
    height: 720,
  });
  expect(await previewShell.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.borderTopRightRadius, style.borderBottomRightRadius].every((radius) => parseFloat(radius) > 0);
  })).toBe(true);
  expectPreviewShadowShape(await previewShell.evaluate((element) => getComputedStyle(element).boxShadow));
  expect(previewSidebarBox).toEqual(expandedSidebarBox);
  expect(previewEditorBox).toEqual(collapsedEditorBox);
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('app-sidebar-open'))).toBe('false');

  await sidebar.hover();
  await expect(page.locator('[data-sidebar-preview="true"]')).toBeVisible();

  await page.mouse.move(700, 400);
  await page.waitForTimeout(160);
  await expect(previewShell).toHaveAttribute('data-sidebar-preview-closing', 'true');
  await expect(page.locator('[data-sidebar-preview="true"]')).toBeVisible();
  await expect(page.locator('[data-sidebar-preview="true"]')).toHaveCount(0);
  await expect(previewShell).toHaveCount(0);
});

test('dark mode sidebar preview uses the docked sidebar plane without creating a titlebar seam', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('app-settings', JSON.stringify({ appearance: { theme: 'dark' } }));
    localStorage.setItem('redaction-storage-notice-seen', '1');
  });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  const sidebar = page.locator('.noa-sidebar-surface').first();
  expect(await sidebar.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe('rgb(50, 50, 48)');
  expect(await page.locator('[data-sidebar-column-surface="true"]').evaluate((element) => (
    getComputedStyle(element).backgroundColor
  ))).toBe('rgb(50, 50, 48)');
  await toggle.click();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  await page.mouse.move(700, 400);
  await toggle.hover();

  const previewShell = page.locator('[data-sidebar-preview-shell="true"]');
  await expect(previewShell).toBeVisible();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  const palette = await previewShell.evaluate((shell) => {
    const rootStyle = getComputedStyle(document.documentElement);
    const sidebar = document.querySelector<HTMLElement>('.noa-sidebar-surface');
    const appShell = document.querySelector<HTMLElement>('.noa-app-shell');
    return {
      sidebarToken: rootStyle.getPropertyValue('--bg-sidebar').trim(),
      primaryToken: rootStyle.getPropertyValue('--bg-primary').trim(),
      previewColor: getComputedStyle(shell).backgroundColor,
      sidebarColor: sidebar ? getComputedStyle(sidebar).backgroundColor : null,
      primaryColor: appShell ? getComputedStyle(appShell).backgroundColor : null,
      previewShadow: getComputedStyle(shell).boxShadow,
      previewShadowToken: rootStyle.getPropertyValue('--sidebar-preview-shadow').trim(),
      previewBounds: shell.getBoundingClientRect().toJSON(),
    };
  });

  expect(palette).toMatchObject({
    sidebarToken: '#323230',
    primaryToken: '#2D2D2B',
    previewColor: 'rgb(50, 50, 48)',
    sidebarColor: 'rgba(0, 0, 0, 0)',
    primaryColor: 'rgb(45, 45, 43)',
    previewBounds: { x: 0, y: 0, height: 720 },
  });
  expectPreviewShadowShape(palette.previewShadow);
  // Only dark exposes a fallback-vs-token mismatch, since index.css's fallback is the light value.
  expect(parseShadowLayers(palette.previewShadow)).toEqual(parseShadowLayers(palette.previewShadowToken));
});

test('dark sidebar active rows use a restrained selection surface', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('app-settings', JSON.stringify({ appearance: { theme: 'dark' } }));
  });
  await page.goto('/');

  const activeRow = page.locator('.noa-sidebar-active-surface').first();
  await expect(activeRow).toBeVisible();
  // The shared ink scale: 10% of the dark theme's light text, not a fixed tint.
  await expect(activeRow).toHaveCSS('background-color', /^color\(srgb 0\.976\d* 0\.976\d* 0\.968\d* \/ 0\.1\)$/);
});

test('clicking the sidebar toggle keeps the preview fixed while smoothly pushing the editor right', async ({ page }) => {
  await page.goto('/');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  const sidebar = page.locator('.noa-sidebar-surface').first();
  const editor = page.locator('.cm-editor').first();
  const expandedSidebarBox = await sidebar.boundingBox();
  const expandedEditorBox = await editor.boundingBox();
  expect(expandedSidebarBox).not.toBeNull();
  expect(expandedEditorBox).not.toBeNull();

  await toggle.click();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  const collapsedEditorBox = await editor.boundingBox();
  expect(collapsedEditorBox).not.toBeNull();
  await page.mouse.move(700, 400);
  await toggle.hover();
  await expect(page.locator('[data-sidebar-preview="true"]')).toBeVisible();

  await toggle.click();
  const promotionMidpoint = await page.locator('[data-sidebar-promotion-spacer="true"]').evaluate(async (spacer) => {
    const animation = spacer.getAnimations()[0];
    if (!animation) throw new Error('Sidebar promotion animation did not start.');
    await animation.ready;
    animation.pause();
    const duration = Number(animation.effect?.getTiming().duration);
    animation.currentTime = duration / 2;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const sidebar = document.querySelector<HTMLElement>('.noa-sidebar-surface')!;
    const editor = document.querySelector<HTMLElement>('.cm-editor')!;
    const separator = document.querySelector<HTMLElement>('[data-sidebar-separator="true"]')!;
    const sample = {
      sidebarX: sidebar.getBoundingClientRect().x,
      separatorX: separator.getBoundingClientRect().x,
      editorX: editor.getBoundingClientRect().x,
    };
    animation.play();
    return sample;
  });

  expect(Math.abs(promotionMidpoint.sidebarX - expandedSidebarBox!.x)).toBeLessThan(0.5);
  expect(promotionMidpoint.editorX).toBeGreaterThan(collapsedEditorBox!.x);
  expect(promotionMidpoint.editorX).toBeLessThan(expandedEditorBox!.x);
  expect(Math.abs(promotionMidpoint.separatorX - (expandedSidebarBox!.x + expandedSidebarBox!.width))).toBeLessThan(0.5);
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  expect(await editor.boundingBox()).toEqual(expandedEditorBox);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-sidebar-preview="true"]')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('app-sidebar-open'))).toBe('true');
});

test('entering focus mode cancels an in-flight sidebar preview promotion', async ({ page }) => {
  await page.goto('/');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  const editor = page.locator('.cm-editor').first();
  await toggle.click();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  const collapsedEditorBox = await editor.boundingBox();
  expect(collapsedEditorBox).not.toBeNull();

  await page.mouse.move(700, 400);
  await toggle.hover();
  await expect(page.locator('[data-sidebar-preview="true"]')).toBeVisible();
  await toggle.click();
  await page.keyboard.press('Meta+Shift+f');

  await expect(page.getByRole('button', { name: 'Esc' })).toBeVisible();
  expect(await page.locator('[data-sidebar-promotion-spacer="true"]').count()).toBe(0);
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  expect((await editor.boundingBox())!.x).toBe(collapsedEditorBox!.x);
});

test('direct sidebar toggle wipes the separator across stationary content', async ({ page }) => {
  await page.goto('/');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  const sidebar = page.locator('[data-sidebar-container]');
  const separator = page.locator('[data-sidebar-separator="true"]');
  const expandedSidebarBox = await sidebar.boundingBox();
  expect(expandedSidebarBox).not.toBeNull();

  await armTransitionHold(page, [
    '[data-sidebar-container]',
    '[data-sidebar-separator="true"]',
    '[data-sidebar-column-surface="true"]',
  ]);

  const waitForHeldAnimations = () => page.waitForFunction(() => {
    const element = document.querySelector<HTMLElement>('[data-sidebar-container]');
    return element?.getAnimations().some((animation) => animation.playState === 'paused') ?? false;
  });

  const sampleHeldMidpoint = () => sidebar.evaluate(async (element) => {
    const separator = document.querySelector<HTMLElement>('[data-sidebar-separator="true"]')!;
    const surface = document.querySelector<HTMLElement>('[data-sidebar-column-surface="true"]')!;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const box = element.getBoundingClientRect();
    const content = element.firstElementChild!.getBoundingClientRect();
    const sample = {
      edge: box.right,
      contentX: content.x,
      contentWidth: content.width,
      surfaceEdge: surface.getBoundingClientRect().right,
      separator: separator.getBoundingClientRect().x,
      opacity: Number(getComputedStyle(separator).opacity),
    };
    [element, separator, surface].forEach((target) => {
      target.getAnimations().forEach((animation) => animation.play());
    });
    return sample;
  });

  await toggle.click();
  await waitForHeldAnimations();
  const closing = await sampleHeldMidpoint();
  expect(closing.edge).toBeGreaterThan(expandedSidebarBox!.x);
  expect(closing.edge).toBeLessThan(expandedSidebarBox!.x + expandedSidebarBox!.width);
  expect(Math.abs(closing.edge - closing.separator)).toBeLessThan(1.5);
  expect(Math.abs(closing.edge - closing.surfaceEdge)).toBeLessThan(1.5);
  // Content is masked, not moved: it stays full width at the app edge.
  expect(closing.contentX).toBe(expandedSidebarBox!.x);
  expect(closing.contentWidth).toBe(expandedSidebarBox!.width);
  expect(closing.opacity).toBe(1);
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  await expect(separator).toHaveCSS('opacity', '0');

  await toggle.evaluate((element) => (element as HTMLButtonElement).click());
  await waitForHeldAnimations();
  const opening = await sampleHeldMidpoint();
  expect(opening.edge).toBeGreaterThan(expandedSidebarBox!.x);
  expect(opening.edge).toBeLessThan(expandedSidebarBox!.x + expandedSidebarBox!.width);
  expect(Math.abs(opening.edge - opening.separator)).toBeLessThan(1.5);
  expect(Math.abs(opening.edge - opening.surfaceEdge)).toBeLessThan(1.5);
  expect(opening.contentX).toBe(expandedSidebarBox!.x);
  expect(opening.contentWidth).toBe(expandedSidebarBox!.width);
  expect(opening.opacity).toBe(1);
});

test('sidebar toggle stays clickable while a note lifts the tab strip over the titlebar', async ({ page }) => {
  await page.goto('/');

  // A padding-based reservation once swallowed toggle clicks; the margin-based one must not.
  await page.getByTitle('New note').click();
  await expect(page.locator('.noa-editor-header-floor')).toBeAttached();

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  const sidebar = page.locator('[data-sidebar-container]');
  await toggle.click();
  await expect(sidebar).toHaveCSS('width', '0px');

  // Measures resolved values; selector-level unit tests can't catch a zero-width floor.
  const floor = await page.locator('.noa-editor-header-floor').evaluate((element) => {
    const before = getComputedStyle(element, '::before');
    return {
      marginLeft: getComputedStyle(element).marginLeft,
      left: before.left,
      width: before.width,
      border: before.borderBottomWidth,
    };
  });
  // Web build value; the desktop shell adds traffic-light clearance (169.5px).
  expect(floor.marginLeft).toBe('92px');
  expect(floor.left).toBe('-92px');
  expect(floor.width).toBe('92px');
  expect(floor.border).toBe('0px');

  // Direct hit-test at the toggle's center: the topmost element must be the
  // button itself, not the lifted header crossing it.
  const swallowed = await toggle.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return hit !== element && !element.contains(hit);
  });
  expect(swallowed).toBe(false);

  await toggle.click();
  await expect(sidebar).toHaveCSS('width', '325px');
});

test('the hover preview leaves the column surface where it puts it', async ({ page }) => {
  // The preview must not start any edge transition: it arrives in one frame, so a
  // transition would crawl a line out from under a panel that is already gone.
  // Assert on transitions directly; resting values match either way.
  await page.addInitScript(() => {
    const entries: string[] = [];
    (window as unknown as { __edgeMotion: string[] }).__edgeMotion = entries;
    document.addEventListener('transitionrun', (event) => {
      const transition = event as TransitionEvent;
      if (transition.propertyName !== 'left' && transition.propertyName !== 'width') return;
      const target = transition.target as HTMLElement;
      const name = target?.dataset?.titlebar ? 'titlebar'
        : target?.dataset?.sidebarColumnSurface ? 'surface'
        : target?.hasAttribute?.('data-sidebar-container') ? 'container'
          : null;
      if (name) entries.push(`${name}${transition.pseudoElement}:${transition.propertyName}`);
    }, true);
  });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');

  await page.getByTitle('New note').click();
  await expect(page.locator('[data-titlebar="true"]')).toBeVisible();

  const motion = () => page.evaluate(() => {
    const entries = (window as unknown as { __edgeMotion: string[] }).__edgeMotion;
    return entries.splice(0, entries.length);
  });
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });

  // Positive control: the dock toggle is the one motion this edge has.
  await toggle.click();
  await expect(page.locator('[data-sidebar-container]')).toHaveCSS('width', '0px');
  expect(await motion()).toContain('container:width');
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));

  // Preview needs a genuine leave-and-reenter (closing by click leaves the pointer on the toggle).
  await page.mouse.move(900, 500);
  await motion();
  await toggle.hover();
  await expect(page.locator('[data-sidebar-preview="true"]')).toBeVisible();
  await page.waitForTimeout(420);
  expect(await motion()).toEqual([]);

  await page.mouse.move(900, 500);
  await expect(page.locator('[data-sidebar-preview="true"]')).toHaveCount(0);
  await page.waitForTimeout(420);
  expect(await motion()).toEqual([]);
  await expect(page.locator('[data-sidebar-column-surface="true"]')).toHaveCSS('width', '0px');
});

test('promoting the preview opens the dock gap without sweeping the veil or walking the tab strip back', async ({ page }) => {
  // Promotion keeps the column width unchanged, so nothing may animate across it:
  // the veil must not sweep, and the tab strip must not creep back left.
  await page.addInitScript(() => {
    localStorage.setItem('app-settings', JSON.stringify({ appearance: { translucentSidebar: true } }));
    const entries: string[] = [];
    (window as unknown as { __veilMotion: string[] }).__veilMotion = entries;
    document.addEventListener('transitionrun', (event) => {
      const transition = event as TransitionEvent;
      const target = transition.target as HTMLElement;
      if (transition.pseudoElement !== '::before') return;
      if (!target?.classList?.contains('noa-app-shell')) return;
      entries.push(transition.propertyName);
    }, true);
  });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');

  await page.getByTitle('New note').click();
  const shell = page.locator('.noa-app-shell');
  const veil = () => shell.evaluate((element) => getComputedStyle(element, '::before').transform);
  const veilMotion = () => page.evaluate(() => {
    const entries = (window as unknown as { __veilMotion: string[] }).__veilMotion;
    return entries.splice(0, entries.length);
  });
  const settled = 'matrix(1, 0, 0, 1, 325, 0)';
  await expect(page.locator('html')).toHaveAttribute('data-translucent-sidebar', 'enabled');
  // theme-bootstrap.js paints <html> for the pre-React frame; left in place it hides the native material.
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await toggle.click();
  await expect(page.locator('[data-sidebar-container]')).toHaveCSS('width', '0px');
  await page.mouse.move(900, 500);
  await toggle.hover();
  await expect(page.locator('[data-sidebar-preview="true"]')).toBeVisible();
  await page.waitForTimeout(240);
  await veilMotion();

  // Sample every frame of the promotion.
  await toggle.click();
  const promotion = await page.evaluate(async () => {
    const shell = document.querySelector<HTMLElement>('.noa-app-shell')!;
    const veils = new Set<string>();
    const tabs: number[] = [];
    // Spacer width plus the editor's left clip: the part of the editor still under the column.
    const covered: number[] = [];
    // Keep sampling past the 520ms window until there are enough points (a starved runner
    // fits few frames); extra samples land on the settled value. hardStop bounds the loop.
    const deadline = performance.now() + 520;
    const hardStop = performance.now() + 5000;
    while ((performance.now() < deadline || tabs.length <= 8) && performance.now() < hardStop) {
      veils.add(getComputedStyle(shell, '::before').transform);
      const tab = document.querySelector<HTMLElement>('[data-tab-id]');
      if (tab) tabs.push(tab.getBoundingClientRect().x);
      const spacer = document.querySelector<HTMLElement>('.noa-sidebar-promotion-spacer');
      const editor = document.querySelector<HTMLElement>('.noa-sidebar-promotion-spacer + [data-sidebar-container] + *');
      const clip = editor && getComputedStyle(editor).clipPath.match(/ (-?[\d.e-]+)px\)$/);
      if (spacer && clip) covered.push(spacer.getBoundingClientRect().width + Number(clip[1]));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    }
    return { veils: [...veils], tabs, covered };
  });

  expect(promotion.veils).toEqual([settled]);
  // The glass fades in during the slide, so the editor must stay clipped out from under it on every frame.
  expect(promotion.covered.length).toBeGreaterThan(0);
  for (const width of promotion.covered) expect(Math.abs(width - 325)).toBeLessThan(1);
  expect(await veilMotion()).toEqual([]);
  // Monotonic within sub-pixel noise; a regression walked it back 16px.
  const retreat = promotion.tabs.reduce(
    (worst, x, index) => (index === 0 ? worst : Math.max(worst, promotion.tabs[index - 1] - x)),
    0,
  );
  expect(promotion.tabs.length).toBeGreaterThan(8);
  expect(retreat).toBeLessThan(1);
  expect(promotion.tabs[promotion.tabs.length - 1]).toBeGreaterThan(promotion.tabs[0]);

  // Positive control: the veil must still ride the dock motion.
  await expect(page.locator('[data-sidebar-container]')).toHaveCSS('width', '325px');
  await expect.poll(veil).toBe(settled);
  await toggle.click();
  await expect.poll(veilMotion).toContain('transform');
});

test('Escape closes the sidebar preview and returns focus to its toggle', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('app-sidebar-open', 'false'));
  await page.goto('/');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.hover();
  await expect(page.locator('[data-sidebar-preview="true"]')).toBeVisible();

  await page.getByRole('button', { name: 'New note', exact: true }).focus();
  await page.keyboard.press('Escape');

  await expect(page.locator('[data-sidebar-preview="true"]')).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await expect(page.locator('[data-sidebar-container]')).toHaveAttribute('inert', '');
});

test('the sidebar preview closes even when its exit transition never fires', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('app-sidebar-open', 'false'));
  await page.goto('/');
  // Exit must not depend on transitionend, which CSS may never dispatch (e.g. hover then Escape
  // in one flush). Removing the transition reproduces that state; without a fallback the
  // preview stayed keyboard-reachable and the sidebar never went inert.
  await page.addStyleTag({ content: '.noa-sidebar-preview-motion { transition: none !important; }' });

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.hover();
  await expect(page.locator('[data-sidebar-preview="true"]')).toBeVisible();

  await page.keyboard.press('Escape');

  await expect(page.locator('[data-sidebar-preview="true"]')).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await expect(page.locator('[data-sidebar-container]')).toHaveAttribute('inert', '');
});

test('expanded sidebar surface follows the resize edge without a trailing transition', async ({ page }) => {
  await page.goto('/');

  const separator = page.getByRole('separator', { name: 'Resize sidebar' });
  const separatorBox = await separator.boundingBox();
  expect(separatorBox).not.toBeNull();

  await page.mouse.move(separatorBox!.x + separatorBox!.width / 2, separatorBox!.y + 40);
  await page.mouse.down();
  await page.mouse.move(420, separatorBox!.y + 40);

  const edges = await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>('[data-sidebar-container]')!;
    const surface = document.querySelector<HTMLElement>('[data-sidebar-column-surface="true"]')!;
    const divider = document.querySelector<HTMLElement>('[data-sidebar-separator="true"]')!;
    return {
      sidebar: sidebar.getBoundingClientRect().right,
      surface: surface.getBoundingClientRect().right,
      divider: divider.getBoundingClientRect().x,
    };
  });

  expect(Math.abs(edges.sidebar - edges.surface)).toBeLessThan(1.5);
  expect(Math.abs(edges.sidebar - edges.divider)).toBeLessThan(1.5);
  await page.mouse.up();
});

test('a resize drag moves the sidebar without rewriting the width variable on the root', async ({ page }) => {
  await page.goto('/');

  // Writing the width variable on the root invalidates style document-wide (~8ms per dragged
  // frame at a thousand notes). The drag must write resolved pixels to the consuming boxes
  // and restore the variable on release. Asserts the mechanism, since geometry can't see it.
  const readDragState = () => page.evaluate(() => ({
    root: document.documentElement.style.getPropertyValue('--noa-sidebar-width'),
    sidebarInline: document.querySelector<HTMLElement>('[data-sidebar-container]')!.style.width,
    sidebarWidth: document.querySelector<HTMLElement>('[data-sidebar-container]')!.getBoundingClientRect().width,
    contentInline: document.querySelector<HTMLElement>('[data-sidebar-content-layer="true"]')!.style.width,
    separatorInline: document.querySelector<HTMLElement>('[data-sidebar-separator="true"]')!.style.left,
    titlebarVar: document.querySelector<HTMLElement>('[data-titlebar="true"]')!.style.getPropertyValue('--noa-sidebar-width'),
  }));

  const separator = page.getByRole('separator', { name: 'Resize sidebar' });
  const separatorBox = await separator.boundingBox();
  expect(separatorBox).not.toBeNull();
  const before = await readDragState();
  expect(before.root).toBe('325px');

  await page.mouse.move(separatorBox!.x + separatorBox!.width / 2, separatorBox!.y + 40);
  await page.mouse.down();
  await page.mouse.move(420, separatorBox!.y + 40);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

  const during = await readDragState();
  expect(during.sidebarWidth).toBeCloseTo(420, 0);
  expect(during.root).toBe('325px');
  expect(during.sidebarInline).toBe('420px');
  expect(during.contentInline).toBe('420px');
  expect(during.separatorInline).toBe('420px');
  // Titlebar hairline reads the variable from its own pseudo-element, so it stays a variable write.
  expect(during.titlebarVar).toBe('420px');

  // On release the variable already holds the final width, so nothing resolves stale.
  await page.mouse.up();
  const after = await readDragState();
  expect(after.root).toBe('420px');
  expect(after.sidebarWidth).toBeCloseTo(420, 0);
  expect(after.sidebarInline).toBe('var(--noa-sidebar-width, 325px)');
  expect(after.contentInline).toBe('var(--noa-sidebar-width, 325px)');
  expect(after.separatorInline).toBe('var(--noa-sidebar-width, 325px)');
  expect(after.titlebarVar).toBe('');
});

test('a second toggle during preview promotion reverses without moving the editor discontinuously', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  const editor = page.locator('.cm-editor').first();
  await toggle.click();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  const collapsedEditorX = (await editor.boundingBox())!.x;
  await page.mouse.move(700, 400);
  await toggle.hover();

  await armTransitionHold(page, ['[data-sidebar-promotion-spacer]']);
  await toggle.click();

  await page.waitForFunction(() => {
    const spacer = document.querySelector<HTMLElement>('[data-sidebar-promotion-spacer="true"]');
    return spacer?.getAnimations().some((animation) => animation.playState === 'paused') ?? false;
  });
  const editorBeforeReverse = await page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return document.querySelector<HTMLElement>('.cm-editor')!.getBoundingClientRect().x;
  });

  await disarmTransitionHold(page);
  await toggle.click();
  const editorAfterReverse = await page.locator('[data-sidebar-promotion-spacer="true"]').evaluate(async (spacer) => {
    const animation = await new Promise<Animation>((resolve, reject) => {
      let attempts = 0;
      const poll = () => {
        const candidate = spacer.getAnimations().find((entry) => entry.playState === 'running');
        if (candidate) {
          resolve(candidate);
          return;
        }
        if (++attempts > 500) {
          reject(new Error('Sidebar promotion reverse animation did not start.'));
          return;
        }
        window.setTimeout(poll, 4);
      };
      poll();
    });
    animation.pause();
    // Reverse starts at the interrupted position, so a discontinuous handoff shows as a jump.
    animation.currentTime = 0;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const x = document.querySelector<HTMLElement>('.cm-editor')!.getBoundingClientRect().x;
    animation.play();
    return x;
  });
  expect(Math.abs(editorAfterReverse - editorBeforeReverse)).toBeLessThan(12);
  const reverseSurface = await page.locator('[data-sidebar-column-surface="true"]').boundingBox();
  expect(reverseSurface).not.toBeNull();
  expect(reverseSurface!.width).toBeGreaterThan(300);
  await expect(page.locator('[data-sidebar-promotion-spacer="true"]')).toHaveCount(0);
  const handoff = await page.evaluate(() => {
    const sidebar = document.querySelector<HTMLElement>('[data-sidebar-container]')!;
    const editor = document.querySelector<HTMLElement>('.cm-editor')!;
    return {
      editorX: editor.getBoundingClientRect().x,
      sidebarAnimations: sidebar.getAnimations().map((animation) => (
        animation instanceof CSSTransition ? animation.transitionProperty : null
      )),
    };
  });
  expect(Math.abs(handoff.editorX - collapsedEditorX)).toBeLessThan(12);
  expect(handoff.sidebarAnimations).not.toContain('margin-left');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
});

test('resizing a preview keeps it open until the pointer is released', async ({ page }) => {
  await page.goto('/');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await toggle.click();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  await page.mouse.move(700, 400);
  await toggle.hover();

  const resize = page.getByRole('separator', { name: 'Resize sidebar' });
  const resizeBox = await resize.boundingBox();
  expect(resizeBox).not.toBeNull();
  await page.mouse.move(resizeBox!.x + resizeBox!.width / 2, resizeBox!.y + 60);
  await page.mouse.down();
  await page.mouse.move(420, resizeBox!.y + 60);

  await page.waitForTimeout(360);
  await expect(page.locator('[data-sidebar-preview="true"]')).toBeVisible();
  await expect(page.locator('[data-sidebar-preview-closing="true"]')).toHaveCount(0);
  await page.mouse.up();
});

test('reversing a preview exit continues from its current visual progress', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.clock.install();
  await page.goto('/');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await toggle.click();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  await page.mouse.move(700, 400);
  await toggle.hover();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  const shell = page.locator('[data-sidebar-preview-shell="true"]');
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 1000);
  await shell.evaluate((element) => element.addEventListener('transitionrun', () => {
    element.getAnimations().forEach((animation) => animation.pause());
  }, { once: true }));
  await page.mouse.move(700, 400);
  await page.clock.runFor(150);
  await expect(shell).toHaveAttribute('data-sidebar-preview-closing', 'true');

  const opacityBeforeReverse = await shell.evaluate(async (element) => {
    const animation = element.getAnimations()[0];
    if (!animation) throw new Error('Sidebar exit animation did not start.');
    await animation.ready;
    animation.pause();
    animation.currentTime = Number(animation.effect?.getTiming().duration) / 2;
    return Number(getComputedStyle(element).opacity);
  });

  await toggle.hover();
  await expect(shell).not.toHaveAttribute('data-sidebar-preview-closing', 'true');
  // Sample the start frame itself: a later frame can span 50ms+ of the ease-out and read as a jump.
  const opacityAfterReverse = await shell.evaluate(async (element) => {
    const animation = element.getAnimations()[0];
    if (!animation) throw new Error('Sidebar reverse animation did not start.');
    await animation.ready;
    animation.pause();
    animation.currentTime = 0;
    return Number(getComputedStyle(element).opacity);
  });
  expect(Math.abs(opacityAfterReverse - opacityBeforeReverse)).toBeLessThan(0.15);
});

test('enabling reduced motion settles active sidebar preview transitions', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await toggle.click();
  await page.waitForFunction(() => document.getAnimations().every((animation) => !(animation.timeline instanceof DocumentTimeline) || animation.playState === 'finished'));
  await page.mouse.move(700, 400);
  await toggle.hover();
  await expect(page.locator('[data-sidebar-preview="true"]')).toHaveCount(1);
  // 'closing' is transient (retired after 260ms); Escape enters it synchronously so a loaded runner can't miss it.
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => document.querySelector('[data-sidebar-preview-shell="true"]')
      ?.getAttribute('data-sidebar-preview-closing') === 'true',
    undefined,
    { polling: 'raf' },
  );
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('[data-sidebar-preview="true"]')).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  // Hovering where the pointer already sits fires no mouseenter, so step off first.
  await page.mouse.move(700, 400);
  await toggle.hover();
  await toggle.click();
  await expect(page.locator('[data-sidebar-promotion-spacer="true"]')).toHaveCount(1);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(page.locator('[data-sidebar-promotion-spacer="true"]')).toHaveCount(0);
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
});

test('expanded mobile search keeps its clear button above the title-bar actions', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Search notes' }).click();
  const searchInput = page.getByRole('textbox', { name: 'Search notes' });
  await searchInput.fill('Welcome');
  await searchInput.locator('..').evaluate(async (container) => {
    await Promise.all(container.getAnimations().map((animation) => animation.finished));
  });

  const clearButton = page.getByRole('button', { name: 'Clear search' });
  const [inputBox, clearBox] = await Promise.all([
    searchInput.boundingBox(),
    clearButton.boundingBox(),
  ]);
  expect(inputBox).not.toBeNull();
  expect(clearBox).not.toBeNull();
  expect(inputBox!.width).toBeGreaterThanOrEqual(80);
  const topmostControl = await page.evaluate(({ x, y }) => {
    return document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label') ?? null;
  }, {
    x: clearBox!.x + clearBox!.width / 2,
    y: clearBox!.y + clearBox!.height / 2,
  });
  expect(topmostControl).toBe('Clear search');
});

test('Cmd+F exits focus mode and focuses the mounted search input', async ({ page }) => {
  await page.goto('/');
  // The titlebar only renders outside focus mode.
  await expect(page.getByRole('button', { name: 'Toggle sidebar' })).toBeVisible();
  await page.keyboard.press('Meta+Shift+f');
  await expect(page.getByRole('button', { name: 'Toggle sidebar' })).toHaveCount(0);

  await page.keyboard.press('Meta+f');
  const searchInput = page.getByRole('textbox', { name: 'Search notes' });
  await expect(searchInput).toBeVisible();
  await expect(searchInput).toBeFocused();
});

test('cyclic view control exposes the current editor mode', async ({ page }) => {
  await page.goto('/');

  const modeButton = page.getByRole('button', { name: /Switch to (Live Preview|Reading view)/ });
  await expect(modeButton).toHaveAttribute('aria-description', 'Current view: Live Preview');
  await modeButton.click();
  await expect(modeButton).toHaveAttribute('aria-description', 'Current view: Reading view');
});

test('Cmd+E toggles between Live Preview and reading view', async ({ page }) => {
  await page.goto('/');
  const modeButton = page.getByRole('button', { name: /Switch to (Live Preview|Reading view)/ });
  await expect(modeButton).toHaveAttribute('aria-description', 'Current view: Live Preview');
  await page.keyboard.press('ControlOrMeta+e');
  await expect(modeButton).toHaveAttribute('aria-description', 'Current view: Reading view');
  await page.keyboard.press('ControlOrMeta+e');
  await expect(modeButton).toHaveAttribute('aria-description', 'Current view: Live Preview');
});

test('the title bar draws no baseline, with or without a note open', async ({ page }) => {
  await page.goto('/');

  const topbar = page.locator('div.h-11.grid').filter({ has: page.getByRole('button', { name: 'Toggle sidebar' }) });
  const baseline = () => topbar.evaluate((element) => getComputedStyle(element, '::after').content);
  const closeTab = page.locator('[data-tab-id] button[aria-label^="Close "]').first();
  await expect(closeTab).toBeAttached();
  expect(await baseline()).toBe('none');
  await closeTab.click({ force: true });

  await expect(page.locator('[data-tab-id]')).toHaveCount(0);
  await expect(page.locator('[data-tab-id][data-closing-tab="true"]')).toHaveCount(0);
  expect(await baseline()).toBe('none');
});

test('opening and closing a tab never resizes the tabs that stay put', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  await page.locator('[data-tab-id]').first().waitFor();

  // Regression: a flex-1 (0 basis) tab width re-averages across the set, so an animating
  // tab leaving flex jumped every other tab. The open tab needs a long title so the
  // averaging has something to average against.
  await page.locator('[data-tab-id] span').first().dblclick();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Quarterly planning notes 2026');
  await page.keyboard.press('Enter');
  await expect(page.locator('[data-tab-id]').first()).toContainText('Quarterly planning notes 2026');

  // Keyed by tab id, not position: a tab joins the settled set on the frame its animation drops.
  const recordSettledWidths = () => page.evaluate(() => new Promise<Record<string, number>[]>((resolve) => {
    const samples: Record<string, number>[] = [];
    const start = performance.now();
    const tick = () => {
      const frame: Record<string, number> = {};
      for (const tab of document.querySelectorAll<HTMLElement>('[data-tab-id]')) {
        // Only non-animating tabs are expected to hold still.
        if (tab.className.includes('editor-tab-enter') || tab.className.includes('editor-tab-exit')) continue;
        frame[tab.dataset.tabId as string] = tab.getBoundingClientRect().width;
      }
      samples.push(frame);
      if (performance.now() - start < 500) requestAnimationFrame(tick);
      else resolve(samples);
    };
    requestAnimationFrame(tick);
  }));

  const worstJump = (samples: Record<string, number>[]) => {
    let worst = 0;
    for (let i = 1; i < samples.length; i += 1) {
      for (const [id, width] of Object.entries(samples[i])) {
        const previous = samples[i - 1][id];
        if (previous !== undefined) worst = Math.max(worst, Math.abs(width - previous));
      }
    }
    return worst;
  };

  const opening = recordSettledWidths();
  await page.getByRole('button', { name: 'New tab' }).click();
  expect(worstJump(await opening)).toBeLessThan(1);
  await expect(page.locator('[data-tab-id]')).toHaveCount(2);

  const closing = recordSettledWidths();
  await page.locator('[data-tab-id] button[aria-label^="Close "]').last().click({ force: true });
  expect(worstJump(await closing)).toBeLessThan(1);
  await expect(page.locator('[data-tab-id]')).toHaveCount(1);
});

test('a second tab opened mid-entrance does not cut the first tab\'s animation', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/');
  await page.locator('[data-tab-id]').first().waitFor();

  // Regression: a second open must not strip the first tab's enter animation. Asserts the
  // class overlap, since per-frame widths can't tell a cut from a fast ease-out on a starved runner.
  const concurrent = await page.evaluate(() => new Promise<number>((resolve) => {
    const plus = () => [...document.querySelectorAll('button')]
      .find((button) => button.getAttribute('aria-label') === 'New tab') as HTMLButtonElement;
    let concurrent = 0;
    const start = performance.now();
    const tick = () => {
      const entering = [...document.querySelectorAll<HTMLElement>('[data-tab-id]')]
        .filter((tab) => tab.className.includes('editor-tab-enter'));
      concurrent = Math.max(concurrent, entering.length);
      if (performance.now() - start < 600) requestAnimationFrame(tick);
      else resolve(concurrent);
    };
    requestAnimationFrame(tick);
    plus().click();
    window.setTimeout(() => plus().click(), 20);
  }));

  expect(concurrent).toBe(2);
  await expect(page.locator('[data-tab-id]')).toHaveCount(3);
});

test('scrollbar thumbs keep a balanced inset on every edge', async ({ page }) => {
  await page.goto('/');

  const thumb = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement, '::-webkit-scrollbar-thumb');
    return {
      top: style.borderTopWidth,
      right: style.borderRightWidth,
      bottom: style.borderBottomWidth,
      left: style.borderLeftWidth,
      clip: style.backgroundClip,
    };
  });

  expect(thumb).toEqual({
    top: '1px',
    right: '1px',
    bottom: '1px',
    left: '1px',
    clip: 'padding-box',
  });
});

test('right panel menu remains clickable after the panel is collapsed', async ({ page }) => {
  await page.goto('/');

  const menuButton = page.getByRole('button', { name: 'Panels' });
  const togglePanel = async () => {
    await menuButton.click();
    await page.getByRole('menuitem', { name: 'Toggle right panel' }).click();
  };
  await expect(menuButton).toHaveAttribute('data-panel-open', 'true');
  await togglePanel();
  await expect(menuButton).toHaveAttribute('data-panel-open', 'false');
  await page.waitForTimeout(400);

  const buttonBox = await menuButton.boundingBox();
  expect(buttonBox).not.toBeNull();
  const topmostControl = await page.evaluate(({ x, y }) => {
    const element = document.elementFromPoint(x, y);
    return element?.closest('button')?.getAttribute('aria-label') ?? null;
  }, {
    x: buttonBox!.x + buttonBox!.width / 2,
    y: buttonBox!.y + buttonBox!.height / 2,
  });
  expect(topmostControl).toBe('Panels');

  await togglePanel();
  await expect(menuButton).toHaveAttribute('data-panel-open', 'true');
});

test('app chrome prevents accidental text selection while content remains selectable', async ({ page }) => {
  await page.goto('/');

  const userSelect = async (locator: import('@playwright/test').Locator) =>
    locator.evaluate((element) => getComputedStyle(element).userSelect);

  await expect(page.locator('.noa-app-shell')).toBeVisible();
  expect(await userSelect(page.locator('.noa-app-shell'))).toBe('none');
  expect(await userSelect(page.getByTitle('Double-click to rename'))).toBe('none');
  expect(await userSelect(page.getByRole('textbox', { name: 'Search notes' }))).toBe('text');
  const editorContent = page.locator('.cm-content').last();
  expect(await userSelect(editorContent)).toBe('text');
  await editorContent.evaluate((element) => element.setAttribute('contenteditable', 'false'));
  expect(await userSelect(editorContent)).toBe('text');
  await page.getByRole('button', { name: 'Switch to Reading view' }).click();
  expect(await userSelect(page.locator('.noa-selectable').first())).toBe('text');

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Notes' }).click();
  expect(await userSelect(page.getByPlaceholder('## Focus\n\n## Notes\n\n'))).toBe('text');
  await page.getByRole('tab', { name: 'Appearance' }).click();
  expect(await userSelect(page.getByRole('heading', { name: 'Theme' }))).toBe('none');
});

test('version history content remains selectable', async ({ page }) => {
  const marker = `history-selection-${Date.now()}`;
  await page.goto('/');

  // Version History is an overflow-menu item, not a titled toolbar button.
  const toggleHistory = async () => {
    await page.getByTitle('More actions').click();
    await page.getByRole('menuitem', { name: 'Version History' }).click();
  };

  await toggleHistory();
  await expect(page.getByText('No history yet.', { exact: false })).toBeVisible();
  await toggleHistory();

  await saveHistorySnapshotForNote(page, 'Welcome to Noa', marker);

  await toggleHistory();
  const historyText = page.getByText(marker, { exact: true });
  await historyText.first().click();
  await expect(historyText).toHaveCount(2);
  expect(await historyText.last().evaluate((element) => getComputedStyle(element).userSelect)).toBe('text');
});

test('graph filter field stays quiet on focus', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('app-settings', JSON.stringify({ appearance: { theme: 'light' } }));
    localStorage.setItem('app-right-panel-open', 'true');
    localStorage.setItem('app-right-panes', JSON.stringify(['graph']));
    localStorage.setItem('redaction-storage-notice-seen', '1');
    localStorage.setItem('app-graph-guide-seen', '1');
  });
  await page.goto('/');

  // Text inputs have no focus ring or surface change; the caret marks focus.
  await page.getByRole('button', { name: 'Search graph' }).click();
  const input = page.getByPlaceholder('Filter nodes…');
  const surface = input.locator('..');
  await expect(input).toHaveCSS('outline-style', 'none');

  const idle = await surface.evaluate((el) => getComputedStyle(el).backgroundColor);
  await input.focus();
  await expect(surface).toHaveCSS('background-color', idle);
});

test('legacy Graph View preference cannot hide the graph tab', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('app-settings', JSON.stringify({ corePlugins: { graphView: false } }));
    localStorage.setItem('app-right-panel-open', 'true');
    localStorage.setItem('app-right-panes', JSON.stringify(['graph']));
    localStorage.setItem('redaction-storage-notice-seen', '1');
  });
  await page.goto('/');

  await expect(page.locator('[data-pane="graph"]')).toBeVisible();
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'General' }).click();
  await expect(page.getByRole('switch', { name: 'Graph View' })).toHaveCount(0);
});

test('graph nodes expose a keyboard navigation surface', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('app-right-panel-open', 'true');
    localStorage.setItem('app-right-panes', JSON.stringify(['graph']));
    localStorage.setItem('redaction-storage-notice-seen', '1');
    localStorage.setItem('app-graph-guide-seen', '1');
  });
  await page.goto('/');

  const nodeNavigation = page.getByRole('navigation', { name: 'Graph nodes' });
  const node = nodeNavigation.getByRole('button').first();
  const nodeName = (await node.textContent())?.trim();
  expect(nodeName).toBeTruthy();
  await node.focus();
  await expect(node).toBeVisible();
  await node.press('Enter');
  await expect(page.getByTitle('Double-click to rename')).toHaveText(nodeName!);
});

test('closed right panel defers its lazy content until first open', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('app-right-panel-open', 'false');
    localStorage.setItem('redaction-storage-notice-seen', '1');
  });
  await page.goto('/');

  await expect(page.locator('[data-noa-right-panel-content]')).toHaveCount(0);
  const togglePanel = async () => {
    await page.getByRole('button', { name: 'Panels' }).click();
    await page.getByRole('menuitem', { name: 'Toggle right panel' }).click();
  };
  await togglePanel();
  await expect(page.locator('[data-noa-right-panel-content]')).toHaveCount(1);
  await togglePanel();
  await expect(page.locator('[data-noa-right-panel-content]')).toHaveCount(1);
});

test('restored-open right panel waits until the post-load animation frame', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('app-right-panel-open', 'true');
    localStorage.setItem('app-right-panes', JSON.stringify(['tasks']));
    localStorage.setItem('redaction-storage-notice-seen', '1');

    const nativeRequestAnimationFrame = window.requestAnimationFrame.bind(window);
    const queuedFrames: FrameRequestCallback[] = [];
    let holdFrames = true;

    window.requestAnimationFrame = (callback: FrameRequestCallback) => {
      if (!holdFrames) return nativeRequestAnimationFrame(callback);
      queuedFrames.push(callback);
      return queuedFrames.length;
    };

    (window as Window & { __flushNoaAnimationFrames?: () => void }).__flushNoaAnimationFrames = () => {
      holdFrames = false;
      const timestamp = performance.now();
      queuedFrames.splice(0).forEach((callback) => callback(timestamp));
    };
  });

  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Toggle sidebar' })).toBeVisible();
  await expect(page.locator('[data-noa-right-panel-content]')).toHaveCount(0);

  await page.evaluate(() => {
    (window as Window & { __flushNoaAnimationFrames?: () => void }).__flushNoaAnimationFrames?.();
  });
  await expect(page.locator('[data-noa-right-panel-content]')).toHaveCount(1);
});

test('graph canvas backing size remains stable during horizontal window resize', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 760 });
  await page.addInitScript(() => {
    localStorage.setItem('app-right-panel-open', 'true');
    localStorage.setItem('app-right-panes', JSON.stringify(['graph']));
    localStorage.setItem('redaction-storage-notice-seen', '1');
    localStorage.setItem('app-graph-guide-seen', '1');
  });

  await page.goto('/');
  await page.waitForSelector('canvas');

  const samples: Array<{ panelWidth: number; canvasWidth: number }> = [];
  for (const width of [1100, 1060, 1020, 980, 940, 900, 880]) {
    await page.setViewportSize({ width, height: 760 });
    await page.waitForTimeout(35);
    samples.push(await page.evaluate(() => {
      const canvas = document.querySelector('canvas') as HTMLCanvasElement | null;
      const panel = document.querySelector('[aria-label="Graph"]')?.closest('.w-full.h-full');
      return {
        panelWidth: Math.round(panel?.getBoundingClientRect().width ?? 0),
        canvasWidth: canvas?.width ?? 0,
      };
    }));
  }

  expect([...new Set(samples.map((sample) => sample.canvasWidth))]).toHaveLength(1);
  expect(Math.min(...samples.map((sample) => sample.canvasWidth))).toBeGreaterThanOrEqual(
    Math.max(...samples.map((sample) => sample.panelWidth)),
  );
});

test('export json downloads a valid backup file', async ({ page }) => {
  await page.goto('/');
  await openDataSettings(page);

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export JSON' }).click();
  const download = await downloadPromise;

  const downloadPath = await download.path();
  expect(downloadPath).not.toBeNull();
  const raw = await readFile(downloadPath as string, 'utf8');
  const parsed = JSON.parse(raw) as { notes?: unknown[]; folders?: unknown[] };
  expect(Array.isArray(parsed.notes)).toBe(true);
  expect(Array.isArray(parsed.folders)).toBe(true);
});

test('import json restores notes from a backup file', async ({ page }) => {
  const marker = `e2e-import-${Date.now()}`;
  await page.goto('/');
  await openDataSettings(page);

  const backup = {
    notes: [
      {
        id: `note-${Date.now()}`,
        title: marker,
        content: `# ${marker}\n\nImported note body.`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        folder: '',
        tags: [],
        links: [],
      },
    ],
    folders: [],
    workspaceName: 'Imported Workspace',
  };

  await page.locator('input[type="file"][accept=".json"]').setInputFiles({
    name: 'backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup), 'utf8'),
  });

  await expect(page.getByText(/This may replace existing data/i)).toBeVisible();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await expect(page.getByText(/Imported 1 notes/i)).toBeVisible();

  await page.reload();
  await waitForMarkerPersisted(page, marker);
  await expect(page.getByText(marker, { exact: false })).toBeVisible();
});

test('settings modal closes with escape and backdrop click', async ({ page }) => {
  await page.goto('/');

  await page.getByTitle('Settings').click();
  await expect(page.locator('[role="dialog"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[role="dialog"]')).toBeHidden();

  await page.getByTitle('Settings').click();
  await expect(page.locator('[role="dialog"]')).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(page.locator('[role="dialog"]')).toBeHidden();
});

test('settings tabs support keyboard navigation', async ({ page }) => {
  await page.goto('/');

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Appearance' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Workspace' })).toHaveAttribute('aria-selected', 'true');
  // Focus moves in a rAF after selection; wait for it so the next ArrowRight lands correctly.
  await expect(page.getByRole('tab', { name: 'Workspace' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Data' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('button', { name: 'Export JSON' })).toBeVisible();
});

test('settings remembers the last active tab when reopened', async ({ page }) => {
  await page.goto('/');

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'About' }).click();
  await expect(page.getByRole('button', { name: 'Export Diagnostics' })).toBeVisible();
  await page.getByRole('button', { name: 'Close settings' }).click();
  await expect(page.locator('[role="dialog"]')).toBeHidden();

  await page.getByTitle('Settings').click();
  await expect(page.getByRole('button', { name: 'Export Diagnostics' })).toBeVisible();
});

test('choosing a backup folder writes only one initial backup', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    const folder = await root.getDirectoryHandle('Backup test', { create: true });
    window.showDirectoryPicker = async () => folder;
    const getFileHandle = folder.getFileHandle.bind(folder);
    const release = new Promise<void>(resolve => {
      window.addEventListener('release-backup-write', () => resolve(), { once: true });
    });
    let writes = 0;
    folder.getFileHandle = async (name, options) => {
      if (options?.create && name.startsWith('noa-backup-')) {
        document.documentElement.dataset.testBackupWrites = String(++writes);
        await release;
      }
      return getFileHandle(name, options);
    };
  });
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Data', exact: true }).click();
  await page.getByRole('button', { name: 'Choose folder', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Run backup now' })).toBeDisabled();
  await page.evaluate(async () => {
    // Let React run the effect triggered by enabling backups before letting the first write finish.
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    window.dispatchEvent(new Event('release-backup-write'));
  });
  await expect(page.getByText(/Backup written/)).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-test-backup-writes', '1');
  await page.getByRole('button', { name: 'Run backup now' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-test-backup-writes', '2');
  await expect(page.getByText(/Backup written/)).toBeVisible();
});

test('appearance settings persist after a full reload', async ({ page }) => {
  // Stub Local Font Access, which the test browser lacks, so the picker takes its device path.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'queryLocalFonts', {
      configurable: true,
      value: () => Promise.resolve([
        { family: 'Georgia' },
        { family: 'Helvetica Neue' },
        { family: 'Georgia' },
      ]),
    });
  });
  await page.goto('/');

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Appearance' }).click();

  // Base theme is a radiogroup, not a <select>.
  const theme = page.getByRole('radiogroup', { name: 'Base theme' });
  await theme.getByRole('radio', { name: 'Dark' }).click();
  await expect(theme.getByRole('radio', { name: 'Dark' })).toHaveAttribute('aria-checked', 'true');

  const fontTrigger = page.getByRole('button', { name: 'Font family' });
  await expect(fontTrigger).toHaveText('System Default');
  await fontTrigger.click();

  const fontOptions = page.getByRole('listbox', { name: 'Fonts' }).getByRole('option');
  // Duplicate faces of one family collapse to one row.
  await expect(fontOptions).toHaveCount(3);
  await expect(fontOptions.filter({ hasText: 'Georgia' })).toHaveCount(1);

  // The list filters on Enter, so typing alone doesn't reshuffle rows under the cursor.
  await page.getByRole('combobox', { name: 'Search fonts' }).fill('georg');
  await page.keyboard.press('Enter');
  await expect(fontOptions).toHaveCount(1);
  await fontOptions.first().click();

  await expect(fontTrigger).toHaveText('Georgia');
  expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toContain('Georgia');

  await page.reload();
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Appearance' }).click();
  await expect(
    page.getByRole('radiogroup', { name: 'Base theme' }).getByRole('radio', { name: 'Dark' }),
  ).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('button', { name: 'Font family' })).toHaveText('Georgia');
});

test('the font picker falls back to the system default when local fonts are unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('app-settings', JSON.stringify({ appearance: { fontFamily: 'font-iosevka' } }));
  });
  await page.goto('/');

  // A stored key for a retired bundled font must fall back, not strand the user on an unloadable face.
  const fontFamily = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
  expect(fontFamily).not.toContain('Iosevka');
  expect(fontFamily.toLowerCase()).toContain('system-ui');

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Appearance' }).click();

  const fontTrigger = page.getByRole('button', { name: 'Font family' });
  await expect(fontTrigger).toHaveText('System Default');

  // Without queryLocalFonts() the picker still offers the system default, not an empty list.
  await fontTrigger.click();
  const fontOptions = page.getByRole('listbox', { name: 'Fonts' }).getByRole('option');
  await expect(fontOptions).toHaveCount(1);
  await expect(fontOptions.first()).toHaveText('System Default');
});

test('translucent sidebar persists and keeps its material through the closing motion', async ({ page }) => {
  await page.goto('/');

  const root = page.locator('html');
  const separator = page.locator('[data-sidebar-separator="true"]');
  await expect(root).toHaveAttribute('data-translucent-sidebar', 'disabled');
  await expect(separator).toHaveCSS('z-index', '30');
  await expect.poll(() => separator.evaluate((element) => getComputedStyle(element).filter))
    .toBe('none');

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Appearance' }).click();
  const translucentSwitch = page.getByRole('switch', { name: 'Translucent Sidebar' });
  await expect(translucentSwitch).not.toBeChecked();
  await translucentSwitch.click();
  await expect(translucentSwitch).toBeChecked();
  await page.getByRole('button', { name: 'Close settings' }).click();

  const shell = page.locator('.noa-app-shell');
  const column = page.locator('[data-sidebar-column-surface="true"]');
  const sidebarToolbar = page.locator('.noa-sidebar-toolbar-mask').first();
  await expect(root).toHaveAttribute('data-translucent-sidebar', 'enabled');
  await expect(column).toHaveAttribute('data-sidebar-expanded', 'true');
  await expect.poll(() => column.evaluate((element) => getComputedStyle(element).backdropFilter))
    .toBe('none');
  // Separator is a plain hairline with no filter; keeps the bespoke elevation from returning.
  await expect.poll(() => separator.evaluate((element) => getComputedStyle(element).filter))
    .toBe('none');
  await expect(sidebarToolbar).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect.poll(() => sidebarToolbar.evaluate((element) => (
    getComputedStyle(element, '::after').display
  ))).toBe('none');

  await page.reload();
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Appearance' }).click();
  await expect(page.getByRole('switch', { name: 'Translucent Sidebar' })).toBeChecked();
  await page.getByRole('button', { name: 'Close settings' }).click();

  await page.getByRole('button', { name: 'Toggle sidebar' }).click();
  await expect(column).toHaveAttribute('data-sidebar-expanded', 'true');
  // Material width never transitions; the veil animates transform from it instead.
  await expect(shell).toHaveCSS('transition-property', 'none');
  await expect
    .poll(() => shell.evaluate((element) => getComputedStyle(element, '::before').transitionProperty))
    .toBe('transform');
  await expect.poll(() => shell.evaluate((element) => (
    (element as HTMLElement).style.getPropertyValue('--noa-sidebar-material-width')
  ))).toBe('0px');
  await page.waitForTimeout(420);
  await expect(column).not.toHaveAttribute('data-sidebar-expanded', 'true');

  await page.mouse.move(700, 500);
  await page.getByRole('button', { name: 'Toggle sidebar' }).hover();
  await expect(page.locator('[data-sidebar-preview-shell="true"]')).toBeVisible();
  await expect(column).not.toHaveAttribute('data-sidebar-expanded', 'true');
  await expect(sidebarToolbar).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect.poll(() => sidebarToolbar.evaluate((element) => (
    getComputedStyle(element, '::after').display
  ))).toBe('none');
});

test('closing the mobile sidebar does not leave desktop material state active', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.addInitScript(() => {
    localStorage.setItem('redaction-storage-notice-seen', '1');
  });
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto('/');

  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  const sidebar = page.locator('[data-sidebar-container]');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.setViewportSize({ width: 700, height: 760 });
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  expect(await page.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(false);
  await page.waitForTimeout(50);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(260);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await page.waitForTimeout(260);

  await sidebar.evaluate((element) => {
    const expandedStates: Array<string | null> = [];
    const observer = new MutationObserver(() => {
      expandedStates.push(element.getAttribute('data-sidebar-expanded'));
    });
    observer.observe(element, { attributes: true, attributeFilter: ['data-sidebar-expanded'] });
    (window as typeof window & { __sidebarExpandedStates?: Array<string | null> }).__sidebarExpandedStates = expandedStates;
  });
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.waitForTimeout(300);
  const expandedStates = await page.evaluate(() => (
    (window as typeof window & { __sidebarExpandedStates?: Array<string | null> }).__sidebarExpandedStates ?? []
  ));
  expect(expandedStates).not.toContain('true');
  expect(await sidebar.getAttribute('data-sidebar-expanded')).toBeNull();
});

test('translucent sidebar material does not animate with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    localStorage.setItem('app-settings', JSON.stringify({
      appearance: { translucentSidebar: true },
    }));
  });
  await page.goto('/');

  const shell = page.locator('.noa-app-shell');
  await expect(page.locator('html')).toHaveAttribute('data-translucent-sidebar', 'enabled');
  await expect(shell).toHaveCSS('transition-property', 'none');
  await page.getByRole('button', { name: 'Toggle sidebar' }).click();
  await expect(shell).toHaveCSS('transition-property', 'none');
});

test('leaving settings does not replay the translucent sidebar expansion', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('redaction-storage-notice-seen', '1');
    localStorage.setItem('app-settings', JSON.stringify({
      appearance: { translucentSidebar: true },
    }));
  });
  await page.goto('/');

  const shell = page.locator('.noa-app-shell');
  const veil = (property: string) => shell.evaluate(
    (element, name) => getComputedStyle(element, '::before').getPropertyValue(name),
    property,
  );
  const settled = 'matrix(1, 0, 0, 1, 325, 0)';
  await expect(page.locator('html')).toHaveAttribute('data-translucent-sidebar', 'enabled');
  await expect.poll(() => veil('transform')).toBe(settled);

  await page.getByTitle('Settings').click();
  await expect(page.locator('html')).toHaveAttribute('data-settings-open', 'true');
  // Collected here; the frame sampler below is what gates the test.
  const whileOpen = { opacity: await veil('opacity'), transform: await veil('transform') };

  await page.getByRole('button', { name: 'Close settings' }).click();

  // Sample every frame of the window a replay would occupy; the veil must hold one value.
  const transforms = await shell.evaluate(async (element) => {
    const seen = new Set<string>();
    const deadline = performance.now() + 420;
    while (performance.now() < deadline) {
      seen.add(getComputedStyle(element, '::before').transform);
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    }
    return [...seen];
  });
  expect(transforms).toEqual([settled]);
  // The veil is hidden (not destroyed) while the dialog is open.
  expect(whileOpen).toEqual({ opacity: '0', transform: settled });
  expect(await veil('opacity')).toBe('1');
});

test('a restart with the sidebar already open does not sweep the translucent veil in', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('redaction-storage-notice-seen', '1');
    localStorage.setItem('app-settings', JSON.stringify({
      appearance: { translucentSidebar: true },
    }));
    const entries: string[] = [];
    (window as unknown as { __veilEntries: string[] }).__veilEntries = entries;
    document.addEventListener('transitionrun', (event) => {
      const transition = event as TransitionEvent;
      const target = transition.target as HTMLElement;
      if (transition.pseudoElement !== '::before') return;
      if (!target?.classList?.contains('noa-app-shell')) return;
      entries.push(transition.propertyName);
    }, true);
  });
  await page.goto('/');

  const shell = page.locator('.noa-app-shell');
  const entries = () => page.evaluate(() => (window as unknown as { __veilEntries: string[] }).__veilEntries);
  const settled = 'matrix(1, 0, 0, 1, 325, 0)';
  await expect(page.locator('html')).toHaveAttribute('data-translucent-sidebar', 'enabled');
  await expect.poll(() => shell.evaluate((element) => (
    getComputedStyle(element, '::before').transform
  ))).toBe(settled);

  // Regression: @starting-style fires on a restart, which swept the veil open behind a sidebar
  // that never closed. Assert on the entry transition, since the end state is identical.
  expect(await entries()).toEqual([]);

  // Positive control: a real toggle must produce an entry, or the check above is vacuous.
  const toggle = page.getByRole('button', { name: 'Toggle sidebar' });
  await toggle.click();
  await expect(page.locator('[data-sidebar-container]')).toHaveCSS('width', '0px');
  await toggle.click();
  await expect(page.locator('[data-sidebar-container]')).toHaveCSS('width', '325px');
  expect(await entries()).toContain('transform');
});

test('a recovered settings read merges and persists a queued change', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('redaction-storage-notice-seen', '1');
    localStorage.setItem('app-settings', JSON.stringify({
      appearance: { theme: 'light' },
      templates: {
        userTemplates: [{
          id: 'keep-template',
          name: 'Keep',
          content: 'important',
          createdAt: '2026-01-01',
        }],
      },
      backup: { autoBackupEnabled: true },
    }));
    const realGetItem = Storage.prototype.getItem;
    (window as typeof window & { __allowSettingsRead?: boolean }).__allowSettingsRead = false;
    Storage.prototype.getItem = function getItem(key: string) {
      if (key === 'app-settings'
        && !(window as typeof window & { __allowSettingsRead?: boolean }).__allowSettingsRead) {
        throw new DOMException('temporary', 'SecurityError');
      }
      return realGetItem.call(this, key);
    };
  });
  await page.goto('/');

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Appearance' }).click();
  // Base theme is a radiogroup (not a select).
  await page.getByRole('radiogroup', { name: 'Base theme' })
    .getByRole('radio', { name: 'Dark' }).click();
  await page.evaluate(() => {
    (window as typeof window & { __allowSettingsRead?: boolean }).__allowSettingsRead = true;
  });

  await expect.poll(() => page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('app-settings') ?? '{}');
    return saved.appearance?.theme;
  })).toBe('dark');
  const persisted = await page.evaluate(() => JSON.parse(localStorage.getItem('app-settings') ?? '{}'));
  expect(persisted.appearance.theme).toBe('dark');
  expect(persisted.templates.userTemplates).toEqual([{
    id: 'keep-template',
    name: 'Keep',
    content: 'important',
    createdAt: '2026-01-01',
  }]);
  expect(persisted.backup.autoBackupEnabled).toBe(true);
});

test('settings keeps primary controls inside the dialog at narrower widths', async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 700 });
  await page.goto('/');

  await page.getByTitle('Settings').click();
  const dialog = page.locator('[role="dialog"]');
  await expect(dialog).toBeVisible();
  await page.getByRole('tab', { name: 'Appearance' }).click();

  const dialogBox = await dialog.boundingBox();
  const themeSelectBox = await page.getByRole('radiogroup', { name: 'Base theme' }).boundingBox();

  expect(dialogBox).not.toBeNull();
  expect(themeSelectBox).not.toBeNull();
  if (!dialogBox || !themeSelectBox) {
    throw new Error('Settings dialog geometry could not be measured.');
  }

  expect(themeSelectBox.x + themeSelectBox.width).toBeLessThanOrEqual(dialogBox.x + dialogBox.width);
});

test('preview remounts with the current note after every sidebar switch', async ({ page }) => {
  // Regression: the preview once stayed blank after a switch when React's deferred value
  // never committed. It must reappear showing the switched-to note.
  await page.goto('/');
  // Dismiss the storage notice that overlays content.
  await page.getByRole('button', { name: 'Got it' }).click();
  const modeButton = page.getByRole('button', { name: /Switch to (Live Preview|Reading view)/ });
  const preview = page.locator('.prose').last();

  const marker = `switch-${Date.now()}`;
  await page.getByTitle('New note').click();
  await page.locator('.cm-content').last().click();
  await page.keyboard.type(marker);
  await modeButton.click();
  await expect(preview).toBeVisible();
  await expect(preview).toContainText(marker);

  // Switch via the tab strip (same transition the sidebar drives).
  const tabs = page.locator('[data-tab-id]');
  await tabs.filter({ hasText: 'Welcome to Noa' }).first().click();
  await expect(preview).toContainText('Welcome to Noa');

  await tabs.filter({ hasText: 'New Note' }).first().click();
  await expect(preview).toContainText(marker);
});
