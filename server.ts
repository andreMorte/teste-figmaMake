import express from 'express';
import path from 'path';
import fs from 'fs';
import JSZip from 'jszip';
import { createServer as createViteServer } from 'vite';
import { Pool } from 'pg';
import { collectQualitative, hashInput, analyzeQualitative, aiEngine, aiStatus, aiText, QualResult } from './qualitative';
import { registerVisualRoutes } from './visual';
import { registerRecordingRoutes } from './recordings';
import { createAuth, defaultSettings, Settings, Role } from './auth';
import { buildJourneys, journeyBrief, journeyInterest, localJourneyQuestions } from './src/utils/journey';

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Render/hosts behind proxies: respeita X-Forwarded-Proto/Host para gerar links corretos
app.set('trust proxy', true);

// Snapshots (PNG base64) excedem o limite padrão de 100kb
app.use(express.json({ limit: '20mb' }));

// =========================================================================
// PERSISTÊNCIA EM DISCO (JSON) — os dados sobrevivem a reinícios/deploys
// =========================================================================
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SNAPSHOTS_FILE = path.join(DATA_DIR, 'snapshots.json');
let saveTimer: NodeJS.Timeout | null = null;
let saving: Promise<void> = Promise.resolve();

// Se DATABASE_URL existir (ex.: Neon/Supabase grátis), os dados vão para o Postgres.
// Necessário no plano Free do Render, onde o disco é apagado a cada reinício/hibernação.
const DATABASE_URL = process.env.DATABASE_URL || '';
const pool = DATABASE_URL
  ? new Pool({
      connectionString: DATABASE_URL,
      ssl: /sslmode=disable/.test(DATABASE_URL) ? false : { rejectUnauthorized: false },
      max: 3
    })
  : null;
const persistedSnapshotIds = new Set<string>();

function writeJsonAtomic(file: string, data: unknown) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
}

// liberação de recursos para o perfil básico (painel do admin)
let serverSettings: Settings = defaultSettings();

function buildDbPayload() {
  return {
    settings: serverSettings,
    savedAt: new Date().toISOString(),
    tests: serverTestsStore,
    participants: serverParticipantsStore,
    sessions: serverSessionsStore,
    events: serverEventsStore,
    susResponses: serverSusResponsesStore,
    verifications: recentVerifications,
    aiAnalyses: serverAiAnalysesStore
  };
}

async function saveToPostgres() {
  if (!pool) return;
  await pool.query(
    `INSERT INTO uxlab_store (key, value, updated_at) VALUES ('db', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify(buildDbPayload())]
  );
  // Snapshots: cada um em sua linha (imagens grandes); sincroniza só o que mudou
  const currentIds = new Set(serverSnapshotsStore.map((sn) => sn.snapshotId));
  const removed = [...persistedSnapshotIds].filter((id) => !currentIds.has(id));
  if (removed.length > 0) {
    await pool.query('DELETE FROM uxlab_snapshots WHERE snapshot_id = ANY($1)', [removed]);
    removed.forEach((id) => persistedSnapshotIds.delete(id));
  }
  for (const sn of serverSnapshotsStore) {
    if (persistedSnapshotIds.has(sn.snapshotId)) continue;
    await pool.query(
      `INSERT INTO uxlab_snapshots (snapshot_id, test_id, data, created_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (snapshot_id) DO UPDATE SET data = EXCLUDED.data`,
      [sn.snapshotId, sn.testId || null, JSON.stringify(sn)]
    );
    persistedSnapshotIds.add(sn.snapshotId);
  }
}

function saveToDisk() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeJsonAtomic(DB_FILE, buildDbPayload());
  writeJsonAtomic(SNAPSHOTS_FILE, serverSnapshotsStore);
}

function saveDataNow(): Promise<void> {
  saving = saving
    .then(async () => {
      if (pool) await saveToPostgres();
      else saveToDisk();
    })
    .catch((err) => console.error('[Persistence] Falha ao salvar dados:', err));
  return saving;
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveDataNow();
  }, 500);
}


// ---------------------------------------------------------------------------
// Cenários "vazios" (transição/carregamento): sem título próprio, sem botões, sem campos e
// sem print. Ex.: "Versao B - Jornada de Empréstimo 0.1" (título da aba) que pisca entre telas.
// Eles não podem entrar no caminho esperado: viram fim falso de tarefa.
// ---------------------------------------------------------------------------
function isEmptyScene(m: any) {
  return !!m && !m.dialog && !m.thumbnail && !(m.actions || []).length && !(m.inputs || []).length;
}
function emptySceneIds(test: any): Set<string> {
  return new Set([...(test?.ignoredScreens || []), ...(test?.screenMap || []).filter(isEmptyScene).map((m: any) => m.screenId)]);
}
function cleanTestPaths(test: any) {
  const empty = emptySceneIds(test);
  if (!test || empty.size === 0) return test;
  test.ignoredScreens = [...empty]; // lembra os ids para limpar eventos e caminhos reais depois
  test.screenMap = (test.screenMap || []).filter((m: any) => !empty.has(m.screenId));
  (test.tasks || []).forEach((task: any) => {
    const steps = (task.expectedPathDetails && task.expectedPathDetails.length === (task.expectedPath || []).length
      ? task.expectedPathDetails
      : (task.expectedPath || []).map((id: string) => ({ screenId: id }))) as any[];
    const kept: any[] = [];
    let carry: string | undefined;
    for (const st of steps) {
      if (empty.has(st.screenId)) {
        carry = carry || st.trigger; // o clique que levou à transição vale para a próxima tela real
        continue;
      }
      if (kept.length && kept[kept.length - 1].screenId === st.screenId) continue;
      kept.push(carry && !st.trigger ? { ...st, trigger: carry } : st);
      carry = undefined;
    }
    task.expectedPath = kept.map((k) => k.screenId);
    if (task.expectedPathDetails) task.expectedPathDetails = kept.filter((k) => k.screenName !== undefined || k.trigger !== undefined);
    // caminhos alternativos: mesma limpeza das telas de transição
    if (Array.isArray(task.alternativePaths)) {
      task.alternativePaths = task.alternativePaths.map((p: any) => {
        const out: any[] = [];
        let c: string | undefined;
        for (const st of p.steps || []) {
          if (empty.has(st.screenId)) {
            c = c || st.trigger;
            continue;
          }
          if (out.length && out[out.length - 1].screenId === st.screenId) continue;
          out.push(c && !st.trigger ? { ...st, trigger: c } : st);
          c = undefined;
        }
        return { ...p, steps: out };
      });
    }
  });
  return test;
}

function replaceArray(target: any[], source: unknown) {
  if (!Array.isArray(source)) return;
  target.splice(0, target.length, ...source);
}

function applyDb(db: any) {
  replaceArray(serverTestsStore, db.tests);
  serverTestsStore.forEach(cleanTestPaths);
  replaceArray(serverParticipantsStore, db.participants);
  replaceArray(serverSessionsStore, db.sessions);
  replaceArray(serverEventsStore, db.events);
  replaceArray(serverSusResponsesStore, db.susResponses);
  replaceArray(recentVerifications, db.verifications);
  replaceArray(serverAiAnalysesStore, db.aiAnalyses);
  if (db.settings && typeof db.settings === 'object') serverSettings = { ...defaultSettings(), ...db.settings, basicFeatures: { ...defaultSettings().basicFeatures, ...(db.settings.basicFeatures || {}) } };
}

async function loadData() {
  try {
    if (pool) {
      await pool.query(`CREATE TABLE IF NOT EXISTS uxlab_store (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz DEFAULT now())`);
      await pool.query(`CREATE TABLE IF NOT EXISTS uxlab_snapshots (snapshot_id text PRIMARY KEY, test_id text, data jsonb NOT NULL, created_at timestamptz DEFAULT now())`);
      const r = await pool.query(`SELECT value FROM uxlab_store WHERE key = 'db'`);
      if (r.rows[0]) applyDb(r.rows[0].value);
      const snaps = await pool.query(`SELECT data FROM uxlab_snapshots ORDER BY created_at DESC LIMIT 200`);
      replaceArray(serverSnapshotsStore, snaps.rows.map((row) => row.data));
      serverSnapshotsStore.forEach((sn) => persistedSnapshotIds.add(sn.snapshotId));
      console.log(`[Persistence] Postgres: ${serverTestsStore.length} teste(s), ${serverSessionsStore.length} sessão(ões), ${serverSnapshotsStore.length} snapshot(s)`);
    } else if (fs.existsSync(DB_FILE)) {
      applyDb(JSON.parse(fs.readFileSync(DB_FILE, 'utf-8')));
      if (fs.existsSync(SNAPSHOTS_FILE)) {
        replaceArray(serverSnapshotsStore, JSON.parse(fs.readFileSync(SNAPSHOTS_FILE, 'utf-8')));
      }
      console.log(`[Persistence] Disco: ${serverTestsStore.length} teste(s), ${serverSessionsStore.length} sessão(ões) carregados de ${DB_FILE}`);
    } else {
      console.log(`[Persistence] Nenhum banco encontrado. Criando novo em ${DB_FILE}`);
    }
  } catch (err) {
    console.error('[Persistence] Falha ao carregar dados:', err);
    if (pool) throw err; // não sobrescrever o banco com dados vazios
  }
  await saveDataNow();
}

// Qualquer escrita na API agenda um salvamento em disco
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET') res.on('finish', scheduleSave);
  next();
});

// ---------------------------------------------------------------------------
// LOGIN E PERFIS. O link do participante (/run) e o SDK continuam sem login.
// ---------------------------------------------------------------------------
const auth = createAuth(
  () => serverSettings,
  (s) => {
    serverSettings = s;
    scheduleSave();
  }
);
auth.register(app);
const PUBLIC_API: [string, RegExp][] = [
  ['GET', /^\/api\/tests\/[^/]+$/], // o participante carrega o teste
  ['GET', /^\/api\/tests\/[^/]+\/slots$/],
  ['*', /^\/api\/sessions\//],
  ['POST', /^\/api\/events$/],
  ['POST', /^\/api\/sus$/],
  ['POST', /^\/api\/assist$/],
  ['POST', /^\/api\/recordings\/[^/]+\/chunks$/],
  ['POST', /^\/api\/snapshots$/],
  ['GET', /^\/api\/snapshots\/[^/]+\/image$/],
  ['GET', /^\/api\/prototype-(runtime|check)$/],
  ['GET', /^\/api\/health$/],
  ['*', /^\/api\/auth\//],
  ['*', /^\/api\/admin\//], // checa o admin na própria rota
  ['GET', /^\/api\/ai\/status$/],
  ['POST', /^\/api\/diagnostics$/]
];
const testOf = (id: string) => serverTestsStore.find((t) => t.id === id);
const sessionTest = (sid: string) => {
  const s = serverSessionsStore.find((x) => x.sessionId === sid);
  return s ? testOf(s.testId) : undefined;
};
// teste do admin (ou antigo, sem dono) não aparece para o básico
const ownedBy = (test: any, role: Role) => role === 'admin' || test?.ownerRole === 'basic';
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  const role = auth.roleOf(req);
  (req as any).uxRole = role;
  const p = req.path;
  const isPublic = PUBLIC_API.some(([m, re]) => (m === '*' || m === req.method) && re.test(p));
  // gravação: só sobe se o recurso estiver liberado para o dono do teste
  if (req.method === 'POST' && /^\/api\/recordings\/[^/]+\/chunks$/.test(p)) {
    const t = sessionTest(decodeURIComponent(p.split('/')[3])) || testOf(String(req.body?.testId || ''));
    if (t && !auth.featuresForTest(t).recording) return res.status(403).json({ error: 'Gravação não liberada' });
  }
  if (req.method === 'POST' && p === '/api/assist') {
    const t = testOf(String(req.body?.testId || ''));
    if (t && !auth.featuresForTest(t).aiHelp) return res.status(403).json({ error: 'Ajuda da IA não liberada' });
  }
  if (isPublic) return next();
  if (!role) return res.status(401).json({ error: 'Faça login para continuar' });
  if (role === 'admin') return next();
  // ---- perfil básico ----
  const feats = auth.featuresFor('basic');
  if (p.startsWith('/api/visual') && !feats.raiox) return res.status(403).json({ error: 'Raio-X não liberado para este acesso' });
  if (p.startsWith('/api/recordings')) {
    if (!feats.recording) return res.status(403).json({ error: 'Gravação não liberada para este acesso' });
    const t = req.query.testId ? testOf(String(req.query.testId)) : sessionTest(decodeURIComponent(p.split('/')[3] || ''));
    if (t && !ownedBy(t, role)) return res.status(404).json({ error: 'Não encontrado' });
  }
  const m = p.match(/^\/api\/tests\/([^/]+)(\/.*)?$/);
  if (m) {
    const t = testOf(decodeURIComponent(m[1]));
    if (t && !ownedBy(t, role)) return res.status(404).json({ error: 'Teste não encontrado' });
    if (m[2] === '/qualitative' && !feats.aiAnalysis) return res.status(403).json({ error: 'Análise com IA não liberada' });
  }
  if (req.method === 'POST' && p === '/api/tests' && req.body?.id) {
    const t = testOf(String(req.body.id).trim());
    if (t && !ownedBy(t, role)) return res.status(404).json({ error: 'Teste não encontrado' });
  }
  next();
});

function uniqueId(prefix: string) {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
}

interface VerificationRequest {
  prototypeUrl: string;
  testId: string;
  trackingId: string;
}

interface DiscoveredScript {
  url: string;
  filename: string;
  type: 'external' | 'inline' | 'preload';
  sizeBytes: number;
  status: 'scanned' | 'fetch_failed' | 'empty';
  hasUXLabRef: boolean;
  hasUXLabInit: boolean;
  matchedSnippet?: string;
}

// In-memory verification log for diagnostics
const recentVerifications: Array<{
  id: string;
  timestamp: string;
  prototypeUrl: string;
  testId: string;
  trackingId: string;
  verdict: string;
}> = [];

// Helper to normalize input URL
function normalizeUrl(rawUrl: string, reqHost: string): string {
  let trimmed = rawUrl.trim();
  if (trimmed.startsWith('/')) {
    return `http://${reqHost}${trimmed}`;
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  return trimmed;
}

// Extract script snippet safely
function getCodeContext(content: string, index: number, radius = 80): string {
  const start = Math.max(0, index - radius);
  const end = Math.min(content.length, index + radius);
  return content.substring(start, end).replace(/[\r\n]+/g, ' ');
}

// API: Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'UX Test Lab Verification Engine',
    timestamp: new Date().toISOString(),
    persistence: { mode: pool ? 'postgres' : 'disk', dataDir: pool ? undefined : DATA_DIR, tests: serverTestsStore.length, sessions: serverSessionsStore.length }
  });
});

