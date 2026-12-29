import { useEffect, useRef } from 'react';

/**
 * Calls `close` on Escape while `open`, wherever focus is. Runs in the capture phase and stops there, so what lies
 * behind the popup (the previewed sidebar, focus mode) stays as it is. A dialog opened over the popup comes first and
 * gets the key itself.
 */
export function useEscapeKey(open: boolean, close: () => void) {
  const latest = useRef(close);
  useEffect(() => { latest.current = close; });
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      if (document.querySelector('[role="dialog"]')) return;
      event.stopPropagation();
      latest.current();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [open]);
}
