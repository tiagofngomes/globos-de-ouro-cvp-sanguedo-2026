/**
 * API de DEMONSTRAÇÃO — totalmente separada da votação real.
 * Tudo vive no navegador (localStorage); nada é enviado para o Supabase.
 * Reproduz as mesmas regras do servidor para que a experiência seja fiel.
 */
import { byCategoryOrder, ELIGIBLE_MAX, ELIGIBLE_MIN, kindOf, votedInPhase } from '../lib/categories'
import { isGalaDayReached } from '../lib/format'
import { normalizeMemberNumber, normalizeText } from '../lib/normalize'
import type {
  AdminOverview,
  Candidate,
  Category,
  EventSettings,
  FinalistRow,
  GalaData,
  Member,
  Phase,
  ProposalRow,
  PublicResults,
  PublicState,
  ResultRow,
  SuperOverview,
  VotingApi,
  WinnerIssue,
} from '../api/types'
import { DEMO_CANDIDATES, DEMO_CATEGORIES } from './data'

const STORAGE_KEY = 'globos-cvp-demo-v3'
const DEMO_MEMBER_RANGE = { from: 1001, to: 1100 }

interface DemoState {
  phase: Phase
  settings: EventSettings
  categories: Category[]
  candidates: Candidate[]
  members: Member[]
  voted: Record<string, number[]> // member_id → fases em que votou
  tallies: Record<string, number> // `${phase}|${category}|${candidate}` → votos
  finalists: Record<string, string[]> // category → candidatos
  winners?: Record<string, string[]> // category → vencedor escolhido pela pessoa de fora (um só)
  aliases?: Record<string, { token: string; first: string; last: string }> // candidato → nome de substituição (ecrã do Super Admin)
  sessions: Record<string, { member_id: string; phase: 1 | 2; expires: number }>
}

// --------------------------------------------------------------- seed ------

function mulberry32(seed: number) {
  return () => {
    seed |= 0
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function seedState(): DemoState {
  const rand = mulberry32(2026)
  const categories = DEMO_CATEGORIES.map((c) => ({ ...c, active: true }))
  const candidates: Candidate[] = DEMO_CANDIDATES.map((name, i) => ({
    id: `cand-${i + 1}`,
    name,
    active: true,
    created_at: '2026-11-20T00:00:00Z',
  }))
  const members: Member[] = []
  for (let n = DEMO_MEMBER_RANGE.from; n <= DEMO_MEMBER_RANGE.to; n++) {
    members.push({ id: `mem-${n}`, member_number: String(n), active: true, created_at: '2026-11-20T00:00:00Z', voted_phase1: false, voted_phase2: false })
  }

  // Resultados simulados: 68 membros (1033–1100) já votaram na 1.ª fase.
  const tallies: Record<string, number> = {}
  const voted: Record<string, number[]> = {}
  for (const m of members.slice(32)) voted[m.id] = [1]
  categories.forEach((cat, ci) => {
    // cada categoria tem "favoritos" diferentes, com pesos decrescentes
    const weights = candidates.map((_, i) => {
      const shifted = (i + ci * 3) % candidates.length
      return Math.max(0.15, 1 - shifted * 0.075) * (0.6 + rand() * 0.8)
    })
    const total = weights.reduce((a, b) => a + b, 0)
    for (let v = 0; v < 68; v++) {
      let r = rand() * total
      let idx = 0
      while (r > weights[idx]) r -= weights[idx++]
      const key = `1|${cat.id}|${candidates[idx].id}`
      tallies[key] = (tallies[key] ?? 0) + 1
    }
  })
  // Força um empate na 5.ª posição da categoria "Inovação" para demonstrar a resolução.
  const inov = categories.find((c) => c.slug === 'inovacao')!
  const ranking = candidates.map((c) => ({ id: c.id, v: tallies[`1|${inov.id}|${c.id}`] ?? 0 })).sort((a, b) => b.v - a.v)
  if (ranking.length > 6) {
    // transfere votos de um candidato mais abaixo para manter o total igual ao nº de votantes
    const diff = ranking[4].v - ranking[5].v
    const donor = ranking.slice(6).find((r) => r.v >= diff)
    if (diff > 0 && donor) {
      tallies[`1|${inov.id}|${ranking[5].id}`] = ranking[5].v + diff
      tallies[`1|${inov.id}|${donor.id}`] = donor.v - diff
    }
  }

  return {
    phase: 'phase1',
    settings: {
      phase1_opens_at: '2026-11-20T00:00:00Z',
      phase1_closes_at: '2026-12-10T23:59:59Z',
      phase2_opens_at: '2026-12-11T00:00:00Z',
      phase2_closes_at: null,
      gala_at: null,
      voting_paused: false,
      finalists_per_category: 5,
      finalists_confirmed: false,
      finalists_confirmed_at: null,
      results_published: false,
    },
    categories,
    candidates,
    members,
    voted,
    tallies,
    finalists: {},
    sessions: {},
  }
}

// ------------------------------------------------------------- storage -----

function load(): DemoState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) return JSON.parse(raw) as DemoState
  } catch {
    /* sem armazenamento: usa estado em memória */
  }
  return seedState()
}

let state: DemoState = load()
const listeners = new Set<() => void>()

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    /* ignora */
  }
  listeners.forEach((l) => l())
}

