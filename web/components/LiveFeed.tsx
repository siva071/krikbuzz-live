'use client';

import { useMemo, useState } from 'react';
import type { Ball, ConnectionStatus } from '@/lib/types';
import { isHighlight } from '@/lib/format';
import BallItem from './BallItem';

interface Props {
  balls: Ball[];
  status: ConnectionStatus;
  error: string | null;
  onRetry: () => void;
  limit?: number;
}

export default function LiveFeed({ balls, status, error, onRetry, limit = 30 }: Props) {
  const [mode, setMode] = useState<'all' | 'highlights'>('all');
  const shown = useMemo(() => {
    // the demo match loops: only show the game being played now, not the end of the last one
    const game = balls[balls.length - 1]?.gameNo;
    const current = game == null ? balls : balls.filter((b) => b.gameNo === game);
    const list = mode === 'all' ? current : current.filter(isHighlight);
    return list.slice(-limit).reverse();
  }, [balls, mode, limit]);
  const newest = balls[balls.length - 1]?.seq;
  const isLive = status === 'live';

  return (
    <section className="card" aria-labelledby="feed-h">
      <div className="card-head">
        <div>
          <div className="eyebrow">Ball by ball</div>
          <h2 className="h-card" id="feed-h">Live feed</h2>
        </div>
        {isLive ? <span className="tag ok live-dot">Live</span> : <span className="tag warn">{status === 'offline' ? 'Offline' : 'Reconnecting'}</span>}
      </div>

      <div className="seg" role="group" aria-label="Filter deliveries">
        <button aria-pressed={mode === 'all'} onClick={() => setMode('all')}>All balls</button>
        <button aria-pressed={mode === 'highlights'} onClick={() => setMode('highlights')}>Highlights</button>
      </div>

      {error && !balls.length ? (
        <div className="state">
          <span className="tag err">Feed error</span>
          <h3 className="h-card" style={{ fontSize: 22, marginTop: 10 }}>Live feed unavailable</h3>
          <p className="muted">I couldn&apos;t load the match feed. No cached score is available.</p>
          <button className="btn-lime" onClick={onRetry}>Retry live feed</button>
        </div>
      ) : !balls.length && (status === 'connecting' || status === 'reconnecting') ? (
        <div className="state" aria-busy="true">
          <span className="tag neutral">Loading</span>
          <h3 className="h-card" style={{ fontSize: 22, marginTop: 10 }}>Loading the live feed</h3>
          <p className="muted">Fetching the score and latest balls.</p>
          <div className="skel" style={{ width: '70%' }} />
          <div className="skel" style={{ width: '55%' }} />
          <div className="skel" style={{ width: '62%' }} />
        </div>
      ) : !shown.length ? (
        <div className="state">
          <span className="tag ok">{mode === 'all' ? 'No balls yet' : 'No highlights yet'}</span>
          <h3 className="h-card" style={{ fontSize: 22, marginTop: 10 }}>{mode === 'all' ? 'Waiting for the first ball' : 'No boundaries or wickets yet'}</h3>
          <p className="muted">{mode === 'all' ? 'Scores and AI commentary will appear as soon as play begins.' : 'Fours, sixes and wickets will collect here.'}</p>
        </div>
      ) : (
        <ol className="feed" aria-live="polite" aria-relevant="additions" aria-label="Deliveries, newest first">
          {shown.map((b) => (
            <BallItem key={b.seq} ball={b} fresh={b.seq === newest} />
          ))}
        </ol>
      )}
    </section>
  );
}
