'use client';

import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { shortTime } from '@/lib/format';
import type { ChatMessage } from '@/lib/types';

export default function Chat({ matchId, messages }: { matchId: string; messages: ChatMessage[] }) {
  const { user, requireAuth } = useAuth();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(0); // only read while a cooldown is running
  const [err, setErr] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // open at the newest message, then stick to the bottom unless the fan scrolled up to read
  const initialScrollDone = useRef(false);
  useEffect(() => {
    const el = listRef.current;
    if (!el || !messages.length) return;
    if (!initialScrollDone.current || el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
      el.scrollTop = el.scrollHeight;
      initialScrollDone.current = true;
    }
  }, [messages.length]);

  useEffect(() => {
    if (cooldownUntil <= Date.now()) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [cooldownUntil]);

  const wait = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!requireAuth()) return;
    const body = text.trim();
    if (!body || wait) return;
    setSending(true);
    setErr(null);
    setBlocked(null);
    try {
      await api(`/matches/${matchId}/chat`, { method: 'POST', auth: true, body: { text: body } });
      setText(''); // the message itself arrives over the WebSocket, same as everyone else's
    } catch (e2) {
      const ae = e2 as ApiError;
      if (ae.status === 422) setBlocked((ae.extra.reason as string) || 'it broke the community rules');
      else if (ae.status === 429) {
        const ms = Number(ae.extra.retryAfterMs) || 10000;
        setCooldownUntil(Date.now() + ms);
        setNow(Date.now());
      } else setErr(ae.message);
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="card" aria-labelledby="chat-h" id="chat">
      <div className="card-head">
        <div>
          <span className="eyebrow">Fan chat</span>
          <h2 className="h-card" id="chat-h">Match chat</h2>
        </div>
        {blocked ? <span className="tag err">Moderation</span> : wait ? <span className="tag warn">Rate limit</span> : null}
      </div>

      <div className="msgs" ref={listRef} role="log" aria-live="polite" aria-label="Chat messages">
        {!messages.length ? (
          <p className="muted" style={{ margin: 0 }}>No messages yet. Say something about the game.</p>
        ) : (
          messages.map((m) => (
            <div key={m.id} className={`msg${user && m.userId === user.id ? ' mine' : ''}`}>
              <div className="top">
                <span>{user && m.userId === user.id ? 'You' : m.name}</span>
                <span className="mono">{shortTime(m.ts)}</span>
              </div>
              <p>{m.text}</p>
            </div>
          ))
        )}
      </div>

      {blocked ? (
        <div className="alert err" role="alert">
          <b>Message blocked</b>
          Your message wasn&apos;t posted because {blocked === 'abusive language' ? 'it contained abusive language' : 'moderation flagged it as abusive'}. Edit it to try again.
        </div>
      ) : wait ? (
        <div className="alert warn" role="status">
          <b>Slow mode active</b>
          You can send 5 messages every 10 seconds. Try again in {wait} second{wait === 1 ? '' : 's'}. Your draft is saved.
        </div>
      ) : (
        <div className="note" style={{ marginTop: 0, marginBottom: 10 }}>
          <span className="mono">Chat rules</span>
          <div>Keep it respectful: discuss the play, not the person. 5 messages per 10 seconds.</div>
        </div>
      )}
      {err && <div className="alert err" role="alert">{err}</div>}

      <form className="composer" onSubmit={send}>
        <label htmlFor="chat-input" className="sr-only">Write a message</label>
        <input
          id="chat-input"
          ref={inputRef}
          className="input"
          placeholder={user ? 'Write a message' : 'Log in to chat'}
          maxLength={280}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (blocked) setBlocked(null);
          }}
          onFocus={() => !user && requireAuth()}
        />
        <button className="btn-dark" disabled={sending || !!wait || (!!user && !text.trim())} style={wait ? { background: '#e6e3da', color: 'var(--ink-2)' } : undefined}>
          {wait ? `Send in ${wait}s` : sending ? '…' : 'Send'}
        </button>
      </form>
    </section>
  );
}
