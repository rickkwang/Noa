import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language';
import { Annotation, Compartment, EditorState, Transaction } from '@codemirror/state';
import { EditorView, keymap, ViewUpdate, placeholder as cmPlaceholder } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { useEffect, useRef, useCallback } from 'react';
import { headingMatches } from '../../lib/noteUtils';
import { Note } from '../../types';
import { CALLOUT_TONES } from './callouts';
import { codeDecorations } from './codeDecorations';
import { buildMinimalReplaceChange } from './contentSync';
import { frontmatterEnd, hiddenFrontmatter } from './hiddenFrontmatter';
import { hideTaskMarkers } from './hideTaskMarkers';
import { inlineTitle, setInlineTitle } from './inlineTitle';
import { landedLine, markLandedLine } from './landedLine';
import { followLinkOnClick, livePreview, livePreviewRefresh, type LivePreviewContext, type OpenableLink } from './livePreview';
import { livePreviewBlocks } from './livePreviewBlocks';
import { livePreviewFolding } from './livePreviewFold';

// Marks external content syncs so they stay out of the user's undo history.
const remoteSyncAnnotation = Annotation.define<boolean>();

// A bulleted, numbered or task line; Tab nests these.
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s/;

// Module-level pure function — no stale closure risk
function applyInlineFormat(view: EditorView, before: string, after: string, placeholder: string): boolean {
  const { from, to } = view.state.selection.main;
  const selected = view.state.doc.sliceString(from, to);
  const text = selected || placeholder;
  view.dispatch({
    changes: { from, to, insert: before + text + after },
    selection: { anchor: from + before.length, head: from + before.length + text.length },
  });
  view.focus();
  return true;
}

// Warm dark palette: bg #2D2D2B, text #F0EFEC (matches --text-primary), accent #CC7D5E
// Callout lines take their tone from callouts.ts, as the Reading view's callouts do (PreviewPane).
function calloutTheme(isDark: boolean) {
  const rules: Record<string, Record<string, string>> = {
    '.cm-lp-callout': { paddingLeft: '1rem' },
    '.cm-lp-callout-title': { fontWeight: 'var(--font-weight-content-bold)', fontSize: '0.85em', textTransform: 'uppercase', letterSpacing: '0.05em' },
  };
  for (const [name, tone] of Object.entries(CALLOUT_TONES)) {
    const color = isDark ? tone.dark : tone.light;
    rules[`.cm-lp-callout-${name}`] = { borderLeft: `3px solid ${color}`, backgroundColor: isDark ? tone.darkBg : tone.lightBg };
    rules[`.cm-lp-callout-${name} .cm-lp-callout-title`] = { color };
  }
  return rules;
}

