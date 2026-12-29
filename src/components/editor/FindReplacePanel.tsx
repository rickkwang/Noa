import { EditorView } from '@codemirror/view';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, X } from '@/src/lib/icons';
import { ICON_SIZE } from '@/src/lib/iconSize';

interface FindReplacePanelProps {
  editorViewRef: React.RefObject<EditorView | null>;
  content: string;
  onClose: () => void;
}

interface Match {
  from: number;
  to: number;
}

function findAllMatches(doc: string, query: string, caseSensitive: boolean, useRegex: boolean): Match[] {
  if (!query) return [];
  try {
    const flags = caseSensitive ? 'g' : 'gi';
    const pattern = useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(pattern, flags);
    const matches: Match[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(doc)) !== null) {
      matches.push({ from: m.index, to: m.index + m[0].length });
      // Guard against zero-width matches causing infinite loops
      if (m[0].length === 0) re.lastIndex++;
    }
    return matches;
  } catch {
    return [];
  }
}

export function FindReplacePanel({ editorViewRef, content, onClose }: FindReplacePanelProps) {
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [matches, setMatches] = useState<Match[]>([]);
  const [regexError, setRegexError] = useState(false);

  const findInputRef = useRef<HTMLInputElement>(null);

  // Focus the find input on open
  useEffect(() => {
    findInputRef.current?.focus();
    findInputRef.current?.select();
  }, []);

  // Read the live document (not the possibly-stale `content` prop during IME) so match positions agree with replace/scroll.
  useEffect(() => {
    const view = editorViewRef.current;
    if (!view) return;
    const doc = view.state.doc.toString();

    if (!findText) {
      setMatches([]);
      setCurrentIndex(0);
      setRegexError(false);
      // Clear decorations
      view.dispatch({ effects: [] });
      return;
    }

    try {
      if (useRegex) new RegExp(findText); // validate
      setRegexError(false);
    } catch {
      setRegexError(true);
      setMatches([]);
      return;
    }

    const found = findAllMatches(doc, findText, caseSensitive, useRegex);
    setMatches(found);
    setCurrentIndex(prev => Math.min(prev, Math.max(0, found.length - 1)));
  }, [findText, caseSensitive, useRegex, editorViewRef, content]);

  // Scroll to current match
  useEffect(() => {
    const view = editorViewRef.current;
    if (!view) return;
    const match = findAllMatches(view.state.doc.toString(), findText, caseSensitive, useRegex)[currentIndex];
    if (!match) return;
    view.dispatch({
      selection: { anchor: match.from, head: match.to },
      scrollIntoView: true,
    });
  }, [currentIndex, findText, caseSensitive, useRegex, editorViewRef]);

  const goNext = useCallback(() => {
    if (matches.length === 0) return;
    setCurrentIndex(i => (i + 1) % matches.length);
  }, [matches.length]);

  const goPrev = useCallback(() => {
    if (matches.length === 0) return;
    setCurrentIndex(i => (i - 1 + matches.length) % matches.length);
  }, [matches.length]);

  const replaceOne = useCallback(() => {
    const view = editorViewRef.current;
    if (!view || matches.length === 0) return;
    const match = findAllMatches(view.state.doc.toString(), findText, caseSensitive, useRegex)[currentIndex];
    if (!match) return;

    let insertText = replaceText;
    if (useRegex) {
      try {
        const flags = caseSensitive ? '' : 'i';
        const re = new RegExp(findText, flags);
        const original = view.state.doc.sliceString(match.from, match.to);
        insertText = original.replace(re, replaceText);
      } catch { /* fallback to literal */ }
    }

    view.dispatch({
      changes: { from: match.from, to: match.to, insert: insertText },
      selection: { anchor: match.from + insertText.length },
    });
    view.focus();
    // matches will recompute via the effect
  }, [editorViewRef, matches, currentIndex, replaceText, findText, caseSensitive, useRegex]);

  const replaceAll = useCallback(() => {
    const view = editorViewRef.current;
    if (!view || matches.length === 0) return;

    // CodeMirror applies all changes against the same document.
    const changes = findAllMatches(view.state.doc.toString(), findText, caseSensitive, useRegex).map(m => {
      let insertText = replaceText;
      if (useRegex) {
        try {
          const flags = caseSensitive ? '' : 'i';
          const re = new RegExp(findText, flags);
          const original = view.state.doc.sliceString(m.from, m.to);
          insertText = original.replace(re, replaceText);
        } catch { /* fallback */ }
      }
      return { from: m.from, to: m.to, insert: insertText };
    });

    view.dispatch({ changes });
    view.focus();
  }, [editorViewRef, matches, replaceText, findText, caseSensitive, useRegex]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) goPrev(); else goNext();
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  }, [goNext, goPrev, onClose]);

  const bg = 'var(--bg-secondary)';
  const border = 'var(--divider-subtle)';
  const text = 'var(--text-primary)';
  const inputBg = 'var(--color-wash)';
  const mutedText = 'var(--color-ink-muted)';
  const accent = 'var(--accent-color)';

  return (
    <div
      className="shrink-0 border-b font-ui text-xs"
      style={{ background: bg, borderColor: border, color: text }}
    >
      {/* Find row */}
      <div className="flex items-center gap-bond px-group py-item">
        {/* expand/collapse replace */}
        <button
          onClick={() => setShowReplace(v => !v)}
          title={showReplace ? 'Hide replace' : 'Show replace'}
          className="noa-icon-button-sm hover:opacity-70 noa-press"
          style={{ color: mutedText }}
        >
          {showReplace ? <ChevronDown size={ICON_SIZE.glyph} /> : <ChevronUp size={ICON_SIZE.glyph} />}
        </button>

        {/* find input */}
        <input
          ref={findInputRef}
          value={findText}
          onChange={e => { setFindText(e.target.value); setCurrentIndex(0); }}
          onKeyDown={handleKeyDown}
          placeholder="Find…"
          className="flex-1 min-w-0 outline-none rounded-md px-item py-bond text-xs font-ui"
          style={{
            background: inputBg,
            color: regexError ? 'var(--accent-color)' : text,
            border: `1px solid ${regexError ? 'var(--accent-color)' : border}`,
          }}
          spellCheck={false}
        />

        {/* match count */}
        <span className="shrink-0 tabular-nums" style={{ color: mutedText, minWidth: '3rem', textAlign: 'center' }}>
          {matches.length === 0
            ? (findText ? '0 / 0' : '')
            : `${currentIndex + 1} / ${matches.length}`}
        </span>

        {/* Aa case */}
        <button
          onClick={() => setCaseSensitive(v => !v)}
          title="Case sensitive"
          className="shrink-0 rounded-md px-bond py-bond border font-bold uppercase tracking-wider"
          style={{
            borderColor: caseSensitive ? accent : border,
            color: caseSensitive ? accent : mutedText,
            background: 'transparent',
          }}
        >
          Aa
        </button>

        {/* .* regex */}
        <button
          onClick={() => setUseRegex(v => !v)}
          title="Regular expression"
          className="shrink-0 rounded-md px-bond py-bond border font-bold"
          style={{
            borderColor: useRegex ? accent : border,
            color: useRegex ? accent : mutedText,
            background: 'transparent',
          }}
        >
          .*
        </button>

        {/* prev / next */}
        <button onClick={goPrev} disabled={matches.length === 0} title="Previous (Shift+Enter)"
          className="noa-icon-button-sm disabled:opacity-40 hover:opacity-70">
          <ChevronUp size={ICON_SIZE.glyph} />
        </button>
        <button onClick={goNext} disabled={matches.length === 0} title="Next (Enter)"
          className="noa-icon-button-sm disabled:opacity-40 hover:opacity-70">
          <ChevronDown size={ICON_SIZE.glyph} />
        </button>

        <button onClick={onClose} title="Close (Esc)" className="noa-icon-button-sm hover:opacity-70 ml-bond">
          <X size={ICON_SIZE.glyph} />
        </button>
      </div>

      {/* Replace row */}
      {showReplace && (
        <div className="flex items-center gap-bond px-group pb-item">
          {/* spacer to align with find input */}
          <div className="w-5 shrink-0" />

          <input
            value={replaceText}
            onChange={e => setReplaceText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } }}
            placeholder="Replace…"
            className="flex-1 min-w-0 outline-none rounded-md px-item py-bond text-xs font-ui"
            style={{ background: inputBg, color: text, border: `1px solid ${border}` }}
            spellCheck={false}
          />

          <button
            onClick={replaceOne}
            disabled={matches.length === 0}
            className="shrink-0 rounded-md border px-item py-bond uppercase tracking-wider font-bold text-micro disabled:opacity-40 hover:opacity-80 noa-press"
            style={{ borderColor: border, color: text, background: 'transparent' }}
          >
            Replace
          </button>
          <button
            onClick={replaceAll}
            disabled={matches.length === 0}
            className="shrink-0 rounded-md border px-item py-bond uppercase tracking-wider font-bold text-micro disabled:opacity-40 hover:opacity-80 noa-press"
            style={{ borderColor: border, color: text, background: 'transparent' }}
          >
            All
          </button>
        </div>
      )}
    </div>
  );
}
