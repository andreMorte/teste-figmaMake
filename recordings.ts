// Gravação das sessões dos participantes (replay da tela).
// O SDK grava a tela com rrweb dentro do protótipo, comprime em gzip no navegador do participante
// e manda em blocos pequenos. O servidor só guarda os blocos comprimidos: nada é aberto aqui.
// Quem assiste baixa os blocos, descomprime no próprio navegador e o player reproduz.
// As gravações são apagadas sozinhas depois de RECORDING_TTL_DAYS dias (padrão: 3).
import type { Express } from 'express';
import fs from 'fs';
import path from 'path';

type Opts = { pool: any; dataDir: string };

export const RECORDING_TTL_DAYS = Math.max(1, Number(process.env.RECORDING_TTL_DAYS) || 3);
const TTL_MS = RECORDING_TTL_DAYS * 24 * 3600e3;
const MAX_CHUNK_BYTES = 6 * 1024 * 1024; // base64 de um bloco comprimido
const MAX_SESSION_BYTES = 60 * 1024 * 1024; // teto por participante

const safe = (v: any) => String(v || '').replace(/[^A-Za-z0-9_\-.]/g, '').slice(0, 120);

export type RecordingStore = {
  deleteForTest: (testId: string) => Promise<void>;
  deleteForSession: (sessionId: string) => Promise<void>;
};