// In-memory stores on the server to guarantee persistence across tabs, iframes and windows
const serverTestsStore: any[] = [
  {
    id: 'TEST-001',
    name: 'Avaliação de Usabilidade do Protótipo Real',
    description: 'Teste de usabilidade com medição em tempo real de cliques, tempo de execução, caminho percorrido e satisfação (SUS) no protótipo navegável.',
    researchGoal: 'Identificar gargalos de usabilidade, fricções de navegação e esforço cognitivo do usuário durante o fluxo real do protótipo.',
    productName: 'Simulador de Empréstimo com Garantia',
    researcherName: 'Equipe de UX Research',
    category: 'Mobile App / Fintech',
    status: 'Em andamento',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    prototypeUrl: 'https://evil-chess-37482794.figma.site',
    trackingId: 'UX-001',
    shareUrl: '?test=TEST-001',
    totalParticipants: 0,
    totalExecutions: 0,
    averageSusScore: 0,
    averageSuccessRate: 0,
    averageDurationSeconds: 0,
    metricConfig: {
      taskSuccessRate: true,
      completionRate: true,
      taskDuration: true,
      screenDuration: true,
      clickCount: true,
      errorClicks: true,
      backReturns: true,
      abandonmentRate: true,
      pathDeviation: true,
      mostUsedPath: true,
      idealPath: true,
      sus: true,
      nps: true,
      qualitativeComments: true,
      customQuestions: true,
      clickZoning: true
    },
    tasks: [
      {
        id: 'TASK-1',
        order: 1,
        title: 'Simular empréstimo com garantia de imóvel',
        description: 'Simula o momento em que o participante preenche o valor desejado e prazo.',
        instruction: 'Selecione o valor do empréstimo de R$ 150.000, ajuste o prazo para 120 meses e clique em "Continuar Simulação".',
        objective: 'Avaliar a facilidade e clareza do simulador inicial de crédito.',
        expectedPath: ['simulacao', 'dados-proponente'],
        successCriteria: 'Avançar para a etapa de preenchimento dos dados do proponente.',
        errorCriteria: 'Dificuldade em ajustar os campos de simulação ou abandono.'
      },
      {
        id: 'TASK-2',
        order: 2,
        title: 'Preencher dados do proponente e renda',
        description: 'Avalia a facilidade de preenchimento dos dados do participante e validação em tempo real.',
        instruction: 'Informe seus dados cadastrais, renda mensal comprovada e valor estimado do imóvel em garantia.',
        objective: 'Avaliar a fluidez do formulário com validação de dados em tempo real.',
        expectedPath: ['dados-proponente', 'revisao-proposta'],
        successCriteria: 'Chegar à tela de análise e revisão de proposta calculada.',
        errorCriteria: 'Erros repetidos em validações cadastrais ou abandono.'
      },
      {
        id: 'TASK-3',
        order: 3,
        title: 'Revisar proposta e confirmar envio',
        description: 'Avalia a revisão do Custo Efetivo Total (CET) e confirmação da solicitação.',
        instruction: 'Revise as condições da simulação calculada e confirme o envio da sua proposta de crédito.',
        objective: 'Validar a transparência dos custos da operação financeira.',
        expectedPath: ['revisao-proposta', 'proposta-enviada'],
        successCriteria: 'Visualizar a confirmação de proposta enviada com sucesso.',
        errorCriteria: 'Abandono na tela de revisão antes de confirmar a solicitação.'
      }
    ]
  },
  {
    id: 'TEST-U92DU',
    name: 'Jornada de Empréstimo com Garantia (Figma Make)',
    description: 'Avaliação de usabilidade da jornada de simulação de crédito com garantia de imóvel, preenchimento de dados cadastrais e envio de proposta.',
    researchGoal: 'Avaliar a clareza e facilidade de realização da simulação de empréstimo e envio da proposta sem dúvidas no valor das parcelas.',
    productName: 'Simulador de Crédito Imobiliário',
    researcherName: 'Ana Silva (Staff UX Researcher)',
    category: 'Mobile App / Fintech',
    status: 'Em andamento',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    prototypeUrl: 'https://evil-chess-37482794.figma.site',
    trackingId: 'UX-QK8UY',
    shareUrl: '?test=TEST-U92DU',
    totalParticipants: 0,
    totalExecutions: 0,
    averageSusScore: 0,
    averageSuccessRate: 0,
    averageDurationSeconds: 0,
    metricConfig: {
      taskSuccessRate: true,
      completionRate: true,
      taskDuration: true,
      screenDuration: true,
      clickCount: true,
      errorClicks: true,
      backReturns: true,
      abandonmentRate: true,
      pathDeviation: true,
      mostUsedPath: true,
      idealPath: true,
      sus: true,
      nps: true,
      qualitativeComments: true,
      customQuestions: true,
      clickZoning: true
    },
    customQuestions: [
      {
        id: 'CQ-1',
        question: 'Qual foi sua maior facilidade ou dificuldade ao simular o valor e prazo das parcelas?',
        type: 'open_text',
        required: true
      },
      {
        id: 'CQ-2',
        question: 'Quão clara foi a explicação sobre a taxa de juros e o Custo Efetivo Total (CET)?',
        type: 'likert_scale',
        required: true
      }
    ],
    tasks: [
      {
        id: 'TASK-1',
        order: 1,
        title: 'Simular empréstimo com garantia de imóvel',
        description: 'Simula o momento em que o participante preenche o valor desejado e prazo.',
        instruction: 'Selecione o valor do empréstimo de R$ 150.000, ajuste o prazo para 120 meses e clique em "Continuar Simulação".',
        objective: 'Avaliar a facilidade e clareza do simulador inicial de crédito.',
        expectedPath: ['simulacao', 'dados-proponente'],
        successCriteria: 'Avançar para a etapa de preenchimento dos dados do proponente.',
        errorCriteria: 'Dificuldade em ajustar os campos de simulação ou abandono.'
      },
      {
        id: 'TASK-2',
        order: 2,
        title: 'Preencher dados do proponente e renda',
        description: 'Avalia a facilidade de preenchimento dos dados do participante e validação em tempo real.',
        instruction: 'Informe seus dados cadastrais, renda mensal comprovada e valor estimado do imóvel em garantia.',
        objective: 'Avaliar a fluidez do formulário com validação de dados em tempo real.',
        expectedPath: ['dados-proponente', 'revisao-proposta'],
        successCriteria: 'Chegar à tela de análise e revisão de proposta calculada.',
        errorCriteria: 'Erros repetidos em validações cadastrais ou abandono.'
      },
      {
        id: 'TASK-3',
        order: 3,
        title: 'Revisar proposta e confirmar envio',
        description: 'Avalia a revisão do Custo Efetivo Total (CET) e confirmação da solicitação.',
        instruction: 'Revise as condições da simulação calculada e confirme o envio da sua proposta de crédito.',
        objective: 'Validar a transparência dos custos da operação financeira.',
        expectedPath: ['revisao-proposta', 'proposta-enviada'],
        successCriteria: 'Visualizar a confirmação de proposta enviada com sucesso.',
        errorCriteria: 'Abandono na tela de revisão antes de confirmar a solicitação.'
      }
    ]
  }
];

// Persistent stores for real telemetry data
const serverParticipantsStore: any[] = [];
const serverSessionsStore: any[] = [];
const serverEventsStore: any[] = [];
const serverSusResponsesStore: any[] = [];
const serverAiAnalysesStore: QualResult[] = [];

// Uma "visita" que só abriu o link (apenas SESSION_START) não conta como execução no painel
function isRealSession(s: any) {
  return s.status !== 'Em andamento' || (s.events || []).some((e: any) => e.eventType !== 'SESSION_START');
}
function realParticipantsFor(testId: string, sessions: any[]) {
  const ids = new Set(sessions.map((s) => s.participantId));
  return serverParticipantsStore.filter((p) => p.testId === testId && ids.has(p.participantId));
}

// Helper to update test aggregated counters from real telemetry
function updateTestCounters(testId: string) {
  const test = serverTestsStore.find((t) => t.id === testId);
  if (!test) return;

  const testSessions = serverSessionsStore.filter((s) => s.testId === testId && isRealSession(s));
  const testParticipants = realParticipantsFor(testId, testSessions);
  const completedSessions = testSessions.filter((s) => s.status === 'Concluído');
  const susList = serverSusResponsesStore.filter((s) => s.testId === testId);

  test.totalParticipants = testParticipants.length;
  test.totalExecutions = testSessions.length;

  if (completedSessions.length > 0) {
    const totalDuration = completedSessions.reduce((acc, s) => acc + (s.durationSeconds || 0), 0);
    test.averageDurationSeconds = Math.round(totalDuration / completedSessions.length);
  } else {
    test.averageDurationSeconds = 0;
  }

  if (testSessions.length > 0) {
    const totalSuccess = testSessions.reduce((acc, s) => acc + (s.successRate || 0), 0);
    test.averageSuccessRate = Math.round((totalSuccess / testSessions.length) * 10) / 10;
  } else {
    test.averageSuccessRate = 0;
  }

  // Todas as vagas usadas e nenhuma sessão em andamento -> teste finalizado
  const limit = Number(test.participantLimit) || 0;
  if (limit > 0 && testParticipants.length >= limit && testSessions.every((s) => s.status !== 'Em andamento')) {
    test.status = 'Finalizado';
  }

  if (susList.length > 0) {
    const sumSus = susList.reduce((acc, s) => acc + s.computedScore, 0);
    test.averageSusScore = Math.round((sumSus / susList.length) * 10) / 10;
  } else {
    test.averageSusScore = 0;
  }
}

// API: Tests Collection
app.get('/api/tests', (req, res) => {
  const role = (req as any).uxRole as Role;
  res.json(serverTestsStore.filter((t) => ownedBy(t, role)).map((t) => ({ ...t, features: auth.featuresForTest(t) })));
});

// API: Single Test by ID
app.get('/api/tests/:id', (req, res) => {
  const { id } = req.params;
  const normalizedId = id === 'TEST-8F72A' ? 'TEST-U92DU' : id;
  const found = serverTestsStore.find((t) => t.id === normalizedId || t.id === id);
  if (found) {
    return res.json({ ...found, features: auth.featuresForTest(found) });
  }
  if (serverTestsStore.length > 0) {
    return res.json(serverTestsStore[0]);
  }
  return res.status(404).json({ error: 'Test not found' });
});

