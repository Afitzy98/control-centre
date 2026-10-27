import { Expand } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { type Layout, layoutChart, WRAP_FN, wrapLabel } from './chartLayout';
import { Dots } from './components';
import { openLightbox } from './Lightbox';

// Charts and diagrams an agent writes into its reply: a ```chart block holds a Vega-Lite spec, a
// ```mermaid block a diagram. Both libraries are large, so each loads the first time it's needed.
// Colours, fonts and size come from the app (the --viz-* tokens in styles.css), not the agent.

export type VizKind = 'chart' | 'mermaid';

/** The fence languages drawn rather than shown as code. */
export function vizKind(lang: string | undefined): VizKind | null {
  const l = lang?.trim().toLowerCase();
  if (l === 'chart' || l === 'vega-lite' || l === 'vegalite' || l === 'vega') return 'chart';
  if (l === 'mermaid') return 'mermaid';
  return null;
}

const darkQuery = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
const subscribeScheme = (onChange: () => void) => {
  darkQuery?.addEventListener('change', onChange);
  return () => darkQuery?.removeEventListener('change', onChange);
};
/** 'dark' or 'light', following the device, so a chart redraws in the other theme's colours. */
const useScheme = () => useSyncExternalStore(subscribeScheme, () => (darkQuery?.matches === false ? 'light' : 'dark'));

const token = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const tokens = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => token(`${prefix}${i + 1}`));

