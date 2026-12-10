/** Fases do evento, sempre determinadas pelo servidor. */
export type Phase =
  | 'pre_voting' // antes da votação
  | 'phase1' // nomeações
  | 'paused' // votação suspensa pelo administrador
  | 'counting' // apuramento dos finalistas
  | 'phase2' // grande final
  | 'awaiting_gala' // votações encerradas, à espera da gala
  | 'results' // resultados publicados

/**
 * Tipo de categoria (o programa sabe o que fazer com cada uma):
 * - 'all'    Todas as fases (por omissão): votada na 1ª e na 2ª fase.
 * - 'phase2' Apenas 2ª fase: de 2 a 8 pessoas escolhidas pelos administradores.
 * - 'secret' Prémio secreto: sem votação; vencedor escrito à mão; só aparece na gala.
 */
export type CategoryKind = 'all' | 'phase2' | 'secret'

export interface Category {
  id: string
  slug: string
  name: string
  description: string
  icon: string
  sort_order: number
  active?: boolean
  /** sem valor = 'all' (Todas as fases) */
  kind?: CategoryKind
  /** só no painel: vencedor escrito à mão de um prémio secreto */
  secret_winner?: string | null
  /** só no painel: pessoas escolhidas numa categoria "Apenas 2ª fase" */
  eligible?: string[]
}

export interface PublicState {
  server_now: string
  phase: Phase
  phase1_opens_at: string
  phase1_closes_at: string
  phase2_opens_at: string
  phase2_closes_at: string | null
  gala_at: string | null
  finalists_per_category: number
  categories: Category[]
  /** true se todos os códigos de voto ativos forem só números (teclado numérico no telemóvel) */
  codes_numeric?: boolean
}

export interface CandidateOption {
  id: string
  name: string
}

export interface FinalistOption {
  category_id: string
  candidate_id: string
  name: string
}

export type SessionError = 'not_authorized' | 'already_voted' | 'voting_closed' | 'too_many_attempts' | 'pin_required' | 'invalid_pin' | 'network'

export type VotingSession =
  | {
      ok: true
      token: string
      phase: 'phase1' | 'phase2'
      expires_at: string
      candidates: CandidateOption[]
      finalists: FinalistOption[]
    }
  | { ok: false; error: SessionError; phase?: Phase }

export interface BallotVote {
  category_id: string
  candidate_id: string
}

export type SubmitError = 'session_expired' | 'voting_closed' | 'invalid_ballot' | 'already_voted' | 'network'
export type SubmitResult = { ok: true } | { ok: false; error: SubmitError }

export interface PublicResults {
  published: boolean
  categories?: Array<{
    category_id: string
    name: string
    icon: string
    description: string
    kind?: CategoryKind
    finalists: Array<{ candidate_id: string; name: string; winner: boolean }>
  }>
}

// ----------------------------------------------------------------- admin ----

export interface EventSettings {
  phase1_opens_at: string
  phase1_closes_at: string
  phase2_opens_at: string
  phase2_closes_at: string | null
  gala_at: string | null
  voting_paused: boolean
  finalists_per_category: number
  finalists_confirmed: boolean
  finalists_confirmed_at: string | null
  results_published: boolean
}

export interface AdminOverview {
  server_now: string
  phase: Phase
  settings: EventSettings
  members_total: number
  members_active: number
  phase1_voters: number
  phase2_voters: number
  candidates_active: number
  categories_active: number
  finalists_count: number
  /** os resultados de uma fase só ficam visíveis depois de essa fase fechar (anonimato) */
  results_visible: { phase1: boolean; phase2: boolean }
  /** (antigo) já não é usado: os empates são resolvidos pela pessoa de fora (SuperAdmin) */
  winner_ties: string[]
  /** a 2ª fase já terminou (os votos estão fechados) */
  phase2_closed?: boolean
  /** quantas situações há a resolver antes da gala (só o número, sem nomes) */
  issues?: number
  /** prémios secretos ativos ainda sem o vencedor escrito (bloqueiam a gala e a publicação) */
  secret_missing?: string[]
  ties: string[]
}

export interface ResultRow {
  category_id: string
  candidate_id: string
  candidate_name: string
  votes: number
  is_finalist: boolean
  /** 2ª fase: vencedor (o mais votado, ou o escolhido pela pessoa de fora) */
  is_winner?: boolean
}

/** Finalista aprovado (sem votos). */
export interface FinalistRow {
  category_id: string
  candidate_id: string
  candidate_name: string
}

/** Gala verdadeira: só no dia da gala, com a 2ª fase terminada e sem situações a resolver. */
export type GalaData = { ok: true; rows: ResultRow[] } | { ok: false; error: 'phase2_open' | 'before_gala' | 'issues' | 'superadmin' | string }

