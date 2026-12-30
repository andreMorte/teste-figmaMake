import React, { useId, useState } from 'react';

/**
 * Carregando do UX Test Lab: o frasco do ícone enchendo devagar de baixo para cima,
 * com o arco-íris em degradê vertical (uma cor em cima da outra) e poucas bolhas suaves.
 * Sem fundo; o contorno usa a cor do texto (currentColor).
 */
const CSS = `
.lab-ld{display:inline-block;flex:none;overflow:visible;vertical-align:middle}
.lab-ld .ld-fill{animation:ld-fill 6s cubic-bezier(.45,0,.25,1) infinite}
.lab-ld .ld-wave{animation:ld-wave 3.2s linear infinite}
.lab-ld .ld-b{transform-box:fill-box;transform-origin:center;opacity:0;animation:ld-rise 6s ease-in-out infinite}
.lab-ld .ld-pop{transform-box:fill-box;transform-origin:center;opacity:0;animation:ld-pop 6s ease-out infinite}
@keyframes ld-fill{0%{transform:translateY(13px)}55%{transform:translateY(0)}78%{transform:translateY(0)}100%{transform:translateY(13px)}}
@keyframes ld-wave{from{transform:translateX(0)}to{transform:translateX(-8px)}}
@keyframes ld-rise{0%,30%{opacity:0;transform:translateY(0) scale(.6)}40%{opacity:.9}66%{opacity:.9;transform:translateY(-7px) scale(1)}74%{opacity:0;transform:translateY(-8px) scale(1.2)}100%{opacity:0}}
@keyframes ld-pop{0%,64%{opacity:0;transform:scale(.4)}69%{opacity:.7}80%{opacity:0;transform:scale(1.6)}100%{opacity:0}}
.lab-ld .ld-t{transform-box:view-box;opacity:0;animation:ld-term 6s cubic-bezier(.3,0,.3,1) infinite}
.lab-ld .ld-t2{animation-name:ld-term2}
.lab-ld .ld-tpop{transform-box:fill-box;transform-origin:center;opacity:0;animation:ld-tpop 6s ease-out infinite}
.lab-ld .ld-t2 .ld-tpop{animation-name:ld-tpop2}
@keyframes ld-term{0%,50%{opacity:0;transform:translate(0,7px) scale(.4)}57%{opacity:1;transform:translate(-.6px,1px) scale(.9)}80%{opacity:1;transform:translate(-3px,-7px) scale(1)}87%,100%{opacity:0;transform:translate(-3.6px,-8.5px) scale(1)}}
@keyframes ld-term2{0%,60%{opacity:0;transform:translate(0,7px) scale(.4)}67%{opacity:1;transform:translate(.8px,.5px) scale(.9)}86%{opacity:1;transform:translate(3.2px,-6px) scale(1)}92%,100%{opacity:0;transform:translate(3.8px,-7.5px) scale(1)}}
@keyframes ld-tpop{0%,79%{opacity:0;transform:scale(1)}82%{opacity:.9}88%,100%{opacity:0;transform:scale(1.7)}}
@keyframes ld-tpop2{0%,85%{opacity:0;transform:scale(1)}88%{opacity:.9}93%,100%{opacity:0;transform:scale(1.7)}}
@media (prefers-reduced-motion: reduce){.lab-ld *{animation-duration:12s!important}}
`;

let injected = false;
function useLoaderCss() {
  if (typeof document === 'undefined' || injected) return;
  injected = true;
  const el = document.createElement('style');
  el.id = 'lab-loader-css';
  el.textContent = CSS;
  document.head.appendChild(el);
}

