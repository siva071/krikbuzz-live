export type Bucket = '0-5' | '6-10' | '11+';

export interface LiveScore {
  innings: number;
  battingTeam: string;
  runs: number;
  wickets: number;
  overs: string;
  runRate: number;
  target?: number;
  need?: number;
  ballsLeft?: number;
  requiredRate?: number;
}

export interface PredictionWindow {
  innings: number;
  over: number;
  gameNo: number;
  maxOver: number;
}

export interface Ball {
  type: 'ball';
  matchId: string;
  seq: number;
  gameNo: number;
  innings: number;
  over: number;
  ballInOver: number;
  battingTeam: string;
  bowlingTeam: string;
  batter: string;
  nonStriker: string;
  bowler: string;
  runsBat: number;
  extras: number;
  extraType: 'wd' | 'nb' | 'lb' | 'b' | null;
  isLegal: boolean;
  isWicket: boolean;
  wicketKind: string | null;
  playerOut: string | null;
  totalRuns: number;
  totalWickets: number;
  legalBalls: number;
  target: number | null;
  commentary?: string | null;
  commentarySource?: string | null;
  score?: LiveScore;
  predictionWindow?: PredictionWindow | null;
  replay?: boolean;
  serverTs?: number;
  ts?: number;
}

export interface ChatMessage {
  type: 'chat';
  id: number;
  userId: number;
  name: string;
  text: string;
  ts: number;
}

export interface LeaderRow {
  rank: number;
  userId: number;
  name: string;
  points: number;
  predictions: number;
  exact: number;
}

export interface Capsule {
  balls: number;
  runs: number;
  wickets: number;
  fours: number;
  sixes: number;
  extras: number;
  events: { seq: number; kind: 'wicket' | 'four' | 'six'; text: string; over: string }[];
  fromSeq: number;
  toSeq: number;
  inningsChanged: boolean;
  scoreNow: string;
}

export interface InningsSummary {
  innings: number;
  summary: { headline: string; highlights: string[] };
  source: string;
}

export interface Batter { name: string; runs: number; balls: number; fours: number; sixes: number; out: string | null; strikeRate: number }
export interface Bowler { name: string; oversText: string; runs: number; wickets: number; economy: number }
export interface Innings {
  innings: number;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  oversText: string;
  runRate: number;
  target: number | null;
  extras: { total: number };
  batters: Batter[];
  bowlers: Bowler[];
}

export interface MatchDetail {
  match: { id: string; title: string; teams: string[]; status: string; maxOvers: number; gameNo: number; lastSeq: number };
  scorecard: Innings[];
  live: LiveScore | null;
  predictionWindow: PredictionWindow | null;
  summaries: InningsSummary[];
}

export interface User { id: number; email: string; name: string; role: 'fan' | 'admin' }

export type ConnectionStatus = 'connecting' | 'live' | 'catching-up' | 'reconnecting' | 'offline';
