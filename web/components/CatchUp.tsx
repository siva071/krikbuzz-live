import type { CatchUp as CatchUpT } from '@/lib/useMatchFeed';
import { timeIST } from '@/lib/format';
import BallItem from './BallItem';

/**
 * "Catch up on play": shown after a reconnect replayed missed balls.
 * Built only from the replayed balls, so every number is real.
 */
export default function CatchUp({ data, maxOvers, onDone }: { data: CatchUpT; maxOvers: number; onDone: () => void }) {
  const { before, missed, restoredAt } = data;
  const runs = missed.reduce((a, b) => a + b.runsBat + b.extras, 0);
  const wkts = missed.filter((b) => b.isWicket).length;
  const s = before.score;
  const list = missed.slice(-12).reverse();

  return (
    <section className="catchup" aria-labelledby="cu-h">
      <div>
        <div className="eyebrow">Match / Reconnect</div>
        <h1 className="h-display" id="cu-h">Catch up on play</h1>
        <p className="muted" style={{ margin: 0 }}>
          Connection restored. You missed {missed.length} ball{missed.length === 1 ? '' : 's'}: {runs} run{runs === 1 ? '' : 's'}
          {wkts ? `, ${wkts} wicket${wkts > 1 ? 's' : ''}` : ''}. Here they are, in order.
        </p>
      </div>

      {s && (
        <div className="score stale" style={{ marginTop: 0 }}>
          <div className="score-top">
            <span className="pill-peach">Stale score</span>
            <span className="mono" style={{ color: '#c5ccd9' }}>Cached {timeIST(before.at)} IST</span>
          </div>
          <div className="score-team" style={{ marginTop: 12 }}>Last score before disconnect</div>
          <div className="score-big">
            <span className="runs" style={{ fontSize: 52 }}>{s.runs}/{s.wickets}</span>
            <span className="ov">{s.overs} / {maxOvers} overs</span>
          </div>
          {s.target ? <div className="score-sub">{s.battingTeam.split(' ')[0]} needed {s.need} from {s.ballsLeft} balls.</div> : null}
        </div>
      )}

      <div className="card">
        <div className="card-head">
          <span className="eyebrow">Since your last update</span>
          <span className="tag warn">{missed.length} missed ball{missed.length === 1 ? '' : 's'}</span>
        </div>
        <h2 className="h-card">What you missed</h2>
        {missed.length > list.length && <p className="tiny">Showing the latest {list.length} of {missed.length}.</p>}
        <ol className="feed">{list.map((b) => <BallItem key={b.seq} ball={b} />)}</ol>
      </div>

      <button className="btn-lime" onClick={onDone} autoFocus>Back to live</button>
      <p className="tiny" style={{ margin: 0, fontWeight: 600 }}>Restored at {timeIST(restoredAt)} IST · the live score below is already up to date.</p>
    </section>
  );
}
