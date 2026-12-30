// Sessão do painel: quem está logado (admin ou básico) e quais recursos estão liberados.
import React, { createContext, useContext } from 'react';

export type FeatureKey = 'raiox' | 'aiHelp' | 'journeyQuestions' | 'aiAnalysis' | 'recording';
export type Features = Record<FeatureKey, boolean>;
export type Role = 'admin' | 'basic';

export interface AuthState {
  role: Role | null;
  features: Features | null;
  configured: boolean;
}

export async function fetchMe(): Promise<AuthState> {
  try {
    const r = await fetch('/api/auth/me', { credentials: 'same-origin' });
    if (!r.ok) return { role: null, features: null, configured: true };
    return await r.json();
  } catch {
    return { role: null, features: null, configured: true };
  }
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
