import React, { useEffect, useState } from 'react';
import { Lock, RefreshCw, SearchX, ServerCrash, WifiOff, LogIn, AlertTriangle } from 'lucide-react';
import { LabLoader } from './LabLoader';

/**
 * Telas de espera e de erro do UX Test Lab: o mesmo frasco do carregamento,
 * com mensagens curtas que dizem o que aconteceu e o que fazer.
 */

const CSS = `
.st-fade{animation:st-fade .5s ease-out both}
@keyframes st-fade{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.st-tip{transform-origin:12px 13px;transform-box:view-box;animation:st-rock 4s ease-in-out infinite}
@keyframes st-rock{0%,100%{transform:rotate(64deg)}50%{transform:rotate(72deg)}}
.st-puddle{transform-origin:center;transform-box:fill-box;animation:st-puddle 4s ease-in-out infinite}
@keyframes st-puddle{0%,100%{transform:scaleX(.9)}50%{transform:scaleX(1.06)}}
.st-drop{animation:st-drop 2.4s cubic-bezier(.5,0,.8,.4) infinite;transform-box:view-box}
@keyframes st-drop{0%,15%{opacity:0;transform:translateY(0)}25%{opacity:1}80%{opacity:1;transform:translateY(10px)}90%,100%{opacity:0;transform:translateY(10.5px)}}
.st-badge{animation:st-float 3.2s ease-in-out infinite}
@keyframes st-float{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}
@media (prefers-reduced-motion: reduce){.st-tip,.st-puddle,.st-drop,.st-badge{animation-duration:10s!important}}
`;
let injected = false;
function useCss() {
  if (typeof document === 'undefined' || injected) return;
  injected = true;
  const el = document.createElement('style');
  el.textContent = CSS;
  document.head.appendChild(el);
}

const FLASK = 'M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2';
const RAINBOW = ['#ef4444', '#f97316', '#facc15', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6'];

/** Frasco tombado, balançando, com o líquido arco-íris escorrendo. */
const SpilledFlask: React.FC<{ size?: number }> = ({ size = 120 }) => (
  <svg width={size} height={size} viewBox="-2 -2 28 28" className="overflow-visible text-slate-800" aria-hidden="true">
    <defs>
      <linearGradient id="st-rb" x1="0" x2="1" y1="0" y2="0">
        {RAINBOW.map((c, i) => (
          <stop key={i} offset={i / (RAINBOW.length - 1)} stopColor={c} />
        ))}
      </linearGradient>
      <clipPath id="st-clip">
        <path d={`${FLASK}Z`} />
      </clipPath>
    </defs>
    {/* poça no chão */}
    <ellipse className="st-puddle" cx="17" cy="22.2" rx="7" ry=".9" fill="url(#st-rb)" opacity=".85" />
    {/* gota caindo da boca */}
    <circle className="st-drop" cx="21.6" cy="11" r=".6" fill="#3b82f6" />
    <g className="st-tip">
      {/* sobra de líquido no fundo do frasco tombado */}
      <g clipPath="url(#st-clip)">
        <rect x="16" y="0" width="8" height="24" fill="url(#st-rb)" opacity=".9" />
      </g>
      <path d={FLASK} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8.5 2h7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </g>
  </svg>
);

export type ErrorKind = 'offline' | 'server' | 'session' | 'notfound' | 'generic';
const COPY: Record<ErrorKind, { title: string; text: string; icon: React.ElementType; tone: string }> = {
  offline: {
    title: 'Sem conexão com a internet',
    text: 'Confira o Wi-Fi ou os dados móveis. Quando a conexão voltar, tentamos de novo sozinhos.',
    icon: WifiOff,
    tone: 'bg-amber-50 text-amber-600'
  },
  server: {
    title: 'O servidor demorou para responder',
    text: 'Ele pode estar acordando: na primeira visita do dia isso leva até 1 minuto. Tente de novo em instantes.',
    icon: ServerCrash,
    tone: 'bg-sky-50 text-sky-600'
  },
  session: {
    title: 'Sua sessão terminou',
    text: 'Por segurança, entre de novo para continuar. Nada do que já foi salvo se perdeu.',
    icon: Lock,
    tone: 'bg-violet-50 text-violet-600'
  },
  notfound: {
    title: 'Não encontramos este teste',
    text: 'O link pode estar incompleto ou o teste foi encerrado. Confira o link com quem enviou.',
    icon: SearchX,
    tone: 'bg-rose-50 text-rose-600'
  },
  generic: {
    title: 'Algo não saiu como esperado',
    text: 'Tente de novo. Se continuar, recarregue a página.',
    icon: AlertTriangle,
    tone: 'bg-slate-100 text-slate-600'
  }
};

export const ErrorScreen: React.FC<{
  kind: ErrorKind;
  title?: string;
  message?: string;
  detail?: string;
  onRetry?: () => void;
  onLogin?: () => void;
  fullScreen?: boolean;
}> = ({ kind, title, message, detail, onRetry, onLogin, fullScreen = true }) => {
  useCss();
  const c = COPY[kind];
  const Icon = c.icon;
  // sem internet: tenta de novo sozinho quando a conexão volta
  useEffect(() => {
    if (kind !== 'offline' || !onRetry) return;
    const on = () => onRetry();
    window.addEventListener('online', on);
    return () => window.removeEventListener('online', on);
  }, [kind, onRetry]);
  return (
    <div
      className={`${fullScreen ? 'min-h-screen bg-white' : 'min-h-full py-16'} flex items-center justify-center p-6 font-sans text-slate-800`}
      role="alert"
      data-error-screen={kind}
    >
      <div className="st-fade max-w-sm w-full text-center space-y-5">
        <div className="relative inline-block">
          <SpilledFlask size={128} />
          <span className={`st-badge absolute -top-1 -right-3 w-10 h-10 rounded-full flex items-center justify-center shadow-sm ring-4 ring-white ${c.tone}`}>
            <Icon className="w-5 h-5" />
          </span>
        </div>
        <div className="space-y-2">
          <h1 className="text-lg font-semibold text-slate-900">{title || c.title}</h1>
          <p className="text-sm text-slate-500 leading-relaxed">{message || c.text}</p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {onLogin && (
            <button
              type="button"
              onClick={onLogin}
              className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold inline-flex items-center gap-2"
            >
              <LogIn className="w-4 h-4" /> Entrar de novo
            </button>
          )}
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className={`px-4 py-2.5 rounded-xl text-sm font-semibold inline-flex items-center gap-2 ${
                onLogin ? 'border border-slate-200 text-slate-700 hover:bg-slate-50' : 'bg-blue-600 hover:bg-blue-700 text-white'
              }`}
            >
              <RefreshCw className="w-4 h-4" /> Tentar de novo
            </button>
          )}
        </div>
        {detail && <div className="text-[11px] text-slate-400 font-mono">{detail}</div>}
      </div>
    </div>
  );
};

