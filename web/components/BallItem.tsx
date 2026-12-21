import type { Ball } from '@/lib/types';
import { ballDescription, ballLabel, ballTitle, chipClass, chipText, isAiSource } from '@/lib/format';

/** One delivery: chip, factual headline + line, and the commentary box (AI or automatic). */
export default function BallItem({ ball, fresh }: { ball: Ball; fresh?: boolean }) {
  const ai = isAiSource(ball.commentarySource);
  // the commentary repeats the over marker; the chip already shows it
  const text = ball.commentary ? ball.commentary.replace(/^\d+\.\d+\s*/, '') : null;
  return (
    <li className={fresh ? 'new' : undefined}>
      <div className="ballchip" aria-hidden>
        <span className={`c ${chipClass(ball)}`}>{chipText(ball)}</span>
        <span className="o">{ballLabel(ball)}</span>
      </div>
      <div>
        <div className="t">
          <span className="sr-only">Ball {ballLabel(ball)}: </span>
          {ballTitle(ball)}
        </div>
        <div className="d">{ballDescription(ball)}</div>
        {text ? (
          <div className={`aibox${ai ? '' : ' auto'}`}>
            <span className="mono">{ai ? 'AI commentary' : 'Commentary · auto'} &nbsp;·&nbsp; Ball {ballLabel(ball)}</span>
            <p>{text}</p>
          </div>
        ) : (
          <div className="aibox pending">
            <span className="mono">AI commentary · Ball {ballLabel(ball)}</span>
            <p>Writing commentary…</p>
          </div>
        )}
      </div>
    </li>
  );
}