export function subscribeDemo(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getDemoPhase(): Phase {
  return state.phase
}

export function resetDemo() {
  state = seedState()
  save()
}

/** Muda a fase simulada (painel da demonstração). */
export function setDemoPhase(phase: Phase) {
  if ((phase === 'phase2' || phase === 'awaiting_gala' || phase === 'results') && !state.settings.finalists_confirmed) {
    // resolve automaticamente eventuais empates escolhendo os primeiros
    const proposal = computeProposal()
    const n = state.settings.finalists_per_category
    state.finalists = {}
    for (const cat of votingCategories(2)) {
      state.finalists[cat.id] =
        kindOf(cat) === 'phase2'
          ? eligibleActive(cat)
          : proposal
              .filter((p) => p.category_id === cat.id && p.status !== 'out')
              .slice(0, Math.min(8, Math.max(2, n)))
              .map((p) => p.candidate_id)
    }
    state.settings.finalists_confirmed = true
    state.settings.finalists_confirmed_at = new Date().toISOString()
  }
  if ((phase === 'awaiting_gala' || phase === 'results') && !hasPhase2Votes()) simulatePhase2()
  // na demonstração, a gala fica para hoje (para se poder experimentar a gala verdadeira)
  if ((phase === 'awaiting_gala' || phase === 'results') && !isGalaDayReached(state.settings.gala_at, Date.now()))
    state.settings.gala_at = new Date().toISOString()
  state.settings.results_published = phase === 'results'
  state.phase = phase
  save()
}

export const DEMO_HINT = `Na demonstração, use um código entre ${DEMO_MEMBER_RANGE.from} e ${DEMO_MEMBER_RANGE.to}.`

// ------------------------------------------------------------- helpers -----

const delay = (ms = 350) => new Promise((r) => setTimeout(r, ms + Math.random() * 200))
const activeCategories = () => state.categories.filter((c) => c.active !== false).sort(byCategoryOrder)
/** categorias votadas nesta fase (1ª: só "Todas as fases"; 2ª: também "Apenas 2ª fase") */
const votingCategories = (phase: 1 | 2) => activeCategories().filter((c) => votedInPhase(c, phase))
const isActiveCandidate = (id: string) => state.candidates.some((c) => c.id === id && c.active)
/** pessoas ativas escolhidas numa categoria "Apenas 2ª fase" */
const eligibleActive = (c: Category) => (c.eligible ?? []).filter(isActiveCandidate)
/** prémios secretos ativos ainda sem o vencedor escrito */
const secretMissing = () => activeCategories().filter((c) => kindOf(c) === 'secret' && !c.secret_winner).map((c) => c.id)
/** como no servidor: o que o público vê de uma categoria (nunca o vencedor secreto nem as pessoas escolhidas) */
const publicCategory = ({ id, slug, name, description, icon, sort_order, kind }: Category): Category => ({
  id,
  slug,
  name,
  description,
  icon,
  sort_order,
  kind: kind ?? 'all',
})
const candidateName = (id: string) => state.candidates.find((c) => c.id === id)?.name ?? 'Desconhecido'

/** Como no servidor: os resultados de uma fase só ficam visíveis depois de essa fase fechar. */
function resultsVisible(phase: 1 | 2) {
  if (phase === 1) return !['pre_voting', 'phase1'].includes(state.phase) && !(state.phase === 'paused' && !state.settings.finalists_confirmed)
  // SURPRESA: os resultados da 2ª fase só ficam visíveis depois de publicados
  return state.phase === 'results'
}
/** A 2ª fase já terminou (os vencedores estão definidos pelos votos). */
const phase2Closed = () => state.phase === 'awaiting_gala' || state.phase === 'results'

/** Como no servidor: vencedores da 2ª fase por categoria (com a escolha da pessoa de fora). */
function categoryWinners(catId: string) {
  const fins = state.finalists[catId] ?? []
  const votes = (id: string) => state.tallies[`2|${catId}|${id}`] ?? 0
  const max = Math.max(0, ...fins.map(votes))
  const top = fins.filter((id) => max > 0 && votes(id) === max)
  const chosen = state.winners?.[catId] ?? []
  const decided = chosen.length > 0
  const tied = top.length > 1
  return { top, tied, decided, winners: decided ? chosen : tied ? [] : top }
}
/**
 * Como no servidor (winner_issues): empates por decidir e pessoas em 1º lugar em mais do que
 * uma categoria votada. Os prémios secretos (escritos à mão) não entram nesta verificação.
 */
type Issue = { kind: WinnerIssue['kind']; category_id: string; candidate_id: string | null }
function winnerIssues(): Issue[] {
  const voted = votingCategories(2)
  const wins = voted.flatMap((c) => {
    const w = categoryWinners(c.id)
    return w.winners.map((id) => ({ category_id: c.id, candidate_id: id, decided: w.decided }))
  })
  const out: Issue[] = []
  for (const c of voted) {
    const w = categoryWinners(c.id)
    if (w.tied && !w.decided) out.push({ kind: 'tie', category_id: c.id, candidate_id: null })
  }
  const byPerson = new Map<string, typeof wins>()
  for (const w of wins) byPerson.set(w.candidate_id, [...(byPerson.get(w.candidate_id) ?? []), w])
  for (const list of byPerson.values())
    if (list.length > 1 && !list.every((x) => x.decided))
      list.forEach((x) => out.push({ kind: 'multi', category_id: x.category_id, candidate_id: x.candidate_id }))
  return out
}
function issuesCount() {
  const list = winnerIssues()
  return (
    list.filter((i) => i.kind === 'tie').length +
    new Set(list.filter((i) => i.kind === 'multi').map((i) => i.candidate_id)).size
  )
}
/** Como no servidor (admin_gala_data): antes da publicação, só o SuperAdmin abre a gala verdadeira. */
function demoGalaData(superadmin: boolean): GalaData {
  if (!phase2Closed()) return { ok: false, error: 'phase2_open' }
  if (!state.settings.results_published && !isGalaDayReached(state.settings.gala_at, Date.now())) return { ok: false, error: 'before_gala' }
  if (issuesCount() > 0) return { ok: false, error: 'issues' }
  if (!state.settings.results_published && !superadmin) return { ok: false, error: 'superadmin' }
  const rows: ResultRow[] = votingCategories(2).flatMap((cat) => {
    const winners = categoryWinners(cat.id).winners
    return (state.finalists[cat.id] ?? []).map((id) => ({
      category_id: cat.id,
      candidate_id: id,
      candidate_name: candidateName(id),
      votes: state.tallies[`2|${cat.id}|${id}`] ?? 0,
      is_finalist: true,
      is_winner: winners.includes(id),
    }))
  })
  return { ok: true, rows }
}
/** Como no servidor: o que impede a publicação (antes de verificar quem publica). */
function publishError(galaAt: string | null): string | null {
  if (issuesCount() > 0) return 'Há uma situação a resolver antes da gala.'
  if (secretMissing().length) return 'Falta escrever o vencedor de um prémio secreto. Escrevam-no em Categorias antes de publicar.'
  if (!isGalaDayReached(galaAt, Date.now())) return 'Os resultados só podem ser publicados a partir do dia da gala.'
  return null
}
// Como no servidor (resolver_ensure_aliases): nomes de substituição para TODOS os finalistas, sem
// nenhuma palavra dos nomes verdadeiros e sem primeiros nomes nem apelidos repetidos.
const ALIAS_FIRSTS = ['Afonso', 'Alice', 'Amélia', 'Aurora', 'Benedita', 'Bernardo', 'Brás', 'Caetano', 'Camila', 'Carminho', 'Cecília', 'Clara', 'Clotilde', 'Constança', 'Dinis', 'Duarte', 'Elisa', 'Emília', 'Estela', 'Eva', 'Fausto', 'Flávia', 'Florbela', 'Francisca', 'Gaspar', 'Gil', 'Graça', 'Guilherme', 'Helena', 'Henrique', 'Hugo', 'Ilda', 'Irene', 'Íris', 'Isaura', 'Jacinto', 'Jaime', 'Joaquim', 'Judite', 'Júlio', 'Laura', 'Leandro', 'Leonor', 'Lídia', 'Lourenço', 'Lúcio', 'Luísa', 'Madalena', 'Mafalda', 'Manuela', 'Matias', 'Matilde', 'Mauro', 'Natália', 'Noémia', 'Norberto', 'Octávio', 'Olga', 'Olívia', 'Óscar', 'Otília', 'Pilar', 'Quitéria', 'Raquel', 'Raul', 'Rebeca', 'Romeu', 'Rosário', 'Salvador', 'Samuel', 'Sebastião', 'Silvana', 'Simão', 'Telmo', 'Teodoro', 'Tomé', 'Úrsula', 'Valentim', 'Valéria', 'Vera', 'Vicente', 'Violeta', 'Virgílio', 'Xavier', 'Yara', 'Zélia', 'Zita', 'Abel', 'Adelaide', 'Aires', 'Amadeu', 'Anselmo', 'Aurélio', 'Celeste', 'Crispim', 'Delfina', 'Elvira', 'Ernesto', 'Fabrício', 'Gervásio', 'Glória', 'Herculano', 'Hortense', 'Inácio', 'Leonel', 'Lucinda', 'Marcelo', 'Noel', 'Orlando', 'Palmira', 'Ricardina', 'Severino', 'Tarcísio', 'Ulisses', 'Vitorino', 'Zacarias']
const ALIAS_LASTS = ['Albuquerque', 'Almada', 'Amaral', 'Arruda', 'Bacelar', 'Barreto', 'Bettencourt', 'Bivar', 'Brandão', 'Cabral', 'Caldeira', 'Calado', 'Câmara', 'Carmona', 'Castelo', 'Cerqueira', 'Cortês', 'Damasceno', 'Dantas', 'Drummond', 'Espinosa', 'Falcão', 'Fragoso', 'Frazão', 'Galvão', 'Garrido', 'Gouveia', 'Guedes', 'Jardim', 'Lacerda', 'Leitão', 'Loureiro', 'Macedo', 'Magalhães', 'Malheiro', 'Matoso', 'Medeiros', 'Menezes', 'Moniz', 'Nóbrega', 'Novais', 'Pacheco', 'Paiva', 'Palhares', 'Pimentel', 'Portela', 'Quaresma', 'Queirós', 'Rebelo', 'Resende', 'Sampaio', 'Saraiva', 'Seixas', 'Sequeira', 'Simas', 'Sottomayor', 'Valadares', 'Valente', 'Veloso', 'Viana', 'Vilaça', 'Zuzarte', 'Abrantes', 'Antas', 'Aragão', 'Arnaut', 'Baião', 'Belchior', 'Bulhões', 'Cardim', 'Couceiro', 'Faustino', 'Feijó', 'Gamboa', 'Godinho', 'Henriques', 'Lemos', 'Lobato', 'Mascarenhas', 'Meireles', 'Mesquita', 'Noronha', 'Pestana', 'Prates', 'Quintela', 'Rosado', 'Salgueiro', 'Serpa', 'Tamagnini', 'Tojal', 'Trindade', 'Varela', 'Vidal']
function ensureAliases() {
  const words = new Set(state.candidates.flatMap((c) => normalizeText(c.name).split(' ')))
  const aliases = { ...(state.aliases ?? {}) }
  for (const [id, a] of Object.entries(aliases)) if (words.has(normalizeText(a.first)) || words.has(normalizeText(a.last))) delete aliases[id]
  const finalists = [...new Set(Object.values(state.finalists).flat())]
  const shuffle = <T,>(list: T[]) => [...list].sort(() => Math.random() - 0.5)
  for (const id of finalists) {
    if (aliases[id]) continue
    const usedF = new Set(Object.values(aliases).map((a) => normalizeText(a.first)))
    const usedL = new Set(Object.values(aliases).map((a) => normalizeText(a.last)))
    const n = Object.keys(aliases).length + 1
    const first = shuffle(ALIAS_FIRSTS).find((x) => !words.has(normalizeText(x)) && !usedF.has(normalizeText(x))) ?? `Pessoa ${n}`
    const last = shuffle(ALIAS_LASTS).find((x) => !words.has(normalizeText(x)) && !usedL.has(normalizeText(x))) ?? `N${n}`
    aliases[id] = { token: crypto.getRandomValues(new Uint32Array(4)).join(''), first, last }
  }
  state.aliases = aliases
  save()
}
/** Como no servidor (resolver_reach): categorias em conflito e as que podem entrar por causa de uma escolha. */
function resolverReach(): string[] {
  const reach = [...new Set(winnerIssues().map((i) => i.category_id))]
  for (let i = 0; i < reach.length; i++)
    for (const id of state.finalists[reach[i]] ?? [])
      for (const c of votingCategories(2)) if (!reach.includes(c.id) && categoryWinners(c.id).winners.includes(id)) reach.push(c.id)
  return reach
}
function superOverview(): SuperOverview {
  if (state.settings.results_published) return { ok: false, error: 'Os resultados já foram publicados.' }
  if (!phase2Closed()) return { ok: false, error: 'A 2ª fase ainda não terminou.' }
  ensureAliases()
  const al = state.aliases ?? {}
  const reach = resolverReach()
  return {
    ok: true,
    categories: votingCategories(2)
      .filter((c) => reach.includes(c.id))
      .map((c) => {
        const w = categoryWinners(c.id)
        return {
          category_id: c.id,
          name: c.name,
          kind: kindOf(c),
          decided: w.decided,
          finalists: (state.finalists[c.id] ?? [])
            .map((id) => ({
              token: al[id].token,
              name: state.candidates.find((x) => x.id === id)?.name ?? '?',
              votes: state.tallies[`2|${c.id}|${id}`] ?? 0,
              is_winner: w.winners.includes(id),
            }))
            .sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name, 'pt')),
        }
      }),
    issues: winnerIssues().map((i) => ({ kind: i.kind, category_id: i.category_id, token: i.candidate_id ? (al[i.candidate_id]?.token ?? null) : null })),
  }
}

