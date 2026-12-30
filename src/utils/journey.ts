// Leitura da jornada do participante: compara o que ele fez em cada tarefa com o caminho
// principal e os caminhos alternativos mapeados. Puro (sem DOM): usado no servidor e no app.
import type { ExpectedPathStep, JourneyQuestion, TaskJourney, TestTask, TrackedEvent, UsabilityTest } from '../types';

export interface MappedPathRef {
  kind: 'principal' | 'alternativo';
  index: number; // 0 = principal, 1..n = alternativos
  label: string;
  steps: ExpectedPathStep[];
}

const ts = (e: { timestamp?: string }) => new Date(e.timestamp || 0).getTime() || 0;

/** Todos os caminhos válidos da tarefa: o principal e os alternativos. */
export function taskPaths(task: TestTask | undefined, ignored: string[] = []): MappedPathRef[] {
  if (!task) return [];
  const keep = (steps: ExpectedPathStep[]) => steps.filter((s) => s.screenId && !ignored.includes(s.screenId));
  const details = task.expectedPathDetails || [];
  const principal = (task.expectedPath || []).map((id, i) => ({
    screenId: id,
    screenName: (details[i] && details[i].screenId === id ? details[i] : details.find((d) => d.screenId === id))?.screenName || id
  }));
  const out: MappedPathRef[] = [{ kind: 'principal', index: 0, label: 'Caminho principal', steps: keep(principal) }];
  (task.alternativePaths || []).forEach((p, i) => {
    const steps = keep(p.steps || []);
    if (steps.length) out.push({ kind: 'alternativo', index: i + 1, label: p.label?.trim() || `Caminho alternativo ${i + 1}`, steps });
  });
  return out.filter((p) => p.steps.length > 0);
}

/** Telas finais de todos os caminhos (qualquer uma encerra a tarefa). */
export function pathEndScreens(task: TestTask | undefined, ignored: string[] = []): string[] {
  return [...new Set(taskPaths(task, ignored).map((p) => p.steps[p.steps.length - 1]?.screenId).filter(Boolean) as string[])];
}

/** O caminho mapeado cabe, em ordem, dentro do que a pessoa percorreu? */
function containsInOrder(visited: string[], path: string[]): boolean {
  let i = 0;
  for (const id of visited) if (id === path[i]) i++;
  return i === path.length;
}

export function matchPath(task: TestTask, visitedIds: string[], ignored: string[] = []): MappedPathRef | null {
  const paths = taskPaths(task, ignored);
  // o primeiro passo é a tela de partida: se a pessoa já começou adiante, não pesa
  const fits = paths.filter((p) => {
    const ids = p.steps.map((s) => s.screenId);
    return containsInOrder(visitedIds, ids) || (ids.length > 1 && containsInOrder(visitedIds, ids.slice(1)));
  });
  if (!fits.length) return null;
  // o que menos sobra fora do caminho
  const extra = (p: MappedPathRef) => visitedIds.filter((id) => !p.steps.some((s) => s.screenId === id)).length;
  return fits.sort((a, b) => extra(a) - extra(b) || a.index - b.index)[0];
}