const darkTheme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'transparent', color: '#F0EFEC' },
  '.cm-content': { caretColor: '#F0EFEC', fontFamily: 'inherit', fontSize: 'inherit', lineHeight: 'inherit', padding: '2rem 2rem 3.5rem 0.375rem' },
  '.cm-focused': { outline: 'none !important' },
  '&.cm-focused': { outline: 'none !important' },
  // CodeMirror's base theme pins the scroller at 1.4, which .cm-content then
  // inherits — without this the Line Height setting never reaches edit mode.
  // The text sits 2rem in on each side, as in the reading view: 1.625rem here plus .cm-content's padding. The side
  // padding stays inside .cm-content so a click there still lands in the editor, and the 0.375rem on its left keeps
  // Properties rows (which hang that far left of the text) clear of the scroller's clip. The note rail's reserve (0
  // while hidden) is right padding here, as in the reading view, so the scrollbar stays at the window edge.
  '.cm-scroller': { overflow: 'auto', scrollbarGutter: 'stable', fontFamily: 'inherit', lineHeight: 'inherit', paddingLeft: '1.625rem', paddingRight: 'var(--noa-rail-reserve, 0px)' },
  '.cm-line': { padding: '0' },
  // Obsidian 1.14's heading scale, mirrored by `.prose h1…h6` in index.css so headings don't jump between edit and preview.
  '.cm-lp-h1': { fontSize: '1.618em', lineHeight: '1.2' },
  '.cm-lp-h2': { fontSize: '1.462em', lineHeight: '1.2' },
  '.cm-lp-h3': { fontSize: '1.318em', lineHeight: '1.3' },
  '.cm-lp-h4': { fontSize: '1.188em', lineHeight: '1.4' },
  '.cm-lp-h5': { fontSize: '1.076em', lineHeight: '1.5' },
  '.cm-lp-h6': { lineHeight: '1.5' },
  '.cm-lp-heading': { paddingTop: '1rem' },
  '.cm-code-line': { background: 'rgba(204,125,94,0.06)', borderLeft: '2px solid rgba(204,125,94,0.45)', color: '#F0EFEC' },
  '.cm-inline-code': { background: 'rgba(204,125,94,0.10)', color: '#CC7D5E' },
  '.cm-lp-table code': { background: 'rgba(204,125,94,0.10)', color: '#CC7D5E' },
  '.cm-lp-table mark': { backgroundColor: 'rgba(204,125,94,0.25)', color: 'inherit', borderRadius: '2px', padding: '0 2px' },
  // The ListMark's own highlight span sits inside the mark, so it is coloured too.
  '.cm-lp-list-number, .cm-lp-list-number *': { color: '#F9F9F7' },
  '.cm-lp-footnote-def, .cm-lp-comment': { color: 'rgba(249,249,247,0.6)' },
  '.cm-lp-quote': { borderLeft: '2px solid #CC7D5E', paddingLeft: '1rem', color: 'rgba(249,249,247,0.72)' },
  '.cm-lp-wikilink': { color: '#CC7D5E', textDecoration: 'underline' },
  '.cm-lp-bullet': { display: 'inline-block', width: '1.4em', textAlign: 'center', color: '#F9F9F7' },
  '.cm-lp-hr': { display: 'block', padding: '0.9em 0' },
  '.cm-lp-hr::after': { content: "''", display: 'block', borderTop: '1px solid rgba(249,249,247,0.14)' },
  '.cm-lp-checkbox': { display: 'inline-block', boxSizing: 'border-box', width: '0.95em', height: '0.95em', margin: '0 0.45em 0 0', border: '1.5px solid rgba(249,249,247,0.45)', borderRadius: '3px', verticalAlign: '-0.12em', cursor: 'pointer' },
  '.cm-lp-checkbox-checked': { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#CC7D5E', borderColor: '#CC7D5E', color: 'var(--surface-page, #F9F9F7)' },
  '.cm-lp-task-done': { textDecoration: 'line-through', opacity: '0.45' },
  '.cm-lp-link': { color: '#CC7D5E', textDecoration: 'underline' },
  '.cm-lp-highlight': { backgroundColor: 'rgba(204,125,94,0.25)', borderRadius: '2px', padding: '0 2px' },
  '.cm-lp-footnote': { color: '#CC7D5E', fontSize: '0.75em', verticalAlign: 'super', fontWeight: 'var(--font-weight-content-bold)' },
  ...calloutTheme(true),
  '.cm-lp-image': { display: 'block', padding: '0.5em 0' },
  '.cm-lp-image img': { display: 'block', maxWidth: '100%', height: 'auto', borderRadius: '4px' },
  '.cm-lp-block': { display: 'block', padding: '0.6em 0', overflowX: 'auto' },
  '.cm-lp-math-block': { textAlign: 'center' },
  '.cm-lp-mermaid': { textAlign: 'center' },
  '.cm-lp-table table': { borderCollapse: 'collapse', width: '100%' },
  // The td holds the handles; its text sits in .cm-lp-cell, stretched to the row's height so a click anywhere in the
  // cell opens it (Obsidian's tr height: 1px trick).
  '.cm-lp-table tr': { height: '1px' },
  '.cm-lp-table th, .cm-lp-table td': { border: '1px solid rgba(249,249,247,0.14)', padding: '0', position: 'relative', height: 'inherit', textAlign: 'left' },
  '.cm-lp-cell': { padding: '0.3em 0.6em', height: '100%', boxSizing: 'border-box', outline: 'none' },
  '.cm-lp-table-selected': { backgroundColor: 'rgba(204,125,94,0.12)' },
  '.cm-lp-table-drop': { boxShadow: 'inset 0 0 0 2px #CC7D5E' },
  // The padding holds the handles (top, left) and the add buttons (bottom, right), as Obsidian's 16px widget padding
  // does; the negative margin keeps the table as wide as the text column.
  // Focused while a row or column is selected (for its keys); the selection tint is the only highlight.
  // Line wrapping's `overflow-wrap: anywhere` would let every cell shrink to one character, squeezing columns; Obsidian
  // resets the same three properties on its table widget.
  '.cm-lp-table': { padding: '1rem', margin: '0 -1rem', outline: 'none', whiteSpace: 'normal', overflowWrap: 'normal', wordBreak: 'normal' },
  '.cm-lp-table-handle': { position: 'absolute', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '4px', color: 'var(--noa-tex-bracket)', opacity: '0', cursor: 'grab', userSelect: 'none' },
  '.cm-lp-table-handle:hover': { opacity: '1' },
  '.cm-lp-table-handle-active': { opacity: '1', backgroundColor: '#CC7D5E', color: '#FFFFFF' },
  '.cm-lp-table-row-handle': { top: '0', right: '100%', width: 'calc(1rem - 2px)', height: '100%' },
  '.cm-lp-table-column-handle': { bottom: '100%', left: '0', width: '100%', height: 'calc(1rem - 2px)' },
  // As wide as the table when it overflows the column, so the add buttons stay on its edges (Obsidian's fit-content
  // .table-wrapper); never narrower than the column, so a short table still spans it.
  '.cm-lp-table-inner': { position: 'relative', width: 'fit-content', minWidth: '100%' },
  '.cm-lp-table-btn': { position: 'absolute', display: 'flex', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box', border: '1px solid rgba(249,249,247,0.14)', color: 'var(--noa-tex-bracket)', opacity: '0', transition: 'opacity 0s 0.1s', cursor: 'pointer', userSelect: 'none' },
  '.cm-lp-table-btn:hover': { opacity: '1' },
  '.cm-lp-table-add-row': { top: '100%', left: '0', width: '100%', height: '1rem', borderTop: 'none' },
  '.cm-lp-table-add-column': { top: '0', left: '100%', width: '1rem', height: '100%', borderLeft: 'none' },
  // Headers stay on one line, as in the Reading view's table (PreviewPane), so both size the columns alike.
  '.cm-lp-table th': { fontWeight: 'var(--font-weight-content-bold)', whiteSpace: 'nowrap' },
  '.cm-lp-fold': { color: 'rgba(249,249,247,0.45)', cursor: 'pointer', opacity: '0', userSelect: 'none' },
  '.cm-lp-fold-closed': { opacity: '1' },
  '.cm-gutterElement:hover .cm-lp-fold': { opacity: '1' },
  '.cm-cursor': { borderLeftColor: '#F0EFEC' },
  '.cm-selectionBackground': { backgroundColor: 'rgba(204,125,94,0.25)' },
  '&.cm-focused .cm-selectionBackground': { backgroundColor: 'rgba(204,125,94,0.38)' },
  '.cm-activeLine': { backgroundColor: 'rgba(249,249,247,0.03)' },
  // CodeMirror pins the gutter with an inline position: sticky, so it stays in the flex flow; the negative margin
  // hangs it in the scroller's left inset instead of pushing the text column right. A sticky inset of 0 would
  // clamp it back inside that inset (sticky honours scroller padding), and lines wrap, so there's nothing to pin.
  '.cm-gutters': { width: '1.25rem', marginInlineStart: '-1.25rem', insetInlineStart: 'auto', backgroundColor: 'transparent', border: 'none' },
  '.cm-placeholder': { color: 'rgba(249,249,247,0.28)' },
}, { dark: true });