function hasPhase2Votes() {
  return Object.keys(state.tallies).some((k) => k.startsWith('2|'))
}

function simulatePhase2() {
  const rand = mulberry32(11)
  const voters = state.members.slice(40)
  for (const m of voters) state.voted[m.id] = Array.from(new Set([...(state.voted[m.id] ?? []), 2]))
  for (const cat of activeCategories()) {
    const fins = state.finalists[cat.id] ?? []
    if (!fins.length) continue
    const weights = fins.map((_, i) => 1.4 - i * 0.22 + rand() * 0.5)
    const total = weights.reduce((a, b) => a + b, 0)
    for (let v = 0; v < voters.length; v++) {
      let r = rand() * total
      let idx = 0
      while (r > weights[idx]) r -= weights[idx++]
      const key = `2|${cat.id}|${fins[idx]}`
      state.tallies[key] = (state.tallies[key] ?? 0) + 1
    }
  }
}

function computeProposal(): ProposalRow[] {
  const n = state.settings.finalists_per_category
  const rows: ProposalRow[] = []
  for (const cat of votingCategories(1)) {
    const ranked = state.candidates
      .map((c) => ({ c, v: state.tallies[`1|${cat.id}|${c.id}`] ?? 0 }))
      .filter((x) => x.v > 0)
      .sort((a, b) => b.v - a.v || a.c.name.localeCompare(b.c.name, 'pt'))
    const cut = ranked.length >= n ? ranked[n - 1].v : null
    const atOrAbove = cut === null ? ranked.length : ranked.filter((x) => x.v >= cut).length
    ranked.forEach((x, i) => {
      let status: ProposalRow['status']
      if (cut === null || x.v > cut) status = 'qualified'
      else if (x.v === cut) status = atOrAbove > n ? 'tied' : 'qualified'
      else status = 'out'
      rows.push({ category_id: cat.id, candidate_id: x.c.id, candidate_name: x.c.name, votes: x.v, rank_pos: i + 1, status })
    })
  }
  return rows
}

