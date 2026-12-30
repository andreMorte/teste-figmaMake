import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Loader2, Pause, Play, Trash2, Video, VideoOff, Clock, CheckCircle2, XCircle, Flag, CircleDashed } from 'lucide-react';
import type { ParticipantSession, TrackedEvent, UsabilityTest } from '../../types';
import {
  buildMarkers,
  buildReplayFile,
  buildTaskSegments,
  TASK_COLORS,
  TaskSegment,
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
  const tasks: TaskSegment[] = useMemo(() => (rec ? buildTaskSegments(test, events, rec.started, rec.ended) : []), [rec, test, events]);
  const [start0, setStart0] = useState(0);
  const [hoverFlag, setHoverFlag] = useState<number | null>(null);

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
        setStart0(evs[0].timestamp);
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
        markers: buildMarkers(test, events, r.started, r.ended),
        tasks: buildTaskSegments(test, events, r.started, r.ended)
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
  const nowAbs = start0 + time;
  const currentTask = tasks.find((t) => nowAbs >= t.start && (t.end == null || nowAbs < t.end));
  const justDone = tasks.find((t) => t.end != null && nowAbs >= t.end && nowAbs - t.end <= 3000);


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
        {status === 'ready' && currentTask && !justDone && (
          <div className="absolute top-3 left-3 max-w-[60%] px-3 py-2 rounded-xl bg-white/95 shadow-md border border-slate-200 text-xs pointer-events-none">
            <div className="font-bold uppercase tracking-wide text-[10px]" style={{ color: TASK_COLORS[currentTask.index % TASK_COLORS.length] }}>
              Tarefa {currentTask.index + 1} de {test.tasks.length}
            </div>
            <div className="font-semibold text-slate-900 truncate">{currentTask.title}</div>
          </div>
        )}
        {status === 'ready' && justDone && (
          <div className="absolute inset-0 flex items-center justify-center bg-slate-900/40 pointer-events-none">
            <div className="px-6 py-5 rounded-2xl bg-white shadow-xl text-center max-w-sm">
              {justDone.outcome === 'success' ? (
                <CheckCircle2 className="w-10 h-10 text-emerald-500 mx-auto" />
              ) : (
                <XCircle className="w-10 h-10 text-rose-500 mx-auto" />
              )}
              <div className="mt-2 text-base font-bold text-slate-900">
                {justDone.outcome === 'success' ? `Tarefa ${justDone.index + 1} concluída` : `Desistiu da Tarefa ${justDone.index + 1}`}
              </div>
              <div className="text-sm text-slate-600 mt-0.5">{justDone.title}</div>
              <div className="text-xs text-slate-500 mt-2">
                {fmtClock(justDone.end! - start0)} na gravação · durou {fmtClock(justDone.end! - justDone.start)}
              </div>
            </div>
          </div>
        )}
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
        <div className="flex-1" />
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
        {/* linha do tempo com as tarefas da jornada */}
        <div className="w-full order-last pt-1">
          <div className="relative h-[74px] select-none">
            {/* fim de cada tarefa (o momento do modal de conclusão) */}
            {total > 0 &&
              tasks.map((t) => {
                if (t.end == null) return null;
                const off = t.end - start0;
                if (off < 0 || off > total + 1500) return null;
                const left = Math.min(100, (off / total) * 100);
                const ok = t.outcome === 'success';
                return (
                  <div key={`f${t.index}`} className="absolute top-0 -translate-x-1/2 z-20" style={{ left: `${left}%` }}>
                    <button
                      type="button"
                      onMouseEnter={() => setHoverFlag(t.index)}
                      onMouseLeave={() => setHoverFlag(null)}
                      onFocus={() => setHoverFlag(t.index)}
                      onBlur={() => setHoverFlag(null)}
                      onClick={() => seek(Math.max(0, off - 2500))}
                      aria-label={`Fim da tarefa ${t.index + 1}`}
                      className={`w-6 h-6 rounded-full flex items-center justify-center shadow-sm ring-2 ring-white ${ok ? 'bg-emerald-500 text-white' : 'bg-rose-500 text-white'}`}
                    >
                      {ok ? <CheckCircle2 className="w-4 h-4" /> : <XCircle className="w-4 h-4" />}
                    </button>
                    <div className="mx-auto w-px h-3 bg-slate-300" />
                    {hoverFlag === t.index && (
                      <div className={`absolute bottom-[calc(100%+6px)] w-64 p-2.5 rounded-xl bg-slate-900 text-white text-xs shadow-lg ${left > 70 ? 'right-0' : left < 30 ? 'left-0' : 'left-1/2 -translate-x-1/2'}`}>
                        <div className="font-semibold">{ok ? `Aqui termina a Tarefa ${t.index + 1}` : `Aqui a pessoa desistiu da Tarefa ${t.index + 1}`}</div>
                        <div className="text-slate-300 mt-0.5">{t.title}</div>
                        <div className="mt-1.5 text-slate-200">
                          {ok ? 'Concluída com sucesso' : 'Não concluída'} em {fmtClock(off)} · durou {fmtClock((t.end ?? 0) - t.start)}
                        </div>
                        <div className="text-slate-400 mt-1">Clique para ver este momento.</div>
                      </div>
                    )}
                  </div>
                );
              })}
            {/* trilho com as faixas das tarefas */}
            <div className="absolute left-0 right-0 top-[34px] h-3 rounded-full bg-slate-100 overflow-hidden">
              {total > 0 &&
                tasks.map((t) => {
                  const a = Math.max(0, t.start - start0);
                  const b = Math.min(total, (t.end ?? start0 + total) - start0);
                  if (b <= a) return null;
                  return (
                    <div
                      key={`b${t.index}`}
                      className="absolute top-0 bottom-0 opacity-30"
                      style={{ left: `${(a / total) * 100}%`, width: `${((b - a) / total) * 100}%`, background: TASK_COLORS[t.index % TASK_COLORS.length] }}
                    />
                  );
                })}
              <div className="absolute top-0 bottom-0 left-0 bg-blue-600/80" style={{ width: total ? `${(Math.min(time, total) / total) * 100}%` : 0 }} />
            </div>
            {/* outros momentos (dificuldade, ajuda da IA, clique sem efeito) */}
            {total > 0 &&
              markers
                .filter((m) => m.kind !== 'tarefa' && m.kind !== 'concluiu' && m.kind !== 'desistiu')
                .map((m, i) => {
                  const off = offset(m);
                  if (off < 0 || off > total) return null;
                  return (
                    <span
                      key={`m${i}`}
                      title={`${fmtClock(off)} · ${m.label}`}
                      className="absolute top-[50px] w-[3px] h-2 rounded-sm"
                      style={{ left: `${(off / total) * 100}%`, background: MARKER_COLOR[m.kind] }}
                    />
                  );
                })}
            {/* nome de cada tarefa embaixo da faixa */}
            {total > 0 &&
              tasks.map((t) => {
                const a = Math.max(0, t.start - start0);
                const b = Math.min(total, (t.end ?? start0 + total) - start0);
                if (b <= a) return null;
                return (
                  <div
                    key={`l${t.index}`}
                    className="absolute top-[58px] text-[11px] font-semibold truncate px-0.5"
                    style={{ left: `${(a / total) * 100}%`, width: `${((b - a) / total) * 100}%`, color: TASK_COLORS[t.index % TASK_COLORS.length] }}
                    title={`Tarefa ${t.index + 1}: ${t.title}`}
                  >
                    T{t.index + 1} · {t.title}
                  </div>
                );
              })}
            <input
              type="range"
              min={0}
              max={Math.max(1, total)}
              value={Math.min(time, total)}
              onChange={(e) => seek(Number(e.target.value))}
              className="absolute inset-x-0 top-[30px] w-full h-5 opacity-0 cursor-pointer z-10"
              aria-label="Posição na gravação"
            />
          </div>
        </div>
      </div>

      {tasks.length > 0 && (
        <div className="p-3 rounded-2xl bg-white border border-slate-200">
          <div className="text-xs font-semibold text-slate-500 uppercase tracking-wider px-1 pb-2">Tarefas da jornada mapeada</div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {tasks.map((t) => {
              const color = TASK_COLORS[t.index % TASK_COLORS.length];
              const active = currentTask?.index === t.index;
              return (
                <div key={t.index} className={`p-3 rounded-xl border ${active ? 'border-blue-300 bg-blue-50/50' : 'border-slate-200'}`}>
                  <div className="flex items-start gap-2">
                    <span className="w-6 h-6 rounded-full text-white text-xs font-bold flex items-center justify-center shrink-0" style={{ background: color }}>
                      {t.index + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-semibold text-slate-900">{t.title}</div>
                      {t.instruction && <div className="text-xs text-slate-500 mt-0.5 line-clamp-2">{t.instruction}</div>}
                    </div>
                    <span
                      className={`text-[11px] font-semibold px-2 py-0.5 rounded-md whitespace-nowrap ${
                        t.outcome === 'success' ? 'bg-emerald-50 text-emerald-700' : t.outcome === 'abandon' ? 'bg-rose-50 text-rose-700' : 'bg-slate-100 text-slate-600'
                      }`}
                    >
                      {t.outcome === 'success' ? 'Concluída' : t.outcome === 'abandon' ? 'Desistiu' : 'Não terminou'}
                    </span>
                    {t.pathLabel && <span className="px-1.5 py-0.5 rounded-full bg-violet-50 text-violet-700 text-[10px] font-semibold" data-path-label>{t.pathLabel}</span>}
                  </div>
                  {t.steps.length > 0 && (
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      {t.steps.map((st, i) => {
                        const reached = st.reachedAt != null && st.reachedAt <= nowAbs;
                        return (
                          <React.Fragment key={st.screenId + i}>
                            {i > 0 && <span className="text-slate-300 text-[10px]">→</span>}
                            <button
                              type="button"
                              disabled={st.reachedAt == null}
                              onClick={() => st.reachedAt != null && seek(Math.max(0, st.reachedAt - start0 - 500))}
                              title={st.reachedAt == null ? 'A pessoa não passou por esta tela' : `Chegou em ${fmtClock(st.reachedAt - start0)}`}
                              className={`text-[11px] px-1.5 py-0.5 rounded-md border ${
                                reached ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : st.reachedAt == null ? 'bg-white border-dashed border-slate-300 text-slate-400' : 'bg-white border-slate-200 text-slate-600'
                              }`}
                            >
                              {st.name}
                            </button>
                          </React.Fragment>
                        );
                      })}
                    </div>
                  )}
                  <div className="mt-2 flex items-center gap-3 text-[11px]">
                    <button type="button" onClick={() => seek(Math.max(0, t.start - start0))} className="text-blue-600 font-semibold inline-flex items-center gap-1">
                      <Flag className="w-3 h-3" /> Início {fmtClock(t.start - start0)}
                    </button>
                    {t.end != null ? (
                      <button type="button" onClick={() => seek(Math.max(0, t.end! - start0 - 2500))} className={`font-semibold inline-flex items-center gap-1 ${t.outcome === 'success' ? 'text-emerald-700' : 'text-rose-700'}`}>
                        {t.outcome === 'success' ? <CheckCircle2 className="w-3 h-3" /> : <XCircle className="w-3 h-3" />} Fim {fmtClock(t.end - start0)}
                      </button>
                    ) : (
                      <span className="text-slate-400 inline-flex items-center gap-1"><CircleDashed className="w-3 h-3" /> sem fim registrado</span>
                    )}
                    {t.end != null && <span className="text-slate-500">durou {fmtClock(t.end - t.start)}</span>}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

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
