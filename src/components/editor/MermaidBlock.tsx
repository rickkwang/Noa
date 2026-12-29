import { useEffect, useId, useRef, useState } from 'react';

interface MermaidBlockProps {
  code: string;
  isDark: boolean;
}

export function MermaidBlock({ code, isDark }: MermaidBlockProps) {
  const baseId = useId().replace(/:/g, '');
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const prevThemeRef = useRef<string | null>(null);
  // Per-instance counter so concurrent MermaidBlock instances never collide on ids
  // even if their useId seeds happen to coincide after the regex strip.
  const renderCounterRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    // Use a fresh unique id for every render call to avoid mermaid's
    // "element already exists" error when code or theme changes.
    const renderId = `mermaid-${baseId}-${++renderCounterRef.current}`;

    async function render() {
      try {
        const [{ default: mermaid }, { default: DOMPurify }] = await Promise.all([
          import('mermaid'),
          import('dompurify'),
        ]);
        // 'neutral' (greys) sits on the warm paper surface; mermaid's 'default' is lavender.
        const theme = isDark ? 'dark' : 'neutral';

        // Re-initialize only when theme changes to avoid stale config
        if (prevThemeRef.current !== theme) {
          mermaid.initialize({
            startOnLoad: false,
            theme,
            securityLevel: 'strict',
            htmlLabels: false,
            secure: [...(mermaid.mermaidAPI.getConfig().secure ?? []), 'themeCSS', 'htmlLabels', 'fontFamily', 'altFontFamily'],
            fontFamily: 'inherit',
          });
          prevThemeRef.current = theme;
        }

        const { svg: renderedSvg } = await mermaid.render(renderId, code.trim());
        // Defense-in-depth: strip <script>, event handlers, and foreign HTML even
        // though Mermaid runs in securityLevel:'strict'. A single library regression
        // must not turn notes into an XSS vector. Explicit tag/attr allowlist is
        // safer than the `svg` profile which permits <foreignObject> (arbitrary
        // HTML inside SVG). Keep the list narrow to what Mermaid actually emits.
        const safeSvg = DOMPurify.sanitize(renderedSvg, {
          ALLOWED_TAGS: [
            'svg', 'g', 'defs', 'marker', 'path', 'circle', 'ellipse', 'rect',
            'line', 'polyline', 'polygon', 'text', 'tspan', 'title', 'style', '#text',
            'linearGradient', 'radialGradient', 'stop', 'clipPath', 'use', 'pattern',
          ],
          ALLOWED_ATTR: [
            'id', 'class', 'style', 'transform', 'd', 'fill', 'stroke',
            'stroke-width', 'stroke-dasharray', 'stroke-linecap', 'stroke-linejoin',
            'stroke-miterlimit', 'opacity', 'fill-opacity', 'stroke-opacity',
            'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'dx', 'dy', 'x1', 'y1', 'x2', 'y2',
            'width', 'height', 'viewBox', 'preserveAspectRatio',
            'points', 'offset', 'stop-color', 'stop-opacity',
            'text-anchor', 'dominant-baseline', 'alignment-baseline',
            'font-family', 'font-size', 'font-weight', 'font-style',
            'marker-end', 'marker-start', 'marker-mid', 'orient', 'refX', 'refY',
            'markerWidth', 'markerHeight', 'markerUnits',
            'clip-path', 'clipPathUnits', 'gradientUnits', 'gradientTransform',
            'patternUnits', 'patternTransform',
          ],
          FORBID_TAGS: ['script', 'foreignObject', 'iframe', 'object', 'embed'],
          KEEP_CONTENT: false,
        });
        if (!cancelled) {
          setSvg(safeSvg);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Mermaid render error');
          setSvg(null);
        }
      }
    }

    render();
    return () => { cancelled = true; };
  }, [code, isDark, baseId]);

  if (error) {
    return (
      <div style={{
        border: '1px solid var(--color-danger-line)',
        borderRadius: 'var(--radius-chip)',
        padding: 'var(--spacing-group)',
        margin: 'var(--spacing-group) 0',
        background: 'var(--color-danger-wash)',
      }}>
        <div style={{
          color: 'var(--color-danger)',
          fontSize: '0.8em',
          fontWeight: 600,
          marginBottom: 'var(--spacing-bond)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 'var(--spacing-item)',
        }}>
          <span>⚠ Mermaid syntax error</span>
          <button
            onClick={() => setShowRaw(v => !v)}
            style={{ fontSize: '0.75em', opacity: 0.7, cursor: 'pointer', background: 'none', border: 'none', color: 'inherit' }}
          >
            {showRaw ? 'Hide source' : 'Show source'}
          </button>
        </div>
        <div style={{ fontSize: '0.75em', opacity: 0.7, wordBreak: 'break-word' }}>{error}</div>
        {showRaw && (
          <pre style={{
            marginTop: 'var(--spacing-item)',
            padding: 'var(--spacing-item)',
            background: 'var(--color-wash)',
            borderRadius: 'var(--radius-chip)',
            fontSize: '0.75em',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}>
            {code}
          </pre>
        )}
      </div>
    );
  }

  if (!svg) {
    return (
      <div style={{
        padding: 'var(--spacing-surface)',
        textAlign: 'center',
        fontSize: '0.8em',
        opacity: 0.4,
      }}>
        Rendering diagram…
      </div>
    );
  }

  return (
    <div
      style={{ margin: 'var(--spacing-group) 0', textAlign: 'center', overflowX: 'auto' }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
