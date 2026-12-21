import type { Ball, LiveScore } from '@/lib/types';
import { chipClass, chipText, oversToBalls, timeIST } from '@/lib/format';

interface Props {
  score: LiveScore | null;
  balls: Ball[];
  maxOvers: number;
  firstInnings?: { team: string; runs: number; wickets: number; overs: string } | null;
  lastUpdate: number | null;
  stale: { at: number } | null;
}

/** The navy "LIVE SCORE" card. Every number here comes from the ball stream. */
export default function ScoreCard({ score, balls, maxOvers, firstInnings, lastUpdate, stale }: Props) {
  if (!score) {
    return (
      <section className="score" aria-busy="true" aria-label="Live score loading">
        <div className="score-top">
          <span className="pill-peach">Loading</span>
        </div>
        <div className="skel" style={{ width: '40%', height: 56, marginTop: 18, opacity: 0.15 }} />
        <div className="skel" style={{ width: '60%', opacity: 0.15 }} />
      </section>
    );
  }

  const last = balls[balls.length - 1];
  const currentOver = last ? last.over : 0;
  // the over in progress, or the one that just finished if the next has not started
  const overBalls = last ? balls.filter((b) => b.gameNo === last.gameNo && b.innings === last.innings && b.over === currentOver) : [];
  const overRuns = overBalls.reduce((a, b) => a + b.runsBat + b.extras, 0);
  const overWkts = overBalls.filter((b) => b.isWicket).length;
  const legalInOver = overBalls.filter((b) => b.isLegal).length;
  const overDone = legalInOver === 6;
  const chasing = !!score.target;
  const ballsBowled = oversToBalls(score.overs);
  const progress = chasing ? Math.min(100, Math.round((score.runs / (score.target! - 1 || 1)) * 100)) : Math.round((ballsBowled / (maxOvers * 6)) * 100);
  const projected = ballsBowled ? Math.round((score.runs / ballsBowled) * maxOvers * 6) : 0;

  return (
    <section className={`score${stale ? ' stale' : ''}`} aria-label="Live score">
      <div className="score-top">
        {stale ? (
          <span className="pill-peach">Stale score</span>
        ) : (
          <span className="pill-lime"><span className="dot" aria-hidden /> Live score</span>
        )}
        <span className="mono" style={{ color: '#c5ccd9' }}>
          {stale ? `Cached ${timeIST(stale.at)} IST` : `Last update ${timeIST(lastUpdate)} IST`}
        </span>
      </div>

      <div className="score-grid">
        <div>
          <div className="score-team">{score.battingTeam} · {chasing ? 'Chasing' : 'Batting'}</div>
          <div className="score-big" aria-live="polite">
            <span className="runs">{score.runs}/{score.wickets}</span>
            <span className="ov">{score.overs} / {maxOvers} overs</span>
          </div>
          {firstInnings && chasing ? (
            <div className="score-sub">{firstInnings.team} {firstInnings.runs}/{firstInnings.wickets} ({firstInnings.overs})</div>
          ) : (
            <div className="score-sub">Innings {score.innings} · {maxOvers}-over match</div>
          )}
        </div>

        <div className="equation">
          {chasing ? (
            <>
              <div className="row-between mono" style={{ color: '#c5ccd9' }}>
                <span>Chase equation</span><span>Target {score.target}</span>
              </div>
              <div className="big">{score.need === 0 ? 'Target reached' : `${score.need} runs from ${score.ballsLeft} balls`}</div>
              <div className="bar" aria-hidden><i style={{ width: `${progress}%` }} /></div>
              <div className="rates">Current rate {score.runRate.toFixed(2)} &nbsp; / &nbsp; Required rate {(score.requiredRate ?? 0).toFixed(2)}</div>
            </>
          ) : (
            <>
              <div className="row-between mono" style={{ color: '#c5ccd9' }}>
                <span>First innings</span><span>{ballsBowled}/{maxOvers * 6} balls</span>
              </div>
              <div className="big">On course for {projected}</div>
              <div className="bar" aria-hidden><i style={{ width: `${progress}%` }} /></div>
              <div className="rates">Current rate {score.runRate.toFixed(2)} &nbsp; / &nbsp; Projected at this rate</div>
            </>
          )}
        </div>
      </div>

      <div className="score-foot">
        <div>
          <div className="mono" style={{ color: '#c5ccd9' }}>{overDone ? 'Last over' : 'This over'}</div>
          <div style={{ fontWeight: 600 }}>
            Over {currentOver + 1} · {overRuns} run{overRuns === 1 ? '' : 's'}{overWkts ? `, ${overWkts} wicket${overWkts > 1 ? 's' : ''}` : ''}
          </div>
        </div>
        <div className="chips" aria-label={`Deliveries in over ${currentOver + 1}`}>
          {overBalls.map((b) => (
            <span key={b.seq} className={`chip ${chipClass(b)}`} title={`Ball ${b.over}.${b.ballInOver}`}>{chipText(b)}</span>
          ))}
          {Array.from({ length: Math.max(0, 6 - legalInOver) }).map((_, i) => (
            <span key={`e${i}`} className="chip empty" aria-hidden>·</span>
          ))}
        </div>
        <div className="right mono" style={{ color: '#c5ccd9' }}>Next &nbsp;/&nbsp; Over {overDone ? currentOver + 2 : currentOver + 1}</div>
      </div>
    </section>
  );
}
