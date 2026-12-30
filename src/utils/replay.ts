// Gravações das sessões (replay): baixar, descomprimir no navegador, marcadores e arquivo para guardar.
import { matchPath } from './journey';
import type { TrackedEvent, UsabilityTest } from '../types';

export type RecordingChunk = { seq: string; started: number; ended: number; events: number; data: string };
export type RecordingData = {
  sessionId: string;
  testId: string;
  started: number;
  ended: number;
  bytes: number;
  rawSize: number;
  expiresAt: string;
  ttlDays: number;
  chunks: RecordingChunk[];
};
export type ReplayMarker = { t: number; kind: 'tarefa' | 'concluiu' | 'desistiu' | 'dificuldade' | 'ia' | 'sem_efeito' | 'tela'; label: string };
export type RecordingListItem = { sessionId: string; started: number; ended: number; events: number; bytes: number; rawSize: number; expiresAt: string };

export async function fetchRecording(sessionId: string): Promise<RecordingData | null> {
  const r = await fetch(`/api/recordings/${encodeURIComponent(sessionId)}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Falha ao carregar a gravação (${r.status})`);
  return r.json();
}

export async function listRecordings(testId: string): Promise<{ ttlDays: number; recordings: RecordingListItem[] }> {
  const r = await fetch(`/api/recordings?testId=${encodeURIComponent(testId)}`);
  if (!r.ok) return { ttlDays: 3, recordings: [] };
  return r.json();
}

