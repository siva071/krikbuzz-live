'use client';

/**
 * The live match feed: one WebSocket, resumable by seq.
 *
 * Guarantees to the UI:
 *  - balls are applied exactly once, in seq order (duplicates dropped, gaps refilled over REST)
 *  - after a disconnect we reconnect with ?since=<lastSeq>, the server replays what we missed,
 *    and we surface it as a "catch-up capsule" instead of silently jumping the score
 *  - a socket that goes quiet (mobile networks drop silently) is treated as dead and replaced
 *  - the last known score is cached locally, so a cold start offline still shows something
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, WS_URL } from './api';
import type { Ball, ChatMessage, ConnectionStatus, InningsSummary, LeaderRow, LiveScore, PredictionWindow } from './types';

const MAX_BALLS = 240;
const SILENCE_MS = 12000; // balls arrive every ~2.5 s; 12 s of nothing means the socket is dead
const CACHE_KEY = 'krikbuzz.cache.v1';

export interface CatchUp {
  before: { score: LiveScore | null; at: number };
  missed: Ball[];
  restoredAt: number;
}

export interface OverResult {
  innings: number;
  over: number;
  runs: number;
  bucket: string;
  leaderboard: LeaderRow[];
}

interface Cached {
  score: LiveScore | null;
  balls: Ball[];
  lastSeq: number;
  at: number;
}

function readCache(): Cached | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? (JSON.parse(raw) as Cached) : null;
  } catch {
    return null;
  }
}

function writeCache(c: Cached) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(c));
  } catch {
    /* storage full or blocked: caching is only a nicety */
  }
}

