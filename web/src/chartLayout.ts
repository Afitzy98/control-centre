// Sizing for the charts agents write. The app owns a chart's size, not the agent: views placed
// side by side (hconcat, facets, repeats) share the column's width, wrapping onto more rows when
// the screen is too narrow for them, and category labels read across rather than turned on end,
// wrapped onto lines when long, with bar charts whose names won't fit turned into horizontal bars.

type Spec = Record<string, any>;

/** Width of a character of an axis label (Geist Mono at 11px), and of the title (Bricolage at 15px, bold). */
const CHAR = 6.7;
const TITLE_CHAR = 8.4;
/** Longest line of a category label beside horizontal bars. */
const SIDE_LABEL = 18;
/** Spacing Vega-Lite leaves between views, and roughly what a y-axis takes beside its view. */
const GAP = 20;
const AXIS = 56;
/** The narrowest view worth putting beside another. */
const MIN_VIEW = 200;
/** Height of a view in a composite, and of each bar in a horizontal bar chart. */
const VIEW_HEIGHT = 200;
const BAR_STEP = 28;

/** The name a wrapped label function is registered under with Vega. */
export const WRAP_FN = 'ccWrap';

/** A label broken onto lines of at most `width` characters, at spaces. */
export function wrapLabel(label: unknown, width: number): string | string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of String(label ?? '').split(/\s+/).filter(Boolean)) {
    if (line && line.length + 1 + word.length > width) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.length > 1 ? lines : (lines[0] ?? '');
}

export interface Layout {
  spec: Spec;
  /** Whether several views sit side by side, so the drawn width has to be checked. */
  composite: boolean;
  /** Views per row, and the width given to each. */
  columns: number;
  cell: number;
}

const isObj = (v: unknown): v is Spec => !!v && typeof v === 'object' && !Array.isArray(v);
const isDiscrete = (def: unknown): def is Spec => isObj(def) && (def.type === 'nominal' || def.type === 'ordinal') && !def.timeUnit && !def.bin;
const markType = (spec: Spec) => (typeof spec.mark === 'string' ? spec.mark : isObj(spec.mark) ? spec.mark.type : undefined);

/** Whether a spec lays out several views, which can't simply be stretched to the container. */
export const isComposite = (spec: Spec) =>
  ['facet', 'repeat', 'concat', 'hconcat', 'vconcat'].some((k) => k in spec) || isObj(spec.encoding?.row) || isObj(spec.encoding?.column) || isObj(spec.encoding?.facet);

/** Lay out `source` for a column `width` pixels wide; `cell` overrides the width given to each view. */
export function layoutChart(source: Spec, width: number, cell?: number): Layout {
  const spec: Spec = structuredClone(source);
  dropWidths(spec);
  wrapTitle(spec, width);
  const composite = isComposite(spec);
  if (!composite) {
    const inner = cell ?? width - AXIS;
    shapeLabels(spec, inner, rowsOf(spec), transformsOf(spec, []));
    // Horizontal bars (categories on y, perhaps just turned) take their height from the bar count.
    const bars = isDiscrete(spec.encoding?.y) || (Array.isArray(spec.layer) && spec.layer.some((l: Spec) => isDiscrete(l?.encoding?.y)));
    if (spec.height === undefined) spec.height = bars ? { step: BAR_STEP } : 220;
    return { spec, composite, columns: 1, cell: inner };
  }
  const fit = Math.max(1, Math.floor((width + GAP) / (MIN_VIEW + AXIS + GAP)));
  const columns = wrapViews(spec, fit);
  const each = cell ?? Math.max(120, Math.floor((width - (columns - 1) * GAP) / columns) - AXIS);
  spec.config = {
    ...spec.config,
    view: { continuousHeight: VIEW_HEIGHT, ...spec.config?.view, continuousWidth: each, discreteWidth: each, discreteHeight: { step: BAR_STEP } },
  };
  shapeLabels(spec, each, rowsOf(spec), transformsOf(spec, []));
  return { spec, composite, columns, cell: each };
}