/** Monta a jornada de cada tarefa a partir dos eventos da sessão. */
export function buildJourneys(test: UsabilityTest, events: TrackedEvent[]): TaskJourney[] {
  const ignored = test.ignoredScreens || [];
  const names = new Map<string, string>();
  (test.tasks || []).forEach((t) => taskPaths(t).forEach((p) => p.steps.forEach((s) => names.set(s.screenId, s.screenName))));
  (test.screenMap || []).forEach((m) => names.set(m.screenId, m.screenName || m.title || m.screenId));
  const sorted = [...events].sort((a, b) => ts(a) - ts(b));
  const out: TaskJourney[] = [];
  (test.tasks || []).forEach((task, taskIndex) => {
    const startEv = [...sorted].reverse().find((e) => e.eventType === 'TASK_START' && e.taskId === task.id);
    if (!startEv) return;
    const start = ts(startEv);
    const endEv = sorted.find((e) => (e.eventType === 'TASK_SUCCESS' || e.eventType === 'TASK_ABANDON') && e.taskId === task.id && ts(e) >= start);
    const end = endEv ? ts(endEv) : sorted.length ? ts(sorted[sorted.length - 1]) : start;
    const inTask = (e: TrackedEvent) => ts(e) >= start && ts(e) <= end + 500;
    const before = [...sorted].reverse().find((e) => e.eventType === 'SCREEN_VIEW' && ts(e) <= start);
    const views = sorted.filter((e) => e.eventType === 'SCREEN_VIEW' && (inTask(e) || e === before));
    const visited: TaskJourney['visited'] = [];
    const startScreen = String(startEv.currentScreen || '');
    const push = (id: string, md: any = {}) => {
      if (!id || ignored.includes(id)) return;
      if (visited.length && visited[visited.length - 1].screenId === id) return;
      visited.push({ screenId: id, screenName: names.get(id) || md.screenName || id, trigger: md.trigger || undefined });
    };
    if (!before && names.has(startScreen)) push(startScreen);
    views.forEach((e) => push(String(e.currentScreen || e.screen || ''), e.metadata || {}));

    const ids = visited.map((v) => v.screenId);
    const matched = matchPath(task, ids, ignored);
    const outcome: TaskJourney['outcome'] = endEv ? (endEv.eventType === 'TASK_SUCCESS' ? 'success' : 'abandon') : 'open';
    const mappedIds = new Set(taskPaths(task, ignored).flatMap((p) => p.steps.map((s) => s.screenId)));
    // a tela em que a tarefa anterior terminou é só o ponto de partida: não conta como desvio
    const offPath = [...new Set(visited.filter((v, i) => !mappedIds.has(v.screenId) && !(i === 0 && before)).map((v) => v.screenName))];
    const seen = new Set<string>();
    let backtracks = 0;
    ids.forEach((id) => {
      if (seen.has(id)) backtracks++;
      seen.add(id);
    });
    // onde a pessoa saiu do caminho principal
    const principalIds = new Set((taskPaths(task, ignored)[0]?.steps || []).map((x) => x.screenId));
    const source = matched && matched.kind === 'alternativo' ? matched.steps.map((x) => x.screenId) : ids.slice(1);
    const divergedId = source.find((id) => !principalIds.has(id));
    const shortest = Math.min(...taskPaths(task, ignored).map((p) => p.steps.length), Infinity);
    const ref = matched ? matched.steps.length : shortest;
    out.push({
      taskId: task.id,
      taskIndex,
      title: task.title,
      outcome,
      durationSec: Math.max(0, Math.round((end - start) / 1000)),
      visited,
      matchedPath: matched ? matched.kind : outcome === 'success' ? 'proprio' : 'nenhum',
      matchedLabel: matched ? matched.label : outcome === 'success' ? 'Caminho próprio (não mapeado)' : 'Não chegou ao fim',
      divergedAt: divergedId ? visited.find((v) => v.screenId === divergedId)?.screenName || names.get(divergedId) : undefined,
      offPathScreens: offPath,
      backtracks,
      extraSteps: Number.isFinite(ref) ? Math.max(0, ids.length - ref) : 0,
      helpRequests: sorted.filter((e) => e.eventType === 'AI_HELP' && e.taskId === task.id && inTask(e)).length,
      difficultyReports: sorted.filter((e) => e.eventType === 'TASK_ERROR' && e.taskId === task.id && inTask(e)).length
    });
  });
  return out;
}

/** Quanto a tarefa merece uma pergunta sobre o caminho (0 = nada a perguntar). */
export function journeyInterest(j: TaskJourney): number {
  let n = 0;
  if (j.matchedPath === 'alternativo') n += 3;
  if (j.matchedPath === 'proprio') n += 4;
  if (j.outcome === 'abandon') n += 4;
  n += Math.min(3, j.offPathScreens.length) * 1.5;
  n += Math.min(3, j.backtracks);
  if (j.extraSteps >= 2) n += 1;
  n += Math.min(2, j.helpRequests + j.difficultyReports);
  return n;
}

/**
 * Perguntas sem IA, tiradas só do que aconteceu (nada inventado). Usadas quando a IA
 * não está configurada ou não respondeu a tempo.
 */
