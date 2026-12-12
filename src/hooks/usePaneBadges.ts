import { useMemo } from 'react';
import type { PaneBadges } from '../constants/rightTabs';
import { getBacklinks } from '../lib/noteUtils';
import type { Folder, GlobalTask, Note } from '../types';
import { computeOutgoingLinks } from './useOutgoingLinks';
import { useTopologySnapshot } from './useTopologySnapshot';

/**
 * Counts for the titlebar card switches. Lives here, not in RightPanel, since the switches show before the lazy panel
 * mounts. Content-only keystrokes keep the previous topology snapshot.
 */
export function usePaneBadges(
  notes: Note[],
  folders: Folder[],
  activeNoteId: string | null | undefined,
  tasks: GlobalTask[],
): PaneBadges {
  const { notes: topologyNotes, folders: topologyFolders } = useTopologySnapshot(notes, folders);

  const links = useMemo(() => {
    const active = activeNoteId ? topologyNotes.find((n) => n.id === activeNoteId) : undefined;
    return {
      backlinks: getBacklinks(active, topologyNotes).length,
      outgoing: computeOutgoingLinks(active, topologyNotes, topologyFolders).resolved.length,
    };
  }, [topologyNotes, topologyFolders, activeNoteId]);
  const pendingTasks = useMemo(() => tasks.filter((t) => !t.completed).length, [tasks]);

  return useMemo(() => ({ ...links, tasks: pendingTasks }), [links, pendingTasks]);
}