// API: Create or Update Test
app.post('/api/tests', (req, res) => {
  const testData = req.body;
  if (!testData) return res.status(400).json({ error: 'Missing body' });
  delete testData.features;
  const prevOwner = serverTestsStore.find((t) => t.id === String(testData.id || '').trim())?.ownerRole;
  // o dono é quem criou; não muda depois
  testData.ownerRole = prevOwner || ((req as any).uxRole === 'basic' ? 'basic' : 'admin');
  const id = testData.id?.trim() || `TEST-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

  cleanTestPaths(testData);
  const newTest = {
    ...testData,
    id,
    shareUrl: `?test=${id}`,
    totalParticipants: 0,
    totalExecutions: 0,
    averageSusScore: 0,
    averageSuccessRate: 0,
    averageDurationSeconds: 0,
    createdAt: testData.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  const existingIdx = serverTestsStore.findIndex((t) => t.id === id);
  if (existingIdx !== -1) {
    serverTestsStore[existingIdx] = {
      ...serverTestsStore[existingIdx],
      ...newTest,
      prototypeUrl: testData.prototypeUrl || serverTestsStore[existingIdx].prototypeUrl
    };
    updateTestCounters(id);
    return res.json(serverTestsStore[existingIdx]);
  } else {
    serverTestsStore.unshift(newTest);
    return res.json(newTest);
  }
});

// API: Update Prototype URL or other fields
app.put('/api/tests/:id', (req, res) => {
  const { id } = req.params;
  const updates = req.body;
  const idx = serverTestsStore.findIndex((t) => t.id === id);
  if (idx === -1) {
    const created = {
      id,
      ...updates,
      features: undefined,
      ownerRole: (req as any).uxRole === 'basic' ? 'basic' : 'admin',
      updatedAt: new Date().toISOString()
    };
    serverTestsStore.unshift(created);
    return res.json(created);
  }
  if (updates && updates.screenMap) cleanTestPaths(updates);
  // a edição não mexe nos números do teste (participantes, médias); eles vêm das sessões
  const { totalParticipants, totalExecutions, averageSusScore, averageSuccessRate, averageDurationSeconds, createdAt, ownerRole, features, ...editable } = updates || {};
  serverTestsStore[idx] = {
    ...serverTestsStore[idx],
    ...editable,
    id,
    updatedAt: new Date().toISOString()
  };
  try {
    updateTestCounters(id);
  } catch {}
  return res.json(serverTestsStore[idx]);
});

// API: Verification History
app.get('/api/history', (req, res) => {
  res.json(recentVerifications.slice(0, 10));
});

// =========================================================================
// REAL TELEMETRY & PARTICIPATION ENDPOINTS (100% REAL DATA, ZERO MOCKS)
// =========================================================================

// 1. Start Session / Register Participant
app.post('/api/sessions/start', (req, res) => {
  const { testId, participantName, participantId, replaceSessionId } = req.body;
  if (!testId) return res.status(400).json({ error: 'testId is required' });

  // O runner cria uma sessão provisória ao carregar a página e outra ao clicar em "Iniciar".
  // Se a provisória ainda não teve nenhuma interação, ela é descartada para não poluir o painel.
  if (replaceSessionId) {
    const prevIdx = serverSessionsStore.findIndex((s) => s.sessionId === replaceSessionId && s.testId === testId);
    if (prevIdx !== -1) {
      const prev = serverSessionsStore[prevIdx];
      const hasActivity = (prev.events || []).some((e: any) => e.eventType !== 'SESSION_START');
      if (!hasActivity && prev.status === 'Em andamento') {
        serverSessionsStore.splice(prevIdx, 1);
        for (let i = serverEventsStore.length - 1; i >= 0; i--) {
          if (serverEventsStore[i].sessionId === replaceSessionId) serverEventsStore.splice(i, 1);
        }
        const prevP = serverParticipantsStore.find((p) => p.participantId === prev.participantId && p.testId === testId);
        if (prevP) {
          prevP.sessionIds = prevP.sessionIds.filter((id: string) => id !== replaceSessionId);
          prevP.totalSessions = prevP.sessionIds.length;
          if (prevP.totalSessions === 0) {
            serverParticipantsStore.splice(serverParticipantsStore.indexOf(prevP), 1);
          }
        }
      }
    }
  }

  const cleanName = (participantName || '').trim() || 'Participante';
  const now = new Date().toISOString();
  const testForLimit = serverTestsStore.find((t) => t.id === testId);

  // Deduplicate Participant: Find existing by participantId OR by matching name for this test
  let participant = serverParticipantsStore.find(
    (p) => p.testId === testId &&
           ((participantId && p.participantId === participantId) ||
            p.participantName.toLowerCase() === cleanName.toLowerCase())
  );

  if (!participant) {
    const testParticipants = serverParticipantsStore.filter((p) => p.testId === testId);
    // Limite de clientes do teste: novos nomes são recusados quando todas as vagas foram usadas
    const limit = Number(testForLimit?.participantLimit) || 0;
    if (limit > 0 && testParticipants.length >= limit) {
      return res.status(409).json({
        error: 'TEST_FULL',
        message: `Este teste já recebeu os ${limit} participantes previstos.`,
        limit,
        used: testParticipants.length
      });
    }
    const pNumber = testParticipants.reduce((max, p) => Math.max(max, p.participantNumber || 0), 0) + 1;
    const newPId = participantId?.trim() || `PARTICIPANT-${pNumber.toString().padStart(3, '0')}`;
    participant = {
      participantId: newPId,
      participantNumber: pNumber,
      participantName: cleanName,
      testId,
      firstAccess: now,
      lastAccess: now,
      sessionIds: [],
      totalSessions: 0,
      tasksCompleted: 0,
      tasksFailed: 0,
      tasksAbandoned: 0,
      totalDurationSeconds: 0,
      averageDurationSeconds: 0,
      status: 'Ativo'
    };
    serverParticipantsStore.push(participant);
  } else {
    participant.lastAccess = now;
    participant.status = 'Ativo';
  }

  // Generate new Execution / Session ID
  // ID único globalmente (antes era SESSION-001 por teste e colidia entre testes/resets)
  const newSessionId = uniqueId('SESSION');

  const test = serverTestsStore.find((t) => t.id === testId);
  const totalTasks = test?.tasks?.length || 3;

  const session = {
    sessionId: newSessionId,
    participantId: participant.participantId,
    testId,
    participantName: participant.participantName,
    participantNumber: participant.participantNumber,
    participantType: 'human',
    status: 'Em andamento',
    startTime: now,
    durationSeconds: 0,
    tasksCompleted: 0,
    totalTasks,
    successRate: 0,
    clickCount: 0,
    errorCount: 0,
    returnCount: 0,
    events: [],
    actualPaths: {}
  };

  serverSessionsStore.push(session);
  participant.sessionIds.push(newSessionId);
  participant.totalSessions = participant.sessionIds.length;

  // Record initial session event
  const startEvent = {
    eventId: `EVT-${Date.now().toString(36)}-0`,
    sessionId: newSessionId,
    participantId: participant.participantId,
    testId,
    timestamp: now,
    screen: 'inicio',
    eventType: 'SESSION_START',
    currentScreen: 'inicio'
  };
  serverEventsStore.push(startEvent);
  session.events.push(startEvent as any);

  updateTestCounters(testId);
  return res.json({ session, participant });
});

// Vagas do teste (quantos clientes já entraram e qual o próximo número)
app.get('/api/tests/:id/slots', (req, res) => {
  const test = serverTestsStore.find((t) => t.id === req.params.id);
  if (!test) return res.status(404).json({ error: 'Test not found' });
  const participants = serverParticipantsStore.filter((p) => p.testId === test.id);
  const limit = Number(test.participantLimit) || 0;
  const used = participants.length;
  return res.json({
    limit,
    used,
    nextNumber: participants.reduce((max, p) => Math.max(max, p.participantNumber || 0), 0) + 1,
    full: limit > 0 && used >= limit,
    participants: participants
      .map((p) => ({ number: p.participantNumber, name: p.participantName, status: p.status }))
      .sort((a, b) => (a.number || 0) - (b.number || 0))
  });
});

// 2. Track Event in Real-Time
app.post('/api/events', (req, res) => {
  const event = req.body;
  if (!event || !event.testId) {
    return res.status(400).json({ error: 'Invalid event data' });
  }

  const fullEvent = {
    ...event,
    eventId: event.eventId || `EVT-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 6)}`,
    timestamp: event.timestamp || new Date().toISOString()
  };

  serverEventsStore.push(fullEvent);

  const session = serverSessionsStore.find((s) => s.sessionId === event.sessionId);
  if (session) {
    session.events.push(fullEvent);
    if (event.eventType === 'CLICK') session.clickCount += 1;
    if (event.eventType === 'TASK_ERROR') session.errorCount += 1;
    if (event.eventType === 'BACK' || event.eventType === 'RETURN') session.returnCount += 1;
    updateTestCounters(session.testId);

    // Caminho real por tarefa: apenas cenários do protótipo (ignora marcadores de tarefa/questionário)
    const PATH_EVENTS = ['SCREEN_VIEW', 'CLICK', 'TASK_START', 'SCREEN_CHANGE', 'PAGE_VIEW', 'BACK', 'RETURN', 'INPUT'];
    const isScreenKey = event.currentScreen && !/^(task-|etapa-\d|figma-frame|sus|survey|end|fim|inicio|start)/.test(event.currentScreen);
    const testOfEvent = serverTestsStore.find((t) => t.id === session.testId);
    const isTransient = !!event.currentScreen && emptySceneIds(testOfEvent).has(event.currentScreen);
    if (event.taskId && PATH_EVENTS.includes(event.eventType) && isScreenKey && !isTransient) {
      if (!session.actualPaths[event.taskId]) {
        session.actualPaths[event.taskId] = [];
      }
      const currentPath = session.actualPaths[event.taskId];
      if (event.currentScreen && currentPath[currentPath.length - 1] !== event.currentScreen) {
        currentPath.push(event.currentScreen);
      }
    }
  }

  if (['CUSTOM_SURVEY_END', 'SUS_COMPLETE', 'TASK_ERROR', 'TASK_ABANDON'].includes(event.eventType)) scheduleQualitative(event.testId);
  return res.json({ success: true, eventId: fullEvent.eventId });
});

// 3. Update Task Status
app.post('/api/sessions/:sessionId/task-status', (req, res) => {
  const { sessionId } = req.params;
  const { taskId, status, elapsedSeconds } = req.body;
  const session = serverSessionsStore.find((s) => s.sessionId === sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  const participant = serverParticipantsStore.find((p) => p.participantId === session.participantId && p.testId === session.testId);

  if (status === 'COMPLETED') {
    session.tasksCompleted += 1;
    if (participant) participant.tasksCompleted += 1;
  } else if (status === 'FAILED') {
    if (participant) participant.tasksFailed += 1;
  } else if (status === 'ABANDONED') {
    if (participant) participant.tasksAbandoned += 1;
  }

  if (session.totalTasks > 0) {
    session.successRate = Math.round((session.tasksCompleted / session.totalTasks) * 1000) / 10;
  }

  const evtType = status === 'COMPLETED' ? 'TASK_SUCCESS' : status === 'FAILED' ? 'TASK_ABANDON' : 'TASK_ABANDON';
  // O runner já registra o evento de conclusão/abandono com a duração; evita duplicar
  const alreadyTracked = (session.events || []).some((e: any) => e.taskId === taskId && e.eventType === evtType);
  if (alreadyTracked) {
    updateTestCounters(session.testId);
    return res.json({ success: true, session });
  }
  const evt = {
    eventId: `EVT-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 5)}`,
    sessionId,
    participantId: session.participantId,
    testId: session.testId,
    taskId,
    timestamp: new Date().toISOString(),
    screen: session.actualPaths[taskId]?.[session.actualPaths[taskId].length - 1] || 'task',
    currentScreen: session.actualPaths[taskId]?.[session.actualPaths[taskId].length - 1] || 'task',
    eventType: evtType,
    metadata: { elapsedSeconds, status }
  };
  serverEventsStore.push(evt);
  session.events.push(evt as any);

  updateTestCounters(session.testId);
  return res.json({ success: true, session });
});

// 4. Complete Session
app.post('/api/sessions/:sessionId/complete', (req, res) => {
  const { sessionId } = req.params;
  const { durationSeconds } = req.body;
  const session = serverSessionsStore.find((s) => s.sessionId === sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  session.status = 'Concluído';
  session.endTime = new Date().toISOString();
  if (typeof durationSeconds === 'number') {
    session.durationSeconds = durationSeconds;
  } else if (session.startTime) {
    session.durationSeconds = Math.max(1, Math.round((Date.now() - new Date(session.startTime).getTime()) / 1000));
  }

  const participant = serverParticipantsStore.find((p) => p.participantId === session.participantId && p.testId === session.testId);
  if (participant) {
    participant.status = 'Concluído';
    participant.totalDurationSeconds += session.durationSeconds;
    participant.averageDurationSeconds = Math.round(participant.totalDurationSeconds / (participant.totalSessions || 1));
  }

  const endEvent = {
    eventId: `EVT-${Date.now().toString(36)}-end`,
    sessionId,
    participantId: session.participantId,
    testId: session.testId,
    timestamp: session.endTime,
    screen: 'fim',
    currentScreen: 'fim',
    eventType: 'SESSION_END'
  };
  serverEventsStore.push(endEvent);
  session.events.push(endEvent as any);

  updateTestCounters(session.testId);
  return res.json({ success: true, session });
});

// 5. Abandon Session
app.post('/api/sessions/:sessionId/abandon', (req, res) => {
  const { sessionId } = req.params;
  const session = serverSessionsStore.find((s) => s.sessionId === sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  if (session.status !== 'Em andamento') return res.json({ success: true, session });

  session.status = 'Abandonado';
  session.endTime = new Date().toISOString();
  if (session.startTime) {
    session.durationSeconds = Math.max(1, Math.round((Date.now() - new Date(session.startTime).getTime()) / 1000));
  }

  const participant = serverParticipantsStore.find((p) => p.participantId === session.participantId && p.testId === session.testId);
  if (participant) {
    participant.status = 'Abandonado';
  }

  updateTestCounters(session.testId);
  return res.json({ success: true, session });
});

// Retomada depois de F5 / queda: a mesma sessão continua (o beacon de saída tinha marcado abandono)
app.post('/api/sessions/:sessionId/resume', (req, res) => {
  const { sessionId } = req.params;
  const session = serverSessionsStore.find((s) => s.sessionId === sessionId);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  if (session.status === 'Abandonado') {
    session.status = 'Em andamento';
    session.endTime = undefined;
    const participant = serverParticipantsStore.find((p) => p.participantId === session.participantId && p.testId === session.testId);
    if (participant) participant.status = 'Em andamento';
    // desfaz o "abandono" registrado só porque a página recarregou
    for (let i = serverEventsStore.length - 1; i >= 0; i--) {
      const e = serverEventsStore[i];
      if (e.sessionId === sessionId && e.eventType === 'SESSION_ABANDON') serverEventsStore.splice(i, 1);
    }
    updateTestCounters(session.testId);
  }
  return res.json({ success: true, session: { ...session, events: undefined } });
});

// 6. Submit SUS Answers & Score
app.post('/api/sus', (req, res) => {
  const { testId, sessionId, participantId, answers } = req.body;
  if (!testId || !answers || !Array.isArray(answers) || answers.length !== 10) {
    return res.status(400).json({ error: 'Invalid SUS response. Must provide 10 answers.' });
  }

  // Brooke formula: (odd - 1) + (5 - even) * 2.5
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const val = Number(answers[i]) || 3;
    if (i % 2 === 0) {
      sum += (val - 1);
    } else {
      sum += (5 - val);
    }
  }
  const computedScore = Math.min(100, Math.max(0, Math.round(sum * 2.5 * 10) / 10));

  const responseRecord = {
    sessionId: sessionId || '',
    testId,
    participantId: participantId || '',
    answers,
    computedScore,
    submittedAt: new Date().toISOString()
  };

  serverSusResponsesStore.push(responseRecord);

  if (sessionId) {
    const session = serverSessionsStore.find((s) => s.sessionId === sessionId);
    if (session) {
      session.susScore = computedScore;
    }
  }

  updateTestCounters(testId);
  return res.json({ success: true, score: computedScore, susResponse: responseRecord });
});

// 7. Get All Results strictly calculated from real telemetry
app.get('/api/tests/:id/results', (req, res) => {
  const { id } = req.params;
  const test = serverTestsStore.find((t) => t.id === id);
  if (!test) return res.status(404).json({ error: 'Test not found' });

  const ignored = emptySceneIds(test);
  const dropTransient = (list: string[] = []) =>
    list.filter((x) => !ignored.has(x)).filter((x, i, arr) => i === 0 || arr[i - 1] !== x);
  // telas de transição não entram nos caminhos nem nas métricas (cópia: não altera o que está salvo)
  const sessions = serverSessionsStore
    .filter((s) => s.testId === id && isRealSession(s))
    .map((s) =>
      ignored.size === 0
        ? s
        : {
            ...s,
            events: (s.events || []).filter((e: any) => !(e.eventType === 'SCREEN_VIEW' && ignored.has(e.currentScreen))),
            actualPaths: Object.fromEntries(Object.entries(s.actualPaths || {}).map(([k, v]) => [k, dropTransient(v as string[])]))
          }
    );
  const participants = realParticipantsFor(id, sessions);
  const events = serverEventsStore.filter((e) => e.testId === id && !(e.eventType === 'SCREEN_VIEW' && ignored.has(e.currentScreen)));
  const susResponses = serverSusResponsesStore.filter((s) => s.testId === id);
  const snapshots = serverSnapshotsStore.filter((s) => s.testId === id);

  const completedSessions = sessions.filter((s) => s.status === 'Concluído');
  const abandonedSessions = sessions.filter((s) => s.status === 'Abandonado');
  const totalExecutions = sessions.length;
  const totalUniqueParticipants = participants.length;

  const totalClicks = events.filter((e) => e.eventType === 'CLICK').length;
  const totalErrors = events.filter((e) => e.eventType === 'TASK_ERROR').length;
  const totalReturns = events.filter((e) => e.eventType === 'BACK' || e.eventType === 'RETURN').length;

  const completionRate = totalExecutions > 0 ? Math.round((completedSessions.length / totalExecutions) * 1000) / 10 : 0;
  const abandonmentRate = totalExecutions > 0 ? Math.round((abandonedSessions.length / totalExecutions) * 1000) / 10 : 0;
  const returnRate = totalClicks > 0 ? Math.round((totalReturns / totalClicks) * 1000) / 10 : 0;

  // Task metrics calculation
  const taskMetrics = (test.tasks || []).map((t: any) => {
    const taskEvents = events.filter((e) => e.taskId === t.id);
    const taskClicks = taskEvents.filter((e) => e.eventType === 'CLICK').length;
    const taskErrors = taskEvents.filter((e) => e.eventType === 'TASK_ERROR').length;
    const taskReturns = taskEvents.filter((e) => e.eventType === 'BACK' || e.eventType === 'RETURN').length;
    const taskSuccessEvts = taskEvents.filter((e) => e.eventType === 'TASK_SUCCESS');
    const taskAbandonEvts = taskEvents.filter((e) => e.eventType === 'TASK_ABANDON');

    // Unique participants who attempted this task
    const attemptedPIds = new Set(taskEvents.map((e) => e.participantId).filter(Boolean));
    const pCount = attemptedPIds.size;

    const completedCount = taskSuccessEvts.length;
    const successRate = totalExecutions > 0 ? Math.round((completedCount / totalExecutions) * 1000) / 10 : 0;

    // Collect paths used
    const pathList: string[][] = [];
    sessions.forEach((s) => {
      if (s.actualPaths && s.actualPaths[t.id] && s.actualPaths[t.id].length > 0) {
        pathList.push(s.actualPaths[t.id]);
      }
    });

    // Frequência de caminhos
    const freqMap = new Map<string, { path: string[]; count: number }>();
    pathList.forEach((p) => {
      const key = p.join('>');
      const entry = freqMap.get(key) || { path: p, count: 0 };
      entry.count += 1;
      freqMap.set(key, entry);
    });
    const pathFrequencies = [...freqMap.values()]
      .sort((a, b) => b.count - a.count)
      .map((f) => ({ path: f.path, count: f.count, percentage: Math.round((f.count / pathList.length) * 100) }));

    // Check ideal path match
    let idealMatches = 0;
    pathList.forEach((p) => {
      if (JSON.stringify(p) === JSON.stringify(t.expectedPath)) idealMatches += 1;
    });
    const idealPathRate = pathList.length > 0 ? Math.round((idealMatches / pathList.length) * 100) : 0;

    return {
      taskId: t.id,
      title: t.title,
      participants: pCount,
      successRate,
      completionRate: successRate,
      averageTimeSeconds: totalExecutions > 0 && completedSessions.length > 0 ? Math.round(test.averageDurationSeconds / (test.tasks.length || 1)) : 0,
      medianTimeSeconds: totalExecutions > 0 && completedSessions.length > 0 ? Math.round(test.averageDurationSeconds / (test.tasks.length || 1)) : 0,
      totalClicks: taskClicks,
      errorClicks: taskErrors,
      returnsCount: taskReturns,
      abandonmentCount: taskAbandonEvts.length,
      idealPathRate,
      expectedPath: t.expectedPath || [],
      mostUsedPath: pathFrequencies[0]?.path || [],
      pathFrequencies
    };
  });

  // Funnel calculation (strictly from real sessions)
  const funnel: any[] = [];
  if (totalExecutions > 0) {
    funnel.push({
      label: 'Início do Teste',
      count: totalExecutions,
      percentage: 100,
      dropoffPercentage: 0
    });

    (test.tasks || []).forEach((t: any, idx: number) => {
      const completedThisTask = events.filter((e) => e.taskId === t.id && e.eventType === 'TASK_SUCCESS').length;
      const pct = Math.round((completedThisTask / totalExecutions) * 100);
      const prevCount = idx === 0 ? totalExecutions : funnel[idx].count;
      const dropoff = prevCount > 0 ? Math.max(0, Math.round(((prevCount - completedThisTask) / prevCount) * 100)) : 0;
      funnel.push({
        label: t.title,
        count: completedThisTask,
        percentage: pct,
        dropoffPercentage: dropoff
      });
    });

    funnel.push({
      label: 'Conclusão Total',
      count: completedSessions.length,
      percentage: Math.round((completedSessions.length / totalExecutions) * 100),
      dropoffPercentage: totalExecutions > 0 ? Math.round(((totalExecutions - completedSessions.length) / totalExecutions) * 100) : 0
    });
  }

  // SUS Result calculation (strictly from real responses)
  let susResult = null;
  if (susResponses.length > 0) {
    const avgScore = Math.round((susResponses.reduce((acc, r) => acc + r.computedScore, 0) / susResponses.length) * 10) / 10;
    const classification = avgScore >= 85 ? 'Excelente' : avgScore >= 70 ? 'Bom' : avgScore >= 50 ? 'Neutro' : avgScore >= 35 ? 'Ruim' : 'Muito ruim';

    const questionAverages = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let q = 0; q < 10; q++) {
      const qSum = susResponses.reduce((acc, r) => acc + (r.answers[q] || 3), 0);
      questionAverages[q] = Math.round((qSum / susResponses.length) * 10) / 10;
    }

    susResult = {
      averageScore: avgScore,
      classification,
      totalResponses: susResponses.length,
      questionAverages,
      scoreDistribution: [
        { range: '90-100', count: susResponses.filter((r) => r.computedScore >= 90).length },
        { range: '80-89', count: susResponses.filter((r) => r.computedScore >= 80 && r.computedScore < 90).length },
        { range: '70-79', count: susResponses.filter((r) => r.computedScore >= 70 && r.computedScore < 80).length },
        { range: '50-69', count: susResponses.filter((r) => r.computedScore >= 50 && r.computedScore < 70).length },
        { range: '0-49', count: susResponses.filter((r) => r.computedScore < 50).length }
      ],
      perceptionVsBehavior: {
        susScore: avgScore,
        successRate: test.averageSuccessRate,
        averageDuration: `${Math.floor(test.averageDurationSeconds / 60)}m ${test.averageDurationSeconds % 60}s`,
        pathDeviationRate: 0,
        discrepancyDetected: avgScore >= 70 && returnRate > 30,
        discrepancyMessage: avgScore >= 70 && returnRate > 30
          ? 'Alerta de Discrepância: Usuários avaliaram a experiência positivamente no SUS, mas a telemetria comportamental comprovou retornos e correções.'
          : 'Consistência entre satisfação declarada e fluidez comportamental.'
      }
    };
  }

  // Pontos de clique reais. Preferência: coordenadas da página inteira (pageNX/pageNY),
  // que casam com a captura de página inteira; senão, coordenadas da área visível.
  const clickEvents = events.filter((e) => e.eventType === 'CLICK' && (typeof e.normalizedX === 'number' || typeof e.x === 'number'));
  const heatmap = clickEvents.map((evt, idx) => {
    const meta = evt.metadata || {};
    const hasPage = typeof meta.pageNX === 'number' && typeof meta.pageNY === 'number';
    return {
      id: `HP-${idx + 1}`,
      screen: evt.currentScreen || evt.screen || 'tela',
      element: evt.element || 'elemento',
      taskId: evt.taskId,
      interactive: typeof meta.interactive === 'boolean' ? meta.interactive : undefined,
      pageNX: hasPage ? meta.pageNX : undefined,
      pageNY: hasPage ? meta.pageNY : undefined,
      docWidth: meta.docWidth,
      docHeight: meta.docHeight,
      elementRect: meta.elementRect,
      xPercent: Math.round((evt.normalizedX ?? 0.5) * 100),
      yPercent: Math.round((evt.normalizedY ?? 0.5) * 100),
      normalizedX: evt.normalizedX ?? 0.5,
      normalizedY: evt.normalizedY ?? 0.5,
      x: evt.x,
      y: evt.y,
      clickCount: 1,
      timestamp: evt.timestamp,
      sessionId: evt.sessionId,
      participantId: evt.participantId
    };
  });

  // Capturas sem a imagem embutida (a imagem é servida por /api/snapshots/:id/image)
  const lightSnapshots = snapshots.map(snapshotMeta);

  const screenHeatmaps: Record<string, any> = {};
  lightSnapshots.forEach((snap) => {
    const entry = screenHeatmaps[snap.screenId] || {
      screenId: snap.screenId,
      screenName: snap.screenName,
      points: heatmap.filter((p) => p.screen === snap.screenId),
      snapshots: [],
      zones: []
    };
    entry.snapshots.push(snap);
    screenHeatmaps[snap.screenId] = entry;
  });
  Object.values(screenHeatmaps).forEach((entry: any) => {
    // imagem-base: captura de participante mais recente; senão a do mapeamento
    entry.snapshots.sort((a: any, b: any) => (a.sessionId === 'MAPEAMENTO' ? 1 : 0) - (b.sessionId === 'MAPEAMENTO' ? 1 : 0) || String(b.timestamp).localeCompare(String(a.timestamp)));
    entry.snapshot = entry.snapshots[0];
    entry.totalClicks = entry.points.length;
  });

  return res.json({
    test,
    totalUniqueParticipants,
    totalExecutions,
    completionRate,
    abandonmentRate,
    returnRate,
    totalClicks,
    totalErrors,
    totalReturns,
    taskMetrics,
    susResult,
    funnel,
    heatmap,
    componentZones: [],
    screenHeatmaps,
    sessions,
    participants,
    snapshots: lightSnapshots,
    susResponses
  });
});

// Excluir teste (com participantes, sessões, eventos, SUS e capturas)
app.delete('/api/tests/:id', (req, res) => {
  const { id } = req.params;
  const idx = serverTestsStore.findIndex((t) => t.id === id);
  if (idx === -1) return res.status(404).json({ error: 'Test not found' });
  serverTestsStore.splice(idx, 1);
  const purge = (arr: any[], pred: (x: any) => boolean) => {
    for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) arr.splice(i, 1);
  };
  purge(serverParticipantsStore, (p) => p.testId === id);
  purge(serverSessionsStore, (s) => s.testId === id);
  purge(serverEventsStore, (e) => e.testId === id);
  purge(serverSusResponsesStore, (s) => s.testId === id);
  purge(serverAiAnalysesStore, (s: any) => s.testId === id);
  purge(serverSnapshotsStore, (s) => s.testId === id);
  recordingStore.deleteForTest(id).catch(() => {});
  return res.json({ success: true });
});

// 8. Reset Test Data (Empty State Testing)
app.post('/api/tests/:id/reset', (req, res) => {
  const { id } = req.params;
  for (let i = serverParticipantsStore.length - 1; i >= 0; i--) {
    if (serverParticipantsStore[i].testId === id) serverParticipantsStore.splice(i, 1);
  }
  for (let i = serverSessionsStore.length - 1; i >= 0; i--) {
    if (serverSessionsStore[i].testId === id) serverSessionsStore.splice(i, 1);
  }
  for (let i = serverEventsStore.length - 1; i >= 0; i--) {
    if (serverEventsStore[i].testId === id) serverEventsStore.splice(i, 1);
  }
  for (let i = serverSusResponsesStore.length - 1; i >= 0; i--) {
    if (serverSusResponsesStore[i].testId === id) serverSusResponsesStore.splice(i, 1);
  }
  for (let i = serverAiAnalysesStore.length - 1; i >= 0; i--) {
    if (serverAiAnalysesStore[i].testId === id) serverAiAnalysesStore.splice(i, 1);
  }
  // mantém as capturas do mapeamento (imagem-base do heatmap); apaga só as de participantes
  for (let i = serverSnapshotsStore.length - 1; i >= 0; i--) {
    if (serverSnapshotsStore[i].testId === id && serverSnapshotsStore[i].sessionId !== 'MAPEAMENTO') serverSnapshotsStore.splice(i, 1);
  }
  recordingStore.deleteForTest(id).catch(() => {});

  const test = serverTestsStore.find((t) => t.id === id);
  if (test) {
    test.totalParticipants = 0;
    test.totalExecutions = 0;
    test.averageSusScore = 0;
    test.averageSuccessRate = 0;
    test.averageDurationSeconds = 0;
  }

  return res.json({ success: true, message: `Dados do teste ${id} redefinidos com sucesso.` });
});

// ---------------------------------------------------------------------------
// Análise qualitativa por IA (respostas abertas, perguntas configuradas, dificuldades)
// Roda sozinha alguns segundos depois de chegar resposta nova e fica em cache.
// ---------------------------------------------------------------------------
const qualInFlight = new Map<string, Promise<QualResult | null>>();
const qualTimers = new Map<string, NodeJS.Timeout>();
const qualRetries = new Map<string, number>();

function qualInputFor(testId: string) {
  const test = serverTestsStore.find((t) => t.id === testId);
  if (!test) return null;
  const sessions = serverSessionsStore.filter((s) => s.testId === testId && isRealSession(s));
  const sessionIds = new Set(sessions.map((s) => s.sessionId));
  const events = serverEventsStore.filter((e) => e.testId === testId && sessionIds.has(e.sessionId));
  const sus = serverSusResponsesStore.filter((r) => r.testId === testId);
  const { items, participants } = collectQualitative(test, sessions, events, sus);
  return { test, items, participants, hash: hashInput(test, items) };
}

function runQualitative(testId: string, force = false): Promise<QualResult | null> {
  if (qualInFlight.has(testId)) return qualInFlight.get(testId)!;
  const job = (async () => {
    const input = qualInputFor(testId);
    if (!input) return null;
    const cached = serverAiAnalysesStore.find((a) => a.testId === testId);
    const engine = aiEngine() || 'local';
    if (!force && cached && cached.hash === input.hash && (cached.engine === engine || engine === 'local') && !cached.aiError) return cached;
    const out = await analyzeQualitative(input.test, input.items, input.participants);
    const result: QualResult = {
      testId,
      hash: input.hash,
      createdAt: new Date().toISOString(),
      itemsInput: input.items,
      participants: input.participants,
      ...out
    };
    const idx = serverAiAnalysesStore.findIndex((a) => a.testId === testId);
    if (idx >= 0) serverAiAnalysesStore[idx] = result;
    else serverAiAnalysesStore.push(result);
    scheduleSave();
    // IA indisponível (sobrecarga): tenta de novo sozinha mais tarde, até 3 vezes
    if (result.aiError && aiEngine()) {
      const n = (qualRetries.get(testId) || 0) + 1;
      qualRetries.set(testId, n);
      if (n <= 3) setTimeout(() => runQualitative(testId, true).catch(() => {}), n * 120000);
    } else qualRetries.delete(testId);
    return result;
  })().finally(() => qualInFlight.delete(testId));
  qualInFlight.set(testId, job);
  return job;
}

function scheduleQualitative(testId: string) {
  if (!aiEngine() || !auth.featuresForTest(serverTestsStore.find((t) => t.id === testId)).aiAnalysis) return;
  clearTimeout(qualTimers.get(testId));
  qualTimers.set(
    testId,
    setTimeout(() => {
      qualTimers.delete(testId);
      runQualitative(testId).catch((err) => console.error('[IA] análise em segundo plano falhou', err));
    }, 15000)
  );
}

// Ajuda da IA para o participante (testes não moderados).
// Recebe a tarefa e o que está na tela; devolve uma dica curta, sem fazer pelo participante.
app.post('/api/assist', async (req, res) => {
  const { testId, taskId, screenId, screenName, title, stepLabel, actions, inputs, screen, question, history, helpCount } = req.body || {};
  const test = serverTestsStore.find((t) => t.id === testId);
  if (!test) return res.status(404).json({ error: 'Test not found' });
  if (test.moderation === 'moderated') return res.status(403).json({ error: 'Teste moderado: ajuda da IA desativada' });
  const task = (test.tasks || []).find((t: any) => t.id === taskId) || (test.tasks || [])[0];
  const ignored = emptySceneIds(test);
  const steps: any[] = ((task?.expectedPathDetails?.length === task?.expectedPath?.length ? task.expectedPathDetails : (task?.expectedPath || []).map((id: string) => ({ screenId: id }))) || [])
    .filter((st: any) => !ignored.has(st.screenId));
  const nameOf = (id: string) => (test.screenMap || []).find((m: any) => m.screenId === id)?.screenName || id;
  const stepKey = (id: string, label?: string) => {
    const m = String(label || '').match(/(\d+)\s*de\s*(\d+)/) || String(id || '').match(/(\d+)-de-(\d+)/);
    return m ? `${m[1]}-${m[2]}` : '';
  };
  const curId = screen?.screenId || screenId;
  const curStep = screen?.stepLabel || stepLabel;
  let pos = steps.findIndex((st) => st.screenId === curId);
  if (pos < 0 && stepKey(curId, curStep)) pos = steps.findIndex((st) => stepKey(st.screenId) === stepKey(curId, curStep));
  const next = pos >= 0 ? steps[pos + 1] : steps[0];
  const isTaskEnd = pos >= 0 && pos === steps.length - 1;
  const nextHint = isTaskEnd
    ? 'a pessoa já está na tela final desta tarefa'
    : next
    ? `${next.trigger ? `clicar em "${next.trigger}" para ` : ''}chegar em "${nameOf(next.screenId)}"`
    : '';

  // Campos lidos da tela (sem valores digitados): rótulo, tipo, opções, obrigatório, preenchido
  const fields: any[] = Array.isArray(screen?.fields) ? screen.fields.slice(0, 30) : [];
  const fieldLines = fields.map((f) => {
    const label = String(f.label || f.placeholder || f.type || 'campo').replace(/\s*Selecione\s*$/i, '');
    const bits = [f.type === 'lista' ? 'lista de opções' : f.type];
    if (f.options?.length) bits.push(`opções: ${f.options.slice(0, 12).join(', ')}`);
    if (f.required) bits.push('obrigatório');
    if (f.locked) bits.push('bloqueado');
    if (f.invalid) bits.push('COM ERRO');
    if ('filled' in f) bits.push(f.filled ? 'já preenchido' : 'vazio');
    if (f.selected) bits.push(`selecionado: ${f.selected}`);
    if ('checked' in f) bits.push(f.checked ? 'marcado' : 'desmarcado');
    if (f.maxlength) bits.push(`máx. ${f.maxlength} caracteres`);
    if (f.min || f.max) bits.push(`faixa ${f.min || '?'}–${f.max || '?'}`);
    return `- ${label} (${bits.join('; ')})`;
  });
  const buttons: string[] = (Array.isArray(screen?.buttons) ? screen.buttons : Array.isArray(actions) ? actions : []).slice(0, 40);
  const errors: string[] = Array.isArray(screen?.errors) ? screen.errors.slice(0, 8) : [];
  const screenText = String(screen?.text || '').slice(0, 3500);
  const n = Number(helpCount) || 1;

  // ---- Respostas determinísticas (sempre baseadas no que está na tela e no mapeamento) ----
  const norm = (t: string) =>
    String(t || '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  const cleanLabel = (f: any) => String(f.label || f.placeholder || f.type || 'campo').replace(/\s*Selecione\s*$/i, '').trim();
  const exampleFor = (label: string): string => {
    const l = norm(label);
    if (/cpf|cnpj|documento/.test(l)) return 'ex.: 123.456.789-09';
    if (/celular|telefone|fone|whats/.test(l)) return 'ex.: (11) 98765-4321';
    if (/e ?mail/.test(l)) return 'ex.: maria@exemplo.com';
    if (/cep/.test(l)) return 'ex.: 01310-100';
    if (/data|nascimento/.test(l)) return 'ex.: 15/03/1985';
    if (/valor|renda|preco|salario|r \$|montante|credito/.test(l)) return 'ex.: R$ 250.000,00';
    if (/numero|n /.test(l)) return 'ex.: 120';
    if (/nome/.test(l)) return 'ex.: Maria Souza';
    if (/endereco|rua|logradouro/.test(l)) return 'ex.: Av. Paulista';
    if (/bairro/.test(l)) return 'ex.: Bela Vista';
    if (/cidade|municipio/.test(l)) return 'ex.: São Paulo';
    if (/complemento/.test(l)) return 'ex.: apto 12 (opcional se não houver)';
    if (/prazo|meses|parcela/.test(l)) return 'ex.: 120';
    return '';
  };
  const q = String(question || '');
  const wantsFill = /preench|colocar|coloco|dados|valor|campo|digit|informar|escrever|qual .*(cpf|cep|numero)/i.test(q);
  const pending = fields.filter((f) => !f.locked && (f.filled === false || (f.type === 'lista' && !f.selected) || f.invalid));
  const fillLines = (list: any[]) =>
    list.slice(0, 6).map((f) => {
      const label = cleanLabel(f);
      if (f.type === 'lista') return `- **${label}**: escolha uma opção${f.options?.length ? ` (${f.options.slice(0, 5).join(', ')}${f.options.length > 5 ? '…' : ''})` : ''}`;
      const ex = exampleFor(label);
      return `- **${label}**${ex ? `: ${ex}` : ''}`;
    });
  const nextLine = isTaskEnd
    ? 'Você já está no fim desta etapa.'
    : next?.trigger
    ? `Depois clique em **${next.trigger}**.`
    : '';
  const fallback = () => {
    if (errors.length) return `A tela mostra o aviso: “${errors[0]}”. Corrija esse ponto e tente de novo.`;
    if ((wantsFill || !next?.trigger) && pending.length) return [`Nesta tela, preencha:`, ...fillLines(pending), nextLine].filter(Boolean).join('\n');
    if (next?.trigger) return `Clique em **${next.trigger}** para ir para ${nameOf(next.screenId)}.`;
    if (wantsFill && fields.length) return [`Os campos desta tela são:`, ...fillLines(fields)].join('\n');
    if (!screen) return 'Não consegui ler a tela agora. Releia a tarefa e procure na tela uma opção relacionada a ela.';
    return `Releia a tarefa: “${task?.instruction || task?.title || ''}”. Procure nesta tela uma opção relacionada a ela.`;
  };

  if (!aiEngine()) return res.json({ answer: fallback(), engine: 'local', grounded: true });

  // ---- Checagem de veracidade: tudo o que a IA citar precisa existir na tela ----
  const allowed = norm(
    [screenText, buttons.join(' '), fields.map((f) => `${f.label || ''} ${f.placeholder || ''} ${(f.options || []).join(' ')}`).join(' '), next?.trigger || '', task?.title || '', task?.instruction || ''].join(' ')
  );
  const cited = (answer: string) => {
    const out: string[] = [];
    const re = /\*\*(.+?)\*\*|[“"]([^”"]{2,60})[”"]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(answer))) out.push((m[1] || m[2] || '').trim());
    return out;
  };
  const isExample = (t: string) => /^ex\.?:|exemplo|\d{3}\.\d{3}|@|\(\d{2}\)|r\$\s?\d/i.test(t);
  const problems = (answer: string): string[] => {
    const bad = cited(answer).filter((c) => {
      if (isExample(c)) return false;
      const n = norm(c);
      return n.length > 1 && !allowed.includes(n);
    });
    const issues = bad.map((b) => `"${b}" não existe nesta tela`);
    const navQuestion = !wantsFill && /onde|clic|cliq|como|continu|avan|comec|depois|proximo|nao sei|perdid|o que fa/i.test(norm(q));
    if (navQuestion && next?.trigger && !isTaskEnd && !norm(answer).includes(norm(next.trigger))) issues.push(`a resposta não indicou o passo correto ("${next.trigger}")`);
    return issues;
  };

  const basePrompt = `Você é o assistente de ajuda de um protótipo digital. Uma pessoa está tentando cumprir uma tarefa e pediu ajuda.
