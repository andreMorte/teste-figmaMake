// Login e perfis: "admin" (tudo + painel de liberação) e "basico" (teste de usabilidade sem IA).
// Senhas: ADMIN_PASSWORD (variável no Render) e senha do básico (BASIC_PASSWORD ou trocada no painel).
import crypto from 'crypto';
import type { Express, Request, Response, NextFunction } from 'express';

export type Role = 'admin' | 'basic';
export type FeatureKey = 'raiox' | 'aiHelp' | 'journeyQuestions' | 'aiAnalysis' | 'recording';

export const FEATURES: { key: FeatureKey; label: string; description: string; ai: boolean }[] = [
  { key: 'raiox', label: 'Raio-X da interface', description: 'Análise visual das telas do protótipo com parecer da IA especialista.', ai: true },
  { key: 'aiHelp', label: 'Ajuda da IA para o participante', description: 'No teste não moderado, o participante pode pedir ajuda à IA durante a tarefa.', ai: true },
  { key: 'journeyQuestions', label: 'Perguntas da IA sobre o caminho', description: 'No fim das tarefas, a IA lê a jornada e acrescenta até 2 perguntas sobre o caminho escolhido.', ai: true },
  { key: 'aiAnalysis', label: 'Análises com IA dos resultados', description: 'Análise qualitativa das respostas, leitura das hipóteses pela IA e aba IA UX Researcher.', ai: true },
  { key: 'recording', label: 'Gravação da sessão', description: 'Grava a tela do participante (replay), com linha do tempo das tarefas e download.', ai: false }
];

export type Settings = { basicFeatures: Record<FeatureKey, boolean>; basicPasswordHash?: string; updatedAt?: string };
export const defaultSettings = (): Settings => ({
  basicFeatures: { raiox: false, aiHelp: false, journeyQuestions: false, aiAnalysis: false, recording: false }
});

