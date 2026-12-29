import { useLayoutEffect } from 'react';
import { useIsDark } from '../hooks/useIsDark';
import { UI_FONT_STYLES, resolveFontFamily } from '../lib/fontFamily';
import { themeSurfaces } from '../lib/themePalette';
import { AppSettings } from '../types';

interface ThemeInjectorProps {
  settings: AppSettings;
}

export default function ThemeInjector({ settings }: ThemeInjectorProps) {
  const isDark = useIsDark(settings.appearance.theme);

  useLayoutEffect(() => {
    const root = document.documentElement;
    // theme-bootstrap.js paints <html> opaque for the pre-React frame; once body and the shell
    // take over it must go, or it covers the native material under the translucent sidebar.
    root.style.removeProperty('background-color');
    // index.css holds the theme's values; this only says which set applies.
    if (isDark) root.setAttribute('data-theme', 'dark');
    else root.removeAttribute('data-theme');

    root.dataset.pointerCursors = settings.appearance.usePointerCursors ? 'enabled' : 'disabled';
    root.dataset.translucentSidebar = settings.appearance.translucentSidebar ? 'enabled' : 'disabled';
    root.dataset.reduceMotion = settings.appearance.reduceMotion ? 'true' : 'false';

    // Main owns the exact alpha and vibrancy values; the renderer sends only
    // the preference plus the opaque theme fallback used when translucency is
    // disabled or the platform does not support native sidebar material.
    void window.noaDesktop?.appearance?.setSidebarTranslucency(
      settings.appearance.translucentSidebar,
      themeSurfaces(isDark).primary,
      settings.appearance.theme,
    )
      ?.catch(() => { /* desktop-only; ignore if the bridge is unavailable */ });
  }, [isDark, settings.appearance.theme, settings.appearance.translucentSidebar, settings.appearance.usePointerCursors, settings.appearance.reduceMotion]);

  const fontFamilyStyle = resolveFontFamily(settings.appearance.fontFamily);
  const uiFont = UI_FONT_STYLES[settings.appearance.uiFontStyle];

  return (
    <style>{`
      .font-ui { font-family: ${fontFamilyStyle} !important; }
      body {
        background-color: var(--bg-primary);
        color: var(--text-primary);
        font-family: ${fontFamilyStyle} !important;
        font-weight: ${uiFont.weight};
        font-style: ${uiFont.italic ? 'italic' : 'normal'};
        /* Content bold sits a fixed step above the body, as Obsidian's --bold-modifier does, so a Semibold or Bold
           body doesn't leave **strong** level with (or lighter than) the text around it. */
        --font-weight-content-bold: ${Math.min(uiFont.weight + 200, 900)};
      }
      /* Code keeps its upright face; the UI font style is for prose and chrome. */
      code, pre, kbd, samp { font-style: normal; }

      ${settings.appearance.usePointerCursors ? '' : `
      html[data-pointer-cursors="disabled"] button:not(:disabled),
      html[data-pointer-cursors="disabled"] a[href],
      html[data-pointer-cursors="disabled"] summary,
      html[data-pointer-cursors="disabled"] [role="button"],
      html[data-pointer-cursors="disabled"] [role="switch"],
      html[data-pointer-cursors="disabled"] input[type="button"]:not(:disabled),
      html[data-pointer-cursors="disabled"] input[type="submit"]:not(:disabled),
      html[data-pointer-cursors="disabled"] input[type="reset"]:not(:disabled),
      html[data-pointer-cursors="disabled"] input[type="checkbox"]:not(:disabled),
      html[data-pointer-cursors="disabled"] input[type="radio"]:not(:disabled),
      html[data-pointer-cursors="disabled"] input[type="color"]:not(:disabled),
      html[data-pointer-cursors="disabled"] .cursor-pointer:not(.cursor-default):not(.cursor-text):not(.cursor-not-allowed):not(.cursor-col-resize):not(.cursor-row-resize):not(.cursor-zoom-in):not(.cursor-zoom-out) {
        cursor: default !important;
      }
      `}
    `}</style>
  );
}