Responda em português do Brasil, falando direto com a pessoa ("você"), em linguagem simples.

REGRAS DE VERACIDADE (obrigatórias):
- Use SOMENTE as informações abaixo: tarefa, campos, botões, texto da tela e próximo passo. Elas são a única fonte de verdade.
- Nunca invente botões, campos, telas, regras, valores ou prazos. Só cite nomes que aparecem exatamente nas listas ou no texto.
- Se a pergunta pede algo que não está nas informações, diga com clareza que essa informação não aparece nesta tela e oriente o próximo passo.
- Exemplos de preenchimento são permitidos só para campos que existem, como formato fictício (ex.: CPF 123.456.789-09, celular (11) 98765-4321, CEP 01310-100, datas dd/mm/aaaa). Regras numéricas (mínimo, prazo, limite) só se estiverem no texto da tela.
- Para dúvidas de navegação, indique o próximo passo correto pelo nome exato do botão. Nunca sugira outro caminho nem menus globais (Cálculos, Produtos, Serviços, Propostas etc.).
- Não fale de "teste", "pesquisa", "métricas" nem de tarefas futuras.
- Formato: no máximo 6 linhas. Use "- " para listar campos e **negrito** apenas para nomes de botões/campos que existem.

Tarefa atual: ${task?.title || ''}${task?.instruction ? ` — ${task.instruction}` : ''}
Tela atual: ${screen?.screenName || screenName || title || curId || 'desconhecida'}${screen?.dialog ? ' (janela/modal aberta)' : ''}
Próximo passo correto: ${nextHint || 'a pessoa está fora do fluxo; ajude a voltar para o início da tarefa'}
Campos da tela:
${fieldLines.join('\n') || '- nenhum campo de preenchimento visível'}
Botões e opções clicáveis: ${buttons.join(' | ') || 'não informado'}
${errors.length ? `Avisos/erros visíveis: ${errors.join(' | ')}\n` : ''}Texto visível da tela (na ordem): ${screenText || 'não disponível (não foi possível ler a tela)'}
${Array.isArray(history) && history.length ? `Conversa anterior:\n${history.slice(-4).map((h: any) => `Pessoa: ${h.q}\nAssistente: ${h.a}`).join('\n')}\n` : ''}Pergunta da pessoa: ${q.slice(0, 400) || 'Não sei o que fazer agora.'}`;

  try {
    let { text, model } = await aiText(basePrompt, 18000, 0.2);
    let answer = text.replace(/^["“]|["”]$/g, '').trim();
    let issues = problems(answer);
    let engine = 'ia';
    if (issues.length) {
      // uma segunda tentativa, apontando o que estava errado
      const retry = await aiText(`${basePrompt}\n\nSua resposta anterior foi recusada porque: ${issues.join('; ')}. Responda de novo seguindo as regras de veracidade.`, 12000, 0.1).catch(() => null);
      if (retry) {
        const a2 = retry.text.replace(/^["“]|["”]$/g, '').trim();
        if (!problems(a2).length) {
          answer = a2;
          model = retry.model;
          issues = [];
          engine = 'ia-revisada';
        }
      }
    }
    if (issues.length) {
      console.warn('[IA] resposta descartada por citar algo fora da tela:', issues.join('; '));
      return res.json({ answer: fallback(), engine: 'local', grounded: true, discarded: issues });
    }
    return res.json({ answer: answer.slice(0, 1200), engine, model, grounded: true });
  } catch (err: any) {
    console.warn('[IA] ajuda ao participante falhou:', String(err?.message || err).slice(0, 160));
    return res.json({ answer: fallback(), engine: 'local', grounded: true });
  }
});

// Hipóteses: salvar (também em testes já criados) e avaliar com as respostas dos participantes
app.post('/api/tests/:id/hypotheses', (req, res) => {
  const test = serverTestsStore.find((t) => t.id === req.params.id);
  if (!test) return res.status(404).json({ error: 'Test not found' });
  const list = Array.isArray(req.body?.hypotheses) ? req.body.hypotheses : [];
  test.hypotheses = list
    .filter((h: any) => h && String(h.statement || '').trim())
    .slice(0, 3)
    .map((h: any) => ({
      id: String(h.id || `H-${Math.random().toString(36).slice(2, 7).toUpperCase()}`),
      statement: String(h.statement).trim().slice(0, 400),
      metric: String(h.metric || 'none'),
      op: h.op === '<=' ? '<=' : '>=',
      target: Number(h.target) || 0,
      taskId: h.taskId || undefined
    }));
  hypCache.delete(test.id);
  return res.json({ success: true, hypotheses: test.hypotheses });
});

const hypCache = new Map<string, { hash: string; result: any }>();
app.post('/api/tests/:id/hypotheses/evaluate', async (req, res) => {
  const { id } = req.params;
  const test = serverTestsStore.find((t) => t.id === id);
  if (!test) return res.status(404).json({ error: 'Test not found' });
  const measures: any[] = Array.isArray(req.body?.measures) ? req.body.measures.slice(0, 3) : [];
  const input = qualInputFor(id);
  const items = input?.items || [];
  const hash = JSON.stringify({ m: measures.map((m) => [m.id, m.statement, m.valueText, m.verdict]), i: input?.hash });
  const cached = hypCache.get(id);
  if (cached && cached.hash === hash && req.query.refresh !== '1') return res.json(cached.result);

  const local = () => ({
    engine: 'local',
    results: measures.map((m) => ({ id: m.id, stance: 'sem_evidencia', summary: '', evidence: [] }))
  });
  if (!aiEngine() || !auth.featuresForTest(serverTestsStore.find((t) => t.id === id)).aiAnalysis || items.length === 0 || measures.length === 0) {
    const result = { ...local(), noAnswers: items.length === 0 };
    hypCache.set(id, { hash, result });
    return res.json(result);
  }
  const prompt = `Você é um(a) UX Researcher avaliando hipóteses de um teste de usabilidade. Responda em português do Brasil.
