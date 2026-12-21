'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import type { OverResult } from '@/lib/useMatchFeed';

export interface MyStats {
  gamePoints: number;
  gameRank: number | null;
  players: number;
  totalPoints: number;
  scored: number;
  exact: number;
  close: number;
  games: number;
}

/** The signed-in fan's points. Refreshed when an over is scored or the demo match loops. */
export function useMyStats(matchId: string, lastOver: OverResult | null, gameNo: number | null) {
  const { user } = useAuth();
  const [stats, setStats] = useState<{ uid: number; s: MyStats } | null>(null);
  const uid = user?.id ?? null;

  useEffect(() => {
    if (uid == null) return;
    let alive = true;
    api<{ stats: MyStats }>(`/matches/${matchId}/predictions/me`, { auth: true })
      .then((r) => { if (alive && r.stats) setStats({ uid, s: r.stats }); })
      .catch(() => {});
    return () => { alive = false; };
  }, [matchId, uid, lastOver, gameNo]);

  // stats from a previous login never show for another user
  return uid != null && stats && stats.uid === uid ? stats.s : null;
}

/** small lime chip in the top bar */
export function PointsChip({ stats, onClick }: { stats: MyStats | null; onClick: () => void }) {
  const { user } = useAuth();
  if (!user) return null;
  return (
    <button className="pts-chip" onClick={onClick} title="Your prediction points">
      <span className="pts-n">{stats ? stats.gamePoints : '–'}</span> pts
    </button>
  );
}

/** dashboard strip under the score card */
export default function MyPoints({ stats, onPredict }: { stats: MyStats | null; onPredict: () => void }) {
  const { user, setSheetOpen } = useAuth();

  if (!user) {
    return (
      <section className="mypts guest" aria-label="Your points">
        <div>
          <span className="eyebrow">Your points</span>
          <p className="mypts-line">Log in and call the next over to start scoring points.</p>
        </div>
        <button className="btn-lime" onClick={() => setSheetOpen(true)}>Log in to play</button>
      </section>
    );
  }

  const s = stats;
  const accuracy = s && s.scored ? Math.round(((s.exact + s.close) / s.scored) * 100) : null;

  return (
    <section className="mypts" aria-label="Your points" aria-live="polite">
      <div className="mypts-main">
        <span className="eyebrow">Your points &nbsp;/&nbsp; this match</span>
        <div className="mypts-big">
          <span className="mypts-n">{s ? s.gamePoints : '–'}</span>
          <span className="mypts-unit">pts</span>
        </div>
        <span className="tiny">
          {s?.gameRank ? `Rank #${s.gameRank} of ${s.players}` : s && s.scored === 0 ? 'No scored picks yet' : 'Not ranked yet'}
        </span>
      </div>
      <dl className="mypts-stats">
        <div><dt>All games</dt><dd>{s ? s.totalPoints : '–'}</dd></div>
        <div><dt>Exact</dt><dd>{s ? s.exact : '–'}</dd></div>
        <div><dt>Close</dt><dd>{s ? s.close : '–'}</dd></div>
        <div><dt>Hit rate</dt><dd>{accuracy == null ? '–' : `${accuracy}%`}</dd></div>
      </dl>
      <button className="btn-lime mypts-cta" onClick={onPredict}>Call next over</button>
    </section>
  );
}
