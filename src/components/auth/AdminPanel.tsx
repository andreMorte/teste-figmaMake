import { LabLoader } from '../LabLoader';
import React, { useEffect, useState } from 'react';
import { Check, KeyRound, Loader2, ShieldCheck, Sparkles, Video } from 'lucide-react';

type Feature = { key: string; label: string; description: string; ai: boolean };
type SettingsResp = { features: Feature[]; basicFeatures: Record<string, boolean>; basicPasswordSet: boolean; updatedAt?: string };

// O que o básico sempre tem (base do produto, sem IA)
const BASE = [
  'Criar e editar testes (moderado e não moderado)',
  'Link do Figma Make ou de qualquer site publicado, com checagem',
  'Mapeador de cenários com caminhos alternativos',
  'Link do participante: tarefas, perguntas, NPS e SUS',
  'Métricas: sucesso, tempo, cliques, voltas, desvios, abandono',
  'Jornada, funil, mapa de calor e página do participante',
  'Hipóteses avaliadas pelos números'
];

/** Painel do admin: liga e desliga o que o perfil básico pode usar. */
export const AdminPanel: React.FC = () => {
  const [data, setData] = useState<SettingsResp | null>(null);
  const [draft, setDraft] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState('');
  const [error, setError] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');

  const load = async () => {
    const r = await fetch('/api/admin/settings', { credentials: 'same-origin' });
    if (!r.ok) return setError('Não foi possível carregar o painel.');
    const body: SettingsResp = await r.json();
    setData(body);
    setDraft(body.basicFeatures);
  };
  useEffect(() => {
    void load();
  }, []);

  const save = async (patch: Record<string, unknown>, msg: string) => {
    setSaving(true);
    setError('');
    setSaved('');
    const r = await fetch('/api/admin/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(patch)
    });
    const body = await r.json().catch(() => ({}));
    setSaving(false);
    if (!r.ok) return setError(body.error || `Erro ${r.status}`);
    setSaved(msg);
    await load();
  };

  if (!data)
    return (
      <div className="py-24 flex justify-center text-slate-800">
        {error ? <span className="text-sm text-rose-600">{error}</span> : <LabLoader size={64} showLabel label="Carregando painel…" />}
      </div>
    );
  const dirty = data.features.some((f) => !!draft[f.key] !== !!data.basicFeatures[f.key]);

  return (
    <div className="max-w-4xl mx-auto space-y-6" data-admin-panel>
      <div className="flex items-center gap-3">
        <span className="w-10 h-10 rounded-xl bg-slate-900 text-white flex items-center justify-center">
          <ShieldCheck className="w-5 h-5" />
        </span>
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Painel do admin</h1>
          <p className="text-sm text-slate-500">Escolha o que o acesso básico pode usar. Você sempre tem tudo.</p>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-5 items-start">
        <section className="lg:col-span-3 rounded-2xl bg-white border border-slate-200 p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">Recursos avançados</h2>
            <span className="text-xs text-slate-500">Liberar para o básico</span>
          </div>
          <ul className="divide-y divide-slate-100">
            {data.features.map((f) => {
              const on = !!draft[f.key];
              return (
                <li key={f.key} className="py-3 flex items-start gap-3" data-feature={f.key}>
                  <span className={`mt-0.5 w-8 h-8 shrink-0 rounded-lg flex items-center justify-center ${f.ai ? 'bg-violet-50 text-violet-600' : 'bg-sky-50 text-sky-600'}`}>
                    {f.ai ? <Sparkles className="w-4 h-4" /> : <Video className="w-4 h-4" />}
                  </span>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium text-slate-900 flex items-center gap-2">
                      {f.label}
                      {f.ai && <span className="text-[10px] font-semibold uppercase tracking-wide text-violet-600">usa IA</span>}
                    </div>
                    <p className="text-xs text-slate-500 leading-relaxed">{f.description}</p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={`Liberar ${f.label} para o básico`}
                    onClick={() => setDraft({ ...draft, [f.key]: !on })}
                    className={`relative w-11 h-6 shrink-0 rounded-full transition-colors ${on ? 'bg-blue-600' : 'bg-slate-300'}`}
                  >
                    <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${on ? 'translate-x-5' : ''}`} />
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="flex items-center justify-end gap-3 pt-1">
            {saved && !dirty && (
              <span className="text-xs text-emerald-700 inline-flex items-center gap-1">
                <Check className="w-3.5 h-3.5" /> {saved}
              </span>
            )}
            {error && <span className="text-xs text-rose-600">{error}</span>}
            <button
              type="button"
              disabled={!dirty || saving}
              onClick={() => save({ basicFeatures: draft }, 'Liberação salva. Vale no próximo carregamento do básico.')}
              className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0"
            >
              {saving && <LabLoader size={16} />} Salvar liberação
            </button>
          </div>
          <p className="text-[11px] text-slate-400 leading-relaxed">
            Vale para todos os testes criados no acesso básico. Desligado, o recurso some da tela e o servidor recusa o uso; nos testes do básico, a IA também deixa de
            rodar para o participante.
          </p>
        </section>

        <div className="lg:col-span-2 space-y-5">
          <section className="rounded-2xl bg-white border border-slate-200 p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900">O básico sempre tem</h2>
            <ul className="space-y-1.5">
              {BASE.map((b) => (
                <li key={b} className="text-xs text-slate-600 flex gap-2">
                  <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" /> {b}
                </li>
              ))}
            </ul>
          </section>

          <section className="rounded-2xl bg-white border border-slate-200 p-5 space-y-3">
            <h2 className="text-sm font-semibold text-slate-900 flex items-center gap-2">
              <KeyRound className="w-4 h-4 text-slate-500" /> Senha do acesso básico
            </h2>
            <p className="text-xs text-slate-500">Uma senha para todo o time básico. Ao trocar, quem estiver logado no básico precisa entrar de novo.</p>
            <input
              type="password"
              placeholder="Nova senha (mín. 6 caracteres)"
              autoComplete="new-password"
              value={pw}
              onChange={(e) => setPw(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:border-blue-500 outline-none text-sm"
            />
            <input
              type="password"
              placeholder="Repita a senha"
              autoComplete="new-password"
              value={pw2}
              onChange={(e) => setPw2(e.target.value)}
              className="w-full px-3 py-2 rounded-xl border border-slate-200 focus:border-blue-500 outline-none text-sm"
            />
            {pw2 && pw !== pw2 && <div className="text-xs text-rose-600">As senhas não são iguais.</div>}
            <button
              type="button"
              disabled={pw.length < 6 || pw !== pw2 || saving}
              onClick={async () => {
                await save({ basicPassword: pw }, 'Senha do básico trocada.');
                setPw('');
                setPw2('');
              }}
              className="w-full py-2 rounded-xl bg-slate-900 hover:bg-slate-800 disabled:opacity-40 text-white text-sm font-semibold"
            >
              Trocar senha do básico
            </button>
          </section>
        </div>
      </div>
    </div>
  );
};
