import { LabLoader } from './LabLoader';
import React, { useEffect, useState } from 'react';
import { CheckCircle2, AlertTriangle, Loader2, XCircle } from 'lucide-react';

type CheckResult = {
  ok: boolean;
  reason?: string;
  message?: string;
  finalUrl?: string;
  kind?: string;
  structure?: string;
  title?: string;
  redirected?: boolean;
  warnings?: string[];
};

const STRUCTURE: Record<string, string> = {
  figma_sites: 'protótipo do Figma Make',
  spa_vite: 'app React/Vite',
  nextjs: 'app Next.js',
  spa: 'app JavaScript',
  html: 'páginas HTML'
};

const KIND: Record<string, string> = {
  figma_make: 'Figma Make',
  vercel: 'Vercel',
  netlify: 'Netlify',
  github_pages: 'GitHub Pages',
  web: 'site publicado'
};

/** Confere o link no servidor (abre, segue redirecionamentos) e mostra o que encontrou. */
export const PrototypeLinkCheck: React.FC<{ url: string; onResult?: (r: CheckResult | null) => void }> = ({ url, onResult }) => {
  const [state, setState] = useState<{ loading: boolean; result: CheckResult | null }>({ loading: false, result: null });

  useEffect(() => {
    const t = url.trim();
    if (!t || t.length < 4 || !/\.|localhost/.test(t)) {
      setState({ loading: false, result: null });
      onResult?.(null);
      return;
    }
    let alive = true;
    setState({ loading: true, result: null });
    const timer = setTimeout(async () => {
      try {
        const r = await fetch(`/api/prototype-check?url=${encodeURIComponent(t)}`);
        const json: CheckResult = await r.json();
        if (!alive) return;
        setState({ loading: false, result: json });
        onResult?.(json);
      } catch {
        if (!alive) return;
        setState({ loading: false, result: null });
        onResult?.(null);
      }
    }, 700);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  const { loading, result } = state;
  if (loading)
    return (
      <p className="text-xs text-slate-500 flex items-center gap-1.5">
        <LabLoader size={14} /> Conferindo o link…
      </p>
    );
  if (!result) return null;
  if (!result.ok)
    return (
      <p className="text-xs text-rose-600 flex items-start gap-1.5">
        <XCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {result.message || 'Não foi possível abrir esse link.'}
      </p>
    );
  return (
    <div className="space-y-1">
      <p className="text-xs text-emerald-700 flex items-start gap-1.5">
        <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" />
        <span>
          Link no ar · {KIND[result.kind || 'web'] || 'site publicado'}
          {result.structure && STRUCTURE[result.structure] ? <> ({STRUCTURE[result.structure]})</> : null}
          {result.title ? <> · “{result.title}”</> : null}
          {result.redirected && result.finalUrl ? <span className="text-slate-500"> · abre em {result.finalUrl}</span> : null}
        </span>
      </p>
      {(result.warnings || []).map((w) => (
        <p key={w} className="text-xs text-amber-700 flex items-start gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {w}
        </p>
      ))}
    </div>
  );
};
