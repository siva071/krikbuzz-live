'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Ball } from './types';

const KEY = 'krikbuzz.alerts';

export function registerServiceWorker() {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  // the worker only works over https (or localhost); a failure just means no offline shell
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

const noop = () => () => {};
export function useNotificationsSupported() {
  return useSyncExternalStore(noop, () => 'Notification' in window, () => false);
}

function readPref() {
  try {
    return localStorage.getItem(KEY) === 'on' && typeof Notification !== 'undefined' && Notification.permission === 'granted';
  } catch {
    return false;
  }
}

async function show(title: string, body: string, tag: string) {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    // via the service worker so it also works on Android, where `new Notification` is not allowed
    if (reg) await reg.showNotification(title, { body, tag, icon: '/icon.svg', badge: '/icon.svg' });
    else new Notification(title, { body, tag, icon: '/icon.svg' });
  } catch {
    /* notifications blocked or unsupported: alerts are a bonus, never an error */
  }
}

/**
 * Match alerts: a wicket or a six, and the result of the fan's own pick, shown as a
 * notification while the tab is in the background. Opt-in, remembered per browser.
 */
export function useMatchAlerts(lastBall: Ball | null, pick: { scored: number; total: number; over: number | null } | null) {
  const [enabled, setEnabled] = useState(false);
  const seen = useRef<number>(0);
  const prevPick = useRef<{ scored: number; total: number } | null>(null);

  // restore the saved choice after mount (localStorage is not available during server render)
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time read of a browser-only setting
    setEnabled(readPref());
  }, []);

  useEffect(() => {
    if (!enabled || !lastBall || lastBall.seq <= seen.current) return;
    const first = seen.current === 0;
    seen.current = lastBall.seq;
    if (first || !document.hidden) return; // no alert for the ball already on screen
    const over = `${lastBall.over}.${lastBall.ballInOver}`;
    const score = `${lastBall.battingTeam} ${lastBall.totalRuns}/${lastBall.totalWickets}`;
    if (lastBall.isWicket) show(`WICKET! ${lastBall.playerOut || lastBall.batter} out`, `${over} · ${lastBall.wicketKind || 'out'} · ${score}`, `w${lastBall.seq}`);
    else if (lastBall.runsBat === 6) show(`SIX! ${lastBall.batter}`, `${over} off ${lastBall.bowler} · ${score}`, `s${lastBall.seq}`);
  }, [enabled, lastBall]);

  // the fan's stats gained a scored pick: tell them how it went
  useEffect(() => {
    if (!pick) return;
    const prev = prevPick.current;
    prevPick.current = { scored: pick.scored, total: pick.total };
    if (!enabled || !prev || pick.scored <= prev.scored || !document.hidden) return;
    const gained = pick.total - prev.total;
    const label = pick.over != null ? `Your pick for over ${pick.over}` : 'Your pick was scored';
    show(label, gained > 0 ? `+${gained} points · ${pick.total} in total` : 'No points this time', `o${pick.scored}`);
  }, [enabled, pick]);

  async function toggle() {
    if (enabled) {
      setEnabled(false);
      try { localStorage.setItem(KEY, 'off'); } catch { /* private mode */ }
      return 'off' as const;
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return 'denied' as const;
    setEnabled(true);
    try { localStorage.setItem(KEY, 'on'); } catch { /* private mode */ }
    return 'on' as const;
  }

  return { enabled, toggle };
}