Para cada hipótese, leia os números medidos e as respostas escritas dos participantes e diga se as RESPOSTAS apoiam, contradizem, são mistas ou não trazem evidência sobre a hipótese.
Regras: use só os dados abaixo; cite trechos curtos e literais das respostas como evidência (copie exatamente); não invente participantes nem falas; se não houver resposta relacionada, use "sem_evidencia".

Hipóteses e números medidos:
${measures.map((m, i) => `H${i + 1} [${m.id}]: ${m.statement}\n   Indicador: ${m.metricLabel || 'nenhum'}; meta ${m.targetText || '-'}; resultado ${m.valueText || '-'} (${m.verdict || 'sem veredito numérico'}; base ${m.base ?? '?'} participantes)`).join('\n')}

Respostas dos participantes (id, nome, origem, texto):
${items.slice(0, 120).map((it) => `[${it.id}] ${it.participantName} (${it.source}${it.taskTitle ? ' / ' + it.taskTitle : ''}${it.question ? ' / ' + it.question.slice(0, 60) : ''}): ${it.text}`).join('\n')}

Responda SOMENTE com JSON válido neste formato:
{"results":[{"id":"<id da hipótese>","stance":"apoia|contradiz|misto|sem_evidencia","summary":"1 a 2 frases: o que as respostas dizem sobre a hipótese e se combina com o número","evidence":[{"itemId":"Q1","quote":"trecho literal","supports":true}]}]}`;
  try {
    const { text, model } = await aiText(prompt, 30000, 0.2);
    const t = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '');
    const parsed = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
    const byId = new Map(items.map((it) => [it.id, it]));
    const norm = (x: string) => String(x || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const results = measures.map((m) => {
      const r = (parsed.results || []).find((x: any) => x.id === m.id) || {};
      // só mantém citações que existem de verdade nas respostas
      const evidence = (Array.isArray(r.evidence) ? r.evidence : [])
        .map((e: any) => {
          const it: any = byId.get(e.itemId);
          if (!it || !norm(it.text).includes(norm(e.quote).slice(0, 40))) return null;
          return { quote: String(e.quote).slice(0, 200), participantName: it.participantName, participantKey: it.participantKey, supports: !!e.supports };
        })
        .filter(Boolean)
        .slice(0, 4);
      const stance = ['apoia', 'contradiz', 'misto', 'sem_evidencia'].includes(r.stance) ? r.stance : 'sem_evidencia';
      return { id: m.id, stance: evidence.length || stance === 'sem_evidencia' ? stance : 'sem_evidencia', summary: String(r.summary || '').slice(0, 400), evidence };
    });
    const result = { engine: 'ia', model, results };
    hypCache.set(id, { hash, result });
    return res.json(result);
  } catch (err: any) {
    console.warn('[IA] avaliação de hipóteses falhou:', String(err?.message || err).slice(0, 160));
    return res.json({ ...local(), aiError: String(err?.message || err).slice(0, 200) });
  }
});

// Perguntas sobre o caminho: no fim das tarefas a IA lê a jornada inteira (telas, caminho
// principal x alternativos, desvios, voltas, ajuda) e acrescenta até 2 perguntas qualitativas.
const journeyQCache = new Map<string, any>();
app.post('/api/sessions/:sid/journey-questions', async (req, res) => {
  const { sid } = req.params;
  const session = serverSessionsStore.find((s) => s.sessionId === sid);
  const test = session && serverTestsStore.find((t) => t.id === session.testId);
  if (!session || !test) return res.status(404).json({ error: 'Sessão não encontrada' });
  if (!auth.featuresForTest(test).journeyQuestions) return res.json({ engine: 'off', journeys: [], questions: [] });
  if (journeyQCache.has(sid) && req.query.refresh !== '1') return res.json(journeyQCache.get(sid));
  const max = 2;
  const events = serverEventsStore.filter((e) => e.sessionId === sid);
  const journeys = buildJourneys(test, events);
  const local = localJourneyQuestions(journeys, max);
  const done = (body: any) => {
    journeyQCache.set(sid, body);
    if (journeyQCache.size > 500) journeyQCache.delete(journeyQCache.keys().next().value as string);
    return res.json(body);
  };
  const interesting = journeys.some((j) => journeyInterest(j) >= 2);
  if (!aiEngine() || !journeys.length) return done({ engine: 'local', journeys, questions: local });

  const prompt = `Você é um pesquisador de UX experiente acompanhando um teste de usabilidade de um protótipo usado por corretores de seguros.
A pessoa acabou de fazer as tarefas. Abaixo está a jornada dela em cada tarefa, comparada aos caminhos que o pesquisador mapeou (o principal e os alternativos).

${journeyBrief(test, journeys)}