/** Fixed widths an agent gave (the app sizes charts); widths by step are kept. */
function dropWidths(spec: Spec) {
  if (!isObj(spec)) return;
  if (typeof spec.width === 'number' || spec.width === 'container') delete spec.width;
  if (spec.autosize !== undefined) delete spec.autosize;
  for (const key of ['concat', 'hconcat', 'vconcat', 'layer']) if (Array.isArray(spec[key])) spec[key].forEach(dropWidths);
  if (isObj(spec.spec)) dropWidths(spec.spec);
}

/**
 * Puts views side by side in rows of at most `fit`, rewriting hconcat, column facets and
 * column repeats into their wrapping forms; returns how many views one row holds.
 */
function wrapViews(spec: Spec, fit: number): number {
  const rows = rowsOf(spec);
  if (Array.isArray(spec.hconcat)) {
    const n = spec.hconcat.length;
    if (n <= fit) return n;
    spec.concat = spec.hconcat;
    delete spec.hconcat;
    spec.columns = fit;
    return fit;
  }
  if (Array.isArray(spec.concat)) return wrapped(spec, spec.concat.length, fit);
  if (Array.isArray(spec.vconcat)) return 1;
  if ('repeat' in spec) {
    if (Array.isArray(spec.repeat)) return wrapped(spec, spec.repeat.length, fit);
    const r = spec.repeat;
    if (isObj(r) && Array.isArray(r.column) && !r.row && !r.layer) {
      spec.repeat = r.column.map((f: unknown) => (typeof f === 'string' ? f : String(f)));
      // A column repeat's inner spec names {repeat: "column"}; a wrapping repeat calls it "repeat".
      spec.spec = JSON.parse(JSON.stringify(spec.spec ?? {}).replaceAll('{"repeat":"column"}', '{"repeat":"repeat"}'));
      return wrapped(spec, r.column.length, fit);
    }
    return isObj(r) && Array.isArray(r.column) ? r.column.length : 1;
  }
  if (isObj(spec.facet)) {
    const f = spec.facet;
    if (f.field !== undefined) return wrapped(spec, count(f.field, rows, spec), fit);
    if (isObj(f.column) && !f.row) {
      spec.facet = f.column;
      return wrapped(spec, count(f.column.field, rows, spec), fit);
    }
    return isObj(f.column) ? (count(f.column.field, rows, spec) ?? fit) : 1;
  }
  const enc = spec.encoding ?? {};
  if (isObj(enc.facet)) return wrapped(spec, count(enc.facet.field, rows, spec), fit);
  if (isObj(enc.column) && !enc.row) {
    enc.facet = enc.column;
    delete enc.column;
    return wrapped(spec, count(enc.facet.field, rows, spec), fit);
  }
  if (isObj(enc.column)) return count(enc.column.field, rows, spec) ?? fit;
  return 1;
}

/** Sets a wrapping view's columns to fit; `n` is how many views it holds, if known. */
function wrapped(spec: Spec, n: number | undefined, fit: number): number {
  const asked = typeof spec.columns === 'number' && spec.columns > 0 ? spec.columns : Infinity;
  const columns = Math.max(1, Math.min(asked, fit, n ?? fit));
  spec.columns = columns;
  return columns;
}

const rowsOf = (spec: Spec, inherited?: Spec[]): Spec[] | undefined =>
  Array.isArray(spec?.data?.values) ? spec.data.values.filter(isObj) : inherited;
const transformsOf = (spec: Spec, inherited: Spec[]): Spec[] => (Array.isArray(spec?.transform) ? [...inherited, ...spec.transform] : inherited);

/** The distinct values of `field` in the chart's inline data (or named by a fold), if it can tell. */
function categories(field: unknown, rows: Spec[] | undefined, transforms: Spec[]): string[] | undefined {
  if (typeof field !== 'string') return undefined;
  for (const t of transforms) {
    if (Array.isArray(t.fold) && (t.as?.[0] ?? 'key') === field) return t.fold.map(String);
    if (t.as === field || (Array.isArray(t.as) && t.as.includes(field))) return undefined;
  }
  if (!rows?.length || !rows.some((r) => field in r)) return undefined;
  return [...new Set(rows.map((r) => r[field]).filter((v) => v !== undefined && v !== null).map(String))];
}

