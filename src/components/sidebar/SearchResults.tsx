import React, { memo, useEffect, useRef, useState } from 'react';
import type { SearchResult } from '../../core/search';
import { FileText, X } from '@/src/lib/icons';

// Results are mounted a page at a time as the list is scrolled; a common word can match every note.
const PAGE_SIZE = 50;

// Renders a search-highlight snippet safely without dangerouslySetInnerHTML.
// The search engine wraps matched characters in <b>…</b>; we parse those tags
// out and reconstruct the content as React nodes — no raw HTML ever reaches the DOM.
function HighlightedText({ text }: { text: string }) {
  const nodes: React.ReactNode[] = [];
  let inBold = false;
  text.split(/(<b>|<\/b>)/).forEach((part, i) => {
    if (part === '<b>' || part === '</b>') { inBold = part === '<b>'; return; }
    if (part === '') return;
    // SearchEngine escapes these characters before inserting its <b> markers.
    // Decode one layer into React text nodes, which remain safe without raw HTML.
    const plain = part.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    nodes.push(inBold ? <b key={i}>{plain}</b> : <React.Fragment key={i}>{plain}</React.Fragment>);
  });
  return <>{nodes}</>;
}

const ResultRow = memo(function ResultRow({ result, isActive, onSelect }: {
  result: SearchResult;
  isActive: boolean;
  onSelect: (id: string) => void;
}) {
  const { note, titleSnippet, contentSnippet } = result;
  const redact = isActive ? undefined : '';
  return (
    <div
      data-testid="search-result"
      data-active={isActive || undefined}
      className={`noa-search-hit mx-2 rounded-lg px-3 py-2 cursor-pointer font-ui ${isActive ? 'noa-ink-selected' : 'noa-sidebar-hover-surface-subtle'} transition-colors`}
      onClick={() => onSelect(note.id)}
    >
      <div className="noa-search-hit-title flex h-5 items-center gap-2 text-sm">
        <FileText size={16} className="shrink-0 text-[var(--sidebar-text-muted,#898781)]" />
        <span className="truncate" data-capture-redact={redact}>
          {titleSnippet ? <HighlightedText text={titleSnippet} /> : 'Untitled'}
        </span>
      </div>
      {contentSnippet && (
        <div className="mt-0.5 pl-6 text-xs leading-[18px] text-[var(--sidebar-text-muted,#898781)] break-words line-clamp-2" data-capture-redact={redact}>
          <HighlightedText text={contentSnippet} />
        </div>
      )}
      {note.tags?.length > 0 && (
        <div className="mt-0.5 truncate pl-6 text-xs leading-[18px] text-[var(--sidebar-text-muted,#898781)]" data-capture-redact={redact}>
          {note.tags.map((tag) => `#${tag}`).join('  ')}
        </div>
      )}
    </div>
  );
});

interface SearchResultsProps {
  query: string;
  /** Null while the first query is still being searched. */
  results: SearchResult[] | null;
  activeNoteId: string;
  onSelect: (id: string) => void;
  onClear?: () => void;
}

export function SearchResults({ query, results, activeNoteId, onSelect, onClear }: SearchResultsProps) {
  const [page, setPage] = useState({ query, limit: PAGE_SIZE });
  if (page.query !== query) setPage({ query, limit: PAGE_SIZE });
  const endRef = useRef<HTMLDivElement>(null);
  const count = results?.length ?? 0;
  const hasMore = count > page.limit;

  useEffect(() => {
    const end = endRef.current;
    if (!end) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setPage((prev) => ({ ...prev, limit: prev.limit + PAGE_SIZE }));
    }, { root: end.closest('.noa-sidebar-scroll'), rootMargin: '600px 0px' });
    observer.observe(end);
    return () => observer.disconnect();
  }, [hasMore, page.limit]);

  return (
    <div>
      <div className="text-xs text-[var(--sidebar-text-muted,#898781)] mb-1 mx-2 pl-3 pr-1 h-6 font-ui flex items-center justify-between">
        {/* With no hits the list below says so; the header keeps only the close button. */}
        <span>{count > 0 && <><span className="tabular-nums">{count}</span> {count === 1 ? 'result' : 'results'}</>}</span>
        {onClear && (
          <button
            onClick={onClear}
            className="noa-sidebar-hover-surface text-[var(--sidebar-text-muted,#898781)] hover:text-[var(--sidebar-text,#52514E)] noa-press shrink-0 flex size-5 items-center justify-center rounded-md"
            title="Close search"
          >
            <X size={16} />
          </button>
        )}
      </div>
      {results?.slice(0, page.limit).map((result) => (
        <ResultRow key={result.note.id} result={result} isActive={activeNoteId === result.note.id} onSelect={onSelect} />
      ))}
      {hasMore && <div ref={endRef} aria-hidden="true" className="h-px" />}
      {results && count === 0 && (
        <div className="noa-hint-in text-[var(--sidebar-text-muted,#898781)] px-2 py-4 font-ui text-sm text-center">
          No matches found
        </div>
      )}
    </div>
  );
}
