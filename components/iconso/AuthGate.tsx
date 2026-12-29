'use client';

import React, { useState, type FormEvent } from 'react';
import { getSupabase, isSupabaseConfigured } from '../../lib/iconsoClient';
import { BoltIcon } from './Icons';

interface AuthGateProps {
  title: string;
  subtitle: string;
  onAuthenticated: () => void;
}

export function AuthGate({ title, subtitle, onAuthenticated }: AuthGateProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isSupabaseConfigured) {
    return (
      <div className="min-h-screen bg-white text-black flex items-center justify-center p-6">
        <div className="max-w-sm w-full border border-neutral-200 rounded-2xl p-6 space-y-2">
          <h1 className="text-lg font-semibold">Configuration manquante</h1>
          <p className="text-sm text-neutral-600">
            Vérifie <code>NEXT_PUBLIC_SUPABASE_URL</code> et{' '}
            <code>NEXT_PUBLIC_SUPABASE_ANON_KEY</code> dans <code>.env.local</code>.
          </p>
        </div>
      </div>
    );
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const sb = getSupabase();
    if (!sb) return;
    setBusy(true);
    setError(null);
    const { error: authErr } = await sb.auth.signInWithPassword({
      email: email.trim(),
      password,
    });
    setBusy(false);
    if (authErr) {
      setError('Identifiants invalides ou connexion refusée.');
      return;
    }
    onAuthenticated();
  }

  return (
    <div className="min-h-screen bg-white text-black flex items-center justify-center p-6">
      <div className="w-full max-w-sm space-y-6">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-black text-white flex items-center justify-center">
            <BoltIcon className="w-5 h-5" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight">I-CONSO</h1>
            <p className="text-xs text-neutral-500">{subtitle}</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="border border-neutral-200 rounded-2xl p-6 space-y-4">
          <h2 className="text-sm font-semibold">{title}</h2>

          <div className="space-y-1.5">
            <label htmlFor="iconso-email" className="text-xs font-medium text-neutral-600">
              Adresse e-mail
            </label>
            <input
              id="iconso-email"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full border border-neutral-300 rounded-xl px-3 py-2.5 text-sm outline-none focus:border-black"
              placeholder="etudiant@campus.org"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="iconso-password" className="text-xs font-medium text-neutral-600">
              Mot de passe
            </label>
            <input
              id="iconso-password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full border border-neutral-300 rounded-xl px-3 py-2.5 text-sm outline-none focus:border-black"
              placeholder="••••••••"
            />
          </div>

          {error && (
            <p className="text-xs text-red-600 border border-red-200 bg-red-50 rounded-lg px-3 py-2">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={busy}
            className="w-full bg-black text-white rounded-xl py-2.5 text-sm font-medium hover:bg-neutral-800 disabled:opacity-50 transition-colors cursor-pointer"
          >
            {busy ? 'Connexion...' : 'Se connecter'}
          </button>
        </form>
      </div>
    </div>
  );
}