export async function deleteRecording(sessionId: string) {
  await fetch(`/api/recordings/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
}

async function gunzipBase64(b64: string): Promise<string> {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

/** Descomprime os blocos (no navegador de quem assiste) e devolve os eventos em ordem. */
export async function decodeChunks(chunks: RecordingChunk[]): Promise<any[]> {
  const parts = await Promise.all(chunks.map(async (c) => JSON.parse(await gunzipBase64(c.data)) as any[]));
  return parts.flat().sort((a, b) => a.timestamp - b.timestamp);
}

let replayLib: Promise<any> | null = null;
/** Carrega o player (rrweb) só quando alguém abre uma gravação. */
export function loadReplayer(): Promise<any> {
  if ((window as any).rrwebReplay) return Promise.resolve((window as any).rrwebReplay);
  if (!replayLib) {
    replayLib = new Promise((resolve, reject) => {
      if (!document.querySelector('link[data-rrweb-css]')) {
        const l = document.createElement('link');
        l.rel = 'stylesheet';
        l.href = '/sdk/rrweb-replay.css';
        l.setAttribute('data-rrweb-css', '1');
        document.head.appendChild(l);
      }
      const s = document.createElement('script');
      s.src = '/sdk/rrweb-replay.min.js';
      s.onload = () => resolve((window as any).rrwebReplay);
      s.onerror = () => {
        replayLib = null;
        reject(new Error('Não foi possível carregar o player'));
      };
      document.head.appendChild(s);
    });
  }
  return replayLib;
}

const evTs = (e: TrackedEvent) => new Date(e.timestamp).getTime();

/** Marcadores da linha do tempo, a partir dos eventos que o teste já registra. */
export function buildMarkers(test: UsabilityTest | undefined, events: TrackedEvent[], from: number, to: number): ReplayMarker[] {
  const taskTitle = (id?: string) => {
    const i = (test?.tasks || []).findIndex((t) => t.id === id);
    return i >= 0 ? `Tarefa ${i + 1}: ${test!.tasks[i].title}` : 'Tarefa';
  };
  const out: ReplayMarker[] = [];
  const sorted = [...events].sort((a, b) => evTs(a) - evTs(b));
  sorted.forEach((e) => {
    const t = evTs(e);
    if (t < from - 2000 || t > to + 2000) return;
    const md: any = e.metadata || {};
    if (e.eventType === 'TASK_START') out.push({ t, kind: 'tarefa', label: `Começou ${taskTitle(e.taskId)}` });
    else if (e.eventType === 'TASK_SUCCESS') out.push({ t, kind: 'concluiu', label: `Concluiu ${taskTitle(e.taskId)}` });
    else if (e.eventType === 'TASK_ABANDON') out.push({ t, kind: 'desistiu', label: `Desistiu de ${taskTitle(e.taskId)}` });
    else if (e.eventType === 'TASK_ERROR') out.push({ t, kind: 'dificuldade', label: `Tive dificuldade${md.comment || md.text ? `: “${String(md.comment || md.text).slice(0, 80)}”` : ''}` });
    else if (e.eventType === 'AI_HELP') out.push({ t, kind: 'ia', label: `Pediu ajuda à IA${md.question ? `: “${String(md.question).slice(0, 80)}”` : ''}` });
    else if (e.eventType === 'CLICK' && md.interactive === false) {
      const changed = sorted.some((x) => x.eventType === 'SCREEN_VIEW' && evTs(x) > t && evTs(x) - t <= 2000);
      if (!changed) out.push({ t, kind: 'sem_efeito', label: `Clique sem efeito${e.element ? ` em “${String(e.element).slice(0, 50)}”` : ''}` });
    }
  });
  return out;
}

export type TaskStep = { screenId: string; name: string; reachedAt: number | null };
export type TaskSegment = {
  index: number;
  taskId: string;
  title: string;
  instruction: string;
  start: number;
  end: number | null;
  outcome: 'success' | 'abandon' | 'open';
  pathLabel?: string; // caminho mapeado seguido (quando a tarefa tem alternativos)
  steps: TaskStep[];
  screens: { screenId: string; name: string; t: number }[];
};

/**
 * Tarefas da jornada mapeada, na linha do tempo da gravação: quando cada uma começou, quando terminou
 * (o momento do modal "tarefa concluída") e por quais telas do caminho esperado a pessoa passou.
 */
export function buildTaskSegments(test: UsabilityTest | undefined, events: TrackedEvent[], from: number, to: number): TaskSegment[] {
  if (!test) return [];
  const names = new Map<string, string>();
  (test.screenMap || []).forEach((m) => names.set(m.screenId, m.screenName || m.title || m.screenId));
  const sorted = [...events].sort((a, b) => evTs(a) - evTs(b)).filter((e) => evTs(e) >= from - 5000 && evTs(e) <= to + 5000);
  const out: TaskSegment[] = [];
  (test.tasks || []).forEach((task, index) => {
    const startEv = sorted.find((e) => e.eventType === 'TASK_START' && e.taskId === task.id);
    if (!startEv) return;
    const start = evTs(startEv);
    const endEv = sorted.find((e) => (e.eventType === 'TASK_SUCCESS' || e.eventType === 'TASK_ABANDON') && e.taskId === task.id && evTs(e) >= start);
    const end = endEv ? evTs(endEv) : null;
    const until = end ?? to;
    // a tela em que a pessoa já estava quando a tarefa começou também conta como passo
    const before = [...sorted].reverse().find((e) => e.eventType === 'SCREEN_VIEW' && evTs(e) <= start);
    const screens = sorted
      .filter((e) => e.eventType === 'SCREEN_VIEW' && ((evTs(e) >= start - 1500 && evTs(e) <= until + 500) || e === before))
      .map((e) => {
        const id = String(e.currentScreen || e.screen || '');
        const md: any = e.metadata || {};
        return { screenId: id, name: names.get(id) || md.screenName || id, t: Math.max(evTs(e), e === before ? start : 0) };
      })
      .filter((x, i, arr) => x.screenId && (i === 0 || arr[i - 1].screenId !== x.screenId));
    // o início da tarefa registra a tela em que a pessoa estava (detectada pelo SDK)
    const startScreen = String(startEv.currentScreen || '');
    if (startScreen && names.has(startScreen) && !screens.some((x) => x.screenId === startScreen && x.t <= start + 1500)) {
      screens.unshift({ screenId: startScreen, name: names.get(startScreen)!, t: start });
    }
    const steps: TaskStep[] = (task.expectedPath || []).map((id) => {
      const hit = screens.find((x) => x.screenId === id);
      return { screenId: id, name: names.get(id) || id, reachedAt: hit ? hit.t : null };
    });
    const matched = (task.alternativePaths || []).some((p) => p.steps.length) ? matchPath(task, screens.map((x) => x.screenId), test.ignoredScreens || []) : null;
    out.push({
      pathLabel: matched ? matched.label : undefined,
      index,
      taskId: task.id,
      title: task.title,
      instruction: task.instruction || '',
      start,
      end,
      outcome: endEv ? (endEv.eventType === 'TASK_SUCCESS' ? 'success' : 'abandon') : 'open',
      steps,
      screens
    });
  });
  return out;
}

export const TASK_COLORS = ['#2563eb', '#7c3aed', '#0891b2', '#c026d3', '#ea580c', '#4f46e5'];

export const MARKER_COLOR: Record<ReplayMarker['kind'], string> = {
  tarefa: '#2563eb',
  concluiu: '#059669',
  desistiu: '#e11d48',
  dificuldade: '#d97706',
  ia: '#7c3aed',
  sem_efeito: '#dc2626',
  tela: '#64748b'
};

export const fmtClock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

export const fmtBytes = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export type DownloadItem = { title: string; subtitle: string; started: number; chunks: RecordingChunk[]; markers: ReplayMarker[]; tasks?: TaskSegment[] };

let fileAssets: Promise<{ js: string; css: string }> | null = null;
function loadFileAssets() {
  if (!fileAssets)
    fileAssets = Promise.all([fetch('/sdk/rrweb-replay.min.js').then((r) => r.text()), fetch('/sdk/rrweb-replay.css').then((r) => r.text())]).then(([js, css]) => ({ js, css }));
  return fileAssets;
}

const safeJson = (v: any) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

/**
 * Arquivo HTML que toca a(s) gravação(ões) em qualquer navegador, sem internet e sem o UX Test Lab.
 * Os dados vão comprimidos dentro do arquivo e são abertos só na hora de assistir.
 */
export async function buildReplayFile(heading: string, items: DownloadItem[]): Promise<string> {
  const { js, css } = await loadFileAssets();
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as any)[c]);
  return `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(heading)}</title>
<style>${css}
*{box-sizing:border-box}body{margin:0;font-family:system-ui,Segoe UI,Arial,sans-serif;background:#f1f5f9;color:#0f172a}
header{padding:16px 24px;background:#fff;border-bottom:1px solid #e2e8f0}header h1{font-size:16px;margin:0}header p{margin:4px 0 0;font-size:12px;color:#64748b}
.wrap{display:flex;gap:16px;padding:16px 24px;align-items:flex-start}
.list{width:260px;flex:none;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden}
.list button{display:block;width:100%;text-align:left;padding:10px 12px;border:0;border-bottom:1px solid #f1f5f9;background:#fff;cursor:pointer;font-size:13px}
.list button.on{background:#eff6ff;color:#1d4ed8;font-weight:600}.list small{display:block;color:#64748b;font-weight:400;margin-top:2px}
.main{flex:1;min-width:0}.stage{background:#0f172a;border-radius:12px;overflow:hidden;display:flex;justify-content:center;align-items:flex-start;position:relative}
.ctrl{display:flex;align-items:center;gap:10px;margin-top:10px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:10px 12px}
.ctrl button{border:1px solid #cbd5e1;background:#fff;border-radius:8px;padding:6px 10px;font-size:13px;cursor:pointer}.ctrl button.on{background:#2563eb;color:#fff;border-color:#2563eb}
.bar{position:relative;flex:1;height:22px}.bar input{width:100%;margin:0;position:absolute;top:4px}.bar i{position:absolute;top:0;width:3px;height:8px;border-radius:2px}
.time{font-variant-numeric:tabular-nums;font-size:12px;color:#475569;white-space:nowrap}
.marks{margin-top:10px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:8px}.marks button{display:flex;gap:8px;width:100%;text-align:left;border:0;background:none;padding:6px 8px;border-radius:8px;cursor:pointer;font-size:13px}
.marks button:hover{background:#f8fafc}.marks b{font-variant-numeric:tabular-nums;color:#64748b;font-weight:500}.dot{width:8px;height:8px;border-radius:4px;margin-top:5px;flex:none}
.msg{color:#cbd5e1;padding:60px 20px;font-size:14px}
.tl{position:relative;height:74px;margin-top:8px}.track{position:absolute;left:0;right:0;top:34px;height:12px;border-radius:99px;background:#f1f5f9;overflow:hidden}
.band{position:absolute;top:0;bottom:0;opacity:.3}.prog{position:absolute;top:0;bottom:0;left:0;background:rgba(37,99,235,.8)}
.flag{position:absolute;top:0;transform:translateX(-50%);z-index:3}.flag button{width:24px;height:24px;border-radius:12px;border:2px solid #fff;color:#fff;font-size:13px;line-height:18px;cursor:pointer;padding:0;box-shadow:0 1px 3px rgba(0,0,0,.2)}
.flag .tip{display:none;position:absolute;bottom:calc(100% + 6px);left:50%;transform:translateX(-50%);width:240px;background:#0f172a;color:#fff;font-size:12px;border-radius:10px;padding:9px;text-align:left}
.flag:hover .tip,.flag button:focus+.tip{display:block}.tip small{display:block;color:#cbd5e1;margin-top:3px}
.tlab{position:absolute;top:58px;font-size:11px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 2px}
.tick{position:absolute;top:50px;width:3px;height:8px;border-radius:2px}
.seek2{position:absolute;left:0;right:0;top:30px;width:100%;height:20px;opacity:0;cursor:pointer;z-index:2;margin:0}
.chip{position:absolute;top:12px;left:12px;background:rgba(255,255,255,.95);border:1px solid #e2e8f0;border-radius:10px;padding:7px 11px;font-size:12px;max-width:60%;pointer-events:none;display:none}
.chip b{display:block;font-size:10px;text-transform:uppercase;letter-spacing:.04em}
.done{position:absolute;inset:0;display:none;align-items:center;justify-content:center;background:rgba(15,23,42,.4);pointer-events:none}
.done div{background:#fff;border-radius:16px;padding:20px 26px;text-align:center;max-width:320px;font-size:13px;color:#475569}.done strong{display:block;font-size:16px;color:#0f172a;margin:6px 0 2px}
.tasks{margin-top:10px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:10px;display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:8px}
.task{border:1px solid #e2e8f0;border-radius:10px;padding:10px;font-size:13px}.task.on{border-color:#93c5fd;background:#eff6ff}.task h4{margin:0;font-size:14px}.task p{margin:3px 0 0;color:#64748b;font-size:12px}
.steps{margin-top:6px;display:flex;flex-wrap:wrap;gap:4px}.steps span{font-size:11px;border:1px solid #e2e8f0;border-radius:6px;padding:1px 6px;color:#475569}.steps span.ok{background:#ecfdf5;border-color:#a7f3d0;color:#065f46}.steps span.miss{border-style:dashed;color:#94a3b8}
.tk a{font-size:11px;font-weight:600;margin-right:10px;cursor:pointer;color:#2563eb;text-decoration:none}
</style></head><body>
<header><h1>${esc(heading)}</h1><p>Gravação exportada do UX Test Lab. O que os participantes digitaram aparece mascarado. Abre sem internet; imagens do protótipo carregam do site original quando há conexão.</p></header>
<div class="wrap">${items.length > 1 ? '<div class="list" id="list"></div>' : ''}<div class="main"><div class="stage" id="stage"><div class="msg">Abrindo a gravação…</div></div>
<div class="ctrl"><button id="play">▶ Reproduzir</button><div style="flex:1"></div><span class="time" id="time">00:00 / 00:00</span>
<button data-s="1" class="on">1x</button><button data-s="2">2x</button><button data-s="4">4x</button><label style="font-size:12px;color:#475569;white-space:nowrap"><input type="checkbox" id="skip" checked> pular pausas</label></div>
<div class="ctrl" style="display:block"><div class="tl" id="tl"><div class="track" id="track"><div class="prog" id="prog"></div></div><input class="seek2" id="seek" type="range" min="0" max="1000" value="0"></div></div>
<div class="tasks" id="tasks"></div>
<div class="marks" id="marks"></div></div></div>
<script>${js.replace(/<\/script/gi, '<\\/script')}</script>
<script>
var ITEMS=${safeJson(items)};
var COLORS=${safeJson(MARKER_COLOR)};
function gunzip(b64){var bin=atob(b64),u=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);return new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream('gzip'))).text();}
function clock(ms){var s=Math.max(0,Math.round(ms/1000));return String(Math.floor(s/60)).padStart(2,'0')+':'+String(s%60).padStart(2,'0');}
var rp=null,speed=1,total=0,start=0,playing=false,raf=0,cur=0;
function el(id){return document.getElementById(id);}
function fit(){if(!rp)return;var w=rp.wrapper,f=rp.iframe;var W=el('stage').clientWidth;var fw=parseFloat(f.width)||f.clientWidth||1280,fh=parseFloat(f.height)||f.clientHeight||800;var k=Math.min(1,W/fw);w.style.transform='scale('+k+')';w.style.transformOrigin='top left';el('stage').style.height=Math.round(fh*k)+'px';el('stage').style.justifyContent=k<1?'flex-start':'center';}
function tick(){if(rp){var t=rp.getCurrentTime();el('seek').value=total?Math.round(t/total*1000):0;el('time').textContent=clock(t)+' / '+clock(total);el('prog').style.width=(total?Math.min(100,t/total*100):0)+'%';showTask(t);if(t>=total-50&&playing){playing=false;el('play').textContent='▶ Reproduzir';}}raf=requestAnimationFrame(tick);}
async function open(i){cur=i;if(rp){try{rp.pause();rp.destroy&&rp.destroy();}catch(e){}rp=null;}playing=false;el('play').textContent='▶ Reproduzir';
document.querySelectorAll('#list button').forEach(function(b,j){b.className=j===i?'on':'';});
var st=el('stage');st.innerHTML='<div class="msg">Abrindo a gravação…</div>';
try{var it=ITEMS[i];var parts=await Promise.all(it.chunks.map(function(c){return gunzip(c.data).then(JSON.parse);}));var evs=[].concat.apply([],parts).sort(function(a,b){return a.timestamp-b.timestamp;});
if(evs.length<2){st.innerHTML='<div class="msg">Gravação sem conteúdo.</div>';return;}
st.innerHTML='';var chip=document.createElement('div');chip.className='chip';chip.id='chip';var dn=document.createElement('div');dn.className='done';dn.id='done';rp=new rrwebReplay.Replayer(evs,{root:st,skipInactive:el('skip').checked,showWarning:false,mouseTail:{strokeStyle:'rgba(37,99,235,.6)',lineWidth:3}});
st.appendChild(chip);st.appendChild(dn);rp.on('resize',function(){setTimeout(fit,0);});start=evs[0].timestamp;total=rp.getMetaData().totalTime;rp.setConfig({speed:speed});setTimeout(fit,50);rp.pause(0);
var tl=el('tl');tl.querySelectorAll('.flag,.tlab,.tick,.band').forEach(function(x){x.remove();});renderTasks(it);var mk=el('marks');mk.innerHTML=it.markers.length?'':'<div style="font-size:13px;color:#64748b;padding:6px 8px">Sem marcadores.</div>';
it.markers.forEach(function(m){var off=m.t-start;if(off<0||off>total)return;if(m.kind!=='tarefa'&&m.kind!=='concluiu'&&m.kind!=='desistiu'){var tk=document.createElement('span');tk.className='tick';tk.style.left=(off/total*100)+'%';tk.style.background=COLORS[m.kind]||'#64748b';tk.title=clock(off)+' · '+m.label;tl.appendChild(tk);}
var b=document.createElement('button');b.innerHTML='<span class="dot" style="background:'+(COLORS[m.kind]||'#64748b')+'"></span><b>'+clock(off)+'</b><span></span>';b.lastChild.textContent=m.label;b.onclick=function(){rp.pause(off);if(playing)rp.play(off);};mk.appendChild(b);});
}catch(e){st.innerHTML='<div class="msg">Não foi possível abrir: '+String(e&&e.message)+'</div>';}}
var TC=${safeJson(TASK_COLORS)};var TASKS=[];
function esc(x){return String(x).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
function renderTasks(it){TASKS=it.tasks||[];var tl=el('tl'),track=el('track');track.querySelectorAll('.band').forEach(function(x){x.remove();});var box=el('tasks');box.innerHTML='';box.style.display=TASKS.length?'grid':'none';
TASKS.forEach(function(t){var c=TC[t.index%TC.length];var a=Math.max(0,t.start-start),b=Math.min(total,(t.end==null?start+total:t.end)-start);
if(b>a){var bd=document.createElement('div');bd.className='band';bd.style.left=(a/total*100)+'%';bd.style.width=((b-a)/total*100)+'%';bd.style.background=c;track.insertBefore(bd,el('prog'));
var lb=document.createElement('div');lb.className='tlab';lb.style.left=(a/total*100)+'%';lb.style.width=((b-a)/total*100)+'%';lb.style.color=c;lb.textContent='T'+(t.index+1)+' · '+t.title;lb.title='Tarefa '+(t.index+1)+': '+t.title;tl.appendChild(lb);}
if(t.end!=null){var off=t.end-start;var ok=t.outcome==='success';var fl=document.createElement('div');fl.className='flag';fl.style.left=Math.min(100,off/total*100)+'%';
fl.innerHTML='<button style="background:'+(ok?'#10b981':'#f43f5e')+'" aria-label="Fim da tarefa '+(t.index+1)+'">'+(ok?'✓':'✕')+'</button><div class="tip"><b>'+(ok?'Aqui termina a Tarefa ':'Aqui a pessoa desistiu da Tarefa ')+(t.index+1)+'</b><small>'+esc(t.title)+'</small><small>'+(ok?'Concluída com sucesso':'Não concluída')+' em '+clock(off)+' · durou '+clock(t.end-t.start)+'</small></div>';
fl.firstChild.onclick=function(){go(Math.max(0,off-2500));};tl.appendChild(fl);}
var card=document.createElement('div');card.className='task';card.id='task'+t.index;
var steps=(t.steps||[]).map(function(s){return '<span class="'+(s.reachedAt==null?'miss':'')+'" data-t="'+(s.reachedAt==null?'':s.reachedAt)+'">'+esc(s.name)+'</span>';}).join('<span style="border:0;padding:0;color:#cbd5e1">→</span>');
card.innerHTML='<h4><span style="display:inline-block;width:20px;height:20px;border-radius:10px;background:'+c+';color:#fff;text-align:center;font-size:12px;line-height:20px;margin-right:6px">'+(t.index+1)+'</span>'+esc(t.title)+' <small style="font-weight:600;color:'+(t.outcome==='success'?'#047857':t.outcome==='abandon'?'#be123c':'#64748b')+'">· '+(t.outcome==='success'?'Concluída':t.outcome==='abandon'?'Desistiu':'Não terminou')+'</small>'+(t.pathLabel?' <small style="font-weight:600;color:#6d28d9;background:#f5f3ff;padding:1px 6px;border-radius:9px">'+esc(t.pathLabel)+'</small>':'')+'</h4>'+(t.instruction?'<p>'+esc(t.instruction)+'</p>':'')+(steps?'<div class="steps">'+steps+'</div>':'')+'<div class="tk" style="margin-top:6px"><a data-go="'+(t.start-start)+'">▶ Início '+clock(t.start-start)+'</a>'+(t.end!=null?'<a data-go="'+Math.max(0,t.end-start-2500)+'" style="color:'+(t.outcome==='success'?'#047857':'#be123c')+'">'+(t.outcome==='success'?'✓':'✕')+' Fim '+clock(t.end-start)+'</a><span style="font-size:11px;color:#64748b">durou '+clock(t.end-t.start)+'</span>':'')+'</div>';
box.appendChild(card);});
box.querySelectorAll('[data-go]').forEach(function(a){a.onclick=function(){go(Number(a.getAttribute('data-go')));};});}
function go(t){if(!rp)return;if(playing)rp.play(t);else rp.pause(t);}
function showTask(t){var now=start+t,cur=null,done=null;TASKS.forEach(function(k){if(now>=k.start&&(k.end==null||now<k.end))cur=k;if(k.end!=null&&now>=k.end&&now-k.end<=3000)done=k;});
var chip=el('chip'),dn=el('done');if(!chip||!dn)return;
if(done){dn.style.display='flex';var ok=done.outcome==='success';dn.innerHTML='<div><span style="font-size:34px;color:'+(ok?'#10b981':'#f43f5e')+'">'+(ok?'✓':'✕')+'</span><strong>'+(ok?'Tarefa '+(done.index+1)+' concluída':'Desistiu da Tarefa '+(done.index+1))+'</strong>'+esc(done.title)+'<br><small>'+clock(done.end-start)+' na gravação · durou '+clock(done.end-done.start)+'</small></div>';chip.style.display='none';}
else{dn.style.display='none';if(cur){chip.style.display='block';chip.innerHTML='<b style="color:'+TC[cur.index%TC.length]+'">Tarefa '+(cur.index+1)+' de '+TASKS.length+'</b>'+esc(cur.title);}else chip.style.display='none';}
TASKS.forEach(function(k){var c=el('task'+k.index);if(c)c.className='task'+(cur&&cur.index===k.index?' on':'');});
document.querySelectorAll('.steps span[data-t]').forEach(function(s){var v=s.getAttribute('data-t');if(v){s.className=Number(v)<=now?'ok':'';}});}
el('play').onclick=function(){if(!rp)return;if(playing){rp.pause();playing=false;this.textContent='▶ Reproduzir';}else{var t=rp.getCurrentTime();rp.play(t>=total-50?0:t);playing=true;this.textContent='❚❚ Pausar';}};
el('seek').oninput=function(){if(!rp)return;var t=this.value/1000*total;if(playing)rp.play(t);else rp.pause(t);};
document.querySelectorAll('[data-s]').forEach(function(b){b.onclick=function(){speed=Number(b.dataset.s);document.querySelectorAll('[data-s]').forEach(function(x){x.className=x===b?'on':'';});if(rp)rp.setConfig({speed:speed});};});
el('skip').onchange=function(){if(rp)rp.setConfig({skipInactive:this.checked});};
window.addEventListener('resize',fit);
if(el('list')){ITEMS.forEach(function(it,i){var b=document.createElement('button');b.textContent=it.title;var s=document.createElement('small');s.textContent=it.subtitle;b.appendChild(s);b.onclick=function(){open(i);};el('list').appendChild(b);});}
open(0);tick();
</script></body></html>`;
}

export function downloadText(fileName: string, text: string, type = 'text/html') {
  const blob = new Blob([text], { type: `${type};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export const fileSlug = (s: string) =>
  String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 50) || 'gravacao';