/**
 * Espera com o frasco animado. Se passar do normal, avisa com calma o que pode ser
 * (internet lenta ou servidor acordando) em vez de deixar a pessoa no escuro.
 */
export const LoadingScreen: React.FC<{ label?: string; fullScreen?: boolean; slowAfterMs?: number; size?: number; slowText?: string }> = ({
  label = 'Carregando…',
  fullScreen = true,
  slowAfterMs = 6000,
  size = 96,
  slowText
}) => {
  useCss();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), slowAfterMs);
    return () => clearTimeout(t);
  }, [slowAfterMs]);
  return (
    <div className={`${fullScreen ? 'min-h-screen bg-white' : 'min-h-full py-16'} flex items-center justify-center p-6 font-sans text-slate-800`} data-loading-screen>
      <div className="flex flex-col items-center gap-3 text-center max-w-xs" role="status" aria-live="polite">
        <div className="pt-10">
          <LabLoader size={size} label={label} />
        </div>
        <div className="text-sm font-medium text-slate-600">{label}</div>
        {slow && (
          <p className="st-fade text-xs text-slate-400 leading-relaxed" data-slow-hint>
            {slowText ||
              (typeof navigator !== 'undefined' && navigator.onLine === false
                ? 'Parece que a internet caiu. Assim que voltar, continuamos.'
                : 'Está levando um pouco mais que o normal. Pode ser a internet lenta ou o servidor acordando (até 1 minuto na primeira visita).')}
          </p>
        )}
      </div>
    </div>
  );
};

/** Classifica uma falha de rede/servidor para escolher a mensagem certa. */
export function errorKindOf(status?: number, thrown?: unknown): ErrorKind {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
  if (status === 401) return 'session';
  if (status === 404) return 'notfound';
  if (thrown || (status && status >= 500)) return 'server';
  return 'generic';
}
