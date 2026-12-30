#!/usr/bin/env node
// Conferência rápida do proxy de protótipos (rodar depois de cada deploy).
// Uso: node scripts/check-proxy.mjs https://ux-test-lab.onrender.com https://seu-prototipo.figma.site [outros links...]
// Verifica, para cada link: a checagem de link, o HTML com o SDK e o script de proxy injetados,
// os arquivos do protótipo servidos pelo caminho /__uxp (sem cookie), e os scripts do SDK no ar.
const [base, ...protos] = process.argv.slice(2);
if (!base || !protos.length) {
  console.error('Uso: node scripts/check-proxy.mjs <endereço do UX Test Lab> <link do protótipo> [...]');
  process.exit(2);
}
let failed = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? '  ✔' : '  ✘'} ${msg}`);
  if (!cond) failed++;
};

for (const f of ['/sdk/uxlab-runtime-sdk.js', '/sdk/uxlab-proxy-patch.js', '/sdk/rrweb-record.min.js', '/sdk/html2canvas.min.js']) {
  const r = await fetch(base + f);
  const t = await r.text();
  ok(r.ok && !/^\s*<!doctype html/i.test(t), `${f} no ar`);
}

for (const proto of protos) {
  console.log(`\n${proto}`);
  const check = await (await fetch(`${base}/api/prototype-check?url=${encodeURIComponent(proto)}`)).json();
  ok(check.ok, `link no ar (${check.kind || '-'}${check.title ? `: ${check.title}` : ''}${check.message ? `: ${check.message}` : ''})`);
  const r = await fetch(`${base}/api/prototype-runtime?url=${encodeURIComponent(proto)}&mode=map`);
  const html = await r.text();
  ok(r.ok, `runtime responde ${r.status}`);
  ok(html.includes('/sdk/uxlab-proxy-patch.js'), 'script de proxy injetado');
  ok(html.includes('/sdk/uxlab-runtime-sdk.js'), 'SDK injetado');
  const origin = new URL(check.finalUrl || proto).origin;
  const prefix = `/__uxp/${encodeURIComponent(origin)}`;
  const refs = [...html.matchAll(/\s(?:src|href)\s*=\s*["']([^"']+)["']/gi)]
    .map((m) => m[1])
    .filter((u) => u.startsWith(prefix))
    .slice(0, 6);
  const leftover = [...html.matchAll(/<(?:script|link|img)\b[^>]*\s(?:src|href)\s*=\s*["'](\/(?!\/|sdk\/|__uxp\/)[^"']*)["']/gi)].map((m) => m[1]);
  ok(leftover.length === 0, `arquivos da raiz reescritos para /__uxp (${refs.length} reescritos${leftover.length ? `; sem reescrever: ${leftover.slice(0, 3).join(', ')}` : ''})`);
  for (const u of refs) {
    const a = await fetch(base + u); // sem cookie, de propósito
    const ct = a.headers.get('content-type') || '';
    const body = await a.text();
    ok(a.ok && !(/text\/html/.test(ct) && /UX Test Lab/i.test(body)), `${u.slice(prefix.length) || '/'} → ${a.status} ${ct.split(';')[0]}`);
  }
}
console.log(failed ? `\n${failed} problema(s) encontrado(s).` : '\nTudo certo.');
process.exit(failed ? 1 : 0);
