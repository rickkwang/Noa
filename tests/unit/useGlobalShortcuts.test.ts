import { afterEach, describe, expect, it, vi } from 'vitest';

function createHookRunner() {
  const cleanups: Array<() => void> = [];
  return {
    react: {
      useRef<T>(initial: T) {
        return { current: initial };
      },
      useEffect(effect: () => void | (() => void)) {
        const cleanup = effect();
        if (typeof cleanup === 'function') cleanups.push(cleanup);
      },
    },
    cleanup() {
      while (cleanups.length > 0) cleanups.pop()?.();
    },
  };
}

class FakeHTMLElement {
  tagName: string;
  isContentEditable: boolean;
  constructor(tagName: string, isContentEditable = false) {
    this.tagName = tagName;
    this.isContentEditable = isContentEditable;
  }
}

describe('useGlobalShortcuts', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('fires Cmd+N/K/S/F even when an input or textarea is focused, while Cmd+[ yields to editable targets', async () => {
    const listeners: Array<(event: KeyboardEvent) => void> = [];
    vi.stubGlobal('HTMLElement', FakeHTMLElement);
    vi.stubGlobal('navigator', { platform: 'MacIntel' });
    vi.stubGlobal('document', {
      activeElement: null,
      querySelector: () => null,
    });
    vi.stubGlobal('window', {
      addEventListener: (_type: string, fn: (event: KeyboardEvent) => void) => { listeners.push(fn); },
      removeEventListener: vi.fn(),
    });

    const runner = createHookRunner();
    vi.doMock('react', () => runner.react);
    const { useGlobalShortcuts } = await import('../../src/hooks/useGlobalShortcuts');

    const onCreateNote = vi.fn();
    const onOpenCommandPalette = vi.fn();
    const onForceSave = vi.fn();
    const onFocusSearch = vi.fn();
    const onNavigateHistory = vi.fn();

    useGlobalShortcuts({
      searchQuery: '',
      searchInputRef: { current: null },
      onCreateNote,
      onOpenDailyNote: vi.fn(),
      onOpenCommandPalette,
      onFocusSearch,
      onClearSearch: vi.fn(),
      onForceSave,
      onNavigateHistory,
    });

    const dispatch = (init: { key: string; code?: string; metaKey?: boolean; target?: unknown }) => {
      const preventDefault = vi.fn();
      const event = {
        key: init.key,
        code: init.code ?? '',
        metaKey: Boolean(init.metaKey),
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        repeat: false,
        defaultPrevented: false,
        target: init.target ?? null,
        preventDefault,
      } as unknown as KeyboardEvent;
      for (const listener of listeners) listener(event);
      return preventDefault;
    };

    const focusedInput = new FakeHTMLElement('INPUT');
    const focusedTextarea = new FakeHTMLElement('TEXTAREA');

    // Core app shortcuts fire intentionally even when an input/textarea is focused.
    dispatch({ key: 'n', metaKey: true, target: focusedInput });
    dispatch({ key: 'k', metaKey: true, target: focusedInput });
    dispatch({ key: 's', metaKey: true, target: focusedTextarea });
    dispatch({ key: 'f', metaKey: true, target: focusedTextarea });

    expect(onCreateNote).toHaveBeenCalledTimes(1);
    expect(onOpenCommandPalette).toHaveBeenCalledTimes(1);
    expect(onForceSave).toHaveBeenCalledTimes(1);
    expect(onFocusSearch).toHaveBeenCalledTimes(1);

    // History navigation yields when focused inside an editable target (Cmd+[ is outdent in editor),
    // but fires on non-editable targets.
    dispatch({ key: '[', code: 'BracketLeft', metaKey: true, target: focusedInput });
    expect(onNavigateHistory).not.toHaveBeenCalled();

    dispatch({ key: '[', code: 'BracketLeft', metaKey: true, target: new FakeHTMLElement('DIV') });
    expect(onNavigateHistory).toHaveBeenCalledWith(-1);

    runner.cleanup();
  });
});