Escolha de 0 a ${max} perguntas abertas para fazer AGORA à pessoa, sobre os momentos mais reveladores da jornada:
- por que escolheu um caminho alternativo ou um caminho próprio;
- o que esperava encontrar numa tela fora do caminho;
- por que voltou, hesitou, pediu ajuda ou desistiu.
${interesting ? '' : 'A jornada foi direta pelo caminho principal; só pergunte se houver algo de fato revelador (pode devolver lista vazia).\n'}
REGRAS:
- Português do Brasil, tom amigável, falando com "você", até 200 caracteres, uma pergunta por item, terminando com "?".
- Cite telas só pelos nomes exatamente como aparecem acima, entre aspas “ ”. Não invente telas, botões ou fatos.
- Perguntas abertas e neutras: não sugira a resposta, não use "não achou que…", não julgue.
- Não repita a mesma tarefa em duas perguntas, a menos que só uma tarefa tenha algo relevante.
Responda SOMENTE com JSON: {"questions":[{"taskId":"<id da tarefa>","question":"...","reason":"o fato da jornada que motivou (curto, para o pesquisador)"}]}`;
  try {
    const { text, model } = await aiText(prompt, 12000, 0.5);
    const m = text.match(/\{[\s\S]*\}/);
    const parsed = m ? JSON.parse(m[0]) : { questions: [] };
    const norm = (x: string) => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
    const known = new Set<string>();
    journeys.forEach((j) => j.visited.forEach((v) => known.add(norm(v.screenName))));
    test.tasks.forEach((t: any) => [...(t.expectedPathDetails || []), ...(t.alternativePaths || []).flatMap((p: any) => p.steps || [])].forEach((s: any) => known.add(norm(s.screenName))));
    test.tasks.forEach((t: any) => known.add(norm(t.title)));
    const taskIds = new Set(journeys.map((j) => j.taskId));
    const ok = (q: any) => {
      const question = String(q?.question || '').trim();
      if (question.length < 12 || question.length > 260 || !question.endsWith('?')) return false;
      const cited = [...question.matchAll(/[“"]([^”"]{2,80})[”"]/g)].map((x) => norm(x[1]));
      return cited.every((c) => known.has(c));
    };
    const questions = (Array.isArray(parsed.questions) ? parsed.questions : [])
      .filter(ok)
      .slice(0, max)
      .map((q: any, i: number) => ({
        id: `AI_Q${i + 1}`,
        question: String(q.question).trim(),
        reason: String(q.reason || '').slice(0, 200),
        taskId: taskIds.has(q.taskId) ? q.taskId : undefined,
        engine: 'ia'
      }));
    // a IA devolveu algo fora das regras: fica com as perguntas tiradas direto da jornada
    if (!questions.length && interesting) return done({ engine: 'local', model, journeys, questions: local });
    return done({ engine: 'ia', model, journeys, questions });
  } catch (err: any) {
    console.warn('[IA] perguntas da jornada falharam:', String(err?.message || err).slice(0, 160));
    return done({ engine: 'local', journeys, questions: local, aiError: String(err?.message || err).slice(0, 200) });
  }
});

app.get('/api/ai/status', (req, res) => {
  res.json({ engine: aiEngine(), model: process.env.GEMINI_MODEL || null, ...aiStatus });
});

app.get('/api/tests/:id/qualitative', async (req, res) => {
  const { id } = req.params;
  if (!serverTestsStore.find((t) => t.id === id)) return res.status(404).json({ error: 'Test not found' });
  try {
    const result = await runQualitative(id, req.query.refresh === '1');
    if (!result) return res.status(404).json({ error: 'Test not found' });
    return res.json({ ...result, aiConfigured: !!aiEngine() });
  } catch (err: any) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
});

// 9. EXPORT FIGMA MAKE PROJECT AS ZIP (.zip)
app.get('/api/export/figma-make/:id?', async (req, res) => {
  try {
    const testId = req.params.id || (req.query.testId as string) || 'TEST-001';
    const test = serverTestsStore.find((t) => t.id === testId) || serverTestsStore[0];

    const specificZipPath = path.join(process.cwd(), 'public', 'downloads', `figma-make-prototype-${test ? test.id : testId}.zip`);
    const defaultZipPath = path.join(process.cwd(), 'public', 'downloads', 'figma-make-prototype.zip');

    if (fs.existsSync(specificZipPath)) {
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="figma-make-prototype-${test ? test.id : testId}.zip"`);
      return res.sendFile(specificZipPath);
    }

    if (fs.existsSync(defaultZipPath)) {
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="figma-make-prototype-${test ? test.id : testId}.zip"`);
      return res.sendFile(defaultZipPath);
    }

    // Se nenhum arquivo físico existir, gerar em tempo real
    const zip = new JSZip();
    zip.file('README.md', `# Protótipo Figma Make (${test ? test.name : testId})\nInstrumentado para UX Test Lab ID: ${test ? test.id : testId}\n`);
    zip.file('package.json', JSON.stringify({ name: 'figma-make-prototype', version: '1.0.0' }, null, 2));

    const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="figma-make-prototype-${testId}.zip"`);
    return res.send(buffer);
  } catch (err: any) {
    console.error('Error generating Figma Make zip:', err);
    return res.status(500).json({ error: 'EXPORT_FAILED', message: err.message });
  }
});

// CORE VERIFICATION ENGINE: POST /api/verify
app.post('/api/verify', async (req, res) => {
  const startTime = Date.now();
  const { prototypeUrl, testId, trackingId } = req.body as VerificationRequest;

  if (!prototypeUrl || !testId || !trackingId) {
    return res.status(400).json({
      verified: false,
      verdict: 'INVALID_INPUT',
      timestamp: new Date().toISOString(),
      summaryMessage: 'Parâmetros obrigatórios ausentes. Informe prototypeUrl, testId e trackingId.',
      steps: [],
      discoveredScripts: [],
      detectedParameters: {
        testIdFound: null,
        trackingIdFound: null,
        isTestIdMatch: false,
        isTrackingIdMatch: false
      }
    });
  }

  const cleanTestId = testId.trim();
  const cleanTrackingId = trackingId.trim();
  const normalizedUrl = normalizeUrl(prototypeUrl, req.get('host') || 'localhost:3000');

  const steps: any[] = [];
  const discoveredScripts: DiscoveredScript[] = [];
  let htmlContent = '';
  let finalUrl = normalizedUrl;
  let pageTitle = '';
  let pageDescription = '';
  let contentLength = 0;

  // STEP 1: Fetch HTML & Page Reachability
  const step1Start = Date.now();
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 9000);

    const response = await fetch(normalizedUrl, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 UXTestLab-VerificationEngine/1.0',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      }
    });
    clearTimeout(timeoutId);

    finalUrl = response.url || normalizedUrl;
    contentLength = parseInt(response.headers.get('content-length') || '0', 10);
    htmlContent = await response.text();

    if (!response.ok) {
      steps.push({
        id: 'step-1-fetch',
        name: 'Passo 1: Leitura do HTML e Conectividade',
        description: `Falha na requisição HTTP: status ${response.status} (${response.statusText})`,
        status: 'error',
        latencyMs: Date.now() - step1Start,
        details: `O protótipo em ${normalizedUrl} retornou código HTTP ${response.status}. Certifique-se de que o protótipo está publicado e com acesso público.`
      });

      return res.json({
        verified: false,
        verdict: 'UNREACHABLE',
        timestamp: new Date().toISOString(),
        request: { prototypeUrl, testId: cleanTestId, trackingId: cleanTrackingId },
        summaryMessage: `Não foi possível acessar a URL do protótipo (HTTP ${response.status}).`,
        steps,
        discoveredScripts: [],
        detectedParameters: {
          testIdFound: null,
          trackingIdFound: null,
          isTestIdMatch: false,
          isTrackingIdMatch: false
        },
        remediation: {
          reason: `Servidor retornou código ${response.status}`,
          suggestedAction: 'Verifique se a URL do Figma Make foi publicada corretamente e se não exige login privado corporativo restrito.',
          codeSnippetReact: `// Certifique-se de que a URL é acessível publicamente\n// Exemplo: https://drums-baste-72876355.figma.site/`,
          codeSnippetHtml: ''
        }
      });
    }

    // Extract Title & Meta
    const titleMatch = htmlContent.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    pageTitle = titleMatch ? titleMatch[1].trim() : 'Protótipo sem título';

    const descMatch = htmlContent.match(/<meta\s+name=["']description["']\s+content=["']([\s\S]*?)["']/i);
    pageDescription = descMatch ? descMatch[1].trim() : '';

    steps.push({
      id: 'step-1-fetch',
      name: 'Passo 1: Leitura do HTML e Conectividade',
      description: 'Download do documento HTML realizado com sucesso.',
      status: 'success',
      latencyMs: Date.now() - step1Start,
      details: `Status 200 OK • Tamanho: ${(htmlContent.length / 1024).toFixed(1)} KB • Título: "${pageTitle}"`
    });
  } catch (err: any) {
    steps.push({
      id: 'step-1-fetch',
      name: 'Passo 1: Leitura do HTML e Conectividade',
      description: `Erro de conexão ao acessar a URL: ${err?.message || 'Falha de rede'}`,
      status: 'error',
      latencyMs: Date.now() - step1Start,
      details: `Não foi possível estabelecer conexão com ${normalizedUrl}. Verifique se o endereço está correto e online.`
    });

    return res.json({
      verified: false,
      verdict: 'UNREACHABLE',
      timestamp: new Date().toISOString(),
      request: { prototypeUrl, testId: cleanTestId, trackingId: cleanTrackingId },
      summaryMessage: `Falha de rede ao conectar à URL do protótipo: ${err?.message || 'Erro desconhecido'}`,
      steps,
      discoveredScripts: [],
      detectedParameters: {
        testIdFound: null,
        trackingIdFound: null,
        isTestIdMatch: false,
        isTrackingIdMatch: false
      },
      remediation: {
        reason: 'Erro de conectividade DNS/Rede ou timeout.',
        suggestedAction: 'Confirme se a URL do Figma Make está ativa no navegador.',
        codeSnippetReact: `UXLab.init({ testId: "${cleanTestId}", trackingId: "${cleanTrackingId}" });`,
        codeSnippetHtml: ''
      }
    });
  }

  // STEP 2: Extraction of Script Tags and Bundles
  const step2Start = Date.now();
  const scriptSrcUrls: string[] = [];

  // Match <script ... src="..." ...>
  const scriptRegex = /<script\b([^>]*?)>([\s\S]*?)<\/script>/gi;
  let match;
  let inlineIndex = 1;

  while ((match = scriptRegex.exec(htmlContent)) !== null) {
    const attributes = match[1] || '';
    const body = match[2] || '';

    const srcMatch = attributes.match(/src=["']([^"']+)["']/i);
    if (srcMatch && srcMatch[1]) {
      const rawSrc = srcMatch[1].trim();
      try {
        const absoluteUrl = new URL(rawSrc, finalUrl).href;
        if (!scriptSrcUrls.includes(absoluteUrl)) {
          scriptSrcUrls.push(absoluteUrl);
        }
      } catch {
        // Ignore invalid URL
      }
    } else if (body.trim().length > 0) {
      // Inline script
      discoveredScripts.push({
        url: `inline-script-${inlineIndex}.js`,
        filename: `Inline Script #${inlineIndex}`,
        type: 'inline',
        sizeBytes: Buffer.byteLength(body, 'utf-8'),
        status: 'scanned',
        hasUXLabRef: /(?:\bwindow\.UXLab\b|\bUXLab\b|uxlab-sdk|\/uxlab[\.-]|uxlab\.io)/i.test(body),
        hasUXLabInit: /UXLab\.init/i.test(body)
      });
      inlineIndex++;
    }
  }

  // Also check <link rel="modulepreload" ...> or <link rel="preload" as="script" ...>
  const preloadRegex = /<link\b[^>]*?(?:rel=["'](?:modulepreload|preload)["'][^>]*?href=["']([^"']+)["']|href=["']([^"']+)["'][^>]*?rel=["'](?:modulepreload|preload)["'])[^>]*>/gi;
  let preloadMatch;
  while ((preloadMatch = preloadRegex.exec(htmlContent)) !== null) {
    const rawHref = preloadMatch[1] || preloadMatch[2];
    if (rawHref && (rawHref.endsWith('.js') || rawHref.includes('/assets/'))) {
      try {
        const absoluteUrl = new URL(rawHref, finalUrl).href;
        if (!scriptSrcUrls.includes(absoluteUrl)) {
          scriptSrcUrls.push(absoluteUrl);
        }
      } catch {
        // Ignore
      }
    }
  }

  // Also directly check raw HTML for UXLab references in case of SSR or simple pages
  const htmlHasUXLab = /UXLab/i.test(htmlContent);
  const htmlHasUXLabInit = /UXLab\.init/i.test(htmlContent);

  // Fetch external bundles (limit to max 12 scripts)
  const scriptsToFetch = scriptSrcUrls.slice(0, 12);
  const bundleContents: Map<string, string> = new Map();

  await Promise.all(
    scriptsToFetch.map(async (scriptUrl) => {
      const urlObj = new URL(scriptUrl);
      const filename = path.basename(urlObj.pathname) || 'bundle.js';
      try {
        const scriptController = new AbortController();
        const scriptTimeout = setTimeout(() => scriptController.abort(), 6000);

        const res = await fetch(scriptUrl, {
          signal: scriptController.signal,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) UXTestLab-VerificationEngine/1.0'
          }
        });
        clearTimeout(scriptTimeout);

        if (res.ok) {
          const text = await res.text();
          // Store max 3MB per script
          const cappedText = text.length > 3000000 ? text.substring(0, 3000000) : text;
          bundleContents.set(scriptUrl, cappedText);

          const hasRef = /(?:\bwindow\.UXLab\b|\bUXLab\b|uxlab-sdk|\/uxlab[\.-]|uxlab\.io)/i.test(cappedText);
          const hasInit = /UXLab\.init/i.test(cappedText);

          let snippet = undefined;
          if (hasInit) {
            const initIdx = cappedText.indexOf('UXLab.init');
            snippet = getCodeContext(cappedText, initIdx, 70);
          }

          discoveredScripts.push({
            url: scriptUrl,
            filename,
            type: 'external',
            sizeBytes: Buffer.byteLength(cappedText, 'utf-8'),
            status: 'scanned',
            hasUXLabRef: hasRef,
            hasUXLabInit: hasInit,
            matchedSnippet: snippet
          });
        } else {
          discoveredScripts.push({
            url: scriptUrl,
            filename,
            type: 'external',
            sizeBytes: 0,
            status: 'fetch_failed',
            hasUXLabRef: false,
            hasUXLabInit: false
          });
        }
      } catch (scriptErr) {
        discoveredScripts.push({
          url: scriptUrl,
          filename,
          type: 'external',
          sizeBytes: 0,
          status: 'fetch_failed',
          hasUXLabRef: false,
          hasUXLabInit: false
        });
      }
    })
  );

  steps.push({
    id: 'step-2-bundles',
    name: 'Passo 2: Descoberta e Extração de Bundles (.js)',
    description: `Inspeção de ${discoveredScripts.length} script(s) e bundles compilados React/Figma Make.`,
    status: discoveredScripts.length > 0 ? 'success' : 'warning',
    latencyMs: Date.now() - step2Start,
    details: `Localizados ${scriptSrcUrls.length} script(s) externos e ${discoveredScripts.filter(s => s.type === 'inline').length} script(s) inline.`
  });

  // STEP 3 & 4: Search for UXLab SDK and Parameter Handshake
  const step3Start = Date.now();
  let foundSDK = false;
  let foundInit = false;
  let detectedTestId: string | null = null;
  let detectedTrackingId: string | null = null;
  let matchedLocation = '';
  let matchedSnippet = '';

  // Aggregate sources to analyze: external bundles, inline scripts, and raw HTML
  const inspectionTargets: Array<{ name: string; content: string }> = [];

  for (const [url, text] of bundleContents.entries()) {
    const filename = path.basename(new URL(url).pathname);
    inspectionTargets.push({ name: filename, content: text });
  }

  // Also include inline scripts from HTML
  const inlineScripts = discoveredScripts.filter(s => s.type === 'inline');
  if (inlineScripts.length > 0) {
    // re-extract inline scripts text for parameter detection
    const inlineRegex = /<script\b(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi;
    let inlineM;
    let idx = 1;
    while ((inlineM = inlineRegex.exec(htmlContent)) !== null) {
      if (inlineM[1] && inlineM[1].trim()) {
        inspectionTargets.push({ name: `Inline Script #${idx}`, content: inlineM[1] });
      }
      idx++;
    }
  }

  // Fallback: check full HTML
  inspectionTargets.push({ name: 'Documento HTML', content: htmlContent });

  // Pattern detection
  for (const target of inspectionTargets) {
    const isCode = target.name !== 'Documento HTML';
    const sdkRegex = isCode
      ? /(?:\bwindow\.UXLab\b|\bUXLab\b|uxlab-sdk|\/uxlab[\.-]|uxlab\.io)/i
      : /(?:<script\b[^>]*\b(?:UXLab|uxlab)[^>]*>|src=["'][^"']*uxlab[^"']*["']|<script\b[^>]*>[\s\S]*?\bUXLab\b)/i;

    if (sdkRegex.test(target.content)) {
      foundSDK = true;
    }

    if (/UXLab\.init/i.test(target.content)) {
      foundInit = true;

      // Extract parameter object around UXLab.init(...)
      // Supports: UXLab.init({ ... }) or window.UXLab.init({ ... })
      const initPattern = /UXLab\.init\s*\(\s*(\{[\s\S]*?\})\s*\)/i;
      const initMatch = target.content.match(initPattern);

      let configBlock = '';
      if (initMatch && initMatch[1]) {
        configBlock = initMatch[1];
        const matchPos = target.content.indexOf(initMatch[0]);
        matchedSnippet = getCodeContext(target.content, matchPos, 90);
        matchedLocation = target.name;
      } else {
        // Fallback: grab surrounding 150 chars around "UXLab.init"
        const pos = target.content.indexOf('UXLab.init');
        configBlock = target.content.substring(pos, pos + 250);
        matchedSnippet = getCodeContext(target.content, pos, 80);
        matchedLocation = target.name;
      }

      // Extract testId
      // Match patterns: testId: "...", "testId": '...', testId:'...'
      const testIdMatch = configBlock.match(/["']?testId["']?\s*:\s*["']([^"']+)["']/i) ||
                          target.content.match(/["']?testId["']?\s*:\s*["']([^"']+)["']/i);
      if (testIdMatch && testIdMatch[1]) {
        detectedTestId = testIdMatch[1].trim();
      }

      // Extract trackingId
      // Match patterns: trackingId: "...", "trackingId": '...', trackingId:'...'
      const trackingIdMatch = configBlock.match(/["']?trackingId["']?\s*:\s*["']([^"']+)["']/i) ||
                              target.content.match(/["']?trackingId["']?\s*:\s*["']([^"']+)["']/i);
      if (trackingIdMatch && trackingIdMatch[1]) {
        detectedTrackingId = trackingIdMatch[1].trim();
      }

      // If we found both or at least one, we can stop searching or keep best match
      if (detectedTestId || detectedTrackingId) {
        break;
      }
    }
  }

  // If UXLab.init wasn't found in standard pattern, do a fuzzy parameter scan across bundles
  if (!detectedTestId || !detectedTrackingId) {
    for (const target of inspectionTargets) {
      if (!detectedTestId) {
        const m = target.content.match(/["']?testId["']?\s*:\s*["']([^"']+)["']/i);
        if (m && m[1]) detectedTestId = m[1].trim();
      }
      if (!detectedTrackingId) {
        const m = target.content.match(/["']?trackingId["']?\s*:\s*["']([^"']+)["']/i);
        if (m && m[1]) detectedTrackingId = m[1].trim();
      }
    }
  }

  // Register STEP 3: UXLab SDK Presence
  if (foundInit) {
    steps.push({
      id: 'step-3-sdk',
      name: 'Passo 3: Busca pelo SDK do UXLab',
      description: `Chamada UXLab.init(...) detectada com sucesso em [${matchedLocation}].`,
      status: 'success',
      latencyMs: Date.now() - step3Start,
      details: `Snippet identificado: "${matchedSnippet.slice(0, 100)}..."`
    });
  } else if (foundSDK) {
    steps.push({
      id: 'step-3-sdk',
      name: 'Passo 3: Busca pelo SDK do UXLab',
      description: 'Referência ao objeto UXLab encontrada, porém a chamada UXLab.init(...) não foi localizada.',
      status: 'warning',
      latencyMs: Date.now() - step3Start,
      details: 'O script do UXLab foi carregado, mas a inicialização UXLab.init({ testId, trackingId }) não foi executada.'
    });
  } else {
    steps.push({
      id: 'step-3-sdk',
      name: 'Passo 3: Busca pelo SDK do UXLab',
      description: 'Nenhuma menção ao SDK do UXLab ou método UXLab.init(...) foi encontrada no HTML ou nos bundles JavaScript.',
      status: 'error',
      latencyMs: Date.now() - step3Start,
      details: 'O protótipo não contém a instrumentação do UXLab. É necessário adicionar o snippet no App.tsx ou index.html do Figma Make.'
    });
  }

  // Register STEP 4: Parameters Handshake
  const isTestIdMatch = detectedTestId === cleanTestId;
  const isTrackingIdMatch = detectedTrackingId === cleanTrackingId;

  const step4Status = isTestIdMatch && isTrackingIdMatch ? 'success' : 'error';
  const step4Description = isTestIdMatch && isTrackingIdMatch
    ? `Identificadores validados: testId (${cleanTestId}) e trackingId (${cleanTrackingId}) conferem perfeitamente.`
    : !foundInit
      ? 'Não foi possível validar os identificadores porque UXLab.init(...) não foi executado.'
      : `Divergência de parâmetros: testId [esperado: "${cleanTestId}", encontrado: "${detectedTestId || 'Nenhum'}"] | trackingId [esperado: "${cleanTrackingId}", encontrado: "${detectedTrackingId || 'Nenhum'}"]`;

  steps.push({
    id: 'step-4-params',
    name: 'Passo 4: Validação dos Identificadores (testId & trackingId)',
    description: step4Description,
    status: step4Status,
    latencyMs: 15,
    data: {
      expected: { testId: cleanTestId, trackingId: cleanTrackingId },
      detected: { testId: detectedTestId, trackingId: detectedTrackingId },
      isTestIdMatch,
      isTrackingIdMatch
    }
  });

  // STEP 5: Clearance Gate & Usability Link Release
  const isAllVerified = foundInit && isTestIdMatch && isTrackingIdMatch;

  let verdict: 'VERIFIED' | 'MISCONFIGURED' | 'SDK_NOT_FOUND' = 'VERIFIED';
  let summaryMessage = '';
  let usabilitySession: any = undefined;
  let remediation: any = undefined;

  const reactSnippet = `// Adicione no App.tsx do seu protótipo Figma Make:
import { useEffect } from "react";

export default function App() {
  useEffect(() => {
    // Inicialização do SDK UXLab
    if (typeof window !== "undefined") {
      window.UXLab = window.UXLab || { init: () => {} };
      UXLab.init({
        testId: "${cleanTestId}",
        trackingId: "${cleanTrackingId}"
      });
    }
  }, []);

  return (
    <div>
      {/* Seu protótipo aqui */}
    </div>
  );
}`;

  const htmlSnippet = `<!-- Adicione no index.html do protótipo -->
<script src="https://cdn.uxlab.io/v1/uxlab-sdk.js"></script>
<script>
  UXLab.init({
    testId: "${cleanTestId}",
    trackingId: "${cleanTrackingId}"
  });
</script>`;

  if (isAllVerified) {
    verdict = 'VERIFIED';
    summaryMessage = `Instrumentação validada com sucesso! O protótipo está devidamente conectado ao UXLab para o teste ${cleanTestId}.`;

    const token = `UXL-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
    // Link real do runner de participantes nesta mesma instância
    const publicBase = process.env.APP_URL && /^https?:\/\//.test(process.env.APP_URL)
      ? process.env.APP_URL.replace(/\/$/, '')
      : `${req.protocol}://${req.get('host')}`;
    const authorizedUrl = `${publicBase}/run/${encodeURIComponent(cleanTestId)}?p=${encodeURIComponent(finalUrl)}&token=${token}`;

    usabilitySession = {
      authorizedUrl,
      token,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    };

    steps.push({
      id: 'step-5-release',
      name: 'Passo 5: Liberação do Teste de Usabilidade',
      description: 'Handshake concluído! Link de teste de usabilidade liberado e ativo.',
      status: 'success',
      latencyMs: 5,
      details: `Sessão autorizada: token ${token}. O link do teste está pronto para distribuição aos participantes.`
    });
  } else if (!foundInit) {
    verdict = foundSDK ? 'MISCONFIGURED' : 'SDK_NOT_FOUND';
    summaryMessage = foundSDK
      ? 'O SDK do UXLab está presente, mas o método UXLab.init(...) com os identificadores não foi invocado.'
      : 'O SDK do UXLab não foi localizado no protótipo. O teste não pode ser liberado.';

    steps.push({
      id: 'step-5-release',
      name: 'Passo 5: Liberação do Teste de Usabilidade',
      description: 'Acesso bloqueado. A instrumentação necessária não foi encontrada no protótipo.',
      status: 'error',
      latencyMs: 5,
      details: 'Liberação do link suspensa até que o SDK seja instalado e inicializado.'
    });

    remediation = {
      reason: foundSDK ? 'Chamada UXLab.init({ testId, trackingId }) ausente' : 'SDK do UXLab não instalado no protótipo',
      suggestedAction: 'Insira o código de inicialização no componente principal (App.tsx) ou no index.html do Figma Make e publique uma nova versão.',
      codeSnippetReact: reactSnippet,
      codeSnippetHtml: htmlSnippet
    };
  } else {
    verdict = 'MISCONFIGURED';
    summaryMessage = 'A chamada UXLab.init foi encontrada, mas os valores de testId ou trackingId estão divergentes do esperado.';

    steps.push({
      id: 'step-5-release',
      name: 'Passo 5: Liberação do Teste de Usabilidade',
      description: 'Acesso bloqueado devido a divergência nos identificadores de teste/rastreamento.',
      status: 'error',
      latencyMs: 5,
      details: `Esperado: [testId=${cleanTestId}, trackingId=${cleanTrackingId}] vs Encontrado: [testId=${detectedTestId || 'N/A'}, trackingId=${detectedTrackingId || 'N/A'}].`
    });

    remediation = {
      reason: 'Divergência nos parâmetros testId ou trackingId',
      suggestedAction: 'Atualize os valores no código do protótipo para corresponderem exatamente aos parâmetros deste teste.',
      codeSnippetReact: reactSnippet,
      codeSnippetHtml: htmlSnippet
    };
  }

  // Record into history
  recentVerifications.unshift({
    id: `VER-${Date.now().toString(36)}`,
    timestamp: new Date().toISOString(),
    prototypeUrl,
    testId: cleanTestId,
    trackingId: cleanTrackingId,
    verdict
  });
  if (recentVerifications.length > 20) {
    recentVerifications.pop();
  }

  const result = {
    verified: isAllVerified,
    verdict,
    timestamp: new Date().toISOString(),
    request: {
      prototypeUrl,
      testId: cleanTestId,
      trackingId: cleanTrackingId
    },
    summaryMessage,
    steps,
    discoveredScripts,
    detectedParameters: {
      testIdFound: detectedTestId,
      trackingIdFound: detectedTrackingId,
      isTestIdMatch,
      isTrackingIdMatch,
      matchedInFile: matchedLocation || undefined,
      matchedSnippet: matchedSnippet || undefined
    },
    prototypeMetadata: {
      title: pageTitle,
      description: pageDescription,
      contentLength,
      finalUrl
    },
    usabilitySession,
    remediation
  };

  return res.json(result);
});

// In-memory snapshots store on the server
const serverSnapshotsStore: any[] = [];

function snapshotMeta(snap: any) {
  const { image, thumbnail, ...rest } = snap;
  return { ...rest, hasImage: typeof image === 'string', imageUrl: `/api/snapshots/${encodeURIComponent(snap.snapshotId)}/image` };
}

// Serve UXLab SDK files directly
app.use('/sdk', express.static(path.join(process.cwd(), 'public/sdk')));
// ---------------------------------------------------------------------------
// Raio-X × testes de usabilidade: vínculo e evidência real por tela
// ---------------------------------------------------------------------------
const hostOf = (u: string) => {
  try {
    return new URL(/^https?:/i.test(u) ? u : `https://${u}`).host.toLowerCase();
  } catch {
    return '';
  }
};
const normTxt = (t: string) =>
  String(t || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

function linkableTests(prototypeUrl: string) {
  const h = hostOf(prototypeUrl || '');
  return serverTestsStore
    .map((t) => {
      const sessions = serverSessionsStore.filter((x) => x.testId === t.id);
      const people = new Set(sessions.map((x) => x.participantId || x.sessionId)).size;
      return {
        id: t.id,
        ownerRole: t.ownerRole || 'admin',
        name: t.name,
        createdAt: t.createdAt,
        status: t.status,
        participants: people,
        tasks: (t.tasks || []).length,
        prototypeUrl: t.prototypeUrl,
        sameProto: !!h && hostOf(t.prototypeUrl || '') === h
      };
    })
    .sort((a, b) => Number(b.sameProto) - Number(a.sameProto) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

/** A tela do teste que corresponde à tela do Raio-X (pelo id da cena, pelo nome ou pelo título). */
function matchTestScreen(test: any, screen: any): string | null {
  const map: any[] = test.screenMap || [];
  if (screen.sceneId && map.some((m) => m.screenId === screen.sceneId)) return screen.sceneId;
  const names = [screen.name, screen.context?.title, screen.context?.screenName].map(normTxt).filter(Boolean);
  const hit =
    map.find((m) => names.includes(normTxt(m.screenName)) || names.includes(normTxt(m.title))) ||
    map.find((m) => m.title && names.some((n) => n.includes(normTxt(m.title)) || normTxt(m.title).includes(n)));
  if (hit) return hit.screenId;
  // sem mapeamento: procura nos eventos pelo nome da tela registrado no clique
  const ev = serverEventsStore.find((e) => e.testId === test.id && names.includes(normTxt((e.metadata as any)?.screenName)));
  return ev ? ev.currentScreen : null;
}

function screenEvidence(analysis: any, screen: any) {
  const linked: string[] = Array.isArray(analysis.linkedTests) ? analysis.linkedTests : [];
  const h = hostOf(analysis.prototypeUrl || '');
  const tests = linked.length
    ? serverTestsStore.filter((t) => linked.includes(t.id))
    : serverTestsStore.filter((t) => h && hostOf(t.prototypeUrl || '') === h).slice(0, 2);
  if (!tests.length) return null;
  const ids = new Set<string>();
  const lines: string[] = [];
  const clicks: { x: number; y: number; dead: boolean }[] = [];
  const summary: any[] = [];
  const k = (screen.imageWidth || 1) / (screen.docWidth || screen.imageWidth || 1);
  let n = 0;
  const add = (text: string) => {
    const id = `T${++n}`;
    ids.add(id);
    lines.push(`[${id}] ${text}`);
  };
  for (const t of tests) {
    const sessions = serverSessionsStore.filter((x) => x.testId === t.id);
    const sids = new Set(sessions.map((x) => x.sessionId));
    const events = serverEventsStore.filter((e) => sids.has(e.sessionId));
    const sus = serverSusResponsesStore.filter((r) => sids.has(r.sessionId));
    const { items, participants } = collectQualitative(t, sessions, events, sus);
    const sid = matchTestScreen(t, screen);
    const done = participants.filter((p) => p.status === 'Concluiu').length;
    lines.push(`Teste "${t.name}"${linked.length ? ' (vinculado pelo designer)' : ' (mesmo protótipo)'}: ${participants.length} participante(s), ${done} concluíram a jornada. ${sid ? 'Esta tela foi encontrada no teste.' : 'Esta tela NÃO foi encontrada no teste: use só a evidência geral.'}`);
    const sum: any = { testId: t.id, name: t.name, participants: participants.length, matched: !!sid, clicks: 0, dead: 0, visitors: 0, tasks: [] as any[] };
    // tarefas que passam por esta tela (ou todas, se a tela não foi encontrada)
    const tasks = (t.tasks || []).filter((task: any) => !sid || (task.expectedPath || []).includes(sid));
    for (const task of tasks) {
      const ok = new Set(events.filter((e) => e.eventType === 'TASK_SUCCESS' && e.taskId === task.id).map((e) => e.sessionId)).size;
      const ab = new Set(events.filter((e) => e.eventType === 'TASK_ABANDON' && e.taskId === task.id).map((e) => e.sessionId)).size;
      sum.tasks.push({ title: task.title, ok, abandoned: ab, total: participants.length });
      add(`Tarefa "${task.title}"${sid ? ' (passa por esta tela)' : ''}: ${ok} de ${participants.length} concluíram${ab ? `, ${ab} desistiram` : ''}.`);
    }
    if (sid) {
      const here = events.filter((e) => e.currentScreen === sid);
      const visitors = new Set(here.map((e) => e.sessionId)).size;
      const cl = here.filter((e) => e.eventType === 'CLICK');
      const dead = cl.filter((e) => (e.metadata as any)?.interactive === false);
      sum.visitors = visitors;
      sum.clicks = cl.length;
      sum.dead = dead.length;
      if (visitors) add(`${visitors} participante(s) passaram por esta tela; ${cl.length} cliques, ${dead.length} em lugares que não fazem nada.`);
      const count = (arr: any[]) => {
        const m = new Map<string, number>();
        arr.forEach((e) => {
          const l = String(e.element || '').slice(0, 50);
          if (l) m.set(l, (m.get(l) || 0) + 1);
        });
        return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
      };
      const top = count(cl.filter((e) => (e.metadata as any)?.interactive !== false));
      if (top.length) add(`Mais clicados nesta tela: ${top.map(([l, c]) => `"${l}" (${c})`).join(', ')}.`);
      const deadTop = count(dead);
      if (deadTop.length) add(`Cliques sem efeito nesta tela: ${deadTop.map(([l, c]) => `"${l}" (${c})`).join(', ')}.`);
      // pontos de clique sobre a imagem do Raio-X (só de quem viu a tela numa largura parecida)
      cl.forEach((e) => {
        const md: any = e.metadata || {};
        if (typeof md.pageNX !== 'number' || typeof md.pageNY !== 'number') return;
        const dw = md.docWidth || 0;
        if (dw && screen.docWidth && Math.abs(dw - screen.docWidth) / screen.docWidth > 0.2) return;
        const dh = md.docHeight || screen.docHeight;
        const x = md.pageNX * (screen.docWidth || dw) * k;
        const y = md.pageNY * dh * k;
        if (y <= (screen.imageHeight || 1e9)) clicks.push({ x: Math.round(x), y: Math.round(y), dead: md.interactive === false });
      });
    }
    const taskTitles = new Set(tasks.map((x: any) => x.title));
    const label: Record<string, string> = { dificuldade: 'relatou dificuldade', desistencia: 'desistiu', ajuda_ia: 'pediu ajuda à IA', comentario_sus: 'comentou', pergunta: 'respondeu' };
    items
      .filter((it) => (!it.taskTitle || !sid || taskTitles.has(it.taskTitle)) && (it.source !== 'pergunta' || String(it.text).length > 12))
      .slice(-20)
      .forEach((it) =>
        add(
          `Participante #${String(it.participantNumber || '?').padStart(2, '0')}${it.taskTitle ? ` · tarefa "${it.taskTitle}"` : ''} ${label[it.source] || it.source}${it.question ? ` (pergunta: ${it.question})` : ''}: "${String(it.text).slice(0, 220)}"`
        )
      );
    summary.push(sum);
  }
  return { text: lines.join('\n'), ids, clicks: clicks.slice(0, 800), summary, linked: linked.length > 0 };
}
const recordingStore = registerRecordingRoutes(app, { pool, dataDir: DATA_DIR });
registerVisualRoutes(app, { pool, dataDir: DATA_DIR, evidence: screenEvidence, linkable: linkableTests, testExists: (id: string) => serverTestsStore.some((t) => t.id === id) });

// =========================================================================
// PROXY DO PROTÓTIPO (mesma origem) — permite injetar o SDK UXLab
// Figma Make carrega tudo por caminhos absolutos (/_runtimes, /_components,
// /_json, /_woff, /__figma__...). Servimos esses caminhos aqui e buscamos no
// site original; a origem vem de ?origin, do cookie uxlab_proto ou do Referer.
// =========================================================================
const PROXY_PREFIXES = ['/_runtimes', '/_components', '/_woff', '/_assets', '/_json', '/__figma__', '/_images', '/_fonts'];
const DEFAULT_PROTO_ORIGIN = 'https://evil-chess-37482794.figma.site';

function readCookie(req: express.Request, name: string): string {
  const raw = req.headers.cookie || '';
  const found = raw.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`));
  return found ? decodeURIComponent(found.substring(name.length + 1)) : '';
}

function resolveProtoOrigin(req: express.Request): string {
  const fromQuery = req.query.origin as string;
  if (fromQuery && /^https?:\/\//.test(fromQuery)) return new URL(fromQuery).origin;
  // Um arquivo pedido de dentro de outro arquivo do protótipo (import de módulo, url() de CSS)
  // traz no Referer o endereço /__uxp/<origem>/...: é a fonte mais confiável, vale por aba.
  try {
    const ref = req.get('referer');
    const m = ref ? new URL(ref).pathname.match(/^\/__uxp\/([^/]+)\//) : null;
    if (m) {
      const o = new URL(decodeURIComponent(m[1])).origin;
      if (/^https?:\/\//.test(o)) return o;
    }
  } catch {}
  const fromCookie = readCookie(req, 'uxlab_proto');
  if (fromCookie && /^https?:\/\//.test(fromCookie)) return fromCookie;
  try {
    const ref = req.get('referer');
    if (ref) {
      const u = new URL(ref).searchParams.get('url');
      if (u) return new URL(/^https?:\/\//.test(u) ? u : `https://${u}`).origin;
    }
  } catch {}
  return DEFAULT_PROTO_ORIGIN;
}

// Bloqueia endereços internos (localhost, rede privada, metadados da nuvem): o proxy só busca sites públicos.
// Para testes locais, UXLAB_ALLOW_PRIVATE=1 libera.
function isBlockedHost(host: string): boolean {
  if (process.env.UXLAB_ALLOW_PRIVATE === '1') return false;
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true;
  if (h === '::1' || h === '0.0.0.0' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return true;
  }
  return false;
}

function normalizeProtoUrl(raw: string): URL {
  let t = String(raw || '').trim();
  if (!/^https?:\/\//i.test(t)) t = `https://${t}`;
  const u = new URL(t);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Use um link http ou https.');
  if (isBlockedHost(u.hostname)) throw new Error('Esse endereço é interno e não pode ser aberto pelo UX Test Lab.');
  return u;
}


const uxpPrefix = (origin: string) => `/__uxp/${encodeURIComponent(origin)}`;
const RESERVED_PATH = /^\/(sdk|__uxp)\//;

// Caminhos que começam com "/" no protótipo passam a apontar para /__uxp/<origem>/...
// Assim cada iframe busca os próprios arquivos sem depender do cookie (que é um só para todas as abas).
function rewriteRootUrl(u: string, prefix: string): string {
  if (!u || u[0] !== '/' || u[1] === '/' || RESERVED_PATH.test(u)) return u;
  return prefix + u;
}
function rewriteCssUrls(css: string, prefix: string): string {
  return css
    .replace(/url\(\s*(['"]?)(\/(?!\/)[^'")\s]*)\1\s*\)/gi, (m, q, u) => `url(${q}${rewriteRootUrl(u, prefix)}${q})`)
    .replace(/@import\s+(['"])(\/(?!\/)[^'"]*)\1/gi, (m, q, u) => `@import ${q}${rewriteRootUrl(u, prefix)}${q}`);
}
function rewriteJsImports(js: string, prefix: string): string {
  return js
    .replace(/(\bfrom\s*)(['"])(\/(?!\/)[^'"\n]*)\2/g, (m, a, q, u) => `${a}${q}${rewriteRootUrl(u, prefix)}${q}`)
    .replace(/(\bimport\s*\(?\s*)(['"])(\/(?!\/)[^'"\n]*)\2/g, (m, a, q, u) => `${a}${q}${rewriteRootUrl(u, prefix)}${q}`);
}
function rewriteHtmlUrls(html: string, origin: string): string {
  const prefix = uxpPrefix(origin);
  // arquivos carregados por elementos (não mexe em <a>, <form> nem <iframe>: navegação segue pelo runtime)
  html = html.replace(/<(script|link|img|source|video|audio|track|embed|input)\b[^>]*>/gi, (tag) =>
    tag
      .replace(/(\s(?:src|href|poster|data-src)\s*=\s*)(["'])(\/(?!\/)[^"']*)\2/gi, (m, a, q, u) => `${a}${q}${rewriteRootUrl(u, prefix)}${q}`)
      .replace(/(\s(?:srcset|imagesrcset)\s*=\s*)(["'])([^"']*)\2/gi, (m, a, q, v) =>
        `${a}${q}${v
          .split(',')
          .map((part: string) => part.replace(/^(\s*)(\/(?!\/)\S*)/, (mm: string, sp: string, u: string) => sp + rewriteRootUrl(u, prefix)))
          .join(',')}${q}`
      )
  );
  // scripts embutidos: import/from com caminho da raiz (ex.: Figma Make importa '/_runtimes/...')
  html = html.replace(/(<script\b(?![^>]*\ssrc=)[^>]*>)([\s\S]*?)(<\/script>)/gi, (m, a, js, b) => a + rewriteJsImports(js, prefix) + b);
  // estilos embutidos
  html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (m, a, css, b) => a + rewriteCssUrls(css, prefix) + b);
  html = html.replace(/(\sstyle\s*=\s*)(["'])([^"']*url\([^"']*)\2/gi, (m, a, q, css) => a + q + rewriteCssUrls(css, prefix) + q);
  // o protótipo roda isolado no iframe: política de referência do site impediria achar a origem dos arquivos
  html = html.replace(/<meta[^>]+name\s*=\s*["']?referrer["']?[^>]*>/gi, '');
  return html;
}

const PASS_REQ_HEADERS = ['accept', 'accept-language', 'content-type', 'range', 'if-none-match', 'if-modified-since', 'rsc', 'next-router-state-tree', 'next-router-prefetch', 'next-url', 'x-requested-with'];
const PASS_RES_HEADERS = ['content-type', 'cache-control', 'etag', 'last-modified', 'content-disposition', 'content-range', 'accept-ranges', 'vary', 'x-nextjs-matched-path'];

// Busca um arquivo (ou chamada de API) no site do protótipo e devolve na origem do UX Test Lab.
async function forwardToProto(req: express.Request, res: express.Response, targetOrigin: string, pathAndQuery: string) {
  const targetUrl = `${targetOrigin}${pathAndQuery}`;
  try {
    normalizeProtoUrl(targetOrigin);
    const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) UXLabRunner/3.0' };
    PASS_REQ_HEADERS.forEach((h) => {
      const v = req.get(h);
      if (v) headers[h] = v;
    });
    let body: any;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // express.json já leu o corpo JSON; os outros tipos ainda estão no fluxo da requisição
      if (req.body && typeof req.body === 'object' && Object.keys(req.body).length && /json/i.test(req.get('content-type') || '')) {
        body = JSON.stringify(req.body);
      } else {
        const chunks: Buffer[] = [];
        for await (const c of req as any) chunks.push(Buffer.from(c));
        body = chunks.length ? Buffer.concat(chunks) : undefined;
      }
    }
    const upstreamRes = await fetch(targetUrl, { method: req.method, headers, body, redirect: 'follow' });
    res.status(upstreamRes.status);
    PASS_RES_HEADERS.forEach((h) => {
      const v = upstreamRes.headers.get(h);
      if (v) res.setHeader(h, v);
    });
    if (!upstreamRes.headers.get('content-type')) res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'HEAD') return res.end();
    const ctype = upstreamRes.headers.get('content-type') || '';
    if (/text\/css/i.test(ctype)) {
      // url(/...) dentro do CSS também precisa saber de qual site vem
      return res.send(rewriteCssUrls(await upstreamRes.text(), uxpPrefix(targetOrigin)));
    }
    const buffer = Buffer.from(await upstreamRes.arrayBuffer());
    res.send(buffer);
  } catch (err: any) {
    if (!res.headersSent) res.status(502).json({ error: 'Proxy asset failure', message: err.message, targetUrl });
  }
}

async function proxyProtoAsset(req: express.Request, res: express.Response) {
  const targetOrigin = resolveProtoOrigin(req);
  const query = new URLSearchParams(req.query as Record<string, string>);
  query.delete('origin');
  const qs = query.toString();
  return forwardToProto(req, res, targetOrigin, `${req.baseUrl}${req.path === '/' && req.baseUrl ? '' : req.path}${qs ? `?${qs}` : ''}`);
}
app.use(PROXY_PREFIXES, proxyProtoAsset);

// Caminho explícito /__uxp/<origem>/<caminho>: não depende de cookie nem de Referer.
// O script injetado no protótipo redireciona para cá os fetch/XHR do site (inclusive os
// feitos com credentials:"omit", que não levam cookie, e as chamadas /api/ do próprio site).
app.all(/^\/__uxp\/([^/]+)(\/.*)?$/, (req, res) => {
  const m = req.path.match(/^\/__uxp\/([^/]+)(\/.*)?$/);
  let origin = '';
  try {
    origin = new URL(decodeURIComponent(m?.[1] || '')).origin;
  } catch {}
  if (!/^https?:\/\//.test(origin)) return res.status(400).json({ error: 'Origem inválida' });
  const qi = req.originalUrl.indexOf('?');
  return forwardToProto(req, res, origin, `${m?.[2] || '/'}${qi >= 0 ? req.originalUrl.slice(qi) : ''}`);
});

// Protótipos publicados com outro empacotador (ex.: Vite → /assets/index-xxx.js, /logo.svg)
// pedem arquivos em caminhos que este app não tem. Se o arquivo não existe aqui, não é
// navegação de página e há um protótipo carregado (cookie), buscamos no site do protótipo.
function isProtoAssetRequest(req: express.Request): boolean {
  if (req.path.startsWith('/api/') || req.path.startsWith('/sdk/')) return false;
  if (!readCookie(req, 'uxlab_proto')) return false;
  const dest = String(req.get('sec-fetch-dest') || '');
  if (req.method !== 'GET' && req.method !== 'HEAD') return dest !== 'document';
  if (dest) return !['document', 'iframe', 'frame', 'embed', 'object'].includes(dest);
  const accept = String(req.get('accept') || '');
  return !accept.includes('text/html');
}

// Carrega o HTML real do protótipo e injeta o SDK de telemetria/mapeamento
app.get('/api/prototype-runtime', (req, res) => serveProtoPage(req, res, (req.query.url as string) || DEFAULT_PROTO_ORIGIN, req.query.nested === '1'));

// O protótipo navegou para outra página dentro do iframe (ex.: /prototipo/index.html).
// Servimos a página do site do protótipo com o SDK, em vez da tela do UX Test Lab.
function isProtoPageRequest(req: express.Request): boolean {
  if (req.method !== 'GET') return false;
  if (req.path.startsWith('/api/') || req.path.startsWith('/sdk/')) return false;
  if (!readCookie(req, 'uxlab_proto')) return false;
  return String(req.get('sec-fetch-dest') || '') === 'iframe';
}
function serveNestedProtoPage(req: express.Request, res: express.Response) {
  return serveProtoPage(req, res, resolveProtoOrigin(req) + req.originalUrl, true);
}

// Script que roda antes de tudo no protótipo: leva fetch/XHR do site para o proxy e
// desliga service workers (que tentariam se registrar na origem do UX Test Lab).
function protoRuntimePatch(targetOrigin: string): string {
  const attr = targetOrigin.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as any)[c]);
  return `<script src="/sdk/uxlab-proxy-patch.js" data-origin="${attr}"></script>`;
}

function protoErrorPage(title: string, detail: string, url: string): string {
  const esc = (s: string) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as any)[c]);
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(title)}</title></head>
<body style="margin:0;font-family:system-ui,Segoe UI,Arial,sans-serif;background:#f8fafc;color:#0f172a;display:flex;align-items:center;justify-content:center;min-height:100vh">
<div style="max-width:520px;padding:32px;background:#fff;border:1px solid #e2e8f0;border-radius:16px">
<div style="font-size:18px;font-weight:700;margin-bottom:8px">${esc(title)}</div>
<div style="font-size:14px;color:#475569;line-height:1.5">${esc(detail)}</div>
<div style="font-size:12px;color:#94a3b8;margin-top:16px;word-break:break-all">${esc(url)}</div></div>
<script>try{parent.postMessage({type:'UXLAB_PROXY_ERROR',title:${JSON.stringify(title)},detail:${JSON.stringify(detail)}},'*')}catch(e){}</script>
</body></html>`;
}

async function serveProtoPage(req: express.Request, res: express.Response, rawUrl: string, nested: boolean) {
  const esc = (v: string) => String(v).replace(/[^A-Za-z0-9_\-.:]/g, '');
  const testId = esc((req.query.testId as string) || '');
  // gravação só entra se estiver liberada para o dono do teste (páginas aninhadas não têm o id: o envio é barrado no servidor)
  const recTest = req.query.testId ? testOf(String(req.query.testId)) : undefined;
  const canRecord = !recTest || auth.featuresForTest(recTest).recording;
  const trackingId = esc((req.query.trackingId as string) || '');
  const sessionId = esc((req.query.sessionId as string) || '');
  const participantId = esc((req.query.participantId as string) || '');
  const qm = req.query.mode as string;
  const mode = qm === 'map' || qm === 'visual' || qm === 'preview' ? qm : 'run';
  res.setHeader('Cache-Control', 'no-store');

  let urlObj: URL;
  try {
    urlObj = normalizeProtoUrl(rawUrl);
  } catch (err: any) {
    return res.status(400).type('html').send(protoErrorPage('Link inválido', err.message, rawUrl));
  }
  try {
    const upstream = await fetch(urlObj.toString(), {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) UXLabRunner/3.0', Accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'Accept-Language': 'pt-BR,pt;q=0.9' },
      redirect: 'follow'
    });
    // Depois de redirecionamentos (ex.: sem www → com www), vale o endereço final
    const finalUrl = new URL(upstream.url || urlObj.toString());
    const targetOrigin = finalUrl.origin;
    if (!upstream.ok) {
      const msg =
        upstream.status === 401 || upstream.status === 403
          ? 'O site pediu login ou bloqueou o acesso. Publique o protótipo sem senha ou com acesso público.'
          : upstream.status === 404
          ? 'A página não foi encontrada. Confira se o link está publicado e completo.'
          : `O site respondeu com o código ${upstream.status}.`;
      return res.status(upstream.status).type('html').send(protoErrorPage('Não foi possível abrir o protótipo', msg, finalUrl.toString()));
    }
    const ctype = upstream.headers.get('content-type') || '';
    if (nested && !/html/i.test(ctype)) {
      // navegação para um arquivo (PDF, imagem): repassa como veio
      res.setHeader('Content-Type', ctype || 'application/octet-stream');
      return res.send(Buffer.from(await upstream.arrayBuffer()));
    }

    let html = await upstream.text();
    // URLs absolutas do próprio site passam a ser servidas pelo proxy
    html = html.split(`${targetOrigin}/`).join('/');
    // CSP do próprio site (meta) bloquearia o SDK e as capturas; o protótipo roda isolado no iframe
    html = html.replace(/<meta[^>]+http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '');
    html = rewriteHtmlUrls(html, targetOrigin);

    // O roteador do site precisa ver o caminho original do protótipo, não /api/prototype-runtime.
    const routePath = JSON.stringify((finalUrl.pathname || '/') + finalUrl.search + (urlObj.hash || finalUrl.hash));
    const headInjection = `
      ${protoRuntimePatch(targetOrigin)}
      <script>try{history.replaceState(history.state,'',${routePath});}catch(e){}</script>
      <script src="/sdk/html2canvas.min.js"></script>${(mode === 'run' || nested) && canRecord ? '\n      <script src="/sdk/rrweb-record.min.js"></script>' : ''}
      <script src="/sdk/uxlab-runtime-sdk.js" data-nested="${nested ? '1' : ''}" data-mode="${mode}" data-test-id="${testId}" data-tracking-id="${trackingId}" data-session-id="${sessionId}" data-participant-id="${participantId}"></script>
    `;

    if (/<head[^>]*>/i.test(html)) {
      html = html.replace(/<head[^>]*>/i, (m) => `${m}${headInjection}`);
    } else if (/<html[^>]*>/i.test(html)) {
      html = html.replace(/<html[^>]*>/i, `$&<head>${headInjection}</head>`);
    } else {
      html = `<head>${headInjection}</head>${html}`;
    }

    res.setHeader('Set-Cookie', `uxlab_proto=${encodeURIComponent(targetOrigin)}; Path=/; SameSite=Lax`);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  } catch (err: any) {
    return res
      .status(502)
      .type('html')
      .send(protoErrorPage('Não foi possível conectar ao protótipo', 'O site não respondeu. Confira se o link está publicado e acessível pela internet.', rawUrl));
  }
}

// Confere um link antes de criar o teste ou a análise: abre, segue redirecionamentos e diz o que encontrou.
app.get('/api/prototype-check', async (req, res) => {
  const raw = String(req.query.url || '');
  let u: URL;
  try {
    u = normalizeProtoUrl(raw);
  } catch (err: any) {
    return res.json({ ok: false, reason: 'invalid', message: err.message });
  }
  if (/(^|\.)figma\.com$/i.test(u.hostname) && !/\/proto\//.test(u.pathname)) {
    return res.json({ ok: false, reason: 'figma_file', message: 'Esse é o link do arquivo no Figma. Use o link publicado (Figma Make: Publicar → .figma.site).' });
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(u.toString(), {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) UXLabRunner/3.0', Accept: 'text/html,*/*;q=0.8' },
      redirect: 'follow',
      signal: ctrl.signal
    });
    const finalUrl = r.url || u.toString();
    const ctype = r.headers.get('content-type') || '';
    const html = /html/i.test(ctype) ? (await r.text()).slice(0, 400000) : '';
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const host = new URL(finalUrl).hostname;
    const kind = /figma\.site$/i.test(host) ? 'figma_make' : /vercel\.app$/i.test(host) ? 'vercel' : /netlify\.app$/i.test(host) ? 'netlify' : /github\.io$/i.test(host) ? 'github_pages' : 'web';
    // como o protótipo é montado (cada tipo carrega arquivos de um jeito; o proxy trata todos)
    const structure = /sites-runtime|_runtimes\//i.test(html)
      ? 'figma_sites'
      : /\/_next\/|__NEXT_DATA__/i.test(html)
      ? 'nextjs'
      : /<script[^>]+type=["']module["'][^>]*src=["'][^"']*\/assets\//i.test(html)
      ? 'spa_vite'
      : (/<script[^>]+src=/i.test(html) && /<div[^>]+id=["'](root|app)["'][^>]*>\s*<\/div>/i.test(html)) ||
        /<script\b(?![^>]*\ssrc=)[^>]*>[\s\S]*?(import\(|fetch\(|createObjectURL)/i.test(html)
      ? 'spa'
      : 'html';
    const warnings: string[] = [];
    if (/type=["']password["']/i.test(html) && /(senha|password|login|entrar)/i.test(html)) warnings.push('A primeira tela parece pedir senha ou login. O participante vai precisar dela.');
    if (html && !/<script/i.test(html) && html.length < 200) warnings.push('A página veio quase vazia.');
    if (!r.ok) {
      const message = r.status === 401 || r.status === 403 ? 'O site pediu login ou bloqueou o acesso.' : r.status === 404 ? 'Página não encontrada.' : `O site respondeu com o código ${r.status}.`;
      return res.json({ ok: false, reason: 'http', status: r.status, finalUrl, kind, message });
    }
    if (!/html/i.test(ctype)) return res.json({ ok: false, reason: 'not_html', finalUrl, kind, message: 'Esse link não abre uma página (é um arquivo).' });
    return res.json({ ok: true, status: r.status, finalUrl, kind, structure, title, redirected: finalUrl.replace(/\/$/, '') !== u.toString().replace(/\/$/, ''), warnings });
  } catch (err: any) {
    return res.json({ ok: false, reason: 'unreachable', message: err?.name === 'AbortError' ? 'O site demorou demais para responder.' : 'Não foi possível acessar o site. Confira se ele está publicado.' });
  } finally {
    clearTimeout(timer);
  }
});

// Snapshot persistence API
app.post('/api/snapshots', (req, res) => {
  const snapshot = req.body;
  if (!snapshot || !snapshot.image) {
    return res.status(400).json({ error: 'Invalid snapshot data' });
  }
  const fullSnapshot = {
    ...snapshot,
    snapshotId: !snapshot.snapshotId || snapshot.snapshotId === 'SHOT-001' ? uniqueId('SHOT') : snapshot.snapshotId,
    captureSource: 'REAL_RUNTIME_CAPTURE',
    source: 'REAL_RUNTIME_CAPTURE',
    timestamp: snapshot.timestamp || new Date().toISOString()
  };
  // Mantém apenas a captura mais recente por sessão + tela
  const dupIdx = serverSnapshotsStore.findIndex(
    (s) => s.testId === fullSnapshot.testId && s.sessionId === fullSnapshot.sessionId && s.screenId === fullSnapshot.screenId
  );
  if (dupIdx !== -1) serverSnapshotsStore.splice(dupIdx, 1);
  serverSnapshotsStore.unshift(fullSnapshot);
  // Por teste + tela: guarda a do mapeamento e as 2 capturas de participante mais recentes
  const sameScreen = serverSnapshotsStore.filter(
    (s) => s.testId === fullSnapshot.testId && s.screenId === fullSnapshot.screenId && s.sessionId !== 'MAPEAMENTO'
  );
  sameScreen.slice(2).forEach((old) => {
    const i = serverSnapshotsStore.indexOf(old);
    if (i !== -1) serverSnapshotsStore.splice(i, 1);
  });
  while (serverSnapshotsStore.length > 400) serverSnapshotsStore.pop();
  return res.json({ success: true, snapshotId: fullSnapshot.snapshotId });
});

app.get('/api/snapshots', (req, res) => {
  const { testId, sessionId } = req.query;
  let filtered = [...serverSnapshotsStore];
  if (testId) filtered = filtered.filter(s => s.testId === testId);
  if (sessionId) filtered = filtered.filter(s => s.sessionId === sessionId);
  return res.json(filtered.map(snapshotMeta));
});

// Diagnóstico do SDK (falhas de captura etc.) — últimos 200 registros em memória
const diagnosticsLog: any[] = [];
app.post('/api/diagnostics', (req, res) => {
  diagnosticsLog.unshift({ ...req.body, receivedAt: new Date().toISOString() });
  if (diagnosticsLog.length > 200) diagnosticsLog.pop();
  res.json({ ok: true });
});
app.get('/api/diagnostics', (req, res) => {
  const { testId } = req.query;
  res.json(testId ? diagnosticsLog.filter((d) => d.testId === testId) : diagnosticsLog);
});

// Imagem da captura (binário, com cache) — evita trafegar base64 dentro do JSON de resultados
app.get('/api/snapshots/:id/image', (req, res) => {
  const snap = serverSnapshotsStore.find((s) => s.snapshotId === req.params.id);
  if (!snap || typeof snap.image !== 'string') return res.status(404).end();
  const m = snap.image.match(/^data:([^;,]+)(;base64)?,(.*)$/s);
  if (!m) return res.status(415).end();
  const body = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]));
  res.setHeader('Content-Type', m[1]);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  return res.send(body);
});

// Setup Vite middleware in dev, static files in production
async function startServer() {
  await loadData();
  const flush = async () => {
    await saveDataNow();
    if (pool) await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', flush);
  process.on('SIGINT', flush);
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use((req, res, next) => (isProtoAssetRequest(req) && /^\/assets\//.test(req.path) ? proxyProtoAsset(req, res) : next()));
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    // página do protótipo dentro do iframe (inclusive recarregar em "/"): antes dos arquivos do app
    app.use((req, res, next) => (isProtoPageRequest(req) ? serveNestedProtoPage(req, res) : next()));
    app.use(express.static(distPath));
    app.use((req, res, next) => (isProtoAssetRequest(req) ? proxyProtoAsset(req, res) : next()));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[UXLab Verification Engine] Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
