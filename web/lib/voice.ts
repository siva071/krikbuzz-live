'use client';

import { useSyncExternalStore } from 'react';

// Web Speech API: Chrome, Edge and Safari ship it (Chrome under the webkit prefix). Firefox does not,
// so every caller checks `supported` and the UI hides the mic when it is false.

interface Recognition {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}
type RecognitionCtor = new () => Recognition;

function ctor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

const noop = () => () => {};
/** true in browsers that can turn speech into text; false during server render */
export function useVoiceSupported() {
  return useSyncExternalStore(noop, () => ctor() !== null, () => false);
}

/**
 * Listen once and resolve with what was said. Indian English by default, which also copes
 * with cricket names. Rejects with a short reason ("not-allowed", "no-speech", ...).
 */
export function listenOnce(lang = 'en-IN'): { done: Promise<string>; stop: () => void } {
  const C = ctor();
  if (!C) return { done: Promise.reject(new Error('unsupported')), stop: () => {} };
  const rec = new C();
  rec.lang = lang;
  rec.interimResults = false;
  rec.maxAlternatives = 1;
  const done = new Promise<string>((resolve, reject) => {
    let heard = '';
    rec.onresult = (e) => { heard = e.results[0]?.[0]?.transcript?.trim() || ''; };
    rec.onerror = (e) => reject(new Error(e.error || 'error'));
    rec.onend = () => (heard ? resolve(heard) : reject(new Error('no-speech')));
  });
  rec.start();
  return { done, stop: () => rec.stop() };
}

/** read an answer aloud; cancels anything still being spoken */
export function speak(text: string, lang = 'en-IN') {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = lang;
  u.rate = 1.02;
  window.speechSynthesis.speak(u);
}

export function voiceErrorText(reason: string) {
  if (reason === 'not-allowed' || reason === 'service-not-allowed') return 'Microphone access is blocked. Allow it in the browser to ask by voice.';
  if (reason === 'no-speech') return "Didn't catch that. Tap the mic and ask again.";
  if (reason === 'audio-capture') return 'No microphone found.';
  if (reason === 'network') return 'Voice input needs an internet connection.';
  return 'Voice input stopped. Try again or type your question.';
}
