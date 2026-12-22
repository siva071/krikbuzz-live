'use client';

import { useRef, useState } from 'react';
import { listenOnce, speak, useVoiceSupported, voiceErrorText } from '@/lib/voice';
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
  const voiceOk = useVoiceSupported();
  const [listening, setListening] = useState(false);
  const stopRef = useRef<() => void>(() => {});

  async function askByVoice() {
    if (!requireAuth()) return;
    if (listening) { stopRef.current(); return; }
    setErr(null);
    setListening(true);
    const { done, stop } = listenOnce();
    stopRef.current = stop;
    try {
      const heard = await done;
      setQ(heard);
      await ask(heard, true);
    } catch (e) {
      setErr(voiceErrorText((e as Error).message));
    } finally {
      setListening(false);
    }
  }

  async function ask(question: string, aloud = false) {
    if (!requireAuth()) return;
    const text = question.trim();
    if (!text) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ answer: string; refused: boolean; source: string; asOfSeq: number }>(`/matches/${matchId}/ask`, { method: 'POST', auth: true, body: { question: text } });
      setAnswers((a) => [{ q: text, ...r, at: Date.now(), scoreAt: score }, ...a].slice(0, 5));
      setQ('');
      // asked by voice: answer by voice too
      if (aloud) speak(r.answer);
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
        <input id="ask-input" className="input" placeholder={listening ? 'Listening…' : 'e.g. Who is the top scorer?'} maxLength={200} value={q} onChange={(e) => setQ(e.target.value)} />
        {voiceOk && (
          <button
            type="button"
            className={`mic-btn${listening ? ' on' : ''}`}
            onClick={askByVoice}
            disabled={busy}
            aria-pressed={listening}
            aria-label={listening ? 'Stop listening' : 'Ask by voice'}
            title={listening ? 'Stop listening' : 'Ask by voice. The answer is read aloud.'}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 15a3 3 0 0 0 3-3V6a3 3 0 1 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-2.08A7 7 0 0 0 19 12h-2Z"/></svg>
          </button>
        )}
        <button className="btn-dark" disabled={busy || !q.trim()}>{busy ? '…' : 'Ask'}</button>
      </form>
    </section>
  );
}
