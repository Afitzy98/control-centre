import { Maximize, Minus, Plus, SquareArrowOutUpRight, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';

// A picture full screen, to zoom into: an image in a reply or a message, a plot the agent made,
// a chart or a diagram. Pinch, scroll or double-tap to zoom, drag to move, Escape or X to close.
// One viewer for the app, opened with openLightbox() and drawn over everything (outside .main,
// so the desk's larger chat column doesn't scale it).

type Shown =
  | { kind: 'image'; src: string; alt: string }
  /** A drawn chart or diagram: its SVG, copied so the original stays where it is. */
  | { kind: 'svg'; svg: SVGSVGElement; alt: string };

let shown: Shown | null = null;
const listeners = new Set<() => void>();
const set = (next: Shown | null) => {
  shown = next;
  listeners.forEach((l) => l());
};

export function openLightbox(next: Shown): void {
  set(next.kind === 'svg' ? { ...next, svg: next.svg.cloneNode(true) as SVGSVGElement } : next);
}

/** Opens the picture clicked inside an element, for containers of rendered HTML (a reply's markdown). */
export function openClickedImage(e: React.MouseEvent): void {
  const target = e.target as HTMLElement;
  if (target.tagName !== 'IMG' || target.closest('a')) return;
  const img = target as HTMLImageElement;
  e.preventDefault();
  openLightbox({ kind: 'image', src: img.currentSrc || img.src, alt: img.alt });
}

const MIN = 1;
const MAX = 8;
const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi);

interface View {
  s: number;
  x: number;
  y: number;
}

export function LightboxHost() {
  const current = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => shown,
  );
  if (!current) return null;
  return createPortal(<Viewer shown={current} onClose={() => set(null)} />, document.body);
}

