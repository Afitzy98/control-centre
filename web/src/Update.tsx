import { RefreshCw } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from './api';
import type { Meta } from './types';
import { AccountBanner } from './Usage';

// A deploy builds the new version while agents are still running; the server restarts onto it
// once they've finished. Until then this says an update is waiting (and can apply it now), and
// after the restart it reloads the page onto the new build, or offers to if you're mid-message.

/** The build this page came from: the server's build when the page first asked. */
let loadedBuild: string | null = null;

function useMeta(): Meta | null {
  const [meta, setMeta] = useState<Meta | null>(null);
  const waiting = Boolean(meta?.update);
  useEffect(() => {
    let stopped = false;
    const load = async () => {
      try {
        const next = await api<Meta>('/meta');
        loadedBuild ??= next.build;
        if (!stopped) setMeta(next);
      } catch {
        // restarting, or offline: keep what we had
      }
    };
    void load();
    // Quicker while an update waits, so the restart is noticed soon after it happens.
    const timer = setInterval(() => document.visibilityState === 'visible' && void load(), waiting ? 4000 : 20000);
    const onVisible = () => document.visibilityState === 'visible' && void load();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [waiting]);
  return meta;
}

/** Something would be lost by reloading: text or images not yet sent, or a call in progress. */
function busy(): boolean {
  const typing = [...document.querySelectorAll('textarea')].some((t) => t.value.trim());
  return typing || !!document.querySelector('.attachments, .call');
}

/** The bars across the top: an update, and borrowing an account. They stick together. */
export function Banners() {
  const ref = useRef<HTMLDivElement>(null);
  // The phone's top bar sits under the banners: tell it how tall they are.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      const h = el.offsetHeight;
      root.classList.toggle('has-banner', h > 0);
      if (h > 0) root.style.setProperty('--banner-h', `${h}px`);
      else root.style.removeProperty('--banner-h');
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      root.classList.remove('has-banner');
      root.style.removeProperty('--banner-h');
    };
  }, []);
  return (
    <div className="banners" ref={ref}>
      <UpdateBanner />
      <AccountBanner />
    </div>
  );
}

function UpdateBanner() {
  const meta = useMeta();
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updated = !!meta && !!loadedBuild && meta.build !== loadedBuild;
  const waitingFor = meta?.update?.waitingFor ?? null;
  const shown = updated || !!waitingFor;

  useEffect(() => {
    if (updated && !busy()) window.location.reload();
  }, [updated]);

  if (!shown) return null;

  if (updated) {
    return (
      <div className="update-bar" role="status">
        <p className="update-text">Updated. Reload to use the new version.</p>
        <button type="button" className="btn btn-small btn-primary" onClick={() => window.location.reload()}>
          <RefreshCw size={15} strokeWidth={2.4} /> Reload
        </button>
      </div>
    );
  }

  const runs = waitingFor!;
  async function restartNow() {
    const lines = runs.map(
      (r) => `• ${r.project}: “${r.title}”${r.background ? ' (waiting on background work, which restarting stops)' : ''}`,
    );
    const ok = confirm(
      runs.length
        ? `Restart now? This interrupts ${runs.length === 1 ? 'this agent' : `these ${runs.length} agents`}:\n\n${lines.join('\n')}\n\nYou can carry each chat on by replying.`
        : 'Restart now to apply the update?',
    );
    if (!ok) return;
    setRestarting(true);
    setError(null);
    try {
      await api('/restart', { method: 'POST' });
    } catch (e) {
      setRestarting(false);
      setError((e as Error).message);
    }
  }

  const count = runs.length === 1 ? '1 agent finishes' : `${runs.length} agents finish`;
  return (
    <div className="update-bar" role="status">
      <p className="update-text">
        {error ?? (restarting ? 'Restarting…' : runs.length ? `Update ready. Applies when ${count}` : 'Update ready. Applying…')}
      </p>
      {runs.length > 0 && (
        <button type="button" className="btn btn-small btn-ghost" onClick={restartNow} disabled={restarting}>
          Restart now
        </button>
      )}
    </div>
  );
}
