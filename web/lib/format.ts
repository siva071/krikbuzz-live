import type { Ball } from './types';

export const timeIST = (t: number | null | undefined) =>
  t
    ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(t)
    : '--:--:--';

export const shortTime = (t: number) =>
  new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(t);

export const ballLabel = (b: Ball) => `${b.over}.${b.ballInOver}`;

/** What goes in the round chip: runs, W, wd, nb, lb. */
export function chipText(b: Ball) {
  if (b.isWicket) return 'W';
  if (b.extraType === 'wd') return 'wd';
  if (b.extraType === 'nb') return 'nb';
  if (b.extraType === 'lb') return `${b.extras}lb`;
  return String(b.runsBat);
}

export function chipClass(b: Ball) {
  if (b.isWicket) return 'w';
  if (b.extraType) return 'x';
  if (b.runsBat === 6) return 'six';
  if (b.runsBat === 4) return 'four';
  return '';
}

const surname = (n: string) => n.split(' ').pop() || n;

/** Short factual headline for a delivery, built from the ball data only. */
export function ballTitle(b: Ball) {
  if (b.isWicket) return `Wicket! ${surname(b.playerOut || b.batter)} ${b.wicketKind === 'run out' ? 'run out' : b.wicketKind === 'caught' ? 'caught' : b.wicketKind}`;
  if (b.extraType === 'wd') return `Wide from ${surname(b.bowler)}`;
  if (b.extraType === 'nb') return `No ball${b.runsBat ? `, ${b.runsBat} off it` : ''}`;
  if (b.extraType === 'lb') return `Leg bye${b.extras > 1 ? 's' : ''}`;
  if (b.runsBat === 6) return `SIX! ${surname(b.batter)} clears the rope`;
  if (b.runsBat === 4) return `Four for ${surname(b.batter)}`;
  if (b.runsBat === 0) return 'Dot ball';
  if (b.runsBat === 1) return `${surname(b.batter)} takes a single`;
  return `${surname(b.batter)} runs ${b.runsBat}`;
}

/** Factual one-liner: who bowled to whom and where the score now stands. */
export function ballDescription(b: Ball) {
  const team = b.battingTeam.split(' ')[0];
  const endOfOver = b.isLegal && b.ballInOver === 6 ? ` End of over ${b.over + 1}.` : '';
  const chase = b.target ? `, ${Math.max(b.target - b.totalRuns, 0)} needed` : '';
  return `${b.bowler} to ${b.batter}. ${team} ${b.totalRuns}/${b.totalWickets}${chase}.${endOfOver}`;
}

export const isAiSource = (s?: string | null) => s === 'nvidia' || s === 'groq' || s === 'gemini';

export const isHighlight = (b: Ball) => b.isWicket || b.runsBat >= 4;

export const oversToBalls = (overs: string) => {
  const [o, b] = overs.split('.').map(Number);
  return o * 6 + (b || 0);
};