function Viewer({ shown, onClose }: { shown: Shown; onClose: () => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const base = useRef<HTMLDivElement>(null);
  const svgHost = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ s: 1, x: 0, y: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ moved: boolean; pinch: number | null; lastTap: number; onPicture: boolean }>({ moved: false, pinch: null, lastTap: 0, onPicture: false });

  /** Keeps the picture on screen: centred while it fits, edge to edge once it's larger. */
  const settle = (v: View): View => {
    const el = base.current;
    if (!el) return v;
    const r = el.getBoundingClientRect();
    const w = innerWidth;
    const h = innerHeight;
    const axis = (pos: number, start: number, size: number, room: number) =>
      size * v.s <= room ? room / 2 - start - (size * v.s) / 2 : clamp(pos, room - start - size * v.s, -start);
    const s = clamp(v.s, MIN, MAX);
    return { s, x: axis(v.x, r.left, r.width, w), y: axis(v.y, r.top, r.height, h) };
  };

  /** Zooms to scale `s` keeping the point under (px, py) where it is. */
  const zoomAt = (s: number, px: number, py: number, from = viewRef.current) => {
    const el = base.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const next = clamp(s, MIN, MAX);
    const k = next / from.s;
    setView(settle({ s: next, x: px - r.left - (px - r.left - from.x) * k, y: py - r.top - (py - r.top - from.y) * k }));
  };

  // The diagram's copy goes in sized to fit the screen; an SVG scales cleanly, so a small one grows.
  useLayoutEffect(() => {
    const host = svgHost.current;
    if (shown.kind !== 'svg' || !host) return;
    const svg = shown.svg;
    const box = svg.viewBox?.baseVal;
    const w = box?.width || svg.width.baseVal.value || 600;
    const h = box?.height || svg.height.baseVal.value || 400;
    if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    // The room left inside the stage's padding and the card's (see .lightbox-stage, .lightbox-svg).
    const fit = Math.min((innerWidth - 24 - 28) / w, (innerHeight - 100 - 28) / h, 3);
    svg.removeAttribute('style');
    svg.setAttribute('width', String(Math.round(w * fit)));
    svg.setAttribute('height', String(Math.round(h * fit)));
    host.replaceChildren(svg);
  }, [shown]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      const c = { x: innerWidth / 2, y: innerHeight / 2 };
      if (e.key === '+' || e.key === '=') zoomAt(viewRef.current.s * 1.5, c.x, c.y);
      if (e.key === '-') zoomAt(viewRef.current.s / 1.5, c.x, c.y);
      if (e.key === '0') setView(settle({ s: 1, x: 0, y: 0 }));
    };
    const onResize = () => setView((v) => settle(v));
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onResize);
    // The page behind stays put.
    const overflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onResize);
      document.documentElement.style.overflow = overflow;
    };
  }, [onClose]);

  // A wheel, or a trackpad pinch (a wheel with ctrlKey), zooms at the cursor; dragging moves.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = viewRef.current;
      zoomAt(v.s * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.clientX, e.clientY);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const onPointerDown = (e: ReactPointerEvent) => {
    if ((e.target as HTMLElement).closest('.lightbox-bar')) return;
    stage.current?.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 1) {
      gesture.current.moved = false;
      gesture.current.onPicture = Boolean((e.target as HTMLElement).closest('.lightbox-zoom'));
    }
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current.pinch = Math.hypot(a.x - b.x, a.y - b.y);
    }
  };

  const onPointerMove = (e: ReactPointerEvent) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const next = { x: e.clientX, y: e.clientY };
    pointers.current.set(e.pointerId, next);
    if (Math.hypot(next.x - prev.x, next.y - prev.y) > 2) gesture.current.moved = true;
    const v = viewRef.current;
    if (pointers.current.size === 2 && gesture.current.pinch) {
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      zoomAt(v.s * (d / gesture.current.pinch), (a.x + b.x) / 2, (a.y + b.y) / 2);
      gesture.current.pinch = d;
    } else if (pointers.current.size === 1 && v.s > 1) {
      setView(settle({ ...v, x: v.x + next.x - prev.x, y: v.y + next.y - prev.y }));
    }
  };

  const onPointerUp = (e: ReactPointerEvent) => {
    if (!pointers.current.delete(e.pointerId)) return;
    if (pointers.current.size < 2) gesture.current.pinch = null;
    if (pointers.current.size || gesture.current.moved) return;
    // A tap: twice zooms in there (or back out); once on the dark around the picture closes.
    const now = Date.now();
    if (now - gesture.current.lastTap < 300) {
      gesture.current.lastTap = 0;
      const v = viewRef.current;
      if (v.s > 1) setView(settle({ s: 1, x: 0, y: 0 }));
      else zoomAt(2.5, e.clientX, e.clientY);
      return;
    }
    gesture.current.lastTap = now;
    if (!gesture.current.onPicture && viewRef.current.s === 1) setTimeout(() => gesture.current.lastTap === now && onClose(), 300);
  };

  const center = () => ({ x: innerWidth / 2, y: innerHeight / 2 });
  const percent = Math.round(view.s * 100);

  return (
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={shown.alt || 'Picture'}>
      <div
        ref={stage}
        className="lightbox-stage"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div ref={base} className="lightbox-base">
          <div className="lightbox-zoom" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}>
            {shown.kind === 'image' ? (
              <img src={shown.src} alt={shown.alt} draggable={false} onLoad={() => setView((v) => settle(v))} />
            ) : (
              <div ref={svgHost} className="lightbox-svg" />
            )}
          </div>
        </div>
      </div>
      <div className="lightbox-bar">
        <button type="button" className="icon-btn" onClick={() => zoomAt(view.s / 1.5, center().x, center().y)} disabled={view.s <= MIN} aria-label="Zoom out">
          <Minus size={20} />
        </button>
        <button type="button" className="lightbox-level" onClick={() => setView(settle({ s: 1, x: 0, y: 0 }))} aria-label="Fit to screen" title="Fit to screen">
          {view.s > 1 ? `${percent}%` : <Maximize size={18} />}
        </button>
        <button type="button" className="icon-btn" onClick={() => zoomAt(view.s * 1.5, center().x, center().y)} disabled={view.s >= MAX} aria-label="Zoom in">
          <Plus size={20} />
        </button>
        {shown.kind === 'image' && (
          <a href={shown.src} target="_blank" rel="noreferrer" className="icon-btn" aria-label="Open the original in a new tab" title="Open the original">
            <SquareArrowOutUpRight size={19} />
          </a>
        )}
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close" autoFocus>
          <X size={22} />
        </button>
      </div>
    </div>
  );
}
