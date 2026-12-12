import { useRef } from 'react';
import { hasSameTopology } from '../lib/noteUtils';
import type { Folder, Note } from '../types';

export function useTopologySnapshot(notes: Note[], folders?: Folder[]) {
  const snapshot = useRef<{ notes: Note[]; folders: Folder[] }>({ notes: [], folders: folders ?? [] });
  if (!hasSameTopology(snapshot.current.notes, notes, snapshot.current.folders, folders)) {
    snapshot.current = { notes, folders: folders ?? [] };
  }
  return snapshot.current;
}
