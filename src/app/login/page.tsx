'use client';

import { FormEvent, useState } from 'react';

export default function LoginPage() {
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setLoading(true); setError('');
    const response = await fetch('/api/auth/login', { method: 'POST', body: new FormData(event.currentTarget) });
    if (!response.ok) { setError((await response.json()).error ?? 'Login failed.'); setLoading(false); return; }
    window.location.assign('/dashboard');
  }
  return <main className="login-shell"><form className="login-card" onSubmit={submit}><p className="eyebrow">AUTOACE AI</p><h1>Call analysis</h1><p>Sign in to analyze a batch of call recordings.</p><label>Username<input name="username" autoComplete="username" required /></label><label>Password<input name="password" type="password" autoComplete="current-password" required /></label>{error && <p className="error">{error}</p>}<button disabled={loading}>{loading ? 'Signing in…' : 'Sign in'}</button></form></main>;
}
