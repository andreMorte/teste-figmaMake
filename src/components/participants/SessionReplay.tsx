import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Loader2, Pause, Play, Trash2, Video, VideoOff, Clock } from 'lucide-react';
import type { ParticipantSession, TrackedEvent, UsabilityTest } from '../../types';
import {
  buildMarkers,
  buildReplayFile,
  decodeChunks,
  deleteRecording,
  downloadText,
  fetchRecording,
  fileSlug,
  fmtBytes,
  fmtClock,
  loadReplayer,
  MARKER_COLOR,
  RecordingData,
  ReplayMarker
} from '../../utils/replay';

interface Props {
  test: UsabilityTest;
  sessions: ParticipantSession[];
  events: TrackedEvent[];
  participantName: string;
}

/** Aba "Gravação": assiste à sessão gravada do participante, com marcadores e download. */
export const SessionReplay: React.FC<Props> = ({ test, sessions, events, participantName }) => {
  const [recs, setRecs] = useState<RecordingData[] | null>(null);
  const [error, setError] = useState('');
  const [idx, setIdx] = useState(0);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'empty'>('idle');
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [total, setTotal] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [skip, setSkip] = useState(true);
  const [busy, setBusy] = useState('');
  const stageRef = useRef<HTMLDivElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const rpRef = useRef<any>(null);
  const startRef = useRef(0);

  const sessionIds = useMemo(() => sessions.map((s) => s.sessionId).join('|'), [sessions]);

  useEffect(() => {
    let alive = true;
    setRecs(null);
    setError('');
    (async () => {
      try {
        const got = (await Promise.all(sessions.map((s) => fetchRecording(s.sessionId)))).filter(Boolean) as RecordingData[];
        if (alive) setRecs(got.sort((a, b) => a.started - b.started));
      } catch (e: any) {
        if (alive) setError(e.message || 'Falha ao carregar as gravações');
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionIds]);

  const rec = recs?.[idx];
  const markers: ReplayMarker[] = useMemo(() => (rec ? buildMarkers(test, events, rec.started, rec.ended) : []), [rec, test, events]);

  const fit = useCallback(() => {
    const rp = rpRef.current;
    const box = boxRef.current;
    const stage = stageRef.current;
    if (!rp || !box || !stage) return;
    const f: HTMLIFrameElement = rp.iframe;
    const fw = parseFloat(f.width) || f.clientWidth || 1280;
    const fh = parseFloat(f.height) || f.clientHeight || 800;
    const k = Math.min(1, box.clientWidth / fw);
    rp.wrapper.style.transform = `scale(${k})`;
    rp.wrapper.style.transformOrigin = 'top left';
    stage.style.width = `${Math.round(fw * k)}px`;
    stage.style.height = `${Math.round(fh * k)}px`;
  }, []);

  // monta o player para a gravação escolhida
  useEffect(() => {
    if (!rec) {
      if (recs) setStatus('empty');
      return;
    }
    let alive = true;
    setStatus('loading');
    setPlaying(false);
    setTime(0);
    (async () => {
      try {
        const [lib, evs] = await Promise.all([loadReplayer(), decodeChunks(rec.chunks)]);
        if (!alive || !stageRef.current) return;
        if (evs.length < 2) {
          setStatus('empty');
          return;
        }
        stageRef.current.innerHTML = '';
        const rp = new lib.Replayer(evs, {
          root: stageRef.current,
          skipInactive: skip,
          showWarning: false,
          mouseTail: { strokeStyle: 'rgba(37,99,235,.6)', lineWidth: 3 }
        });
        rpRef.current = rp;
        startRef.current = evs[0].timestamp;
        setTotal(rp.getMetaData().totalTime);
        rp.setConfig({ speed });
        rp.on('resize', () => setTimeout(fit, 0));
        rp.on('finish', () => setPlaying(false));
        rp.pause(0);
        setTimeout(fit, 60);
        setStatus('ready');
      } catch (e: any) {
        if (alive) setError(e.message || 'Não foi possível abrir a gravação');
      }
    })();
    return () => {
      alive = false;
      try {
        rpRef.current?.pause();
        rpRef.current?.destroy?.();
      } catch {}
      rpRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rec]);

  useEffect(() => {
    let raf = 0;
    const loop = () => {
      const rp = rpRef.current;
      if (rp) setTime(rp.getCurrentTime());
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    window.addEventListener('resize', fit);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', fit);
    };
  }, [fit]);

  const seek = (t: number) => {
    const rp = rpRef.current;
    if (!rp) return;
    if (playing) rp.play(t);
    else rp.pause(t);
    setTime(t);
  };
  const toggle = () => {
    const rp = rpRef.current;
    if (!rp) return;
    if (playing) {
      rp.pause();
      setPlaying(false);
    } else {
      const t = rp.getCurrentTime();
      rp.play(t >= total - 50 ? 0 : t);
      setPlaying(true);
    }
  };

  const download = async () => {
    if (!recs?.length) return;
    setBusy('download');
    try {
      const items = recs.map((r, i) => ({
        title: recs.length > 1 ? `${participantName} · sessão ${i + 1}` : participantName,
        subtitle: new Date(r.started).toLocaleString('pt-BR'),
        started: r.started,
        chunks: r.chunks,
        markers: buildMarkers(test, events, r.started, r.ended)
      }));
      const html = await buildReplayFile(`${test.name} · ${participantName}`, items);
      const day = new Date(recs[0].started).toISOString().slice(0, 10);
      downloadText(`gravacao-${fileSlug(test.name)}-${fileSlug(participantName)}-${day}.html`, html);
    } finally {
      setBusy('');
    }
  };

  const remove = async () => {
    if (!rec) return;
    if (!window.confirm('Apagar esta gravação? Ela não poderá ser recuperada. Baixe antes se quiser guardar.')) return;
    setBusy('delete');
    try {
      await deleteRecording(rec.sessionId);
      setRecs((all) => (all || []).filter((r) => r.sessionId !== rec.sessionId));
      setIdx(0);
    } finally {
      setBusy('');
    }
  };

  if (error)
    return <div className="p-6 rounded-2xl bg-white border border-rose-200 text-sm text-rose-700">{error}</div>;
  if (!recs)
    return (
      <div className="p-10 rounded-2xl bg-white border border-slate-200 text-sm text-slate-500 flex items-center justify-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin" /> Carregando gravação…
      </div>
    );
  if (!recs.length)
    return (
      <div className="p-10 rounded-2xl bg-white border border-slate-200 text-center space-y-2">
        <VideoOff className="w-8 h-8 text-slate-300 mx-auto" />
        <div className="text-sm font-semibold text-slate-800">Sem gravação para este participante</div>
        <p className="text-xs text-slate-500 max-w-md mx-auto">
          A gravação começa quando a pessoa inicia o teste. Sessões feitas antes desta versão não têm gravação, e as gravações são apagadas automaticamente depois do prazo de guarda.
        </p>
      </div>
    );

  const expires = rec ? new Date(rec.expiresAt) : null;
  const hoursLeft = expires ? Math.max(0, Math.round((expires.getTime() - Date.now()) / 3600e3)) : 0;
  const offset = (m: ReplayMarker) => m.t - startRef.current;

  return (
    <div className="space-y-3">
      <div className={`p-3 rounded-xl border text-xs flex flex-wrap items-center gap-2 ${hoursLeft <= 24 ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-blue-50 border-blue-100 text-blue-900'}`}>
        <Clock className="w-4 h-4 shrink-0" />
        <span>
          Esta gravação fica guardada por {rec?.ttlDays || 3} dias e será apagada em{' '}
          <b>{expires?.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</b>
          {hoursLeft <= 48 ? ` (faltam ${hoursLeft < 1 ? 'menos de 1 hora' : `${hoursLeft} h`})` : ''}. Baixe para guardar no computador ou no Google Drive.
        </span>
        <span className="flex-1" />
        <button
          type="button"
          onClick={download}
          disabled={!!busy}
          className="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold inline-flex items-center gap-1.5"
        >
          {busy === 'download' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />} Baixar gravação
        </button>
      </div>

      {recs.length > 1 && (
        <div className="flex flex-wrap gap-1">
          {recs.map((r, i) => (
            <button
              key={r.sessionId}
              type="button"
              onClick={() => setIdx(i)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${i === idx ? 'bg-slate-900 text-white' : 'bg-white border border-slate-200 text-slate-600'}`}
            >
              Sessão {i + 1} · {new Date(r.started).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
            </button>
          ))}
        </div>
      )}

      <div ref={boxRef} className="rounded-2xl bg-slate-900 overflow-hidden flex justify-center min-h-[240px] relative">
        <div ref={stageRef} className="relative overflow-hidden" />
        {status === 'loading' && (
          <div className="absolute inset-0 flex items-center justify-center text-slate-300 text-sm gap-2">
            <Loader2 className="w-4 h-4 animate-spin" /> Abrindo a gravação…
          </div>
        )}
        {status === 'empty' && <div className="absolute inset-0 flex items-center justify-center text-slate-300 text-sm">Gravação sem conteúdo.</div>}
      </div>

      <div className="p-3 rounded-2xl bg-white border border-slate-200 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={toggle}
          disabled={status !== 'ready'}
          className="w-9 h-9 rounded-full bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white flex items-center justify-center"
          title={playing ? 'Pausar' : 'Reproduzir'}
          aria-label={playing ? 'Pausar' : 'Reproduzir'}
        >
          {playing ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 ml-0.5" />}
        </button>
        <div className="relative flex-1 min-w-[200px] h-6">
          {total > 0 &&
            markers.map((m, i) => {
              const off = offset(m);
              if (off < 0 || off > total) return null;
              return (
                <span
                  key={i}
                  title={`${fmtClock(off)} · ${m.label}`}
                  className="absolute top-0 w-[3px] h-2 rounded-sm"
                  style={{ left: `${(off / total) * 100}%`, background: MARKER_COLOR[m.kind] }}
                />
              );
            })}
          <input
            type="range"
            min={0}
            max={Math.max(1, total)}
            value={Math.min(time, total)}
            onChange={(e) => seek(Number(e.target.value))}
            className="absolute inset-x-0 top-2 w-full accent-blue-600"
            aria-label="Posição na gravação"
          />
        </div>
        <span className="text-xs font-mono text-slate-600 whitespace-nowrap">
          {fmtClock(time)} / {fmtClock(total)}
        </span>
        <div className="flex gap-1">
          {[1, 2, 4].map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => {
                setSpeed(s);
                rpRef.current?.setConfig({ speed: s });
              }}
              className={`px-2 py-1 rounded-md text-xs font-semibold ${speed === s ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600'}`}
            >
              {s}x
            </button>
          ))}
        </div>
        <label className="text-xs text-slate-600 flex items-center gap-1.5 whitespace-nowrap">
          <input
            type="checkbox"
            checked={skip}
            onChange={(e) => {
              setSkip(e.target.checked);
              rpRef.current?.setConfig({ skipInactive: e.target.checked });
            }}
            className="accent-blue-600"
          />
          Pular pausas
        </label>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_260px] gap-3">
        <div className="p-3 rounded-2xl bg-white border border-slate-200">
          <div className="text-xs font-semibold text-slate-500 uppercase tracking-wider px-2 pb-1">Momentos da sessão</div>
          {markers.length === 0 && <div className="text-sm text-slate-500 px-2 py-2">Nenhum marcador nesta sessão.</div>}
          <div className="max-h-72 overflow-auto">
            {markers.map((m, i) => (
              <button
                key={i}
                type="button"
                onClick={() => seek(Math.max(0, offset(m) - 1500))}
                className="w-full flex items-start gap-2 text-left px-2 py-1.5 rounded-lg hover:bg-slate-50 text-sm"
              >
                <span className="w-2 h-2 rounded-full mt-1.5 shrink-0" style={{ background: MARKER_COLOR[m.kind] }} />
                <span className="font-mono text-xs text-slate-500 mt-0.5">{fmtClock(offset(m))}</span>
                <span className="text-slate-800">{m.label}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="p-3 rounded-2xl bg-white border border-slate-200 text-xs text-slate-600 space-y-2">
          <div className="flex items-center gap-1.5 font-semibold text-slate-800">
            <Video className="w-4 h-4" /> Sobre a gravação
          </div>
          {rec && (
            <>
              <div>Duração: {fmtClock(rec.ended - rec.started)}</div>
              <div>
                Tamanho guardado: {fmtBytes(rec.bytes)}
                {rec.rawSize ? ` (${Math.max(1, Math.round(rec.rawSize / Math.max(1, rec.bytes)))}x menor que sem compressão)` : ''}
              </div>
            </>
          )}
          <div>O que a pessoa digitou aparece mascarado (••••).</div>
          <div>O arquivo baixado abre em qualquer navegador, sem o UX Test Lab.</div>
          <button
            type="button"
            onClick={remove}
            disabled={!!busy}
            className="mt-1 inline-flex items-center gap-1.5 text-rose-600 hover:text-rose-700 font-semibold disabled:opacity-50"
          >
            <Trash2 className="w-3.5 h-3.5" /> Apagar esta gravação
          </button>
        </div>
      </div>
    </div>
  );
};
