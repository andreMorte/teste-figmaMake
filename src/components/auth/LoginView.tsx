import { LabLoader } from '../LabLoader';
import React, { useState } from 'react';
import { FlaskConical, LogIn, Loader2, ShieldCheck, User } from 'lucide-react';
import { AuthState, login } from '../../auth';

/** Tela de login do painel: perfil básico (teste de usabilidade) ou admin. */
export const LoginView: React.FC<{ configured: boolean; onLogged: (s: AuthState) => void }> = ({ configured, onLogged }) => {
  const [user, setUser] = useState<'basico' | 'admin'>('basico');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError('');
    const r = await login(user, password);
    setBusy(false);
    if (r.ok && r.state) onLogged(r.state);
    else setError(r.error || 'Não foi possível entrar.');
  };

  const profiles = [
    { key: 'basico' as const, label: 'Básico', desc: 'Criar testes, mapear e ver métricas', icon: User },
    { key: 'admin' as const, label: 'Admin', desc: 'Tudo + liberar recursos', icon: ShieldCheck }
  ];

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4 font-sans text-slate-800">
      <div className="w-full max-w-sm space-y-6">
        <div className="flex items-center gap-2 justify-center">
          <span className="w-10 h-10 rounded-xl bg-blue-600 text-white flex items-center justify-center">
            <FlaskConical className="w-5 h-5" />
          </span>
          <span className="text-lg font-semibold text-slate-900">UX Test Lab</span>
        </div>

        <form onSubmit={submit} className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 space-y-5" data-login>
          <div className="space-y-1">
            <h1 className="text-base font-semibold text-slate-900">Entrar</h1>
            <p className="text-sm text-slate-500">Escolha o acesso e digite a senha.</p>
          </div>

          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Acesso">
            {profiles.map((p) => (
              <button
                key={p.key}
                type="button"
                role="radio"
                aria-checked={user === p.key}
                onClick={() => setUser(p.key)}
                className={`text-left rounded-xl border p-3 flex flex-col items-start justify-start gap-1 transition-colors ${
                  user === p.key ? 'border-blue-500 bg-blue-50/60 ring-1 ring-blue-500' : 'border-slate-200 hover:border-slate-300'
                }`}
              >
                <p.icon className={`w-4 h-4 ${user === p.key ? 'text-blue-600' : 'text-slate-400'}`} />
                <div className="text-sm font-semibold text-slate-900">{p.label}</div>
                <div className="text-[11px] leading-snug text-slate-500">{p.desc}</div>
              </button>
            ))}
          </div>

          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-slate-600">Senha</span>
            <input
              type="password"
              autoFocus
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 focus:border-blue-500 focus:ring-1 focus:ring-blue-500 outline-none text-sm"
            />
          </label>

          {!configured && (
            <div className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
              O login ainda não foi configurado no servidor. Cadastre a variável ADMIN_PASSWORD no Render.
            </div>
          )}
          {error && (
            <div role="alert" className="text-xs text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={!password || busy}
            className="w-full py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center justify-center gap-2"
          >
            {busy ? <LabLoader size={16} /> : <LogIn className="w-4 h-4" />} Entrar
          </button>
        </form>
        <p className="text-center text-xs text-slate-400">Participantes não precisam de login: eles entram pelo link do teste.</p>
      </div>
    </div>
  );
};