function tiesList(): string[] {
  return Array.from(
    new Set(
      computeProposal()
        .filter((p) => p.status === 'tied')
        .map((p) => p.category_id),
    ),
  )
}

// ------------------------------------------------------------------ API ----

export function createDemoApi(): VotingApi {
  let adminSignedIn = sessionStorage.getItem('globos-cvp-demo-admin') === '1'

  return {
    mode: 'demo',

    async getPublicState(): Promise<PublicState> {
      await delay(120)
      const s = state.settings
      return {
        server_now: new Date().toISOString(),
        phase: state.phase,
        phase1_opens_at: s.phase1_opens_at,
        phase1_closes_at: s.phase1_closes_at,
        phase2_opens_at: s.phase2_opens_at,
        phase2_closes_at: s.phase2_closes_at,
        gala_at: s.gala_at,
        finalists_per_category: s.finalists_per_category,
        // como no servidor: "Apenas 2ª fase" só depois do fecho da 1ª fase; prémios secretos só depois de publicar
        categories: activeCategories()
          .filter((c) => kindOf(c) === 'all' || (kindOf(c) === 'phase2' && resultsVisible(1)) || (kindOf(c) === 'secret' && state.phase === 'results'))
          .map(publicCategory),
        codes_numeric: state.members.filter((m) => m.active).every((m) => /^[0-9]+$/.test(m.member_number)),
      }
    },

    async startSession(memberNumber) {
      await delay(700)
      if (state.phase !== 'phase1' && state.phase !== 'phase2') return { ok: false, error: 'voting_closed', phase: state.phase }
      const num = normalizeMemberNumber(memberNumber)
      const member = state.members.find((m) => m.member_number === num && m.active)
      if (!member) return { ok: false, error: 'not_authorized' }
      const phaseN = state.phase === 'phase1' ? 1 : 2
      if (state.voted[member.id]?.includes(phaseN)) return { ok: false, error: 'already_voted', phase: state.phase }
      const token = `demo-${crypto.getRandomValues(new Uint32Array(2)).join('')}`
      state.sessions = { [token]: { member_id: member.id, phase: phaseN, expires: Date.now() + 45 * 60_000 } }
      save()
      return {
        ok: true,
        token,
        phase: state.phase,
        expires_at: new Date(Date.now() + 45 * 60_000).toISOString(),
        candidates: phaseN === 1 ? state.candidates.filter((c) => c.active).map(({ id, name }) => ({ id, name })) : [],
        finalists:
          phaseN === 2
            ? Object.entries(state.finalists).flatMap(([category_id, ids]) =>
                ids.map((candidate_id) => ({ category_id, candidate_id, name: candidateName(candidate_id) })),
              )
            : [],
      }
    },

    async submitBallot(token, votes) {
      await delay(1100)
      const session = state.sessions[token]
      if (!session || session.expires < Date.now()) return { ok: false, error: 'session_expired' }
      const phaseN = state.phase === 'phase1' ? 1 : state.phase === 'phase2' ? 2 : null
      if (phaseN !== session.phase) return { ok: false, error: 'voting_closed' }
      const cats = votingCategories(phaseN)
      if (
        votes.length !== cats.length ||
        new Set(votes.map((v) => v.category_id)).size !== cats.length ||
        votes.some((v) => !cats.some((c) => c.id === v.category_id)) ||
        (phaseN === 2 && votes.some((v) => !(state.finalists[v.category_id] ?? []).includes(v.candidate_id)))
      ) {
        return { ok: false, error: 'invalid_ballot' }
      }
      if (state.voted[session.member_id]?.includes(phaseN)) return { ok: false, error: 'already_voted' }
      state.voted[session.member_id] = [...(state.voted[session.member_id] ?? []), phaseN]
      for (const v of votes) {
        const key = `${phaseN}|${v.category_id}|${v.candidate_id}`
        state.tallies[key] = (state.tallies[key] ?? 0) + 1
      }
      delete state.sessions[token]
      save()
      return { ok: true }
    },

    async getPublicResults(): Promise<PublicResults> {
      await delay(200)
      if (state.phase !== 'results') return { published: false }
      return {
        published: true,
        categories: activeCategories().map((cat) => {
          const base = { category_id: cat.id, name: cat.name, icon: cat.icon, description: cat.description, kind: kindOf(cat) }
          // prémio secreto: só o vencedor escrito à mão
          if (kindOf(cat) === 'secret')
            return { ...base, finalists: cat.secret_winner ? [{ candidate_id: cat.id, name: cat.secret_winner, winner: true }] : [] }
          const fins = (state.finalists[cat.id] ?? [])
            .map((id) => ({ id, v: state.tallies[`2|${cat.id}|${id}`] ?? 0 }))
            .sort((a, b) => b.v - a.v || candidateName(a.id).localeCompare(candidateName(b.id), 'pt'))
          const winners = categoryWinners(cat.id).winners
          // como no servidor: só os vencedores (nem votos, nem a ordem dos outros finalistas)
          return {
            ...base,
            finalists: fins
              .filter((f) => winners.includes(f.id))
              .map((f) => ({ candidate_id: f.id, name: candidateName(f.id), winner: true }))
              .sort((a, b) => a.name.localeCompare(b.name, 'pt')),
          }
        }),
      }
    },

    admin: {
      async getSessionEmail() {
        return adminSignedIn ? 'demo@globos.local' : null
      },
      async signIn() {
        await delay(500)
        adminSignedIn = true
        sessionStorage.setItem('globos-cvp-demo-admin', '1')
        return { ok: true }
      },
      async signOut() {
        adminSignedIn = false
        sessionStorage.removeItem('globos-cvp-demo-admin')
      },
      async isAdmin() {
        return adminSignedIn
      },

      async overview(): Promise<AdminOverview> {
        await delay(150)
        const voters = (p: number) => Object.values(state.voted).filter((v) => v.includes(p)).length
        return {
          server_now: new Date().toISOString(),
          phase: state.phase,
          settings: state.settings,
          members_total: state.members.length,
          members_active: state.members.filter((m) => m.active).length,
          phase1_voters: voters(1),
          phase2_voters: voters(2),
          candidates_active: state.candidates.filter((c) => c.active).length,
          categories_active: activeCategories().length,
          finalists_count: Object.values(state.finalists).flat().length,
          results_visible: { phase1: resultsVisible(1), phase2: resultsVisible(2) },
          winner_ties: [],
          phase2_closed: phase2Closed(),
          issues: phase2Closed() && !state.settings.results_published ? issuesCount() : 0,
          secret_missing: secretMissing(),
          ties: state.settings.finalists_confirmed || !resultsVisible(1) ? [] : tiesList(),
        }
      },

      async results(phase): Promise<ResultRow[]> {
        await delay(150)
        if (!resultsVisible(phase)) return []
        const rows: ResultRow[] = []
        for (const cat of votingCategories(phase)) {
          const fins = state.finalists[cat.id] ?? []
          const ids = phase === 1 ? state.candidates.map((c) => c.id) : fins
          for (const id of ids) {
            const votes = state.tallies[`${phase}|${cat.id}|${id}`] ?? 0
            if (phase === 1 && votes === 0) continue
            rows.push({
              category_id: cat.id,
              candidate_id: id,
              candidate_name: candidateName(id),
              votes,
              is_finalist: fins.includes(id),
              is_winner: phase === 2 && categoryWinners(cat.id).winners.includes(id),
            })
          }
        }
        return rows.sort((a, b) => b.votes - a.votes)
      },

      async finalistProposal() {
        await delay(150)
        return resultsVisible(1) ? computeProposal() : []
      },

      async setFinalists(selection) {
        await delay(300)
        if (hasPhase2Votes()) return { ok: false, error: 'A 2ª fase já tem votos: não é possível alterar os finalistas.' }
        if (state.phase === 'phase1' || state.phase === 'pre_voting') return { ok: false, error: 'A 1ª fase ainda está aberta.' }
        for (const c of votingCategories(2)) {
          if (kindOf(c) === 'phase2') {
            const k = eligibleActive(c).length
            if (k < ELIGIBLE_MIN || k > ELIGIBLE_MAX)
              return { ok: false, error: `A categoria "${c.name}" (apenas 2ª fase) precisa de 2 a 8 pessoas ativas escolhidas em Categorias.` }
            continue
          }
          const voted = state.candidates.filter((x) => (state.tallies[`1|${c.id}|${x.id}`] ?? 0) > 0).length
          const sel = new Set(selection[c.id] ?? []).size
          if (voted === 0) return { ok: false, error: `A categoria "${c.name}" não teve votos na 1ª fase. Desative-a em Categorias para poder aprovar.` }
          if (sel < Math.min(2, voted) || sel > 8) return { ok: false, error: 'Cada categoria tem de ter entre 2 e 8 finalistas.' }
        }
        // "Todas as fases": a seleção; "Apenas 2ª fase": as pessoas escolhidas (ativas)
        state.finalists = {}
        for (const c of votingCategories(2)) state.finalists[c.id] = kindOf(c) === 'phase2' ? eligibleActive(c) : [...new Set(selection[c.id] ?? [])]
        state.winners = {}
        state.settings.finalists_confirmed = true
        state.settings.finalists_confirmed_at = new Date().toISOString()
        save()
        return { ok: true }
      },

      async listFinalists(): Promise<FinalistRow[]> {
        await delay(150)
        return Object.entries(state.finalists)
          .flatMap(([category_id, ids]) => ids.map((candidate_id) => ({ category_id, candidate_id, candidate_name: candidateName(candidate_id) })))
          .sort((a, b) => a.candidate_name.localeCompare(b.candidate_name, 'pt'))
      },
      async galaData() {
        await delay(200)
        return demoGalaData(false)
      },
      async openSuper(user, password) {
        await delay(500)
        // demonstração: qualquer utilizador e palavra-passe servem (a verdadeira nunca está no site)
        if (!user.trim() || !password) return { ok: false, error: 'Credenciais inválidas.' }
        return {
          ok: true,
          session: {
            overview: async () => {
              await delay(150)
              return superOverview()
            },
            setWinner: async (categoryId, token) => {
              await delay(250)
              if (state.settings.results_published) return { ok: false, error: 'Os resultados já foram publicados: os vencedores já não podem ser mudados.' }
              if (!phase2Closed()) return { ok: false, error: 'A 2ª fase ainda não terminou.' }
              if (!votingCategories(2).some((c) => c.id === categoryId)) return { ok: false, error: 'Categoria inválida.' }
              // como no servidor: a referência opaca é convertida na pessoa verdadeira
              const candidateId = token === null ? null : (Object.entries(state.aliases ?? {}).find(([, a]) => a.token === token)?.[0] ?? '')
              if (candidateId !== null && !(state.finalists[categoryId] ?? []).includes(candidateId))
                return { ok: false, error: 'Esta pessoa não é finalista nesta categoria.' }
              const w = categoryWinners(categoryId)
              if (!resolverReach().includes(categoryId) && !w.decided && !(candidateId && w.winners.includes(candidateId)))
                return { ok: false, error: 'Esta categoria não tem nenhuma situação a resolver.' }
              const winners = { ...(state.winners ?? {}) }
              if (candidateId === null) delete winners[categoryId]
              else {
                if (!(state.finalists[categoryId] ?? []).includes(candidateId)) return { ok: false, error: 'Esta pessoa não é finalista nesta categoria.' }
                winners[categoryId] = [candidateId]
              }
              state.winners = winners
              save()
              return superOverview()
            },
            galaData: async () => {
              await delay(200)
              return demoGalaData(true)
            },
            publish: async () => {
              await delay(300)
              if (state.settings.results_published) return { ok: true }
              const err = publishError(state.settings.gala_at)
              if (err) return { ok: false, error: err }
              state.settings = { ...state.settings, results_published: true }
              state.aliases = {}
              if (!hasPhase2Votes() && state.settings.finalists_confirmed) simulatePhase2()
              state.phase = 'results'
              save()
              return { ok: true }
            },
            close: async () => {},
          },
        }
      },
      async resetFinalists() {
        if (hasPhase2Votes()) return { ok: false, error: 'A 2ª fase já tem votos: não é possível repor os finalistas.' }
        state.finalists = {}
        state.settings.finalists_confirmed = false
        state.settings.finalists_confirmed_at = null
        save()
        return { ok: true }
      },

      async updateSettings(patch) {
        await delay(250)
        // como no servidor: recomendação de finalistas entre 2 e 8
        if (patch.finalists_per_category !== undefined && (patch.finalists_per_category < 2 || patch.finalists_per_category > 8))
          return { ok: false, error: 'O número de finalistas tem de estar entre 2 e 8.' }
        // como no servidor: as fases nunca se sobrepõem
        const next = { ...state.settings, ...patch }
        const ms = (v: string | null) => (v ? new Date(v).getTime() : null)
        if (
          ms(next.phase1_opens_at)! >= ms(next.phase1_closes_at)! ||
          ms(next.phase1_closes_at)! > ms(next.phase2_opens_at)! ||
          (next.phase2_closes_at !== null && ms(next.phase2_closes_at)! <= ms(next.phase2_opens_at)!)
        )
          return { ok: false, error: 'As datas estão fora de ordem.' }
        // como no servidor: situações a resolver, prémios secretos, dia da gala e, por fim, só o SuperAdmin publica
        if (patch.results_published === false && state.settings.results_published)
          return { ok: false, error: 'Só o Super Admin tem permissão para ocultar os resultados.' }
        if (patch.results_published && !state.settings.results_published)
          return { ok: false, error: publishError(next.gala_at) ?? 'Só o Super Admin tem permissão para publicar os resultados.' }
        state.settings = next
        if (patch.results_published !== undefined) {
          if (patch.results_published) {
            if (!hasPhase2Votes() && state.settings.finalists_confirmed) simulatePhase2()
            state.phase = 'results'
          } else if (state.phase === 'results') state.phase = 'awaiting_gala'
        }
        save()
        return { ok: true }
      },

      async resetVotes(phase, confirmation) {
        // como no servidor: depois de publicar, ninguém apaga os votos
        if (state.settings.results_published) return { ok: false, error: 'Os resultados já foram publicados: os votos já não podem ser apagados.' }
        if (confirmation !== 'APAGAR') return { ok: false, error: 'Confirmação inválida.' }
        for (const k of Object.keys(state.tallies)) if (k.startsWith(`${phase}|`)) delete state.tallies[k]
        for (const id of Object.keys(state.voted)) state.voted[id] = state.voted[id].filter((p) => p !== phase)
        // como no servidor: apagar os votos da 2ª fase apaga também as escolhas da pessoa de fora
        if (phase === 2) {
          state.winners = {}
          state.aliases = {}
        }
        save()
        return { ok: true }
      },

      async listCategories() {
        return [...state.categories]
          .sort(byCategoryOrder)
          .map((c) => ({ ...c, kind: kindOf(c), eligible: c.eligible ?? [], secret_winner: c.secret_winner ?? null }))
      },
      async setEligible(categoryId, candidateIds) {
        await delay(200)
        const cat = state.categories.find((c) => c.id === categoryId)
        if (!cat || kindOf(cat) !== 'phase2') return { ok: false, error: 'Esta categoria não é "Apenas 2ª fase".' }
        if (state.settings.finalists_confirmed)
          return { ok: false, error: 'Os finalistas já foram aprovados: as pessoas desta categoria já não podem ser mudadas.' }
        const ids = [...new Set(candidateIds)]
        if (ids.length < ELIGIBLE_MIN || ids.length > ELIGIBLE_MAX) return { ok: false, error: 'Escolham entre 2 e 8 pessoas.' }
        if (!ids.every(isActiveCandidate)) return { ok: false, error: 'Só podem ser escolhidas pessoas ativas da lista de candidatos.' }
        state.categories = state.categories.map((c) => (c.id === categoryId ? { ...c, eligible: ids } : c))
        save()
        return { ok: true }
      },
      async reorderCategories(ids) {
        state.categories = state.categories.map((c) => (ids.includes(c.id) ? { ...c, sort_order: ids.indexOf(c.id) + 1 } : c))
        save()
        return { ok: true }
      },
      async saveCategory(c) {
        // como no servidor: depois de publicar, as categorias ficam fechadas (só a ordem pode mudar)
        if (state.settings.results_published) {
          const old = c.id ? state.categories.find((x) => x.id === c.id) : undefined
          const same =
            old &&
            c.name === old.name &&
            (c.description ?? old.description) === old.description &&
            (c.icon ?? old.icon) === old.icon &&
            (c.active ?? old.active ?? true) === (old.active ?? true) &&
            (c.kind ?? kindOf(old)) === kindOf(old) &&
            (c.secret_winner === undefined || (c.secret_winner ?? null) === (old.secret_winner ?? null))
          if (!same) return { ok: false, error: old ? 'Os resultados já foram publicados: as categorias já não podem ser alteradas.' : 'Os resultados já foram publicados: já não é possível criar categorias.' }
        }
        // como no servidor (guard_categories): o que pode partir a votação fica bloqueado
        const s = state.settings
        const published = s.results_published
        const winnerOf = (kind: string, w: string | null | undefined) => (kind === 'secret' ? (w ?? '').trim().replace(/\s+/g, ' ') || null : null)
        if (c.id) {
          const old = state.categories.find((x) => x.id === c.id)
          if (!old) return { ok: false, error: 'Categoria não encontrada.' }
          const oldKind = kindOf(old)
          const kind = c.kind ?? oldKind
          const next: Category = {
            ...old,
            name: c.name,
            description: c.description ?? old.description,
            icon: c.icon ?? old.icon,
            sort_order: c.sort_order ?? old.sort_order,
            active: c.active ?? old.active ?? true,
            kind,
            secret_winner: winnerOf(kind, c.secret_winner !== undefined ? c.secret_winner : old.secret_winner),
            eligible: kind === 'phase2' ? (old.eligible ?? []) : [],
          }
          if (kind !== oldKind && state.phase !== 'pre_voting') return { ok: false, error: 'O tipo da categoria só pode ser mudado antes de a 1ª fase abrir.' }
          const changed =
            next.name !== old.name ||
            next.description !== old.description ||
            next.icon !== old.icon ||
            next.active !== (old.active ?? true) ||
            (next.secret_winner ?? null) !== (old.secret_winner ?? null) ||
            kind !== oldKind
          if ((oldKind === 'secret' || kind === 'secret') && published && changed)
            return { ok: false, error: 'Os resultados já foram publicados: os prémios secretos já não podem ser alterados.' }
          if (next.active && old.active === false && kind !== 'secret' && s.finalists_confirmed && !(state.finalists[old.id] ?? []).length)
            return { ok: false, error: 'Os finalistas já foram aprovados e esta categoria não tem finalistas: não pode ser ativada agora.' }
          state.categories = state.categories.map((x) => (x.id === c.id ? next : x))
          save()
          return { ok: true }
        }
        const kind = c.kind ?? 'all'
        if (kind === 'phase2' && s.finalists_confirmed)
          return { ok: false, error: 'Os finalistas já foram aprovados: já não é possível criar categorias "Apenas 2ª fase".' }
        if (kind === 'secret' && published) return { ok: false, error: 'Os resultados já foram publicados: já não é possível criar prémios secretos.' }
        const id = `cat-${Date.now()}`
        state.categories.push({
          id,
          slug: normalizeText(c.name).replace(/\s+/g, '-'),
          name: c.name,
          description: c.description ?? '',
          icon: c.icon ?? 'trophy',
          sort_order: c.sort_order ?? state.categories.length + 1,
          active: c.active ?? true,
          kind,
          secret_winner: winnerOf(kind, c.secret_winner),
          eligible: [],
        })
        save()
        return { ok: true, id }
      },
      async deleteCategory(id) {
        if (state.settings.results_published) return { ok: false, error: 'Os resultados já foram publicados: as categorias já não podem ser alteradas.' }
        const cat = state.categories.find((c) => c.id === id)
        if (cat && kindOf(cat) === 'secret' && state.settings.results_published)
          return { ok: false, error: 'Os resultados já foram publicados: os prémios secretos já não podem ser alterados.' }
        // como no servidor: categoria com finalistas não pode ser apagada
        if ((state.finalists[id] ?? []).length) return { ok: false, error: 'Não é possível apagar: existem votos associados. Desative em vez de apagar.' }
        if (Object.keys(state.tallies).some((k) => k.split('|')[1] === id)) {
          return { ok: false, error: 'Não é possível apagar: existem votos associados. Desative em vez de apagar.' }
        }
        state.categories = state.categories.filter((c) => c.id !== id)
        save()
        return { ok: true }
      },

      async listCandidates() {
        return [...state.candidates].sort((a, b) => a.name.localeCompare(b.name, 'pt'))
      },
      async saveCandidate(c) {
        if (state.settings.results_published) return { ok: false, error: 'Os resultados já foram publicados: os candidatos já não podem ser alterados.' }
        const name = c.name.trim().replace(/\s+/g, ' ')
        const dup = state.candidates.find((x) => normalizeText(x.name) === normalizeText(name) && x.id !== c.id)
        if (dup) return { ok: false, error: 'Já existe um registo com esse valor.' }
        if (c.id) state.candidates = state.candidates.map((x) => (x.id === c.id ? { ...x, name, active: c.active ?? x.active } : x))
        else state.candidates.push({ id: `cand-${Date.now()}`, name, active: true, created_at: new Date().toISOString() })
        save()
        return { ok: true }
      },
      async deleteCandidate(id) {
        if (state.settings.results_published) return { ok: false, error: 'Os resultados já foram publicados: os candidatos já não podem ser alterados.' }
        if (Object.keys(state.tallies).some((k) => k.endsWith(`|${id}`))) {
          return { ok: false, error: 'Não é possível apagar: existem votos associados. Desative em vez de apagar.' }
        }
        state.candidates = state.candidates.filter((c) => c.id !== id)
        save()
        return { ok: true }
      },
      async importCandidates(names) {
        if (state.settings.results_published) return { inserted: 0, skipped: names.length }
        let inserted = 0
        const seen = new Set(state.candidates.map((c) => normalizeText(c.name)))
        for (const raw of names) {
          const name = raw.trim().replace(/\s+/g, ' ')
          const key = normalizeText(name)
          if (name.length < 2 || seen.has(key)) continue
          seen.add(key)
          state.candidates.push({ id: `cand-${Date.now()}-${inserted}`, name, active: true, created_at: new Date().toISOString() })
          inserted++
        }
        save()
        return { inserted, skipped: names.length - inserted }
      },

      async listMembers() {
        return state.members
          .map((m) => ({ ...m, voted_phase1: Boolean(state.voted[m.id]?.includes(1)), voted_phase2: Boolean(state.voted[m.id]?.includes(2)) }))
          .sort((a, b) => a.member_number.localeCompare(b.member_number, 'pt', { numeric: true }))
      },
      async importMembers(numbers) {
        let inserted = 0
        const seen = new Set(state.members.map((m) => m.member_number))
        for (const raw of numbers) {
          const num = normalizeMemberNumber(raw)
          if (!num || seen.has(num)) continue
          seen.add(num)
          state.members.push({
            id: `mem-x${Date.now()}-${inserted}`,
            member_number: num,
            active: true,
            created_at: new Date().toISOString(),
            voted_phase1: false,
            voted_phase2: false,
          })
          inserted++
        }
        save()
        return { inserted, skipped: numbers.length - inserted }
      },
      async setMemberActive(id, active) {
        state.members = state.members.map((m) => (m.id === id ? { ...m, active } : m))
        save()
        return { ok: true }
      },
      async deleteMember(id) {
        if (state.voted[id]?.length) return { ok: false, error: 'Este código já foi utilizado: desative-o em vez de o apagar.' }
        state.members = state.members.filter((m) => m.id !== id)
        save()
        return { ok: true }
      },
    },
  }
}
