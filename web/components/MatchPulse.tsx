'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useMatchFeed } from '@/lib/useMatchFeed';
import type { ConnectionStatus, MatchDetail } from '@/lib/types';
import ScoreCard from './ScoreCard';
import LiveFeed from './LiveFeed';
import PredictionCard from './PredictionCard';
import Leaderboard from './Leaderboard';
import Chat from './Chat';
import AskMatch from './AskMatch';
import CatchUp from './CatchUp';
import AuthSheet from './AuthSheet';
import MyPoints, { PointsChip, useMyStats } from './MyPoints';
import { registerServiceWorker, useMatchAlerts, useNotificationsSupported } from '@/lib/alerts';

type View = 'match' | 'predict' | 'ranks' | 'chat';
type SubTab = 'feed' | 'scorecard' | 'info';

const STATUS_TEXT: Record<ConnectionStatus, string> = {
  connecting: 'Connecting',
  live: 'Live',
  'catching-up': 'Catching up',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
};

export default function MatchPulse({ matchId = 'demo' }: { matchId?: string }) {
  const feed = useMatchFeed(matchId);
  const myStats = useMyStats(matchId, feed.lastOver, feed.gameNo);
  const { user, logout, setSheetOpen } = useAuth();
  const [detail, setDetail] = useState<MatchDetail | null>(null);
  const [view, setView] = useState<View>('match');
  const [sub, setSub] = useState<SubTab>('feed');
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const toast = useCallback((m: string) => {
    setToastMsg(m);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(null), 2600);
  }, []);

  // scorecard + first-innings total: refreshed when an over or innings ends
  const innings = feed.score?.innings;
  useEffect(() => {
    api<MatchDetail>(`/matches/${matchId}`).then(setDetail).catch(() => {});
  }, [matchId, feed.lastOver, innings, feed.gameNo]);

  // a reconnect replayed missed balls: bring the catch-up screen into view
  const hasCatchUp = !!feed.catchUp;
  useEffect(() => {
    if (hasCatchUp) window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [hasCatchUp]);

  const maxOvers = detail?.match.maxOvers ?? 10;
  const first = detail?.scorecard.find((i) => i.innings === 1);
  const firstInnings = first && feed.score?.innings === 2 ? { team: first.battingTeam, runs: first.runs, wickets: first.wickets, overs: first.oversText } : null;
  const teams = detail?.match.teams ?? ['Deccan Strikers', 'Coastal Kings'];
  const status = feed.status;

  // announce wickets and boundaries for screen-reader users without reading every ball
  const lastBall = feed.balls[feed.balls.length - 1];
  const announce = lastBall && (lastBall.isWicket || lastBall.runsBat >= 4)
    ? `${lastBall.isWicket ? 'Wicket' : lastBall.runsBat === 6 ? 'Six' : 'Four'}. ${lastBall.battingTeam} ${lastBall.totalRuns} for ${lastBall.totalWickets}.`
    : '';

  const pickForAlert = useMemo(
    () => (myStats ? { scored: myStats.scored, total: myStats.totalPoints, over: feed.lastOver ? feed.lastOver.over + 1 : null } : null),
    [myStats, feed.lastOver]
  );
  const alerts = useMatchAlerts(lastBall ?? null, pickForAlert);
  const alertsOk = useNotificationsSupported();
  const [alertMsg, setAlertMsg] = useState<string | null>(null);
  useEffect(() => { registerServiceWorker(); }, []);

  const go = (v: View) => {
    setView(v);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const scorecard = (
    <section className="card" aria-labelledby="sc-h">
      <span className="eyebrow">Scorecard</span>
      <h2 className="h-card" id="sc-h">Scorecard</h2>
      {!detail ? (
        <div aria-busy="true"><div className="skel" /><div className="skel" style={{ width: '70%' }} /></div>
      ) : !detail.scorecard.length ? (
        <p className="muted">No balls bowled yet.</p>
      ) : (
        detail.scorecard.map((inn) => (
          <div key={inn.innings} style={{ marginBottom: 18 }}>
            <div className="row-between" style={{ fontWeight: 800, fontSize: 17 }}>
              <span>{inn.battingTeam}</span>
              <span>{inn.runs}/{inn.wickets} <span className="muted" style={{ fontWeight: 500, fontSize: 14 }}>({inn.oversText})</span></span>
            </div>
            <table className="lb">
              <thead><tr><th scope="col">Batter</th><th scope="col">R (B)</th><th scope="col">4s / 6s</th></tr></thead>
              <tbody>
                {inn.batters.filter((b) => b.balls || b.out).map((b) => (
                  <tr key={b.name}>
                    <td style={{ fontFamily: 'var(--font)', color: 'var(--ink)', fontWeight: 600, width: 'auto' }}>
                      {b.name} <span className="tiny">{b.out ? b.out : 'not out'}</span>
                    </td>
                    <td style={{ textAlign: 'left' }}>{b.runs} ({b.balls})</td>
                    <td>{b.fours} / {b.sixes}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <table className="lb" style={{ marginTop: 6 }}>
              <thead><tr><th scope="col">Bowler</th><th scope="col">O</th><th scope="col">W-R · Econ</th></tr></thead>
              <tbody>
                {inn.bowlers.map((b) => (
                  <tr key={b.name}>
                    <td style={{ fontFamily: 'var(--font)', color: 'var(--ink)', fontWeight: 600, width: 'auto' }}>{b.name}</td>
                    <td style={{ textAlign: 'left' }}>{b.oversText}</td>
                    <td>{b.wickets}-{b.runs} · {b.economy.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="tiny">Extras {inn.extras.total}</p>
          </div>
        ))
      )}
    </section>
  );

  const info = (
    <section className="card" aria-labelledby="mi-h">
      <span className="eyebrow">Match info</span>
      <h2 className="h-card" id="mi-h">How this match works</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        A simulated {maxOvers}-over match between {teams[0]} and {teams[1]} that loops forever. A new ball arrives every few seconds and is
        saved before it is broadcast, so a fan who drops off gets every missed ball back, in order, when they reconnect.
      </p>
      {feed.summaries.length > 0 && (
        <div style={{ display: 'grid', gap: 10, margin: '12px 0' }}>
          {feed.summaries.map((s) => (
            <div key={s.innings} className="snapshot">
              <div className="mono" style={{ color: 'var(--lime-soft-ink)' }}>Innings {s.innings} summary · {s.source === 'auto' ? 'auto' : 'AI'}</div>
              <div style={{ fontWeight: 800, margin: '4px 0' }}>{s.summary.headline}</div>
              <ul style={{ margin: 0, paddingLeft: 18 }}>{s.summary.highlights.map((h) => <li key={h}>{h}</li>)}</ul>
            </div>
          ))}
        </div>
      )}
      <div className="note">
        <span className="mono">Try the reconnect</span>
        <div>Drop this page&apos;s connection for 8 seconds and watch it catch up without missing a ball.</div>
        <button className="btn-small" style={{ marginTop: 8 }} onClick={() => { feed.simulateDrop(8000); toast('Connection dropped for 8 s'); }}>
          Simulate network drop
        </button>
      </div>
    </section>
  );

  const mainCol = (
    <div className="col">
      {(sub === 'feed' || view !== 'match') && <LiveFeed balls={feed.balls} status={status} error={feed.error} onRetry={feed.retry} />}
      {sub === 'scorecard' && view === 'match' && scorecard}
      {sub === 'info' && view === 'match' && info}
      <div className="two desktop-only">
        <Chat matchId={matchId} messages={feed.chat} />
        <AskMatch matchId={matchId} score={feed.score} />
      </div>
    </div>
  );

  return (
    <>
      <header className="topbar">
        <div className="topbar-in">
          <div className="brand">Krikbuzz <span className="badge-live">Live</span></div>
          <nav className="nav" aria-label="Sections">
            <a href="#top" className="active">Match center</a>
            <a href="#predict">Predictions</a>
            <a href="#leaderboard">Leaderboard</a>
          </nav>
          <div className="topbar-right">
            <span className={`conn ${status}`} role="status" aria-live="polite">
              <span className="dot" aria-hidden /> {STATUS_TEXT[status]}
            </span>
            <PointsChip stats={myStats} onClick={() => {
              if (window.matchMedia('(max-width: 760px)').matches) go('ranks');
              else { setView('match'); setTimeout(() => document.getElementById('leaderboard')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 0); }
            }} />
            {user ? (
              <button className="btn-ghost-dark" onClick={logout} title={`Signed in as ${user.name}`}>Log out</button>
            ) : (
              <button className="btn-ghost-dark" onClick={() => setSheetOpen(true)}>Log in</button>
            )}
          </div>
        </div>
      </header>

      <main className="page" id="top">
        <p className="sr-only" aria-live="assertive">{announce}</p>

        {feed.catchUp ? (
          <>
            <CatchUp data={feed.catchUp} maxOvers={maxOvers} onDone={feed.dismissCatchUp} />
            <div style={{ height: 24 }} />
          </>
        ) : null}

        {view === 'match' && !feed.catchUp && (
          <div className="hero">
            <div>
              <div className="eyebrow">T20 league &nbsp;/&nbsp; Match {feed.gameNo ?? detail?.match.gameNo ?? '–'} &nbsp;/&nbsp; Demo stadium</div>
              <h1 className="h-display">Match Pulse</h1>
              <div className="muted" style={{ fontWeight: 600 }}>{teams[0]} vs {teams[1]}</div>
            </div>
            <div className="hero-right">
              <span className="eyebrow"><Today /> &nbsp;·&nbsp; IST</span>
              <span className="eyebrow tag-box">T{maxOvers} &nbsp;/&nbsp; Live center</span>
              {alertsOk && (
                <button
                  className={`alert-toggle${alerts.enabled ? ' on' : ''}`}
                  aria-pressed={alerts.enabled}
                  onClick={async () => {
                    const r = await alerts.toggle();
                    setAlertMsg(r === 'on' ? 'Alerts on: wickets, sixes and your over results while this tab is in the background.' : r === 'denied' ? 'Notifications are blocked for this site in your browser settings.' : null);
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 22a2 2 0 0 0 2-2h-4a2 2 0 0 0 2 2Zm6-6V11a6 6 0 0 0-5-5.91V4a1 1 0 1 0-2 0v1.09A6 6 0 0 0 6 11v5l-2 2v1h16v-1l-2-2Z"/></svg>
                  {alerts.enabled ? 'Alerts on' : 'Match alerts'}
                </button>
              )}
              {alertMsg && <span className="tiny" role="status">{alertMsg}</span>}
            </div>
          </div>
        )}

        {view !== 'predict' && (
          <ScoreCard score={feed.score} balls={feed.balls} maxOvers={maxOvers} firstInnings={firstInnings} lastUpdate={feed.lastUpdate} stale={status === 'live' ? null : feed.stale} />
        )}

        {(view === 'match' || view === 'ranks') && !feed.catchUp && (
          <MyPoints stats={myStats} onPredict={() => {
            if (window.matchMedia('(max-width: 760px)').matches) go('predict');
            else document.getElementById('predict')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }} />
        )}

        {view === 'match' && (
          <>
            <div className="subtabs" role="tablist" aria-label="Match views">
              {(['feed', 'scorecard', 'info'] as SubTab[]).map((t) => (
                <button key={t} role="tab" aria-selected={sub === t} onClick={() => setSub(t)}>
                  {t === 'feed' ? 'Live feed' : t === 'scorecard' ? 'Scorecard' : 'Match info'}
                </button>
              ))}
            </div>
            <div style={{ height: 0 }} className="mob-spacer" />
            <div className="grid" style={{ marginTop: 16 }}>
              {mainCol}
              <aside className="col mob-hide" aria-label="Predictions and leaderboard">
                <PredictionCard matchId={matchId} window={feed.predWindow} score={feed.score} lastOver={feed.lastOver} leaderboard={feed.leaderboard} toast={toast} />
                <Leaderboard rows={feed.leaderboard} />
              </aside>
            </div>
            {/* on phones the Ask card lives under the feed, like the mobile design */}
            <div className="col" style={{ marginTop: 22 }}>
              <div className="mobile-ask"><MobileOnly><AskMatch matchId={matchId} score={feed.score} /></MobileOnly></div>
            </div>
          </>
        )}

        {view === 'predict' && (
          <PredictionCard matchId={matchId} window={feed.predWindow} score={feed.score} lastOver={feed.lastOver} leaderboard={feed.leaderboard} expanded onBack={() => go('match')} toast={toast} />
        )}
        {view === 'ranks' && <div style={{ marginTop: 22 }}><Leaderboard rows={feed.leaderboard} /></div>}
        {view === 'chat' && <div style={{ marginTop: 22 }}><Chat matchId={matchId} messages={feed.chat} /></div>}
      </main>

      <footer className="footer">
        <div className="footer-in">
          <span className="mono">Krikbuzz Live &nbsp;/&nbsp; Match Pulse</span>
          <span className="tiny" style={{ color: '#c5ccd9' }}>Simulated match data · All times IST</span>
        </div>
      </footer>

      <nav className="bottomnav" aria-label="Main">
        {(['match', 'predict', 'ranks', 'chat'] as View[]).map((v) => (
          <button key={v} aria-current={view === v ? 'page' : undefined} onClick={() => go(v)}>
            {v === 'match' ? 'Match' : v === 'predict' ? 'Predict' : v === 'ranks' ? 'Ranks' : 'Chat'}
          </button>
        ))}
      </nav>

      <AuthSheet />
      {toastMsg && <div className="toast" role="status">{toastMsg}</div>}
    </>
  );
}

/** Renders children only on narrow screens (the desktop layout already shows them in the grid). */
function MobileOnly({ children }: { children: React.ReactNode }) {
  const mobile = useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia('(max-width: 760px)');
      mq.addEventListener('change', cb);
      return () => mq.removeEventListener('change', cb);
    },
    () => window.matchMedia('(max-width: 760px)').matches,
    () => false
  );
  return mobile ? <>{children}</> : null;
}

/** Today's date in IST. Read on the client only, so the page can still be prerendered. */
const noopSubscribe = () => () => {};
function Today() {
  const text = useSyncExternalStore(
    noopSubscribe,
    () => new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }).format(new Date()),
    () => ''
  );
  return <>{text}</>;
}