/** A chart or diagram, or what it's waiting for: `done` is false while its block is still being written. */
export function Viz({ kind, source, done }: { kind: VizKind; source: string; done: boolean }) {
  const scheme = useScheme();
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [drawn, setDrawn] = useState(false);
  const width = useWidth(ref, kind === 'chart');

  useEffect(() => {
    const el = ref.current;
    if (!done || !el || (kind === 'chart' && !width)) return;
    let cancelled = false;
    let cleanup = () => {};
    setError(null);
    (kind === 'chart' ? drawChart(el, source, width) : drawDiagram(el, source))
      .then((finalize) => {
        if (cancelled) return finalize();
        cleanup = finalize;
        setDrawn(true);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        el.replaceChildren();
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [kind, source, done, scheme, width]);

  const what = kind === 'chart' ? 'chart' : 'diagram';
  const expand = () => {
    const svg = ref.current?.querySelector('svg');
    if (svg) openLightbox({ kind: 'svg', svg, alt: what === 'chart' ? 'Chart' : 'Diagram' });
  };
  if (error) {
    return (
      <figure className="viz viz-failed">
        <figcaption>Couldn’t draw this {what}: {error}</figcaption>
        <pre>
          <code>{source}</code>
        </pre>
      </figure>
    );
  }
  return (
    <figure className={`viz viz-${kind}`} aria-busy={!drawn}>
      {!drawn && (
        <p className="viz-wait">
          {done ? `Drawing the ${what}` : `Writing a ${what}`}
          <Dots />
        </p>
      )}
      {drawn && (
        <button type="button" className="viz-expand" onClick={expand} aria-label={`Open the ${what} full screen`} title="Full screen">
          <Expand size={16} />
        </button>
      )}
      {/* A diagram opens with a tap anywhere on it; a chart keeps taps for its tooltips. */}
      <div ref={ref} className="viz-body" onClick={kind === 'mermaid' && drawn ? expand : undefined} />
      {kind === 'chart' && done && drawn && <ChartData source={source} />}
    </figure>
  );
}

/** The element's width (0 until known), followed only when `on` and only by changes of 16px or more, since a chart is laid out for it. */
function useWidth(ref: RefObject<HTMLElement | null>, on: boolean) {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    const measure = () => {
      const now = el.clientWidth || 640;
      setWidth((was) => (Math.abs(now - was) < 16 ? was : now));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, on]);
  return width;
}

/** The chart's rows as a table, for reading exact values (and for screen readers). */
function ChartData({ source }: { source: string }) {
  let rows: Record<string, unknown>[] = [];
  try {
    const values = JSON.parse(source)?.data?.values;
    if (Array.isArray(values)) rows = values.filter((v) => v && typeof v === 'object');
  } catch {
    return null;
  }
  if (!rows.length) return null;
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))].slice(0, 8);
  return (
    <details className="viz-data">
      <summary>Data · {rows.length} {rows.length === 1 ? 'row' : 'rows'}</summary>
      <div className="viz-table">
        <table>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c}>{c}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 200).map((r, i) => (
              <tr key={i}>
                {columns.map((c) => (
                  <td key={c}>{cell(r[c])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

const cell = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

// --- Charts: Vega-Lite -------------------------------------------------------------------

type Spec = Record<string, unknown>;

/** The app's look for Vega-Lite: its inks, fonts and the validated categorical order. */
function chartConfig(): Spec {
  const text = token('--text');
  const text2 = token('--text-2');
  const text3 = token('--text-3');
  const line = token('--line');
  const lineStrong = token('--line-strong');
  const font = token('--font');
  const mono = token('--mono');
  const category = tokens('--viz-', 6);
  return {
    background: null,
    padding: 4,
    font,
    view: { stroke: null },
    title: { color: text, font: token('--font-title'), fontSize: 15, fontWeight: 700, anchor: 'start', frame: 'bounds', offset: 10, subtitleColor: text3, subtitleFont: font },
    axis: {
      domainColor: lineStrong,
      gridColor: line,
      tickColor: lineStrong,
      labelColor: text3,
      labelFont: mono,
      labelFontSize: 11,
      titleColor: text2,
      titleFont: font,
      titleFontSize: 12,
      titleFontWeight: 500,
      labelLimit: 140,
    },
    axisX: { labelFlush: true },
    axisBand: { grid: false, ticks: false },
    scale: { bandPaddingInner: 0.25 },
    legend: { orient: 'bottom', direction: 'horizontal', labelColor: text2, titleColor: text2, labelFont: font, titleFont: font, labelFontSize: 12, titleFontSize: 12, symbolType: 'circle', columns: 3 },
    header: { labelColor: text2, titleColor: text2, labelFont: font, titleFont: font },
    mark: { color: category[0] },
    bar: { cornerRadiusEnd: 4, continuousBandSize: 14 },
    line: { strokeWidth: 2 },
    point: { size: 60, filled: true },
    area: { opacity: 0.85 },
    arc: { stroke: token('--surface'), strokeWidth: 2 },
    rect: { stroke: token('--bg'), strokeWidth: 1 },
    text: { color: text2, font },
    range: {
      category,
      ramp: tokens('--viz-ramp-', 2),
      heatmap: tokens('--viz-ramp-', 2),
      diverging: tokens('--viz-div-', 3),
      ordinal: tokens('--viz-ramp-', 2),
    },
  };
}

let wrapRegistered = false;

async function drawChart(el: HTMLElement, source: string, width: number): Promise<() => void> {
  let spec: Spec;
  try {
    spec = JSON.parse(source);
  } catch {
    throw new Error('the spec isn’t valid JSON');
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('the spec isn’t a Vega-Lite object');
  const [{ default: embed }, vega] = await Promise.all([import('vega-embed'), import('vega')]);
  if (!wrapRegistered) {
    vega.expressionFunction(WRAP_FN, wrapLabel);
    wrapRegistered = true;
  }
  const base = chartConfig();
  const draw = (layout: Layout) => {
    const own = (layout.spec.config as Spec | undefined) ?? {};
    const config = { ...base, ...own, range: { ...(base.range as Spec), ...((own.range as Spec | undefined) ?? {}) } };
    const themed: Spec = {
      ...layout.spec,
      ...(layout.composite ? {} : { width: 'container', autosize: { type: 'fit-x', contains: 'padding' } }),
      background: 'transparent',
      config,
    };
    return embed(el, themed as never, { actions: false, renderer: 'svg', mode: 'vega-lite', tooltip: { theme: 'custom' } });
  };
  let layout = layoutChart(spec, width);
  let result = await draw(layout);
  if (layout.composite) {
    // Axes and legends take what room they need, so measure the first drawing and share out the difference.
    const drawn = Number(el.querySelector('svg')?.getAttribute('width'));
    const spare = Math.floor((width - drawn) / layout.columns);
    if (drawn > 0 && Math.abs(spare) > 3) {
      result.finalize();
      layout = layoutChart(spec, width, Math.max(80, layout.cell + spare));
      result = await draw(layout);
    }
  }
  return () => result.finalize();
}

// --- Diagrams: Mermaid --------------------------------------------------------------------

let diagramCount = 0;
/** Drawn diagrams by theme and source, so a reply that replaces its live draft doesn't redraw. */
const drawnDiagrams = new Map<string, string>();

async function drawDiagram(el: HTMLElement, source: string): Promise<() => void> {
  const dark = darkQuery?.matches !== false;
  const key = `${dark ? 'dark' : 'light'}\n${source}`;
  let svg = drawnDiagrams.get(key);
  if (!svg) {
    const { default: mermaid } = await import('mermaid');
    const surface2 = token('--surface-2');
    const surface3 = token('--surface-3');
    const text = token('--text');
    const text2 = token('--text-2');
    const accent = token('--accent');
    const pies = Object.fromEntries(tokens('--viz-', 6).map((c, i) => [`pie${i + 1}`, c]));
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'base',
      fontFamily: token('--font'),
      flowchart: { htmlLabels: false, useMaxWidth: true },
      sequence: { useMaxWidth: true },
      themeVariables: {
        darkMode: dark,
        fontFamily: token('--font'),
        fontSize: '14px',
        background: token('--surface'),
        primaryColor: surface2,
        primaryTextColor: text,
        primaryBorderColor: accent,
        secondaryColor: surface3,
        secondaryTextColor: text,
        secondaryBorderColor: token('--cyan'),
        tertiaryColor: token('--surface'),
        tertiaryTextColor: text,
        tertiaryBorderColor: text2,
        lineColor: text2,
        textColor: text,
        mainBkg: surface2,
        nodeBorder: accent,
        clusterBkg: token('--surface'),
        clusterBorder: text2,
        edgeLabelBackground: token('--surface'),
        // Notes default to yellow, which this app keeps for approvals.
        noteBkgColor: surface3,
        noteTextColor: text,
        noteBorderColor: text2,
        actorBkg: surface2,
        actorBorder: accent,
        actorTextColor: text,
        signalColor: text2,
        signalTextColor: text,
        labelBoxBkgColor: surface3,
        labelTextColor: text,
        activationBkgColor: surface3,
        activationBorderColor: text2,
        pieTitleTextColor: text,
        pieSectionTextColor: token('--on-accent'),
        pieLegendTextColor: text,
        pieStrokeColor: token('--surface'),
        ...pies,
      },
    });
    svg = (await mermaid.render(`viz-diagram-${++diagramCount}`, source)).svg;
    drawnDiagrams.set(key, svg);
  }
  el.innerHTML = svg;
  return () => el.replaceChildren();
}
