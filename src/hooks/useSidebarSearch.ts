import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { SearchEngine, type SearchResult } from '../core/search';
import type { Folder, Note } from '../types';

interface UseSidebarSearchOptions {
  notes: Note[];
  folders: Folder[];
  searchQuery: string;
  caseSensitive: boolean;
  fuzzySearch: boolean;
}

// Edits made while results are on screen refresh them once typing pauses.
const EDIT_SETTLE_MS = 250;

/** Results for the sidebar's list, or null until the first query has been searched. */
export function useSidebarSearch({
  notes,
  folders,
  searchQuery,
  caseSensitive,
  fuzzySearch,
}: UseSidebarSearchOptions): SearchResult[] | null {
  const deferredQuery = useDeferredValue(searchQuery);
  const query = searchQuery ? deferredQuery : '';
  const isSearching = query !== '';

  // The workspace as of the last query change or pause. A new query always searches the current notes.
  const [source, setSource] = useState({ query, notes, folders });
  if (source.query !== query) setSource({ query, notes, folders });
  useEffect(() => {
    if (!isSearching || (source.notes === notes && source.folders === folders)) return;
    const timer = setTimeout(() => setSource({ query, notes, folders }), EDIT_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [folders, isSearching, notes, query, source]);

  // Lives only while a search is open; it holds a lowercased copy of every note it has looked at.
  const engine = useMemo(() => (isSearching ? new SearchEngine([]) : null), [isSearching]);
  const index = useMemo(() => {
    engine?.updateNotes(source.notes, caseSensitive, fuzzySearch, source.folders);
    return { engine };
  }, [caseSensitive, engine, fuzzySearch, source.folders, source.notes]);
  return useMemo(() => index.engine?.search(query) ?? null, [index, query]);
}
