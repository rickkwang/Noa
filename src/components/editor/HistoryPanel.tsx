import { useEffect, useRef, useState, useCallback } from 'react';
import { NoteSnapshot } from '../../types';
import { X, RotateCcw, Clock } from '@/src/lib/icons';
import { ICON_SIZE } from '@/src/lib/iconSize';

interface HistoryPanelProps {
  noteId: string;
  loadSnapshots: (noteId: string) => Promise<NoteSnapshot[]>;
  onRestore: (snapshot: NoteSnapshot) => Promise<void>;
  onClose: () => void;
}

function formatRelativeTime(isoString: string): string {
  const diff = Date.now() - new Date(isoString).getTime();
  const minutes = Math.floor(diff / 60_000);
  const hours = Math.floor(diff / 3_600_000);
  const days = Math.floor(diff / 86_400_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  return new Date(isoString).toLocaleDateString();
}

export function HistoryPanel({ noteId, loadSnapshots, onRestore, onClose }: HistoryPanelProps) {
  const [snapshots, setSnapshots] = useState<NoteSnapshot[]>([]);
  const [selected, setSelected] = useState<NoteSnapshot | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setSelected(null);
    setLoadError(null);
    loadSnapshots(noteId)
      .then(snaps => { if (mountedRef.current) setSnapshots(snaps); })
      .catch(() => { if (mountedRef.current) setLoadError('Failed to load history.'); });
  }, [loadSnapshots, noteId]);

  const handleRestore = useCallback(async () => {
    if (!selected) return;
    if (mountedRef.current) setRestoring(true);
    try {
      await onRestore(selected);
      // onRestore closes the panel (unmounts this component), so guard all
      // subsequent state updates with mountedRef.
      if (mountedRef.current) {
        const updated = await loadSnapshots(noteId);
        if (mountedRef.current) {
          setSnapshots(updated);
          setSelected(null);
        }
      }
    } finally {
      if (mountedRef.current) setRestoring(false);
    }
  }, [loadSnapshots, selected, onRestore, noteId]);

  const bg = 'var(--bg-secondary)';
  const border = 'var(--divider-subtle)';
  const textPrimary = 'var(--text-primary)';
  const textMuted = 'var(--color-ink-muted)';
  const accent = 'var(--accent-color)';
  const hoverBg = 'var(--color-wash)';
  const selectedBg = 'var(--color-accent-wash)';

  return (
    <div
      style={{
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        width: '280px',
        background: bg,
        borderLeft: `1px solid ${border}`,
        display: 'flex',
        flexDirection: 'column',
        zIndex: 'var(--z-index-overlay)',
        fontFamily: 'inherit',
      }}
    >
      {/* Header */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: 'var(--spacing-item) var(--spacing-group)',
        borderBottom: `1px solid ${border}`,
        flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-item)', color: textPrimary }}>
          <Clock size={ICON_SIZE.glyph} />
          <span style={{ fontSize: 'var(--text-xs)', fontWeight: 'var(--font-weight-bold)', letterSpacing: '0.05em', textTransform: 'uppercase' }}>
            Version History
          </span>
        </div>
        <button
          onClick={onClose}
          className="noa-icon-button-sm"
          style={{ color: textMuted, cursor: 'pointer', background: 'none', border: 'none' }}
        >
          <X size={ICON_SIZE.glyph} />
        </button>
      </div>

      {/* Snapshot list */}
      <div style={{ flex: 1, overflowY: 'auto', scrollbarGutter: 'stable' }}>
        {loadError ? (
          <div style={{ padding: 'var(--spacing-surface)', fontSize: 'var(--text-xs)', color: accent }}>{loadError}</div>
        ) : snapshots.length === 0 ? (
          <div style={{ padding: 'var(--spacing-region) var(--spacing-surface)', fontSize: 'var(--text-xs)', color: textMuted, textAlign: 'center' }}>
            No history yet.<br />
            Snapshots are saved 30s after each edit.
          </div>
        ) : (
          snapshots.map((snap) => {
            const isSelected = selected?.savedAt === snap.savedAt;
            return (
              <div
                key={snap.savedAt}
                onClick={() => setSelected(isSelected ? null : snap)}
                style={{
                  padding: 'var(--spacing-item) var(--spacing-group)',
                  cursor: 'pointer',
                  borderBottom: `1px solid ${border}`,
                  background: isSelected ? selectedBg : 'transparent',
                  transition: 'background 0.1s',
                }}
                onMouseEnter={e => { if (!isSelected) (e.currentTarget as HTMLDivElement).style.background = hoverBg; }}
                onMouseLeave={e => { (e.currentTarget as HTMLDivElement).style.background = isSelected ? selectedBg : 'transparent'; }}
              >
                <div style={{ fontSize: 'var(--text-caption)', fontWeight: 600, color: isSelected ? accent : textPrimary, marginBottom: 'var(--spacing-bond)' }}>
                  {formatRelativeTime(snap.savedAt)}
                </div>
                <div style={{ fontSize: 'var(--text-caption)', color: textMuted }}>
                  {new Date(snap.savedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                </div>
                <div style={{
                  fontSize: 'var(--text-caption)',
                  color: textMuted,
                  marginTop: 'var(--spacing-bond)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}>
                  {snap.content.slice(0, 80).replace(/\n/g, ' ') || '(empty)'}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Preview & restore footer */}
      {selected && (
        <div style={{
          borderTop: `1px solid ${border}`,
          padding: 'var(--spacing-item) var(--spacing-group)',
          flexShrink: 0,
          display: 'flex',
          flexDirection: 'column',
          gap: 'var(--spacing-item)',
        }}>
          <div className="noa-selectable" style={{
            fontSize: 'var(--text-caption)',
            color: textMuted,
            maxHeight: '80px',
            overflowY: 'auto',
            scrollbarGutter: 'stable',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            lineHeight: 1.5,
          }}>
            {selected.content.slice(0, 300)}{selected.content.length > 300 ? '…' : ''}
          </div>
          <button
            onClick={handleRestore}
            disabled={restoring}
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 'var(--spacing-bond)',
              padding: 'var(--spacing-item) var(--spacing-group)',
              background: accent,
              color: '#fff',
              border: 'none',
              borderRadius: 'var(--radius-md)',
              fontSize: 'var(--text-caption)',
              fontWeight: 'var(--font-weight-bold)',
              cursor: restoring ? 'not-allowed' : 'pointer',
              opacity: restoring ? 0.6 : 1,
              width: '100%',
            }}
          >
            <RotateCcw size={ICON_SIZE.glyph} />
            {restoring ? 'Restoring…' : 'Restore this version'}
          </button>
          <div style={{ fontSize: 'var(--text-micro)', color: textMuted, textAlign: 'center' }}>
            Current version will be saved before restoring
          </div>
        </div>
      )}
    </div>
  );
}