export function useMatchFeed(matchId = 'demo') {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [balls, setBalls] = useState<Ball[]>([]);
  const [score, setScore] = useState<LiveScore | null>(null);
  const [predWindow, setPredWindow] = useState<PredictionWindow | null>(null);
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderRow[] | null>(null);
  const [lastOver, setLastOver] = useState<OverResult | null>(null);
  const [summaries, setSummaries] = useState<InningsSummary[]>([]);
  const [catchUp, setCatchUp] = useState<CatchUp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdate, setLastUpdate] = useState<number | null>(null);
  const [stale, setStale] = useState<{ score: LiveScore | null; at: number } | null>(null);
  const [gameNo, setGameNo] = useState<number | null>(null);

  const lastSeq = useRef(0);
  const ws = useRef<WebSocket | null>(null);
  const attempts = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const silenceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const replayBuffer = useRef<Ball[] | null>(null);
  const beforeDisconnect = useRef<{ score: LiveScore | null; at: number } | null>(null);
  const scoreRef = useRef<LiveScore | null>(null);
  const ballsRef = useRef<Ball[]>([]);
  const pausedUntil = useRef(0); // "simulate network drop" demo control
  const unmounted = useRef(false);

  const applyBalls = useCallback((incoming: Ball[]) => {
    if (!incoming.length) return;
    // keep strict seq order and drop anything we already have
    const fresh = incoming.filter((b) => b.seq > lastSeq.current).sort((a, b) => a.seq - b.seq);
    if (!fresh.length) return;
    lastSeq.current = fresh[fresh.length - 1].seq;
    const last = fresh[fresh.length - 1];
    if (last.score) {
      scoreRef.current = last.score;
      setScore(last.score);
    }
    if (last.predictionWindow !== undefined) setPredWindow(last.predictionWindow);
    setGameNo(last.gameNo);
    setLastUpdate(Date.now());
    setBalls((prev) => {
      const next = [...prev, ...fresh].slice(-MAX_BALLS);
      ballsRef.current = next;
      writeCache({ score: scoreRef.current, balls: next.slice(-30), lastSeq: lastSeq.current, at: Date.now() });
      return next;
    });
  }, []);

  /** A gap in seq (should not happen, but networks are creative): refill from REST. */
  const fillGap = useCallback(
    async (upTo: Ball) => {
      try {
        const r = await api<{ balls: Ball[] }>(`/matches/${matchId}/balls?since=${lastSeq.current}`);
        applyBalls(r.balls.filter((b) => b.seq < upTo.seq));
      } catch {
        /* the next reconnect will replay anyway */
      }
      applyBalls([upTo]);
    },
    [applyBalls, matchId]
  );

  const armSilence = useCallback(() => {
    if (silenceTimer.current) clearTimeout(silenceTimer.current);
    silenceTimer.current = setTimeout(() => {
      // no message for a while: assume the connection died without telling us
      ws.current?.close();
    }, SILENCE_MS);
  }, []);

  // connect and scheduleReconnect call each other; the ref breaks the cycle
  const connectRef = useRef<() => void>(() => {});
  const scheduleReconnect = useCallback(() => {
    if (unmounted.current) return;
    if (retryTimer.current) clearTimeout(retryTimer.current);
    // exponential backoff with jitter: 0.5 s, 1 s, 2 s ... capped at 8 s
    const base = Math.min(8000, 500 * 2 ** attempts.current);
    attempts.current += 1;
    const wait = Math.max(base * (0.7 + Math.random() * 0.6), pausedUntil.current - Date.now());
    retryTimer.current = setTimeout(() => connectRef.current(), wait);
  }, []);

  const connect = useCallback(() => {
    if (unmounted.current) return;
    if (Date.now() < pausedUntil.current) return;
    const resuming = lastSeq.current > 0;
    const url = `${WS_URL}?matchId=${encodeURIComponent(matchId)}${resuming ? `&since=${lastSeq.current}` : ''}`;
    setStatus(resuming ? 'reconnecting' : 'connecting');
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      return scheduleReconnect();
    }
    ws.current = socket;
    replayBuffer.current = resuming ? [] : null;

    socket.onopen = () => {
      attempts.current = 0;
      armSilence();
    };

    socket.onmessage = (e) => {
      armSilence();
      let m: { type: string; [k: string]: unknown };
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      switch (m.type) {
        case 'hello': {
          setError(null);
          if (!resuming) {
            const recent = (m.recent as Ball[]) || [];
            applyBalls(recent);
            if (m.score) {
              scoreRef.current = m.score as LiveScore;
              setScore(m.score as LiveScore);
            }
            setPredWindow((m.predictionWindow as PredictionWindow) ?? null);
            setStatus('live');
            setStale(null);
          } else {
            setStatus('catching-up');
          }
          break;
        }
        case 'ball': {
          const b = m as unknown as Ball;
          if (b.replay && replayBuffer.current) {
            replayBuffer.current.push(b);
            applyBalls([b]);
            break;
          }
          if (lastSeq.current && b.seq > lastSeq.current + 1) fillGap(b);
          else applyBalls([b]);
          break;
        }
        case 'replay_done': {
          const missed = replayBuffer.current || [];
          replayBuffer.current = null;
          if (missed.length && beforeDisconnect.current) {
            setCatchUp({ before: beforeDisconnect.current, missed, restoredAt: Date.now() });
          }
          beforeDisconnect.current = null;
          setStale(null);
          setStatus('live');
          break;
        }
        case 'commentary': {
          // only ball messages carry `seq`, so the seq stream stays strictly increasing; commentary points at its ball
          const { ballSeq, seq: legacySeq, text, source } = m as unknown as { ballSeq?: number; seq?: number; text: string; source: string };
          const seq = ballSeq ?? legacySeq;
          setBalls((prev) => prev.map((b) => (b.seq === seq ? { ...b, commentary: text, commentarySource: source } : b)));
          break;
        }
        case 'chat':
          setChat((prev) => (prev.some((c) => c.id === (m as unknown as ChatMessage).id) ? prev : [...prev, m as unknown as ChatMessage].slice(-100)));
          break;
        case 'over_end': {
          const o = m as unknown as OverResult;
          setLeaderboard(o.leaderboard);
          setLastOver(o);
          break;
        }
        case 'innings_summary':
          setSummaries((prev) => [...prev.filter((s) => s.innings !== (m.innings as number)), m as unknown as InningsSummary]);
          break;
        case 'game_start':
          setSummaries([]);
          setLeaderboard([]);
          break;
        case 'error':
          setError((m.message as string) || 'Live feed error');
          break;
      }
    };

    socket.onclose = () => {
      if (ws.current !== socket) return;
      if (silenceTimer.current) clearTimeout(silenceTimer.current);
      if (!beforeDisconnect.current) beforeDisconnect.current = { score: scoreRef.current, at: Date.now() };
      setStale(beforeDisconnect.current);
      setStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'reconnecting');
      scheduleReconnect();
    };
    socket.onerror = () => socket.close();
  }, [matchId, applyBalls, armSilence, fillGap, scheduleReconnect]);

  useEffect(() => {
    connectRef.current = connect;
  }, [connect]);

  useEffect(() => {
    unmounted.current = false;
    const cached = readCache();
    if (cached && cached.score) {
      // show the last known score immediately, clearly marked as stale until the socket confirms
      scoreRef.current = cached.score;
      // localStorage is client-only, so this cannot be initial state without a hydration mismatch
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setScore(cached.score);
      setStale({ score: cached.score, at: cached.at });
    }
    connect();
    api<{ messages: ChatMessage[] }>(`/matches/${matchId}/chat`).then((r) => setChat(r.messages)).catch(() => {});
    api<{ leaderboard: LeaderRow[] }>(`/matches/${matchId}/leaderboard`).then((r) => setLeaderboard(r.leaderboard)).catch(() => setLeaderboard([]));
    api<{ summaries: InningsSummary[] }>(`/matches/${matchId}`).then((r) => setSummaries(r.summaries || [])).catch(() => {});

    const online = () => {
      attempts.current = 0;
      if (!ws.current || ws.current.readyState > 1) connect();
    };
    const offline = () => setStatus('offline');
    const visible = () => {
      if (document.visibilityState === 'visible' && (!ws.current || ws.current.readyState > 1)) online();
    };
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', visible);
    const connectTimeout = setTimeout(() => {
      if (lastSeq.current === 0 && !scoreRef.current) setError('Could not reach the live feed.');
    }, 15000);
    return () => {
      unmounted.current = true;
      clearTimeout(connectTimeout);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', visible);
      if (retryTimer.current) clearTimeout(retryTimer.current);
      if (silenceTimer.current) clearTimeout(silenceTimer.current);
      const s = ws.current;
      ws.current = null;
      s?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matchId]);

  /** Demo control for the walkthrough: drop the connection for a few seconds, then resume by seq. */
  const simulateDrop = useCallback(
    (ms = 8000) => {
      pausedUntil.current = Date.now() + ms;
      beforeDisconnect.current = { score: scoreRef.current, at: Date.now() };
      ws.current?.close();
      setTimeout(() => {
        attempts.current = 0;
        connect();
      }, ms);
    },
    [connect]
  );

  const retry = useCallback(() => {
    setError(null);
    attempts.current = 0;
    ws.current?.close();
    connect();
  }, [connect]);

  return {
    status, balls, score, predWindow, chat, leaderboard, lastOver, summaries, catchUp, error, lastUpdate, stale, gameNo,
    dismissCatchUp: () => setCatchUp(null),
    simulateDrop, retry, setLeaderboard,
  };
}