const FLASK = 'M14 2v6a2 2 0 0 0 .245.96l5.51 10.08A2 2 0 0 1 18 22H6a2 2 0 0 1-1.755-2.96l5.51-10.08A2 2 0 0 0 10 8V2';
// de baixo (vermelho) para cima (violeta)
const RAINBOW = ['#ef4444', '#f97316', '#facc15', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6'];
// termos do guarda-chuva da experiência do usuário que transbordam quando o frasco enche
const TERMS = ['UX', 'UI', 'PD', 'CX', 'DX', 'UXR', 'DS', 'IA', 'HCD', 'JTBD', 'SUS', 'NPS', 'A/B', 'CTA', 'UXW', 'MVP', 'KPI', 'SEO'];
const TERM_COLORS = ['#8b5cf6', '#3b82f6', '#06b6d4', '#22c55e', '#f97316', '#ec4899'];

// bolhas: x, raio, atraso (s)
const BUBBLES: [number, number, number][] = [
  [10.5, 0.75, 0],
  [13.5, 0.9, 1.4],
  [12, 0.6, 2.6]
];

export const LabLoader: React.FC<{ size?: number; label?: string; className?: string; showLabel?: boolean }> = ({
  size = 48,
  label = 'Carregando',
  className = '',
  showLabel = false
}) => {
  useLoaderCss();
  const id = useId().replace(/:/g, '');
  const small = size < 24;
  const stroke = small ? 2.2 : 1.6;
  const showTerms = size >= 40;
  // a cada ciclo (quando o frasco esvazia) entram dois termos novos
  const [cycle, setCycle] = useState(() => Math.floor(Math.random() * TERMS.length));
  const term = (k: number) => TERMS[(cycle * 2 + k) % TERMS.length];
  const tColor = (k: number) => TERM_COLORS[(cycle * 2 + k) % TERM_COLORS.length];
  const icon = (
    <svg
      className={`lab-ld ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      role={showLabel ? undefined : 'img'}
      aria-label={showLabel ? undefined : label}
      aria-hidden={showLabel ? true : undefined}
      data-lab-loader
    >
      <defs>
        <clipPath id={`c${id}`}>
          <path d={`${FLASK}Z`} />
        </clipPath>
        <linearGradient id={`g${id}`} x1="0" y1="22" x2="0" y2="8" gradientUnits="userSpaceOnUse">
          {RAINBOW.map((c, i) => (
            <stop key={i} offset={i / (RAINBOW.length - 1)} stopColor={c} />
          ))}
        </linearGradient>
        <mask id={`m${id}`} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
          <g className="ld-fill">
            <g className="ld-wave">
              <path d={`M0 9 q2 -.9 4 0${' t4 0'.repeat(9)} V23 H0Z`} fill="#fff" />
            </g>
          </g>
        </mask>
      </defs>
      <g clipPath={`url(#c${id})`}>
        {/* as cores ficam paradas, uma em cima da outra; só o nível do líquido sobe e desce */}
        <rect x="0" y="0" width="24" height="24" fill={`url(#g${id})`} mask={`url(#m${id})`} />
        {!small &&
          BUBBLES.map(([x, r, d], i) => (
            <g key={i}>
              <circle className="ld-b" cx={x} cy={19.5} r={r} fill="#fff" fillOpacity=".8" style={{ animationDelay: `${d}s` }} />
              <circle className="ld-pop" cx={x} cy={11.8} r={r} fill="none" stroke="#fff" strokeWidth=".35" style={{ animationDelay: `${d}s` }} />
            </g>
          ))}
      </g>
      {/* termos que transbordam pela boca do frasco, dentro de bolhas que estouram */}
      {showTerms &&
        [0, 1].map((k) => (
          <g key={k} className={`ld-t${k ? ' ld-t2' : ''}`} onAnimationIteration={k === 0 ? () => setCycle((c) => c + 1) : undefined}>
            <circle cx="12" cy="-1.2" r="3.3" fill="#fff" fillOpacity=".9" stroke={tColor(k)} strokeOpacity=".45" strokeWidth=".3" />
            <circle className="ld-tpop" cx="12" cy="-1.2" r="3.3" fill="none" stroke={tColor(k)} strokeWidth=".35" />
            <text
              x="12"
              y="-1.2"
              textAnchor="middle"
              dominantBaseline="central"
              fontSize={term(k).length > 3 ? 1.9 : term(k).length > 2 ? 2.3 : 2.8}
              fontWeight={700}
              fontFamily="Inter, system-ui, -apple-system, sans-serif"
              fill={tColor(k)}
            >
              {term(k)}
            </text>
          </g>
        ))}
      {/* contorno do frasco (o ícone) */}
      <path d={FLASK} fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8.5 2h7" fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" />
    </svg>
  );
  if (!showLabel) return icon;
  return (
    <div className="flex flex-col items-center justify-center gap-3" role="status" aria-live="polite">
      {icon}
      <span className="text-sm text-slate-500">{label}</span>
    </div>
  );
};