export function localJourneyQuestions(journeys: TaskJourney[], max = 2): JourneyQuestion[] {
  const ranked = journeys.filter((j) => journeyInterest(j) >= 2).sort((a, b) => journeyInterest(b) - journeyInterest(a));
  const out: JourneyQuestion[] = [];
  for (const j of ranked) {
    if (out.length >= max) break;
    const t = `a tarefa ${j.taskIndex + 1} (“${j.title}”)`;
    const na = `Na tarefa ${j.taskIndex + 1} (“${j.title}”)`;
    let question = '';
    let reason = '';
    if (j.outcome === 'abandon') {
      const last = j.visited[j.visited.length - 1]?.screenName;
      question = `${na}, você parou${last ? ` na tela “${last}”` : ''}. O que fez você desistir ou o que estava faltando para continuar?`;
      reason = `Desistiu da tarefa ${j.taskIndex + 1}${last ? ` em “${last}”` : ''}.`;
    } else if (j.matchedPath === 'alternativo') {
      const first = j.divergedAt;
      question = `Para ${t}, você foi${first ? ` por “${first}”` : ' por um caminho diferente do mais comum'}. Por que escolheu esse caminho?`;
      reason = `Seguiu o caminho alternativo “${j.matchedLabel}” na tarefa ${j.taskIndex + 1}.`;
    } else if (j.matchedPath === 'proprio' || j.offPathScreens.length) {
      const off = j.offPathScreens[0];
      question = `${na}, você passou pela tela “${off || j.divergedAt || 'outra tela'}”. O que você esperava encontrar ali?`;
      reason = `Passou por tela fora dos caminhos mapeados na tarefa ${j.taskIndex + 1}${off ? ` (“${off}”)` : ''}.`;
    } else if (j.backtracks > 0) {
      question = `${na}, você voltou para telas que já tinha visto. O que fez você voltar?`;
      reason = `Voltou ${j.backtracks}x a telas já vistas na tarefa ${j.taskIndex + 1}.`;
    } else {
      question = `${na}, o que foi mais difícil de encontrar?`;
      reason = `Pediu ajuda ou relatou dificuldade na tarefa ${j.taskIndex + 1}.`;
    }
    out.push({ id: `AI_Q${out.length + 1}`, question, reason, taskId: j.taskId, engine: 'local' });
  }
  return out;
}

/** Texto curto da jornada, para a IA ler (sem dados pessoais). */
export function journeyBrief(test: UsabilityTest, journeys: TaskJourney[]): string {
  return journeys
    .map((j) => {
      const task = test.tasks.find((t) => t.id === j.taskId);
      const paths = taskPaths(task, test.ignoredScreens || [])
        .map((p) => `   - ${p.label}: ${p.steps.map((s) => s.screenName).join(' → ')}`)
        .join('\n');
      const went = j.visited.map((v) => (v.trigger ? `${v.screenName} (clicou em "${v.trigger}")` : v.screenName)).join(' → ');
      return [
        `Tarefa ${j.taskIndex + 1} [id ${j.taskId}]: ${j.title}`,
        `  Caminhos mapeados pelo pesquisador:\n${paths || '   - (nenhum)'}`,
        `  O que a pessoa fez: ${went || '(sem telas registradas)'}`,
        `  Resultado: ${j.outcome === 'success' ? 'concluiu' : j.outcome === 'abandon' ? 'desistiu' : 'não terminou'} em ${j.durationSec}s · caminho reconhecido: ${j.matchedLabel}${
          j.matchedPath === 'alternativo' ? ' (um caminho alternativo, não o principal)' : j.matchedPath === 'principal' ? ' (o principal)' : ''
        }`,
        j.divergedAt ? `  Onde saiu do caminho principal: ${j.divergedAt}` : '',
        `  Telas fora dos caminhos: ${j.offPathScreens.join(', ') || 'nenhuma'} · voltas a telas já vistas: ${j.backtracks} · passos a mais: ${j.extraSteps} · pedidos de ajuda: ${j.helpRequests} · dificuldades relatadas: ${j.difficultyReports}`
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n');
}
