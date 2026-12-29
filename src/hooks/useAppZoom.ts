import { useCallback, useEffect, useState } from 'react';

interface AppZoom {
  percent: number;
  steps: number[];
}

/**
 * The desktop app's zoom, followed when the View menu changes it. Unavailable in a browser, which has its own;
 * `zoom` is null until the app has answered.
 */
export function useAppZoom() {
  const [zoom, setZoom] = useState<AppZoom | null>(null);

  useEffect(() => {
    const bridge = window.noaDesktop?.zoom;
    if (!bridge) return;
    let cancelled = false;
    const refresh = () => {
      void bridge.get().then((next) => { if (!cancelled) setZoom(next); }).catch(() => {});
    };
    refresh();
    const off = bridge.onChange(refresh);
    return () => { cancelled = true; off(); };
  }, []);

  const setPercent = useCallback((percent: number) => {
    void window.noaDesktop?.zoom?.set(percent).catch(() => {});
  }, []);

  return { isAvailable: Boolean(window.noaDesktop?.zoom), zoom, setPercent };
}
