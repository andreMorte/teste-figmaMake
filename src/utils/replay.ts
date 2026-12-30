// Gravações das sessões (replay): baixar, descomprimir no navegador, marcadores e arquivo para guardar.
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

export type DownloadItem = { title: string; subtitle: string; started: number; chunks: RecordingChunk[]; markers: ReplayMarker[] };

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
</style></head><body>
<header><h1>${esc(heading)}</h1><p>Gravação exportada do UX Test Lab. O que os participantes digitaram aparece mascarado. Abre sem internet; imagens do protótipo carregam do site original quando há conexão.</p></header>
<div class="wrap">${items.length > 1 ? '<div class="list" id="list"></div>' : ''}<div class="main"><div class="stage" id="stage"><div class="msg">Abrindo a gravação…</div></div>
<div class="ctrl"><button id="play">▶ Reproduzir</button><div class="bar" id="bar"><input id="seek" type="range" min="0" max="1000" value="0"></div><span class="time" id="time">00:00 / 00:00</span>
<button data-s="1" class="on">1x</button><button data-s="2">2x</button><button data-s="4">4x</button><label style="font-size:12px;color:#475569;white-space:nowrap"><input type="checkbox" id="skip" checked> pular pausas</label></div>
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
function tick(){if(rp){var t=rp.getCurrentTime();el('seek').value=total?Math.round(t/total*1000):0;el('time').textContent=clock(t)+' / '+clock(total);if(t>=total-50&&playing){playing=false;el('play').textContent='▶ Reproduzir';}}raf=requestAnimationFrame(tick);}
async function open(i){cur=i;if(rp){try{rp.pause();rp.destroy&&rp.destroy();}catch(e){}rp=null;}playing=false;el('play').textContent='▶ Reproduzir';
document.querySelectorAll('#list button').forEach(function(b,j){b.className=j===i?'on':'';});
var st=el('stage');st.innerHTML='<div class="msg">Abrindo a gravação…</div>';
try{var it=ITEMS[i];var parts=await Promise.all(it.chunks.map(function(c){return gunzip(c.data).then(JSON.parse);}));var evs=[].concat.apply([],parts).sort(function(a,b){return a.timestamp-b.timestamp;});
if(evs.length<2){st.innerHTML='<div class="msg">Gravação sem conteúdo.</div>';return;}
st.innerHTML='';rp=new rrwebReplay.Replayer(evs,{root:st,skipInactive:el('skip').checked,showWarning:false,mouseTail:{strokeStyle:'rgba(37,99,235,.6)',lineWidth:3}});
rp.on('resize',function(){setTimeout(fit,0);});start=evs[0].timestamp;total=rp.getMetaData().totalTime;rp.setConfig({speed:speed});setTimeout(fit,50);rp.pause(0);
var bar=el('bar');bar.querySelectorAll('i').forEach(function(x){x.remove();});var mk=el('marks');mk.innerHTML=it.markers.length?'':'<div style="font-size:13px;color:#64748b;padding:6px 8px">Sem marcadores.</div>';
it.markers.forEach(function(m){var off=m.t-start;if(off<0||off>total)return;var tick=document.createElement('i');tick.style.left=(off/total*100)+'%';tick.style.background=COLORS[m.kind]||'#64748b';tick.title=m.label;bar.appendChild(tick);
var b=document.createElement('button');b.innerHTML='<span class="dot" style="background:'+(COLORS[m.kind]||'#64748b')+'"></span><b>'+clock(off)+'</b><span></span>';b.lastChild.textContent=m.label;b.onclick=function(){rp.pause(off);if(playing)rp.play(off);};mk.appendChild(b);});
}catch(e){st.innerHTML='<div class="msg">Não foi possível abrir: '+String(e&&e.message)+'</div>';}}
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
