'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { timeIST } from '@/lib/format';
import type { Bucket, LeaderRow, LiveScore, PredictionWindow } from '@/lib/types';
import type { OverResult } from '@/lib/useMatchFeed';

const BUCKETS: { id: Bucket; label: string }[] = [
  { id: '0-5', label: '0-5' },
  { id: '6-10', label: '6-10' },
  { id: '11+', label: '11+' },
];

interface Mine { innings: number; over: number; bucket: Bucket; points: number | null; actualRuns: number | null; savedAt?: number }

interface Props {
  matchId: string;
  window: PredictionWindow | null;
  score: LiveScore | null;
  lastOver: OverResult | null;
  leaderboard: LeaderRow[] | null;
  /** full-page variant used on mobile "Predict" tab */
  expanded?: boolean;
  onBack?: () => void;
  toast: (m: string) => void;
}

export default function PredictionCard({ matchId, window: w, score, lastOver, leaderboard, expanded, onBack, toast }: Props) {
  const { user, requireAuth } = useAuth();
  // the choice and error belong to one over; when a new over opens they reset by themselves
  const [picked, setPicked] = useState<{ k: string; b: Bucket } | null>(null);
  const [errState, setErrState] = useState<{ k: string; m: string } | null>(null);
  const [mine, setMine] = useState<Mine[]>([]);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<Record<string, number>>({});

  const loadMine = useCallback(async () => {
    if (!user) return setMine([]);
    try {
      const r = await api<{ predictions: Mine[] }>(`/matches/${matchId}/predictions/me`, { auth: true });
      setMine(r.predictions);
    } catch {
      /* non-critical */
    }
  }, [user, matchId]);

  // re-fetch the fan's picks when they log in, an over is scored, or the demo match loops
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadMine();
  }, [loadMine, lastOver, w?.gameNo]);

  const key = (i: number, o: number) => `${i}-${o}`;
  const openKey = w ? key(w.innings, w.over) : '';
  const choice = picked && picked.k === openKey ? picked.b : null;
  const err = errState && errState.k === openKey ? errState.m : null;
  const setChoice = (b: Bucket) => setPicked({ k: openKey, b });
  const setErr = (m: string | null) => setErrState(m ? { k: openKey, m } : null);
  const pickForOpen = w ? mine.find((m) => m.innings === w.innings && m.over === w.over) : undefined;
  // the most recent pick that is locked (its over started) but not scored yet
  const pending = mine.filter((m) => m.points == null && !(w && m.innings === w.innings && m.over >= w.over)).pop();
  const lastScored = mine.filter((m) => m.points != null).pop();
  const me = user && leaderboard ? leaderboard.find((r) => r.userId === user.id) : undefined;
  const nextOverHuman = w ? w.over + 1 : null;
  const team = score?.battingTeam || 'The batting side';

  async function save() {
    if (!requireAuth() || !w || !choice) return;
    setSaving(true);
    setErr(null);
    try {
      await api(`/matches/${matchId}/predictions`, { method: 'POST', auth: true, body: { innings: w.innings, over: w.over, bucket: choice } });
      setSavedAt((s) => ({ ...s, [key(w.innings, w.over)]: Date.now() }));
      setMine((m) => [...m, { innings: w.innings, over: w.over, bucket: choice, points: null, actualRuns: null }]);
      toast(`Pick saved: ${choice} runs in over ${w.over + 1}`);
    } catch (e) {
      const ae = e as ApiError;
      if (ae.code === 'already_predicted') {
        await loadMine();
        setErr('You already picked this over. One pick per fan per over.');
      } else if (ae.code === 'prediction_locked') {
        setErr('Too late: that over has started. Pick the next one.');
      } else setErr(ae.message);
    } finally {
      setSaving(false);
    }
  }

  const confirmed = pickForOpen || (expanded ? pending : undefined);

  return (
    <div className="col" style={{ gap: 16 }}>
      {expanded && confirmed ? (
        <>
          <div>
            <div className="eyebrow">Next-over prediction</div>
            <h1 className="h-display" style={{ fontSize: 44 }}>{confirmed === pickForOpen ? 'Prediction saved' : 'Prediction locked'}</h1>
          </div>
          <div className="pick">
            <div className="row-between">
              <span className="mono" style={{ color: '#c5ccd9' }}>Your pick / Over {confirmed.over + 1}</span>
              <span className="badge-live">Confirmed</span>
            </div>
            <div className="big" style={{ marginTop: 10 }}>{confirmed.bucket}<small>runs</small></div>
            <div style={{ color: '#c5ccd9', marginTop: 8 }}>{team} batting</div>
            <div className="row">
              <span className="mono" style={{ color: '#c5ccd9' }}>Saved at</span>
              <span className="mono">{timeIST(savedAt[key(confirmed.innings, confirmed.over)] || null)} IST</span>
            </div>
            <div style={{ fontSize: 13, marginTop: 6 }}>
              One pick per fan. {confirmed === pickForOpen ? `Locks when over ${confirmed.over + 1} starts.` : `Locked when over ${confirmed.over + 1} started.`}
            </div>
          </div>
        </>
      ) : null}

      <section className="card" aria-labelledby="pred-h" id="predict">
        <div className="card-head">
          <span className="eyebrow">01 &nbsp;/&nbsp; Next-over prediction</span>
          {w ? <span className="tag open">Open</span> : <span className="tag locked">Locked</span>}
        </div>
        <h2 className="h-card" id="pred-h" style={{ marginTop: 8 }}>Call the next over</h2>

        {!w ? (
          <p className="muted">Between innings. Predictions reopen when the next over is about to start.</p>
        ) : pickForOpen ? (
          <>
            <p className="muted">Your pick for over {nextOverHuman}:</p>
            <div className="buckets">
              {BUCKETS.map((b) => (
                <button key={b.id} className="bucket" aria-pressed={pickForOpen.bucket === b.id} disabled>
                  <b>{b.label}</b>
                  <small>{pickForOpen.bucket === b.id ? 'Your pick' : 'runs'}</small>
                </button>
              ))}
            </div>
            <div className="note"><span className="mono">Saved</span> &nbsp;Scored when over {nextOverHuman} ends.</div>
          </>
        ) : (
          <>
            <p className="muted" style={{ margin: 0 }}>How many runs will {team.split(' ')[0]} score in over {nextOverHuman}?</p>
            <div className="buckets" role="radiogroup" aria-label={`Runs in over ${nextOverHuman}`}>
              {BUCKETS.map((b) => (
                <button
                  key={b.id}
                  role="radio"
                  aria-checked={choice === b.id}
                  className="bucket"
                  onClick={() => setChoice(b.id)}
                >
                  <b>{b.label}</b>
                  <small>{choice === b.id ? 'Selected' : 'runs'}</small>
                </button>
              ))}
            </div>
            {err && <div className="alert warn" role="alert">{err}</div>}
            <button className="btn-lime" disabled={!choice || saving} onClick={save}>
              {saving ? 'Saving…' : user ? 'Save pick' : 'Log in to save pick'}
            </button>
            <p className="tiny" style={{ fontWeight: 600, color: 'var(--ink-2)', margin: '10px 0 0' }}>One pick per fan per over. Picks lock when the over starts.</p>
          </>
        )}

        <div className="note">
          <span className="mono">10 pts correct &nbsp;/&nbsp; 3 pts adjacent</span>
          <div>The next closest bucket on either side earns 3. All other picks earn 0. Extras count.</div>
        </div>

        {(pending || lastScored) && user ? (
          <div style={{ marginTop: 12, display: 'grid', gap: 8 }}>
            {pending && pending !== pickForOpen && (
              <div className="row-between">
                <span className="tag warn">Over {pending.over + 1} in play</span>
                <span className="tiny">Your pick {pending.bucket}, scored at over end</span>
              </div>
            )}
            {lastScored && (
              <div className="row-between">
                <span className={`tag ${lastScored.points ? 'ok' : 'neutral'}`}>Over {lastScored.over + 1}: {lastScored.actualRuns} runs</span>
                <span style={{ fontWeight: 700 }}>+{lastScored.points} pts</span>
              </div>
            )}
          </div>
        ) : null}
      </section>

      {expanded && (
        <>
          <section className="card">
            <div className="card-head">
              <span className="eyebrow">Result status</span>
              {pending ? <span className="tag ok">Over {pending.over + 1} in play</span> : null}
            </div>
            <h3 className="h-card" style={{ fontSize: 22 }}>Scored when the over ends</h3>
            <p className="muted" style={{ marginTop: 0 }}>10 points for the right bucket. The adjacent buckets earn 3 points. Extras count.</p>
            <div className="row-between" style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}>
              <b>Your match rank</b>
              <span className="mono">{me ? `#${String(me.rank).padStart(2, '0')} / ${me.points} pts` : user ? 'No scored picks yet' : 'Log in to play'}</span>
            </div>
          </section>
          {score && (
            <section className="snapshot">
              <div className="mono" style={{ color: 'var(--lime-soft-ink)' }}>Live snapshot</div>
              <div style={{ fontWeight: 800, fontSize: 18, marginTop: 4 }}>{score.battingTeam.split(' ')[0]} {score.runs}/{score.wickets} · {score.overs} overs</div>
              {score.target ? <div className="muted">{score.need} needed from {score.ballsLeft} balls</div> : <div className="muted">Run rate {score.runRate.toFixed(2)}</div>}
            </section>
          )}
          {onBack && <button className="btn-lime" onClick={onBack}>Back to match</button>}
        </>
      )}
    </div>
  );
}
