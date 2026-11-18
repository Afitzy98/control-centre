import { AtSign, Pencil, Trash2 } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { api, refreshAll } from './api';
import { MessagingSettings } from './Messages';

// Rename or delete a chat. One menu for the app, opened with openChatMenu() from a right click or
// a long press on a chat in a list, or from the chat's own ⋯ button, and drawn over everything.
// Renaming and confirming a delete happen inside the menu, so it works the same wherever it opens.

export interface ChatTarget {
  id: string;
  title: string;
  projectId: string;
}

interface Open {
  chat: ChatTarget;
  /** Where to show it: the point clicked, or the button's corner. */
  x: number;
  y: number;
  mode: 'menu' | 'rename' | 'delete' | 'messages';
}

let open: Open | null = null;
const listeners = new Set<() => void>();
const set = (next: Open | null) => {
  open = next;
  listeners.forEach((l) => l());
};

export function openChatMenu(chat: ChatTarget, at: { x: number; y: number }, mode: Open['mode'] = 'menu'): void {
  set({ chat, ...at, mode });
}

const LONG_PRESS_MS = 500;

/**
 * Right click or long press on a chat row opens its menu. Spread onto the row; the click that ends
 * a long press is swallowed so it doesn't open the chat as well.
 */
export function useChatMenuTrigger(chat: ChatTarget) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const start = useRef<{ x: number; y: number } | null>(null);
  const pressed = useRef(false);
  const cancel = () => {
    clearTimeout(timer.current);
    start.current = null;
  };
  return {
    onContextMenu(e: React.MouseEvent) {
      e.preventDefault();
      openChatMenu(chat, { x: e.clientX, y: e.clientY });
    },
    onTouchStart(e: React.TouchEvent) {
      const t = e.touches[0];
      pressed.current = false;
      start.current = { x: t.clientX, y: t.clientY };
      timer.current = setTimeout(() => {
        pressed.current = true;
        navigator.vibrate?.(10);
        openChatMenu(chat, start.current ?? { x: t.clientX, y: t.clientY });
      }, LONG_PRESS_MS);
    },
    onTouchMove(e: React.TouchEvent) {
      const t = e.touches[0];
      if (start.current && Math.hypot(t.clientX - start.current.x, t.clientY - start.current.y) > 10) cancel();
    },
    onTouchEnd(e: React.TouchEvent) {
      cancel();
      // Lifting the finger after a long press would click the menu's backdrop, closing it at once.
      if (pressed.current) e.preventDefault();
    },
    onTouchCancel: cancel,
    onClick(e: React.MouseEvent) {
      if (!pressed.current) return;
      pressed.current = false;
      e.preventDefault();
    },
  };
}

export function ChatMenuHost() {
  const current = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => open,
  );
  if (!current) return null;
  return createPortal(<Menu key={`${current.chat.id}:${current.mode}`} open={current} onClose={() => set(null)} />, document.body);
}

function Menu({ open, onClose }: { open: Open; onClose: () => void }) {
  const { chat, mode } = open;
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [title, setTitle] = useState(chat.title);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Beside the point it opened from, kept on screen.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const pad = 8;
    setPos({
      left: Math.max(pad, Math.min(open.x, window.innerWidth - width - pad)),
      top: Math.max(pad, Math.min(open.y, window.innerHeight - height - pad)),
    });
  }, [open.x, open.y, mode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function rename(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api(`/chats/${chat.id}`, { method: 'PATCH', body: { title } });
      refreshAll();
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api(`/chats/${chat.id}`, { method: 'DELETE' });
      if (window.location.hash === `#/c/${chat.id}`) window.location.hash = `#/p/${chat.projectId}`;
      refreshAll();
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <div className="chat-menu-scrim" onClick={onClose} onContextMenu={(e) => (e.preventDefault(), onClose())} />
      <div
        ref={ref}
        className={`chat-menu is-${mode}`}
        role={mode === 'menu' ? 'menu' : 'dialog'}
        aria-label={mode === 'menu' ? 'Chat' : mode === 'rename' ? 'Rename chat' : mode === 'messages' ? 'Messages from other chats' : 'Delete chat'}
        style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden' }}
      >
        {mode === 'menu' && (
          <>
            <p className="chat-menu-title one-line">{chat.title}</p>
            <button type="button" role="menuitem" className="chat-menu-item" autoFocus onClick={() => openChatMenu(chat, open, 'rename')}>
              <Pencil size={17} /> Rename
            </button>
            <button type="button" role="menuitem" className="chat-menu-item" onClick={() => openChatMenu(chat, open, 'messages')}>
              <AtSign size={17} /> Messages
            </button>
            <button type="button" role="menuitem" className="chat-menu-item danger" onClick={() => openChatMenu(chat, open, 'delete')}>
              <Trash2 size={17} /> Delete
            </button>
          </>
        )}
        {mode === 'rename' && (
          <form onSubmit={rename}>
            <label className="chat-menu-label" htmlFor="chat-menu-name">
              Name this chat
            </label>
            <input
              id="chat-menu-name"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={200}
              autoFocus
              onFocus={(e) => e.target.select()}
              enterKeyHint="done"
            />
            <p className="chat-menu-hint">Leave it empty to name it by its first message again.</p>
            {error && <p className="error-text">{error}</p>}
            <div className="chat-menu-actions">
              <button type="button" className="btn btn-small" onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn btn-small btn-primary" disabled={busy}>
                Save
              </button>
            </div>
          </form>
        )}
        {mode === 'messages' && <MessagingSettings chatId={chat.id} onDone={onClose} />}
        {mode === 'delete' && (
          <div>
            <p className="chat-menu-label">Delete this chat?</p>
            <p className="chat-menu-hint">
              “{chat.title.length > 80 ? `${chat.title.slice(0, 79)}…` : chat.title}” and all its messages go for good. Files the agent changed stay as they are.
            </p>
            {error && <p className="error-text">{error}</p>}
            <div className="chat-menu-actions">
              <button type="button" className="btn btn-small" onClick={onClose} autoFocus>
                Cancel
              </button>
              <button type="button" className="btn btn-small btn-danger" disabled={busy} onClick={remove}>
                Delete
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
