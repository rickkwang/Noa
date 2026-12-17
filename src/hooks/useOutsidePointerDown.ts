import { useEffect, useRef } from 'react';

/** Calls `close` when the pointer goes down outside an open popup; `isInside` says what belongs to it. */
export function useOutsidePointerDown(open: boolean, isInside: (target: Element) => unknown, close: () => void) {
  const latest = useRef({ isInside, close });
  useEffect(() => { latest.current = { isInside, close }; });
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!latest.current.isInside(event.target as Element)) latest.current.close();
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);
}
