'use client';

import { useEffect, useRef, useState } from 'react';
import { ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';

/** Sign up / log in, as a dialog over the match so the fan never loses their place. */
export default function AuthSheet() {
  const { sheetOpen, setSheetOpen, login, signup } = useAuth();
  const [mode, setMode] = useState<'signup' | 'login'>('signup');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const firstField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!sheetOpen) return;
    const t = setTimeout(() => firstField.current?.focus(), 30);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setSheetOpen(false);
    document.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener('keydown', onKey);
    };
  }, [sheetOpen, mode, setSheetOpen]);

  if (!sheetOpen) return null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      if (mode === 'signup') await signup(name.trim(), email.trim(), password);
      else await login(email.trim(), password);
      setPassword('');
    } catch (e2) {
      setErr((e2 as ApiError).message);
    } finally {
      setBusy(false);
    }
  }

  const isSignup = mode === 'signup';
  return (
    <div className="overlay" onClick={(e) => e.target === e.currentTarget && setSheetOpen(false)}>
      <div className="sheet" role="dialog" aria-modal="true" aria-labelledby="auth-h">
        <div className="head">
          <div className="mono">Fan account / Match Pulse</div>
          <h2 id="auth-h">{isSignup ? 'Join the match' : 'Welcome back'}</h2>
          <p>{isSignup ? 'Make your first pick, climb the leaderboard, and join match chat.' : 'Log in to make a pick, check your rank, and join match chat.'}</p>
        </div>
        <form className="card" onSubmit={submit} noValidate>
          <h3 className="h-card" style={{ fontSize: 24, marginBottom: 2 }}>{isSignup ? 'Create your account' : 'Log in'}</h3>
          <p className="tiny" style={{ marginTop: 0 }}>{isSignup ? 'All fields are required.' : 'Use the email linked to your fan account.'}</p>
          {isSignup && (
            <div className="field">
              <label htmlFor="f-name">Display name</label>
              <input id="f-name" ref={firstField} className="input" placeholder="e.g. CoverDrive" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} required autoComplete="nickname" />
              <span className="tiny">Shown with your predictions and chat messages.</span>
            </div>
          )}
          <div className="field">
            <label htmlFor="f-email">Email address</label>
            <input id="f-email" ref={isSignup ? undefined : firstField} className="input" type="email" placeholder="you@example.com" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
          </div>
          <div className="field">
            <label htmlFor="f-pass">Password</label>
            <input id="f-pass" className="input" type="password" placeholder={isSignup ? 'Create a password' : 'Enter your password'} value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} autoComplete={isSignup ? 'new-password' : 'current-password'} />
            {isSignup && <span className="tiny">Use at least 8 characters.</span>}
          </div>
          {err && <div className="alert err" role="alert">{err}</div>}
          <button className="btn-lime" disabled={busy}>{busy ? 'Please wait…' : isSignup ? 'Create account' : 'Log in'}</button>
          <div className="row-between" style={{ marginTop: 14 }}>
            <span className="tiny">{isSignup ? 'Already have an account?' : 'New to Match Pulse?'}</span>
            <button type="button" className="btn-small" onClick={() => { setErr(null); setMode(isSignup ? 'login' : 'signup'); }}>{isSignup ? 'Log in' : 'Sign up'}</button>
          </div>
        </form>
        <button className="btn-outline" onClick={() => setSheetOpen(false)}>Continue as guest</button>
      </div>
    </div>
  );
}
