'use client';

import { useAuth } from '@/lib/auth';
import type { LeaderRow } from '@/lib/types';

export default function Leaderboard({ rows }: { rows: LeaderRow[] | null }) {
  const { user } = useAuth();
  const mine = user && rows ? rows.find((r) => r.userId === user.id) : undefined;
  const top = rows ? rows.slice(0, 10) : [];
  // keep "You" visible even when outside the top 10
  const list = mine && !top.includes(mine) ? [...top, mine] : top;

  return (
    <section className="card" aria-labelledby="lb-h" id="leaderboard">
      <span className="eyebrow">02 &nbsp;/&nbsp; Match leaderboard</span>
      <h2 className="h-card" id="lb-h" style={{ marginTop: 8 }}>Top predictors</h2>
      {rows === null ? (
        <div aria-busy="true"><div className="skel" /><div className="skel" style={{ width: '80%' }} /><div className="skel" style={{ width: '60%' }} /></div>
      ) : !list.length ? (
        <p className="muted">No scored picks yet. The board fills in as each over ends.</p>
      ) : (
        <table className="lb">
          <thead>
            <tr><th scope="col">Rank</th><th scope="col">Player</th><th scope="col">Pts</th></tr>
          </thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.userId} className={user && r.userId === user.id ? 'me' : undefined}>
                <td>{String(r.rank).padStart(2, '0')}</td>
                <td>{user && r.userId === user.id ? 'You' : r.name}</td>
                <td>{r.points}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="tiny" style={{ marginBottom: 0 }}>Points update when each over ends.</p>
    </section>
  );
}