const darkMarkdownHighlightStyle = HighlightStyle.define([
  // Heading sizes are line classes (.cm-lp-h1…h6 in the editor theme); these only set the weight (--noa-h1-weight… in index.css).
  { tag: tags.heading1, fontWeight: 'var(--noa-h1-weight)' },
  { tag: tags.heading2, fontWeight: 'var(--noa-h2-weight)' },
  { tag: tags.heading3, fontWeight: 'var(--noa-h3-weight)' },
  { tag: tags.heading4, fontWeight: 'var(--noa-h4-weight)' },
  { tag: tags.heading5, fontWeight: 'var(--noa-h5-weight)' },
  { tag: tags.heading6, fontWeight: 'var(--noa-h6-weight)' },
  // Matches `.prose strong` in index.css.
  { tag: tags.strong, fontWeight: 'var(--font-weight-content-bold)' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.link, color: '#CC7D5E', textDecoration: 'underline' },
  // Dimmed as `del` is in the Reading view (PreviewPane).
  { tag: tags.strikethrough, textDecoration: 'line-through', opacity: '0.55' },
  { tag: [tags.processingInstruction, tags.meta], color: 'rgba(249,249,247,0.32)', fontFamily: 'inherit' },
]);

const lightTheme = EditorView.theme({
  '&': { height: '100%', backgroundColor: 'transparent', color: '#2D2D2B' },
  '.cm-content': { caretColor: '#2D2D2B', fontFamily: 'inherit', fontSize: 'inherit', lineHeight: 'inherit', padding: '2rem 2rem 3.5rem 0.375rem' },
  '.cm-focused': { outline: 'none !important' },
  '&.cm-focused': { outline: 'none !important' },
  // The text sits 2rem in on each side, as in the reading view: 1.625rem here plus .cm-content's padding. The side
  // padding stays inside .cm-content so a click there still lands in the editor, and the 0.375rem on its left keeps
  // Properties rows (which hang that far left of the text) clear of the scroller's clip. The note rail's reserve (0
  // while hidden) is right padding here, as in the reading view, so the scrollbar stays at the window edge.
  '.cm-scroller': { overflow: 'auto', scrollbarGutter: 'stable', fontFamily: 'inherit', lineHeight: 'inherit', paddingLeft: '1.625rem', paddingRight: 'var(--noa-rail-reserve, 0px)' },
  '.cm-line': { padding: '0' },
  // Obsidian 1.14's heading scale, mirrored by `.prose h1…h6` in index.css so headings don't jump between edit and preview.
  '.cm-lp-h1': { fontSize: '1.618em', lineHeight: '1.2' },
  '.cm-lp-h2': { fontSize: '1.462em', lineHeight: '1.2' },
  '.cm-lp-h3': { fontSize: '1.318em', lineHeight: '1.3' },
  '.cm-lp-h4': { fontSize: '1.188em', lineHeight: '1.4' },
  '.cm-lp-h5': { fontSize: '1.076em', lineHeight: '1.5' },
  '.cm-lp-h6': { lineHeight: '1.5' },
  '.cm-lp-heading': { paddingTop: '1rem' },
  '.cm-code-line': { background: 'rgba(204,125,94,0.09)', borderLeft: '2px solid rgba(204,125,94,0.6)', color: '#2D2D2B' },
  '.cm-inline-code': { background: 'rgba(204,125,94,0.14)', color: '#CC7D5E' },
  '.cm-lp-table code': { background: 'rgba(204,125,94,0.14)', color: '#CC7D5E' },
  '.cm-lp-table mark': { backgroundColor: 'rgba(204,125,94,0.25)', color: 'inherit', borderRadius: '2px', padding: '0 2px' },
  // The ListMark's own highlight span sits inside the mark, so it is coloured too.
  '.cm-lp-list-number, .cm-lp-list-number *': { color: '#2D2D2B' },
  '.cm-lp-footnote-def, .cm-lp-comment': { color: '#2D2D2B99' },
  '.cm-lp-quote': { borderLeft: '2px solid #CC7D5E', paddingLeft: '1rem', color: 'rgba(45,45,43,0.75)' },
  '.cm-lp-wikilink': { color: '#CC7D5E', textDecoration: 'underline' },
  '.cm-lp-bullet': { display: 'inline-block', width: '1.4em', textAlign: 'center', color: '#2D2D2B' },
  '.cm-lp-hr': { display: 'block', padding: '0.9em 0' },
  '.cm-lp-hr::after': { content: "''", display: 'block', borderTop: '1px solid #2D2D2B24' },
  '.cm-lp-checkbox': { display: 'inline-block', boxSizing: 'border-box', width: '0.95em', height: '0.95em', margin: '0 0.45em 0 0', border: '1.5px solid #2D2D2B73', borderRadius: '3px', verticalAlign: '-0.12em', cursor: 'pointer' },
  '.cm-lp-checkbox-checked': { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#CC7D5E', borderColor: '#CC7D5E', color: 'var(--surface-page, #F9F9F7)' },
  '.cm-lp-task-done': { textDecoration: 'line-through', opacity: '0.45' },
  '.cm-lp-link': { color: '#CC7D5E', textDecoration: 'underline' },
  '.cm-lp-highlight': { backgroundColor: 'rgba(204,125,94,0.25)', borderRadius: '2px', padding: '0 2px' },
  '.cm-lp-footnote': { color: '#CC7D5E', fontSize: '0.75em', verticalAlign: 'super', fontWeight: 'var(--font-weight-content-bold)' },
  ...calloutTheme(false),
  '.cm-lp-image': { display: 'block', padding: '0.5em 0' },
  '.cm-lp-image img': { display: 'block', maxWidth: '100%', height: 'auto', borderRadius: '4px' },
  '.cm-lp-block': { display: 'block', padding: '0.6em 0', overflowX: 'auto' },
  '.cm-lp-math-block': { textAlign: 'center' },
  '.cm-lp-mermaid': { textAlign: 'center' },
  '.cm-lp-table table': { borderCollapse: 'collapse', width: '100%' },
  // The td holds the handles; its text sits in .cm-lp-cell, stretched to the row's height so a click anywhere in the
  // cell opens it (Obsidian's tr height: 1px trick).
  '.cm-lp-table tr': { height: '1px' },
  '.cm-lp-table th, .cm-lp-table td': { border: '1px solid #2D2D2B24', padding: '0', position: 'relative', height: 'inherit', textAlign: 'left' },
  '.cm-lp-cell': { padding: '0.3em 0.6em', height: '100%', boxSizing: 'border-box', outline: 'none' },
  '.cm-lp-table-selected': { backgroundColor: 'rgba(204,125,94,0.12)' },
  '.cm-lp-table-drop': { boxShadow: 'inset 0 0 0 2px #CC7D5E' },
  // The padding holds the handles (top, left) and the add buttons (bottom, right), as Obsidian's 16px widget padding
  // does; the negative margin keeps the table as wide as the text column.
  // Focused while a row or column is selected (for its keys); the selection tint is the only highlight.
  // Line wrapping's `overflow-wrap: anywhere` would let every cell shrink to one character, squeezing columns; Obsidian
  // resets the same three properties on its table widget.
  '.cm-lp-table': { padding: '1rem', margin: '0 -1rem', outline: 'none', whiteSpace: 'normal', overflowWrap: 'normal', wordBreak: 'normal' },
  '.cm-lp-table-handle': { position: 'absolute', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '4px', color: 'var(--noa-tex-bracket)', opacity: '0', cursor: 'grab', userSelect: 'none' },
  '.cm-lp-table-handle:hover': { opacity: '1' },
  '.cm-lp-table-handle-active': { opacity: '1', backgroundColor: '#CC7D5E', color: '#FFFFFF' },
  '.cm-lp-table-row-handle': { top: '0', right: '100%', width: 'calc(1rem - 2px)', height: '100%' },
  '.cm-lp-table-column-handle': { bottom: '100%', left: '0', width: '100%', height: 'calc(1rem - 2px)' },
  // As wide as the table when it overflows the column, so the add buttons stay on its edges (Obsidian's fit-content
  // .table-wrapper); never narrower than the column, so a short table still spans it.
  '.cm-lp-table-inner': { position: 'relative', width: 'fit-content', minWidth: '100%' },
  '.cm-lp-table-btn': { position: 'absolute', display: 'flex', alignItems: 'center', justifyContent: 'center', boxSizing: 'border-box', border: '1px solid #2D2D2B24', color: 'var(--noa-tex-bracket)', opacity: '0', transition: 'opacity 0s 0.1s', cursor: 'pointer', userSelect: 'none' },
  '.cm-lp-table-btn:hover': { opacity: '1' },
  '.cm-lp-table-add-row': { top: '100%', left: '0', width: '100%', height: '1rem', borderTop: 'none' },
  '.cm-lp-table-add-column': { top: '0', left: '100%', width: '1rem', height: '100%', borderLeft: 'none' },
  // Headers stay on one line, as in the Reading view's table (PreviewPane), so both size the columns alike.
  '.cm-lp-table th': { fontWeight: 'var(--font-weight-content-bold)', whiteSpace: 'nowrap' },
  '.cm-lp-fold': { color: '#2D2D2B73', cursor: 'pointer', opacity: '0', userSelect: 'none' },
  '.cm-lp-fold-closed': { opacity: '1' },
  '.cm-gutterElement:hover .cm-lp-fold': { opacity: '1' },
  '.cm-cursor': { borderLeftColor: '#2D2D2B' },
  '.cm-selectionBackground': { backgroundColor: '#CC7D5E40' },
  '&.cm-focused .cm-selectionBackground': { backgroundColor: '#CC7D5E60' },
  '.cm-activeLine': { backgroundColor: 'transparent' },
  // CodeMirror pins the gutter with an inline position: sticky, so it stays in the flex flow; the negative margin
  // hangs it in the scroller's left inset instead of pushing the text column right. A sticky inset of 0 would
  // clamp it back inside that inset (sticky honours scroller padding), and lines wrap, so there's nothing to pin.
  '.cm-gutters': { width: '1.25rem', marginInlineStart: '-1.25rem', insetInlineStart: 'auto', backgroundColor: 'transparent', border: 'none' },
  '.cm-placeholder': { color: '#2D2D2B50' },
});

const markdownHighlightStyle = HighlightStyle.define([
  // Heading sizes are line classes (.cm-lp-h1…h6 in the editor theme); these only set the weight (--noa-h1-weight… in index.css).
  { tag: tags.heading1, fontWeight: 'var(--noa-h1-weight)' },
  { tag: tags.heading2, fontWeight: 'var(--noa-h2-weight)' },
  { tag: tags.heading3, fontWeight: 'var(--noa-h3-weight)' },
  { tag: tags.heading4, fontWeight: 'var(--noa-h4-weight)' },
  { tag: tags.heading5, fontWeight: 'var(--noa-h5-weight)' },
  { tag: tags.heading6, fontWeight: 'var(--noa-h6-weight)' },
  // Matches `.prose strong` in index.css.
  { tag: tags.strong, fontWeight: 'var(--font-weight-content-bold)' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.link, color: '#CC7D5E', textDecoration: 'underline' },
  // Dimmed as `del` is in the Reading view (PreviewPane).
  { tag: tags.strikethrough, textDecoration: 'line-through', opacity: '0.55' },
  { tag: [tags.processingInstruction, tags.meta], color: '#2D2D2B40', fontFamily: 'inherit' },
]);

// Caps the text column to a reading width. Padding stays in the base theme's .cm-content shorthand so
// this compartment's ordering can't clobber it; the cap adds that side padding back (0.375rem + 2rem) so the
// text itself is as wide as the reading view's.
const buildWidthTheme = (w: number) => EditorView.theme({
  '.cm-content': { maxWidth: `calc(${w}px + 2.375rem)`, margin: '0 auto', boxSizing: 'border-box' },
});

const buildReadOnlyExtensions = (readOnly: boolean) => [
  EditorState.readOnly.of(readOnly),
  EditorView.editable.of(!readOnly),
];

interface UseCodeMirrorOptions {
  containerRef: React.RefObject<HTMLDivElement | null>;
  note: Note | undefined;
  isDark: boolean;
  onUpdate: (content: string) => void;
  onMentionTrigger: (query: { query: string; index: number; x: number; y: number } | null) => void;
  onSlashTrigger: (query: { query: string; index: number; x: number; y: number } | null) => void;
  editPaneRef: React.RefObject<HTMLDivElement | null>;
  maxWidth: number;
  readOnly?: boolean;
  /** Element under the inline title that the Properties UI is portalled into. */
  propertiesSlot?: HTMLElement;
  /** Opens the Properties name input; returns false when the note can't take a property right now. */
  onAddProperty?: (trigger: 'dashes' | 'shortcut') => boolean;
  /** Cmd/Ctrl+click target in Live Preview; the editor never navigates by itself. */
  onOpenLink?: (link: OpenableLink) => void;
  /** Object URL for an image reference in the note; changes re-draw Live Preview images. */
  resolveImage?: (target: string, wiki: boolean) => string | undefined;
}

export function useCodeMirror({
  containerRef,
  note,
  isDark,
  onUpdate,
  onMentionTrigger,
  onSlashTrigger,
  editPaneRef,
  maxWidth,
  readOnly = false,
  propertiesSlot,
  onAddProperty,
  onOpenLink,
  resolveImage,
}: UseCodeMirrorOptions) {
  const editorViewRef = useRef<EditorView | null>(null);
  const savedCursorRef = useRef<number>(0);
  const lastBuiltNoteIdRef = useRef<string | undefined>(undefined);
  // Per-note cursor so A → B → A restores A's position. Written on teardown only; deleted notes age out.
  const cursorByNoteIdRef = useRef<Map<string, number>>(new Map());
  const widthCompartmentRef = useRef(new Compartment());
  const maxWidthRef = useRef(maxWidth);
  const readOnlyCompartmentRef = useRef(new Compartment());
  const readOnlyRef = useRef(readOnly);

  // Mirror of the EditorView's content, so React round trips skip another O(doc) serialization.
  // Remote transactions update it too, so an older local value can't mask an external A -> B -> A.
  const editorContentRef = useRef<string | null>(null);

  // Keep callback refs stable so the CodeMirror instance never captures stale closures
  const onUpdateRef = useRef(onUpdate);
  const onMentionTriggerRef = useRef(onMentionTrigger);
  const onSlashTriggerRef = useRef(onSlashTrigger);
  useEffect(() => { onUpdateRef.current = onUpdate; }, [onUpdate]);
  useEffect(() => { onMentionTriggerRef.current = onMentionTrigger; }, [onMentionTrigger]);
  useEffect(() => { onSlashTriggerRef.current = onSlashTrigger; }, [onSlashTrigger]);
  const onAddPropertyRef = useRef(onAddProperty);
  useEffect(() => { onAddPropertyRef.current = onAddProperty; }, [onAddProperty]);
  const onOpenLinkRef = useRef(onOpenLink);
  useEffect(() => { onOpenLinkRef.current = onOpenLink; }, [onOpenLink]);
  // Read by the Live Preview widgets at draw time, so they follow the latest theme and attachments.
  const isDarkRef = useRef(isDark);
  useEffect(() => { isDarkRef.current = isDark; }, [isDark]);
  const resolveImageRef = useRef(resolveImage);
  useEffect(() => { resolveImageRef.current = resolveImage; }, [resolveImage]);
  const livePreviewContext = useRef<LivePreviewContext>({
    isDark: () => isDarkRef.current,
    resolveImage: (target, wiki) => resolveImageRef.current?.(target, wiki),
  }).current;
  const getLivePreviewContext = () => livePreviewContext;

  // Scrolls to the first heading the anchor names, as Obsidian does; the cursor lands on the heading line.
  const jumpToHeading = useCallback((anchor: string) => {
    const view = editorViewRef.current;
    if (!view) return;
    let target = -1;
    // Frontmatter lines (a YAML "# comment") are not headings, as in headingLineIndex.
    const bodyStart = frontmatterEnd(view.state) ?? 0;
    syntaxTree(view.state).iterate({
      enter: (node) => {
        if (target >= 0 || node.from < bodyStart || !node.name.startsWith('ATXHeading')) return;
        const line = view.state.doc.lineAt(node.from);
        if (headingMatches(line.text.replace(/^#+\s*/, '').replace(/\s+#+\s*$/, ''), anchor)) target = line.from;
      },
    });
    if (target < 0) return;
    view.dispatch({ selection: { anchor: target }, scrollIntoView: true });
    view.focus();
  }, []);

  const followLink = (link: OpenableLink) => {
    if (link.kind === 'anchor') jumpToHeading(link.anchor);
    else onOpenLinkRef.current?.(link);
  };

  // Build CodeMirror instance — recreate only when note id or dark mode changes
  useEffect(() => {
    if (!containerRef.current) return;

    const updateListener = EditorView.updateListener.of((update: ViewUpdate) => {
      const isRemoteSync = update.transactions.some((transaction) => transaction.annotation(remoteSyncAnnotation));
      if (update.docChanged) {
        const content = update.state.doc.toString();
        editorContentRef.current = content;
        // Suppress onUpdate during IME composition: firing mid-composition makes link extraction race the
        // user's CJK input. compositionend flushes the complete content.
        if (!isRemoteSync && !update.view.composing) {
          onUpdateRef.current(content);

          const cursor = update.state.selection.main.head;
          const textBefore = content.slice(0, cursor);
          const mentionMatch = textBefore.match(/\[\[([^\]]*)$/);
          const slashMatch = textBefore.match(/(^|\n)(\/\w*)$/);
          if (mentionMatch) {
            const coords = update.view.coordsAtPos(cursor);
            const pane = editPaneRef.current;
            let x = 32, y = 32;
            if (coords && pane) {
              const rect = pane.getBoundingClientRect();
              x = Math.max(0, Math.min(coords.left - rect.left, rect.width - 270));
              y = Math.min(coords.bottom - rect.top + 4, rect.height - 200);
            }
            onMentionTriggerRef.current({ query: mentionMatch[1].toLowerCase(), index: mentionMatch.index!, x, y });
            onSlashTriggerRef.current(null);
          } else if (slashMatch) {
            const slashStart = textBefore.lastIndexOf('/');
            const coords = update.view.coordsAtPos(cursor);
            const pane = editPaneRef.current;
            let x = 32, y = 32;
            if (coords && pane) {
              const rect = pane.getBoundingClientRect();
              x = Math.max(0, Math.min(coords.left - rect.left, rect.width - 270));
              y = Math.min(coords.bottom - rect.top + 4, rect.height - 200);
            }
            onSlashTriggerRef.current({ query: slashMatch[2].slice(1).toLowerCase(), index: slashStart, x, y });
            onMentionTriggerRef.current(null);
          } else {
            onMentionTriggerRef.current(null);
            onSlashTriggerRef.current(null);
          }
        }
      }
      savedCursorRef.current = update.state.selection.main.head;
    });

    const insertMentionKeymap = keymap.of([
      {
        key: 'Tab',
        run: (view) => {
          // On a list line Tab nests the item by two spaces; elsewhere it inserts two spaces, as before.
          const line = view.state.doc.lineAt(view.state.selection.main.from);
          if (LIST_LINE.test(line.text)) {
            view.dispatch({ changes: { from: line.from, insert: '  ' } });
          } else {
            view.dispatch(view.state.replaceSelection('  '));
          }
          return true;
        },
      },
      {
        key: 'Shift-Tab',
        run: (view) => {
          const line = view.state.doc.lineAt(view.state.selection.main.from);
          const indent = /^ {1,2}/.exec(line.text);
          if (!LIST_LINE.test(line.text) || !indent) return false;
          view.dispatch({ changes: { from: line.from, to: line.from + indent[0].length } });
          return true;
        },
      },
      // Mod-E toggles the view in the window handler; swallowing it here keeps CodeMirror's Ctrl-E line-end from firing on Windows/Linux.
      { key: 'Mod-e', run: () => true },
      { key: 'Mod-b', run: (view) => applyInlineFormat(view, '**', '**', 'bold text') },
      { key: 'Mod-i', run: (view) => applyInlineFormat(view, '*', '*', 'italic text') },
      // Add a property to the current note.
      { key: 'Mod-;', run: () => onAddPropertyRef.current?.('shortcut') ?? false },
      {
        key: 'Mod-Shift-x',
        run: (view) => {
          const line = view.state.doc.lineAt(view.state.selection.main.from);
          view.dispatch({ changes: { from: line.from, insert: '- [ ] ' } });
          view.focus();
          return true;
        },
      },
    ]);

    // Typing --- as the note's first line opens Properties instead of leaving a
    // horizontal rule.
    const dashesToProperties = EditorView.inputHandler.of((view, from, to, text) => {
      const { doc } = view.state;
      if (text !== '-' || from !== 2 || to !== 2 || doc.sliceString(0, 2) !== '--') return false;
      if (doc.length > 2 && doc.sliceString(2, 3) !== '\n') return false;
      if (!onAddPropertyRef.current?.('dashes')) return false;
      view.dispatch({ changes: { from: 0, to: 2 } });
      return true;
    });

    const extensions = [
      // GFM base: task items and ~~strike~~ must parse as markup, as they do in the Reading view (remark-gfm).
      markdown({ base: markdownLanguage }),
      dashesToProperties,
      syntaxHighlighting(isDark ? darkMarkdownHighlightStyle : markdownHighlightStyle),
      hideTaskMarkers,
      codeDecorations,
      landedLine,
      livePreview(getLivePreviewContext),
      livePreviewBlocks(getLivePreviewContext),
      livePreviewFolding,
      followLinkOnClick(() => followLink),
      updateListener,
      insertMentionKeymap,
      history(),
      keymap.of([...historyKeymap, ...defaultKeymap]),
      cmPlaceholder('Start typing...'),
      readOnlyCompartmentRef.current.of(buildReadOnlyExtensions(readOnlyRef.current)),
      inlineTitle(note?.title || 'Untitled', propertiesSlot),
      hiddenFrontmatter((tr) => tr.annotation(remoteSyncAnnotation) === true),
      EditorView.lineWrapping,
      isDark ? darkTheme : lightTheme,
      widthCompartmentRef.current.of(buildWidthTheme(maxWidthRef.current)),
    ];

    const docContent = note?.content ?? '';
    editorContentRef.current = docContent;
    // Per-note cursor on note switch; savedCursorRef when rebuilding the same note (e.g. dark-mode toggle).
    const perNoteCursor = note?.id ? cursorByNoteIdRef.current.get(note.id) : undefined;
    const cursorPos = note?.id === lastBuiltNoteIdRef.current
      ? Math.min(savedCursorRef.current, docContent.length)
      : Math.min(perNoteCursor ?? 0, docContent.length);
    lastBuiltNoteIdRef.current = note?.id;

    const state = EditorState.create({
      doc: docContent,
      extensions,
      selection: { anchor: cursorPos },
    });

    const view = new EditorView({ state, parent: containerRef.current });
    editorViewRef.current = view;

    // Flush once when IME composition ends, since updateListener skipped
    // intermediate transactions while view.composing was true.
    const handleCompositionEnd = () => {
      const content = view.state.doc.toString();
      editorContentRef.current = content;
      onUpdateRef.current(content);
    };
    view.contentDOM.addEventListener('compositionend', handleCompositionEnd);

    return () => {
      const finalCursor = view.state.selection.main.head;
      savedCursorRef.current = finalCursor;
      // eslint-disable-next-line react-hooks/exhaustive-deps
      if (note?.id) cursorByNoteIdRef.current.set(note.id, finalCursor);
      view.contentDOM.removeEventListener('compositionend', handleCompositionEnd);
      view.destroy();
      editorViewRef.current = null;
    };
    // note?.content is omitted on purpose: content changes dispatch below instead of rebuilding (which would drop cursor + undo history).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note?.id, isDark]);

  // Attachment URLs arrive after the editor is built; ask Live Preview to draw the images again.
  useEffect(() => {
    editorViewRef.current?.dispatch({ effects: livePreviewRefresh.of(null) });
  }, [resolveImage]);

  // Dynamically update content max-width without rebuilding the editor
  useEffect(() => {
    maxWidthRef.current = maxWidth;
    const view = editorViewRef.current;
    if (!view) return;
    view.dispatch({ effects: widthCompartmentRef.current.reconfigure(buildWidthTheme(maxWidth)) });
  }, [maxWidth]);

  // Toggled without a rebuild, which would drop cursor, scroll and undo history.
  useEffect(() => {
    readOnlyRef.current = readOnly;
    const view = editorViewRef.current;
    if (!view) return;
    view.dispatch({ effects: readOnlyCompartmentRef.current.reconfigure(buildReadOnlyExtensions(readOnly)) });
  }, [readOnly]);

  // Sync external content changes without destroying undo history
  useEffect(() => {
    const view = editorViewRef.current;
    if (!view || !note) return;
    // Guards against the editor's current content, not just the last local emit.
    if (note.content === editorContentRef.current) return;
    const currentDoc = editorContentRef.current ?? view.state.doc.toString();
    const minimalChange = buildMinimalReplaceChange(currentDoc, note.content);
    if (minimalChange) {
      view.dispatch({
        changes: minimalChange,
        annotations: [remoteSyncAnnotation.of(true), Transaction.addToHistory.of(false)],
      });
    }
    // Keyed on note?.content, not the note object, which is recreated on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note?.content]);

  // Rename refreshes the inline-title widget; rebuilds take the title from init instead.
  useEffect(() => {
    const view = editorViewRef.current;
    if (!view) return;
    view.dispatch({ effects: setInlineTitle.of(note?.title || 'Untitled') });
  }, [note?.title]);

  const insertFormatting = useCallback((before: string, after: string = '') => {
    const view = editorViewRef.current;
    if (!view || view.state.readOnly) return;
    const { state } = view;
    const { from, to } = state.selection.main;
    const selected = state.doc.sliceString(from, to);
    view.dispatch({
      changes: { from, to, insert: before + selected + after },
      selection: { anchor: from + before.length, head: from + before.length + selected.length },
    });
    view.focus();
  }, []);

  const jumpToLine = useCallback((lineIndex: number) => {
    const view = editorViewRef.current;
    if (!view) return;
    const line = view.state.doc.line(lineIndex + 1);
    view.dispatch({ selection: { anchor: line.from }, scrollIntoView: true });
    markLandedLine(view, line.from);
    view.focus();
  }, []);

  const insertMention = useCallback((title: string, mentionIndex: number) => {
    const view = editorViewRef.current;
    if (!view || view.state.readOnly) return;
    const { state } = view;
    const cursor = state.selection.main.head;
    view.dispatch({
      changes: { from: mentionIndex, to: cursor, insert: `[[${title}]]` },
      selection: { anchor: mentionIndex + title.length + 4 },
    });
    view.focus();
  }, []);

  // Insert a slash command at slashIndex (the position of `/`)
  const insertSlashCommand = useCallback((insertTemplate: string, slashIndex: number) => {
    const view = editorViewRef.current;
    if (!view || view.state.readOnly) return;
    const { state } = view;
    const cursor = state.selection.main.head;
    const cursorOffset = insertTemplate.indexOf('{cursor}');
    const text = insertTemplate.replace('{cursor}', '');
    const anchor = cursorOffset >= 0 ? slashIndex + cursorOffset : slashIndex + text.length;
    view.dispatch({
      changes: { from: slashIndex, to: cursor, insert: text },
      selection: { anchor },
    });
    view.focus();
  }, []);

  return { editorViewRef, insertFormatting, jumpToLine, insertMention, insertSlashCommand };
}
