'use client';

import { useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { isAiSource, timeIST } from '@/lib/format';
import type { LiveScore } from '@/lib/types';

interface Answer { q: string; answer: string; refused: boolean; source: string; asOfSeq: number; at: number; scoreAt: LiveScore | null }

const SUGGESTIONS = ['Who is the top scorer?', 'Who has the most wickets?', "What's the run rate?", 'How many sixes so far?', 'What happened in the last over?'];

export default function AskMatch({ matchId, score }: { matchId: string; score: LiveScore | null }) {
  const { requireAuth } = useAuth();
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [answers, setAnswers] = useState<Answer[]>([]);
  const [err, setErr] = useState<string | null>(null);

  async function ask(question: string) {
    if (!requireAuth()) return;
    const text = question.trim();
    if (!text) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ answer: string; refused: boolean; source: string; asOfSeq: number }>(`/matches/${matchId}/ask`, { method: 'POST', auth: true, body: { question: text } });
      setAnswers((a) => [{ q: text, ...r, at: Date.now(), scoreAt: score }, ...a].slice(0, 5));
      setQ('');
    } catch (e) {
      setErr((e as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  const latest = answers[0];

  return (
    <section className="card" aria-labelledby="ask-h" id="ask">
      <span className="eyebrow">AI &nbsp;/&nbsp; Match data</span>
      <h2 className="h-card" id="ask-h">Ask Match Pulse</h2>

      {latest ? (
        <div aria-live="polite">
          <div className="q">{latest.q}</div>
          <p className={`a${latest.refused ? ' refused' : ''}`}>{latest.answer}</p>
          {!latest.refused && (
            <div className="sources">
              <div className="mono">Match sources</div>
              {latest.scoreAt && <div>Scorecard · {latest.scoreAt.runs}/{latest.scoreAt.wickets} at {latest.scoreAt.overs}</div>}
              <div>Live feed · up to ball #{latest.asOfSeq} · {timeIST(latest.at)} IST</div>
            </div>
          )}
          <p className="tiny">
            {latest.refused
              ? 'Only questions the recorded match data can answer. No guesses, no outside stats.'
              : isAiSource(latest.source)
                ? 'AI answer · every number checked against the stored match data.'
                : 'Answered directly from the stored match data.'}
          </p>
        </div>
      ) : (
        <p className="muted" style={{ marginTop: 0 }}>Ask anything this match&apos;s recorded balls can answer. Numbers come from the scorecard, never guessed.</p>
      )}

      <div className="suggest" aria-label="Suggested questions">
        {SUGGESTIONS.map((s) => (
          <button key={s} onClick={() => ask(s)} disabled={busy}>{s}</button>
        ))}
      </div>
      {err && <div className="alert err" role="alert">{err}</div>}
      <form className="composer" onSubmit={(e) => { e.preventDefault(); ask(q); }}>
        <label htmlFor="ask-input" className="sr-only">Ask a question about this match</label>
        <input id="ask-input" className="input" placeholder="e.g. Who is the top scorer?" maxLength={200} value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn-dark" disabled={busy || !q.trim()}>{busy ? '…' : 'Ask'}</button>
      </form>
    </section>
  );
}