const count = (field: unknown, rows: Spec[] | undefined, spec: Spec) => categories(field, rows, transformsOf(spec, []))?.length;

/** Walks every view, setting how its category labels read for a view `width` pixels wide. */
function shapeLabels(spec: Spec, width: number, rows: Spec[] | undefined, transforms: Spec[]) {
  if (!isObj(spec)) return;
  rows = rowsOf(spec, rows);
  transforms = transformsOf(spec, transforms);
  for (const key of ['concat', 'hconcat', 'vconcat']) if (Array.isArray(spec[key])) for (const s of spec[key]) shapeLabels(s, width, rows, transforms);
  if (isObj(spec.spec)) shapeLabels(spec.spec, width, rows, transforms);
  if (Array.isArray(spec.layer)) {
    // Layers share their x labels; set them where the x channel is defined.
    if (isObj(spec.encoding)) xLabels(spec, width, rows, transforms, false);
    for (const l of spec.layer) if (isObj(l?.encoding)) xLabels(l, width, rowsOf(l, rows), transformsOf(l, transforms), false);
    return;
  }
  if (spec.mark !== undefined && isObj(spec.encoding)) xLabels(spec, width, rows, transforms, true);
}

/** Labels across, wrapped if need be; a bar chart whose names won't fit becomes horizontal bars. */
function xLabels(spec: Spec, width: number, rows: Spec[] | undefined, transforms: Spec[], canFlip: boolean) {
  const enc = spec.encoding;
  const x = enc.x;
  if (!isDiscrete(x) || x.axis === null) return;
  const axis = isObj(x.axis) ? x.axis : {};
  if (axis.labelAngle !== undefined || axis.labelExpr !== undefined) return;
  const names = categories(x.field, rows, transforms);
  if (!names?.length) return;
  const chars = Math.max(3, Math.floor(width / names.length / CHAR) - 1);
  const lines = names.map((n) => wrapLabel(n, chars));
  const tallest = Math.max(...lines.map((l) => (Array.isArray(l) ? l.length : 1)));
  const widest = Math.max(...lines.flat().map((l) => l.length));
  const bar = markType(spec) === 'bar' && !isDiscrete(enc.y) && !enc.y?.timeUnit;
  if (bar && canFlip && (tallest > 2 || widest > chars)) return flip(spec, names);
  if (widest > chars || tallest > 3) return;
  x.axis = { ...axis, labelAngle: 0, labelAlign: 'center', labelBaseline: 'top', ...(tallest > 1 ? { labelExpr: `${WRAP_FN}(datum.label, ${chars})` } : {}) };
}

/** A title too long for the chart's width, broken onto lines. */
function wrapTitle(spec: Spec, width: number) {
  const chars = Math.max(12, Math.floor(width / TITLE_CHAR));
  if (typeof spec.title === 'string') spec.title = wrapLabel(spec.title, chars);
  else if (isObj(spec.title) && typeof spec.title.text === 'string') spec.title = { ...spec.title, text: wrapLabel(spec.title.text, chars) };
}

/** Turns a vertical bar chart on its side, wrapping long names beside the bars. */
function flip(spec: Spec, names: string[]) {
  const enc = spec.encoding;
  const swap = (a: string, b: string) => {
    const [va, vb] = [enc[a], enc[b]];
    delete enc[a];
    delete enc[b];
    if (vb !== undefined) enc[a] = vb;
    if (va !== undefined) enc[b] = va;
  };
  swap('x', 'y');
  swap('x2', 'y2');
  swap('xOffset', 'yOffset');
  if (isObj(spec.mark)) delete spec.mark.orient;
  const axis = isObj(enc.y.axis) ? enc.y.axis : {};
  delete axis.labelAngle;
  if (names.some((n) => n.length > SIDE_LABEL)) axis.labelExpr = `${WRAP_FN}(datum.label, ${SIDE_LABEL})`;
  if (enc.y.axis !== null) enc.y.axis = axis;
  if (spec.height !== undefined && typeof spec.height === 'number') delete spec.height;
}
