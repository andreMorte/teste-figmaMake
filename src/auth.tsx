// Sessão do painel: quem está logado (admin ou básico) e quais recursos estão liberados.
import React, { createContext, useContext } from 'react';

export type FeatureKey = 'raiox' | 'aiHelp' | 'journeyQuestions' | 'aiAnalysis' | 'recording';
export type Features = Record<FeatureKey, boolean>;
export type Role = 'admin' | 'basic';

export interface AuthState {
  role: Role | null;
  features: Features | null;
  configured: boolean;
  error?: 'offline' | 'server'; // não deu para falar com o servidor
  status?: number;
}

export async function fetchMe(): Promise<AuthState> {
  try {
    const r = await fetch('/api/auth/me', { credentials: 'same-origin', cache: 'no-store' });
    if (!r.ok) return { role: null, features: null, configured: true, error: 'server', status: r.status };
    return await r.json();
  } catch {
    return { role: null, features: null, configured: true, error: typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'server' };
  }
}

/** Avisa quando o servidor responde "sem login" no meio do uso (sessão expirada ou senha trocada). */
let watcherInstalled = false;
let onExpired: (() => void) | null = null;
export function watchSession(cb: (() => void) | null) {
  onExpired = cb;
  if (watcherInstalled || typeof window === 'undefined') return;
  watcherInstalled = true;
  const orig = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await orig(input, init);
    try {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (res.status === 401 && /\/api\//.test(url) && !/\/api\/auth\//.test(url) && onExpired) onExpired();
    } catch {}
    return res;
  };
}

export async function login(user: string, password: string): Promise<{ ok: boolean; error?: string; state?: AuthState }> {
  try {
    const r = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ user, password })
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, error: body.error || `Erro ${r.status}` };
    return { ok: true, state: { role: body.role, features: body.features, configured: true } };
  } catch {
    return { ok: false, error: 'Não foi possível falar com o servidor. Tente de novo.' };
  }
}

export async function logout() {
  await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
}

const AuthCtx = createContext<{ role: Role | null; features: Features | null }>({ role: null, features: null });
export const AuthProvider: React.FC<{ value: { role: Role | null; features: Features | null }; children: React.ReactNode }> = ({ value, children }) => (
  <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>
);
export const useAuth = () => useContext(AuthCtx);
/** Recurso liberado para quem está logado (fora do painel, sem login, vale o padrão: liberado). */
export const useFeature = (key: FeatureKey) => {
  const { features } = useContext(AuthCtx);
  return features ? features[key] !== false : true;
};