/** Situação a resolver: empate no 1º lugar, ou pessoa em 1º em várias categorias. */
export interface WinnerIssue {
  kind: 'tie' | 'multi'
  category_id: string
  /** referência opaca da pessoa (nunca o id verdadeiro) */
  token: string | null
}

/**
 * Ecrã do Super Admin: só as categorias com situação a resolver (e as que podem entrar por causa
 * de uma escolha), com os votos e os nomes verdadeiros. O servidor nunca envia os ids verdadeiros:
 * a escolha é feita pela referência opaca (token).
 */
export interface SuperOverview {
  ok: boolean
  error?: string
  categories?: Array<{
    category_id: string
    name: string
    kind: CategoryKind
    /** a pessoa de fora já escolheu o vencedor desta categoria */
    decided: boolean
    /** do mais votado para o menos votado; token = referência opaca, name = nome verdadeiro */
    finalists: Array<{ token: string; name: string; votes: number; is_winner: boolean }>
  }>
  issues?: WinnerIssue[]
}

/** Sessão temporária da pessoa de fora: fecha-se ao sair do ecrã (a palavra-passe é pedida sempre). */
export interface SuperSession {
  overview(): Promise<SuperOverview>
  /** escolhe o vencedor de uma categoria pela referência opaca da pessoa (null: volta ao mais votado) */
  setWinner(categoryId: string, token: string | null): Promise<SuperOverview>
  /** dados da gala verdadeira (antes da publicação, só com a conta do SuperAdmin) */
  galaData(): Promise<GalaData>
  /** publicar os resultados (só o SuperAdmin) */
  publish(): Promise<OpResult>
  close(): Promise<void>
}

export interface ProposalRow {
  category_id: string
  candidate_id: string
  candidate_name: string
  votes: number
  rank_pos: number
  status: 'qualified' | 'tied' | 'out'
}

/** Código de voto (números e/ou letras, único). */
export interface Member {
  id: string
  member_number: string
  active: boolean
  created_at: string
  /** já utilizado na 1ª / 2ª fase (nunca em quem votou) */
  voted_phase1: boolean
  voted_phase2: boolean
}

export interface Candidate {
  id: string
  name: string
  active: boolean
  created_at: string
}

export interface ImportResult {
  inserted: number
  skipped: number
}

export interface OpResult {
  ok: boolean
  error?: string
  /** ao criar: o id do registo novo */
  id?: string
}

/** Contrato comum à API real (Supabase) e à API de demonstração. */
export interface VotingApi {
  readonly mode: 'live' | 'demo'

  getPublicState(): Promise<PublicState>
  startSession(code: string): Promise<VotingSession>
  submitBallot(token: string, votes: BallotVote[]): Promise<SubmitResult>
  getPublicResults(): Promise<PublicResults>

  admin: {
    getSessionEmail(): Promise<string | null>
    signIn(email: string, password: string): Promise<OpResult>
    signOut(): Promise<void>
    isAdmin(): Promise<boolean>

    overview(): Promise<AdminOverview>
    results(phase: 1 | 2): Promise<ResultRow[]>
    finalistProposal(): Promise<ProposalRow[]>
    setFinalists(selection: Record<string, string[]>): Promise<OpResult>
    resetFinalists(): Promise<OpResult>
    /** finalistas aprovados, sem votos */
    listFinalists(): Promise<FinalistRow[]>
    /** dados da gala verdadeira (só no dia da gala e sem situações a resolver) */
    galaData(): Promise<GalaData>
    /** abre o ecrã da pessoa de fora: pede sempre o utilizador e a palavra-passe do SuperAdmin */
    openSuper(user: string, password: string): Promise<{ ok: true; session: SuperSession } | { ok: false; error: string }>
    updateSettings(patch: Partial<EventSettings>): Promise<OpResult>
    resetVotes(phase: 1 | 2, confirmation: string): Promise<OpResult>

    listCategories(): Promise<Category[]>
    saveCategory(category: Partial<Category> & { name: string }): Promise<OpResult>
    deleteCategory(id: string): Promise<OpResult>
    /** grava a ordem das categorias: ids[0] fica em 1.º, ids[1] em 2.º, … */
    reorderCategories(ids: string[]): Promise<OpResult>
    /** pessoas de uma categoria "Apenas 2ª fase" (de 2 a 8) */
    setEligible(categoryId: string, candidateIds: string[]): Promise<OpResult>

    listCandidates(): Promise<Candidate[]>
    saveCandidate(candidate: { id?: string; name: string; active?: boolean }): Promise<OpResult>
    deleteCandidate(id: string): Promise<OpResult>
    importCandidates(names: string[]): Promise<ImportResult>

    listMembers(): Promise<Member[]>
    importMembers(numbers: string[]): Promise<ImportResult>
    setMemberActive(id: string, active: boolean): Promise<OpResult>
    deleteMember(id: string): Promise<OpResult>
  }
}