const ALL_ON = Object.fromEntries(FEATURES.map((f) => [f.key, true])) as Record<FeatureKey, boolean>;
const COOKIE = 'uxlab_auth';
const TTL_MS = 30 * 24 * 3600 * 1000;

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
function hashPassword(pw: string) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`;
}
function checkHash(pw: string, stored: string) {
  const [salt, h] = stored.split(':');
  if (!salt || !h) return false;
  const got = crypto.scryptSync(pw, salt, 32);
  const want = Buffer.from(h, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function safeEqual(a: string, b: string) {
  const x = Buffer.from(sha(a));
  const y = Buffer.from(sha(b));
  return crypto.timingSafeEqual(x, y);
}

export function createAuth(getSettings: () => Settings, saveSettings: (s: Settings) => void) {
  const prod = process.env.NODE_ENV === 'production';
  const adminPassword = () => process.env.ADMIN_PASSWORD || (prod ? '' : 'admin');
  const secret = () => process.env.SESSION_SECRET || sha(`uxlab:${adminPassword()}`);
  // trocar a senha encerra as sessões abertas daquele perfil
  const version = (role: Role) =>
    sha(role === 'admin' ? `a:${adminPassword()}` : `b:${getSettings().basicPasswordHash || process.env.BASIC_PASSWORD || (prod ? '' : 'basico')}`).slice(0, 12);

  const sign = (payload: string) => crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
  const makeToken = (role: Role) => {
    const p = `${role}.${Date.now() + TTL_MS}.${version(role)}`;
    return `${p}.${sign(p)}`;
  };

  function roleOf(req: Request): Role | null {
    if (!adminPassword()) return null;
    const raw = String(req.headers.cookie || '')
      .split(/;\s*/)
      .find((c) => c.startsWith(`${COOKIE}=`));
    if (!raw) return null;
    const token = decodeURIComponent(raw.slice(COOKIE.length + 1));
    const parts = token.split('.');
    if (parts.length !== 4) return null;
    const [role, exp, ver, sig] = parts;
    const p = `${role}.${exp}.${ver}`;
    const want = sign(p);
    if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
    if (role !== 'admin' && role !== 'basic') return null;
    if (Number(exp) < Date.now() || ver !== version(role)) return null;
    return role;
  }

  const featuresFor = (role: Role | null | undefined): Record<FeatureKey, boolean> =>
    role === 'admin' ? { ...ALL_ON } : { ...defaultSettings().basicFeatures, ...(getSettings().basicFeatures || {}) };
  /** O que vale num teste: testes do admin têm tudo; os do básico seguem a liberação. */
  const featuresForTest = (test: any) => featuresFor(test?.ownerRole === 'basic' ? 'basic' : 'admin');

  const setCookie = (res: Response, value: string, maxAgeMs: number) =>
    res.setHeader(
      'Set-Cookie',
      `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${prod ? '; Secure' : ''}`
    );

  // tentativas de login por IP (proteção contra adivinhação de senha)
  const attempts = new Map<string, { n: number; until: number }>();

  function register(app: Express) {
    app.get('/api/auth/me', (req, res) => {
      const role = roleOf(req);
      res.json({ role, features: role ? featuresFor(role) : null, configured: !!adminPassword() });
    });

    app.post('/api/auth/login', (req, res) => {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const a = attempts.get(ip);
      if (a && a.n >= 8 && a.until > Date.now()) return res.status(429).json({ error: 'Muitas tentativas. Aguarde 15 minutos e tente de novo.' });
      if (!adminPassword()) return res.status(503).json({ error: 'O login ainda não foi configurado no servidor (variável ADMIN_PASSWORD).' });
      const user = String(req.body?.user || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      let role: Role | null = null;
      if (user === 'admin' && safeEqual(password, adminPassword())) role = 'admin';
      if (user === 'basico' || user === 'básico') {
        const s = getSettings();
        const envPw = process.env.BASIC_PASSWORD || (prod ? '' : 'basico');
        if (s.basicPasswordHash ? checkHash(password, s.basicPasswordHash) : envPw && safeEqual(password, envPw)) role = 'basic';
      }
      if (!role) {
        const cur = a && a.until > Date.now() ? a : { n: 0, until: Date.now() + 15 * 60 * 1000 };
        attempts.set(ip, { n: cur.n + 1, until: cur.until });
        return res.status(401).json({ error: 'Usuário ou senha incorretos.' });
      }
      attempts.delete(ip);
      setCookie(res, makeToken(role), TTL_MS);
      res.json({ role, features: featuresFor(role) });
    });

    app.post('/api/auth/logout', (_req, res) => {
      setCookie(res, '', 0);
      res.json({ ok: true });
    });

    app.get('/api/admin/settings', (req, res) => {
      if (roleOf(req) !== 'admin') return res.status(403).json({ error: 'Só o admin' });
      const s = getSettings();
      res.json({
        features: FEATURES,
        basicFeatures: featuresFor('basic'),
        basicPasswordSet: !!(s.basicPasswordHash || process.env.BASIC_PASSWORD || !prod),
        updatedAt: s.updatedAt
      });
    });

    app.put('/api/admin/settings', (req, res) => {
      if (roleOf(req) !== 'admin') return res.status(403).json({ error: 'Só o admin' });
      const s = getSettings();
      const next: Settings = { ...s, basicFeatures: featuresFor('basic'), updatedAt: new Date().toISOString() };
      const incoming = req.body?.basicFeatures || {};
      FEATURES.forEach((f) => {
        if (typeof incoming[f.key] === 'boolean') next.basicFeatures[f.key] = incoming[f.key];
      });
      const pw = req.body?.basicPassword;
      if (typeof pw === 'string' && pw) {
        if (pw.length < 6) return res.status(400).json({ error: 'A senha do básico precisa ter pelo menos 6 caracteres.' });
        next.basicPasswordHash = hashPassword(pw);
      }
      saveSettings(next);
      res.json({ ok: true, basicFeatures: next.basicFeatures, updatedAt: next.updatedAt });
    });
  }

  return { register, roleOf, featuresFor, featuresForTest };
}