export function registerRecordingRoutes(app: Express, { pool, dataDir }: Opts): RecordingStore {
  const dir = path.join(dataDir, 'recordings');
  let ready: Promise<void> | null = null;
  const ensure = () => {
    if (!ready) {
      ready = (async () => {
        if (pool) {
          await pool.query(`CREATE TABLE IF NOT EXISTS uxlab_recordings (
            id bigserial PRIMARY KEY,
            session_id text NOT NULL,
            test_id text NOT NULL DEFAULT '',
            seq text NOT NULL,
            started bigint NOT NULL DEFAULT 0,
            ended bigint NOT NULL DEFAULT 0,
            events integer NOT NULL DEFAULT 0,
            raw_size integer NOT NULL DEFAULT 0,
            bytes integer NOT NULL DEFAULT 0,
            origin text NOT NULL DEFAULT '',
            data text NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (session_id, seq)
          )`);
          await pool.query('CREATE INDEX IF NOT EXISTS uxlab_recordings_session ON uxlab_recordings (session_id)');
          await pool.query('CREATE INDEX IF NOT EXISTS uxlab_recordings_test ON uxlab_recordings (test_id)');
          await pool.query('CREATE INDEX IF NOT EXISTS uxlab_recordings_created ON uxlab_recordings (created_at)');
        } else fs.mkdirSync(dir, { recursive: true });
      })().catch((err) => {
        ready = null;
        throw err;
      });
    }
    return ready;
  };

  // ---------- armazenamento em arquivo (sem banco, uso local) ----------
  const sessDir = (sid: string) => path.join(dir, safe(sid));
  const fileChunks = (sid: string): any[] => {
    const d = sessDir(sid);
    if (!fs.existsSync(d)) return [];
    return fs
      .readdirSync(d)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          return JSON.parse(fs.readFileSync(path.join(d, f), 'utf8'));
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.started - b.started || String(a.seq).localeCompare(String(b.seq)));
  };

  async function cleanup() {
    try {
      await ensure();
      if (pool) {
        await pool.query(`DELETE FROM uxlab_recordings WHERE created_at < now() - ($1 || ' days')::interval`, [String(RECORDING_TTL_DAYS)]);
      } else if (fs.existsSync(dir)) {
        const limit = Date.now() - TTL_MS;
        for (const s of fs.readdirSync(dir)) {
          const d = path.join(dir, s);
          const files = fs.readdirSync(d);
          for (const f of files) if (fs.statSync(path.join(d, f)).mtimeMs < limit) fs.rmSync(path.join(d, f));
          if (!fs.readdirSync(d).length) fs.rmSync(d, { recursive: true });
        }
      }
    } catch (err: any) {
      console.warn('[recordings] limpeza falhou:', err.message);
    }
  }
  setTimeout(cleanup, 15000);
  setInterval(cleanup, 3600e3).unref?.();

  async function sessionBytes(sid: string): Promise<number> {
    if (pool) {
      const r = await pool.query('SELECT COALESCE(SUM(bytes),0) AS b FROM uxlab_recordings WHERE session_id = $1', [sid]);
      return Number(r.rows[0]?.b || 0);
    }
    return fileChunks(sid).reduce((t, c) => t + (c.bytes || 0), 0);
  }

  // O SDK manda um bloco comprimido (gzip em base64)
  app.post('/api/recordings/:sid/chunks', async (req, res) => {
    try {
      await ensure();
      const sid = safe(req.params.sid);
      const b = req.body || {};
      const data = String(b.data || '');
      if (!sid || !data || !/^[A-Za-z0-9+/=]+$/.test(data)) return res.status(400).json({ error: 'Bloco inválido' });
      if (data.length > MAX_CHUNK_BYTES) return res.status(413).json({ error: 'Bloco grande demais' });
      if ((await sessionBytes(sid)) + data.length > MAX_SESSION_BYTES) return res.status(413).json({ error: 'Limite de gravação desta sessão atingido' });
      const chunk = {
        sessionId: sid,
        testId: safe(b.testId),
        seq: safe(b.seq) || String(Date.now()),
        started: Number(b.started) || Date.now(),
        ended: Number(b.ended) || Date.now(),
        events: Math.max(0, Number(b.events) || 0),
        rawSize: Math.max(0, Number(b.rawSize) || 0),
        bytes: data.length,
        origin: String(b.origin || '').slice(0, 200),
        data
      };
      if (pool) {
        await pool.query(
          `INSERT INTO uxlab_recordings (session_id, test_id, seq, started, ended, events, raw_size, bytes, origin, data)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (session_id, seq) DO NOTHING`,
          [chunk.sessionId, chunk.testId, chunk.seq, chunk.started, chunk.ended, chunk.events, chunk.rawSize, chunk.bytes, chunk.origin, chunk.data]
        );
      } else {
        fs.mkdirSync(sessDir(sid), { recursive: true });
        fs.writeFileSync(path.join(sessDir(sid), `${chunk.seq}.json`), JSON.stringify({ ...chunk, createdAt: Date.now() }));
      }
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Lista as gravações de um teste (sem os dados)
  app.get('/api/recordings', async (req, res) => {
    try {
      await ensure();
      const testId = safe(req.query.testId);
      let rows: any[] = [];
      if (pool) {
        const r = await pool.query(
          `SELECT session_id, MIN(started) AS started, MAX(ended) AS ended, SUM(events) AS events, SUM(bytes) AS bytes, SUM(raw_size) AS raw_size, MIN(created_at) AS created
           FROM uxlab_recordings ${testId ? 'WHERE test_id = $1' : ''} GROUP BY session_id ORDER BY MIN(started) DESC LIMIT 500`,
          testId ? [testId] : []
        );
        rows = r.rows.map((x: any) => ({
          sessionId: x.session_id,
          started: Number(x.started),
          ended: Number(x.ended),
          events: Number(x.events),
          bytes: Number(x.bytes),
          rawSize: Number(x.raw_size),
          expiresAt: new Date(new Date(x.created).getTime() + TTL_MS).toISOString()
        }));
      } else if (fs.existsSync(dir)) {
        rows = fs
          .readdirSync(dir)
          .map((sid) => {
            const cs = fileChunks(sid).filter((c) => !testId || c.testId === testId);
            if (!cs.length) return null;
            return {
              sessionId: sid,
              started: Math.min(...cs.map((c) => c.started)),
              ended: Math.max(...cs.map((c) => c.ended)),
              events: cs.reduce((t, c) => t + c.events, 0),
              bytes: cs.reduce((t, c) => t + c.bytes, 0),
              rawSize: cs.reduce((t, c) => t + c.rawSize, 0),
              expiresAt: new Date(Math.min(...cs.map((c) => c.createdAt || Date.now())) + TTL_MS).toISOString()
            };
          })
          .filter(Boolean) as any[];
      }
      res.json({ ttlDays: RECORDING_TTL_DAYS, recordings: rows });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // Blocos comprimidos de uma sessão, em ordem. O navegador de quem assiste descomprime.
  app.get('/api/recordings/:sid', async (req, res) => {
    try {
      await ensure();
      const sid = safe(req.params.sid);
      let chunks: any[] = [];
      let created = Date.now();
      if (pool) {
        const r = await pool.query(
          'SELECT seq, started, ended, events, raw_size, bytes, origin, data, created_at, test_id FROM uxlab_recordings WHERE session_id = $1 ORDER BY started, seq',
          [sid]
        );
        chunks = r.rows.map((x: any) => ({ seq: x.seq, started: Number(x.started), ended: Number(x.ended), events: x.events, rawSize: x.raw_size, bytes: x.bytes, origin: x.origin, testId: x.test_id, data: x.data }));
        if (r.rows.length) created = Math.min(...r.rows.map((x: any) => new Date(x.created_at).getTime()));
      } else {
        chunks = fileChunks(sid);
        if (chunks.length) created = Math.min(...chunks.map((c) => c.createdAt || Date.now()));
      }
      if (!chunks.length) return res.status(404).json({ error: 'Sem gravação para esta sessão' });
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        sessionId: sid,
        testId: chunks[0].testId || '',
        started: chunks[0].started,
        ended: chunks[chunks.length - 1].ended,
        bytes: chunks.reduce((t, c) => t + (c.bytes || 0), 0),
        rawSize: chunks.reduce((t, c) => t + (c.rawSize || 0), 0),
        expiresAt: new Date(created + TTL_MS).toISOString(),
        ttlDays: RECORDING_TTL_DAYS,
        chunks: chunks.map((c) => ({ seq: c.seq, started: c.started, ended: c.ended, events: c.events, data: c.data }))
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  async function deleteForSession(sid: string) {
    await ensure();
    if (pool) await pool.query('DELETE FROM uxlab_recordings WHERE session_id = $1', [safe(sid)]);
    else if (fs.existsSync(sessDir(sid))) fs.rmSync(sessDir(sid), { recursive: true });
  }
  async function deleteForTest(testId: string) {
    await ensure();
    const t = safe(testId);
    if (!t) return;
    if (pool) await pool.query('DELETE FROM uxlab_recordings WHERE test_id = $1', [t]);
    else if (fs.existsSync(dir)) {
      for (const sid of fs.readdirSync(dir)) {
        const cs = fileChunks(sid);
        if (cs.length && cs.every((c) => c.testId === t)) fs.rmSync(sessDir(sid), { recursive: true });
      }
    }
  }

  app.delete('/api/recordings/:sid', async (req, res) => {
    try {
      await deleteForSession(req.params.sid);
      res.json({ ok: true });
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  return { deleteForTest, deleteForSession };
}
