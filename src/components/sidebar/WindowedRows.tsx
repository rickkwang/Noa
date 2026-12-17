import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

// Lists shorter than this are mounted whole; windowing only pays off past a few screens of rows.
const WINDOW_THRESHOLD = 120;
// A tree row is min-h-7 plus its 1px margin. Rows that grow (a rejected rename) are mounted, so only gaps are estimated.
const ROW_HEIGHT = 29;
// Rows mounted beyond each edge of the viewport, and how far off screen a gap may come before they are recomputed.
// The margin is smaller than the overscan, so a recompute always pushes the gap back out of reach.
const OVERSCAN_ROWS = 40;
const GAP_MARGIN_PX = 600;

const scrollParent = (element: HTMLElement) => element.closest<HTMLElement>('.noa-sidebar-scroll');

interface WindowedRowsProps<T> {
  items: T[];
  getId: (item: T) => string;
  /** The open note's row, which Tab lands on: mounted wherever it is. */
  keepId?: string;
  children: (item: T) => React.ReactNode;
}

/**
 * A long run of same-height tree rows with only those near the viewport mounted; gaps stand in for the rest, so the
 * scrollbar and the tree's layout are unchanged. The first and last rows stay mounted for Home and End, and the row
 * that holds focus (being renamed, dragged, or navigated from) stays with its neighbours however far it scrolls away.
 */
export function WindowedRows<T>({ items, getId, keepId, children }: WindowedRowsProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ from: 0, to: WINDOW_THRESHOLD });
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const windowed = items.length > WINDOW_THRESHOLD;

  const updateRange = () => {
    const container = containerRef.current;
    const scroller = container && scrollParent(container);
    if (!container || !scroller) return;
    const top = scroller.getBoundingClientRect().top - container.getBoundingClientRect().top;
    const from = Math.max(0, Math.floor(top / ROW_HEIGHT) - OVERSCAN_ROWS);
    const to = Math.max(0, Math.ceil((top + scroller.clientHeight) / ROW_HEIGHT) + OVERSCAN_ROWS);
    setRange((prev) => (prev.from === from && prev.to === to ? prev : { from, to }));
  };

  useLayoutEffect(() => { if (windowed) updateRange(); }, [windowed]);

  // A gap nearing the viewport is the one signal for every cause: scrolling, resizing, or a folder above opening.
  useEffect(() => {
    const container = containerRef.current;
    if (!windowed || !container) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) updateRange();
    }, { root: scrollParent(container), rootMargin: `${GAP_MARGIN_PX}px 0px` });
    container.querySelectorAll(':scope > [data-row-gap]').forEach((gap) => observer.observe(gap));
    return () => observer.disconnect();
  });

  if (!windowed) return <>{items.map(children)}</>;

  const indexOf = (id: string | null | undefined) => (id ? items.findIndex((item) => getId(item) === id) : -1);
  const focused = indexOf(focusedId);
  const mounted = new Set([0, items.length - 1, indexOf(keepId), focused]);
  if (focused >= 0) mounted.add(focused - 1).add(Math.min(focused + 1, items.length - 1));
  mounted.delete(-1);
  for (let i = range.from; i < Math.min(range.to, items.length); i += 1) mounted.add(i);

  const rows: React.ReactNode[] = [];
  let next = 0;
  for (const index of [...mounted].sort((a, b) => a - b)) {
    if (index > next) rows.push(<div key={`gap-${next}`} data-row-gap="" aria-hidden="true" style={{ height: (index - next) * ROW_HEIGHT }} />);
    const id = getId(items[index]);
    rows.push(<div key={id} onFocus={() => setFocusedId(id)}>{children(items[index])}</div>);
    next = index + 1;
  }
  return <div ref={containerRef}>{rows}</div>;
}
