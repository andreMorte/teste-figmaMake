import React, { useEffect, useState } from 'react';
import { LabLoader } from '../LabLoader';

/**
 * Abertura do link do participante: o frasco do UX Test Lab carregando
 * (líquido arco-íris e bolhas). Some quando o teste está pronto.
 */
const MIN_MS = 1600; // tempo mínimo para a animação não piscar

export const TestIntro: React.FC<{ ready: boolean; onDone: () => void }> = ({ ready, onDone }) => {
  const [played, setPlayed] = useState(false);
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setPlayed(true), MIN_MS);
    return () => clearTimeout(t);
  }, []);
  // sai quando o tempo mínimo passou E o teste carregou (nunca prende mais de 8s)
  useEffect(() => {
    if (played && ready && !leaving) setLeaving(true);
  }, [played, ready, leaving]);
  useEffect(() => {
    const t = setTimeout(() => setLeaving(true), 8000);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (!leaving) return;
    const t = setTimeout(onDone, 450);
    return () => clearTimeout(t);
  }, [leaving, onDone]);

  return (
    <div
      className={`fixed inset-0 z-[80] bg-white flex items-center justify-center transition-opacity duration-400 ${leaving ? 'opacity-0' : 'opacity-100'}`}
      data-test-intro
    >
      <div className="text-slate-800">
        <LabLoader size={88} showLabel label="Preparando o teste…" />
      </div>
    </div>
  );
};
