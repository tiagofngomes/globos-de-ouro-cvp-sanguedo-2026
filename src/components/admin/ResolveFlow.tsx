import { AlertTriangle, CheckCircle2, Crown, LockKeyhole, ShieldCheck, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useApi } from '../../api/ApiContext'
import type { SuperOverview, SuperSession } from '../../api/types'
import { cn } from '../../lib/cn'
import { plural } from '../../lib/format'
import { normalizeText } from '../../lib/normalize'
import { Modal, Spinner, useConfirm, useToast } from '../ui/Feedback'

type Cat = NonNullable<SuperOverview['categories']>[number]
type Fin = Cat['finalists'][number]

/**
 * "Há uma situação a resolver antes da gala." → Resolver:
 * confirmação → utilizador e palavra-passe do SuperAdmin (pedidos sempre) → ecrã com nomes
 * e votos → escolhe e confirma → volta ao painel. Os administradores nunca veem nomes nem
 * votos (o servidor também não os devolve).
 */
export function useResolveFlow(onClosed: () => void) {
  const ask = useConfirm()
  const [loginOpen, setLoginOpen] = useState(false)
  const [session, setSession] = useState<SuperSession | null>(null)

  const start = useCallback(async () => {
    const ok = await ask({
      title: 'Resolver a situação?',
      message: 'Só o Super Admin tem permissão para resolver esta situação. O ecrã seguinte mostra nomes e votos da 2ª fase.',
      confirmText: 'Continuar',
    })
    if (ok) setLoginOpen(true)
  }, [ask])

  const close = useCallback(async () => {
    const s = session
    setSession(null)
    await s?.close()
    onClosed()
  }, [session, onClosed])

  const ui = (
    <>
      <SuperLogin
        open={loginOpen}
        message="Só o Super Admin tem permissão para resolver esta situação."
        onClose={() => setLoginOpen(false)}
        onSuccess={(s) => {
          setLoginOpen(false)
          setSession(s)
        }}
      />
      {session && <SuperScreen session={session} onClose={close} />}
    </>
  )
  return { start, ui }
}

/** Utilizador e palavra-passe do SuperAdmin (pedidos sempre; nunca ficam guardados). */
export function SuperLogin({
  open,
  message,
  onClose,
  onSuccess,
}: {
  open: boolean
  message: string
  onClose: () => void
  onSuccess: (s: SuperSession) => void
}) {
  const { api, isDemo } = useApi()
  const [user, setUser] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // a palavra-passe nunca fica guardada: é pedida de cada vez
  useEffect(() => {
    if (open) {
      setUser('')
      setPassword('')
      setError(null)
    }
  }, [open])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    const r = await api.admin.openSuper(user, password)
    setBusy(false)
    setPassword('')
    if (r.ok) onSuccess(r.session)
    else setError(r.error)
  }

  return (
    <Modal open={open} onClose={onClose} title="Super Admin">
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-gold-100/70">{message}</p>
        {isDemo && (
          <p className="rounded-xl border border-gold-400/20 bg-gold-400/5 p-3 text-xs text-gold-100/70">
            Demonstração: qualquer utilizador e palavra-passe servem.
          </p>
        )}
        <div>
          <label className="label-gala" htmlFor="super-user">
            Utilizador
          </label>
          <input
            id="super-user"
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
            value={user}
            onChange={(e) => setUser(e.target.value)}
            className="input-gala py-3"
          />
        </div>
        <div>
          <label className="label-gala" htmlFor="super-pass">
            Palavra-passe
          </label>
          <input
            id="super-pass"
            type="password"
            autoComplete="off"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="input-gala py-3"
          />
        </div>
        {error && <p className="rounded-xl border border-cvp-500/40 bg-cvp-500/10 p-3 text-sm text-red-100">{error}</p>}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="btn-ghost btn-sm">
            Cancelar
          </button>
          <button type="submit" disabled={busy} className="btn-gold btn-sm">
            {busy ? <Spinner className="h-4 w-4" /> : <LockKeyhole className="h-4 w-4" />} Entrar
          </button>
        </div>
      </form>
    </Modal>
  )
}

// --------------------------------------------------------------- ecrã ------

function SuperScreen({ session, onClose }: { session: SuperSession; onClose: () => void }) {
  const toast = useToast()
  const [ov, setOv] = useState<SuperOverview | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    session.overview().then(setOv)
  }, [session])
  // o ecrã ocupa tudo: o painel por trás não se mexe
  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = prev
    }
  }, [])

  const cats = useMemo(() => ov?.categories ?? [], [ov])
  /** categorias que esta pessoa ganha neste momento (exceto as indicadas) */
  const winsOf = useCallback(
    (candidateId: string, except: string[] = []) =>
      cats.filter((c) => !except.includes(c.category_id) && c.finalists.some((f) => f.is_winner && f.candidate_id === candidateId)).map((c) => c.name),
    [cats],
  )
  const secretOf = useCallback(
    (name: string) => (ov?.secrets ?? []).find((s) => s.winner && normalizeText(s.winner) === normalizeText(name))?.name ?? null,
    [ov],
  )

  /** Guarda as escolhas pela ordem; se aparecer uma situação nova, ela fica logo à vista. */
  const apply = async (picks: Array<[string, string]>) => {
    setBusy(true)
    let last: SuperOverview | null = null
    for (const [cat, cand] of picks) {
      last = await session.setWinner(cat, cand)
      if (!last.ok) break
    }
    setBusy(false)
    if (!last) return
    if (!last.ok) {
      toast(last.error ?? 'Não foi possível guardar.', 'error')
      setOv(await session.overview())
      return
    }
    setOv(last)
    if (last.issues?.length) toast('Atenção: há uma situação nova a resolver, veja abaixo.', 'info')
  }

  const groups = useMemo(() => {
    const issues = ov?.issues ?? []
    const ties = [...new Set(issues.filter((i) => i.kind === 'tie').map((i) => i.category_id))]
    const multi = new Map<string, string[]>()
    for (const i of issues.filter((x) => x.kind === 'multi' && x.candidate_id)) multi.set(i.candidate_id!, [...(multi.get(i.candidate_id!) ?? []), i.category_id])
    const secret = issues.filter((i) => i.kind === 'secret' && i.candidate_id).map((i) => ({ category: i.category_id, candidate: i.candidate_id! }))
    return { ties, multi: [...multi.entries()], secret }
  }, [ov])
  const total = groups.ties.length + groups.multi.length + groups.secret.length

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-gala-950" role="dialog" aria-modal="true" aria-label="Super Admin">
      <div className="mx-auto max-w-3xl px-4 pb-16 pt-6 sm:px-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="eyebrow flex items-center gap-2">
              <ShieldCheck className="h-3.5 w-3.5" /> Super Admin
            </div>
            <h2 className="mt-1 font-display text-2xl text-gold-50">Resolver antes da gala</h2>
          </div>
          <button onClick={onClose} className="btn-ghost btn-sm shrink-0">
            <X className="h-4 w-4" /> Sair
          </button>
        </div>

        {!ov ? (
          <div className="grid place-items-center py-20 text-gold-200/70">
            <Spinner className="h-8 w-8 text-gold-400" />
          </div>
        ) : !ov.ok ? (
          <p className="mt-8 rounded-2xl border border-cvp-500/40 bg-cvp-500/10 p-4 text-sm text-red-100">{ov.error}</p>
        ) : (
          <div className={cn('mt-6 space-y-4', busy && 'pointer-events-none opacity-60')}>
            {total === 0 && (
              <div className="card-gala flex flex-col items-center gap-3 p-8 text-center">
                <CheckCircle2 className="h-10 w-10 text-gold-300" />
                <div className="font-display text-xl text-gold-50">Tudo resolvido</div>
                <button onClick={onClose} className="btn-gold mt-2">
                  Voltar ao painel
                </button>
              </div>
            )}

            {groups.ties.map((catId) => {
              const c = cats.find((x) => x.category_id === catId)
              if (!c) return null
              const max = c.finalists[0]?.votes ?? 0
              return (
                <IssueCard key={`t-${catId}`} title={`Empate no 1º lugar: ${c.name}`}>
                  <p className="text-sm text-gold-100/70">Escolha quem ganha esta categoria.</p>
                  <Picker
                    key={`t-${catId}-${c.finalists.map((f) => f.is_winner).join()}`}
                    category={c}
                    options={c.finalists.filter((f) => f.votes === max)}
                    initial={null}
                    winsElsewhere={(id) => winsOf(id, [c.category_id])}
                    secretOf={secretOf}
                    confirmLabel="Confirmar vencedor"
                    onConfirm={(id) => apply([[c.category_id, id]])}
                  />
                </IssueCard>
              )
            })}

            {groups.multi.map(([personId, catIds]) => (
              <MultiCard
                key={`m-${personId}-${catIds.join()}`}
                personId={personId}
                cats={catIds.map((id) => cats.find((c) => c.category_id === id)).filter((c): c is Cat => Boolean(c))}
                winsOf={winsOf}
                secretOf={secretOf}
                onApply={apply}
              />
            ))}

            {groups.secret.map(({ category, candidate }) => {
              const c = cats.find((x) => x.category_id === category)
              const person = c?.finalists.find((f) => f.candidate_id === candidate)
              if (!c || !person) return null
              const others = c.finalists.filter((f) => f.candidate_id !== candidate)
              return (
                <IssueCard key={`s-${category}-${candidate}`} title={`${person.name} também ganha um prémio especial`}>
                  <p className="text-sm text-gold-100/70">
                    {person.name} ganha o prémio <strong className="text-gold-100">{secretOf(person.name)}</strong> e está em 1º lugar em{' '}
                    <strong className="text-gold-100">{c.name}</strong>. Fica com o prémio especial; em {c.name}, quem sobe?
                  </p>
                  <Picker
                    category={c}
                    options={others}
                    initial={bestFree(others, (f) => winsOf(f.candidate_id, [c.category_id]).length > 0 || Boolean(secretOf(f.name)))}
                    winsElsewhere={(id) => winsOf(id, [c.category_id])}
                    secretOf={secretOf}
                    confirmLabel="Confirmar"
                    onConfirm={(id) => apply([[c.category_id, id]])}
                  />
                </IssueCard>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

/** A mesma pessoa em 1º lugar em várias categorias: escolhe-se onde fica; nas outras sobe o seguinte. */
function MultiCard({
  personId,
  cats: list,
  winsOf,
  secretOf,
  onApply,
}: {
  personId: string
  cats: Cat[]
  winsOf: (id: string, except?: string[]) => string[]
  secretOf: (name: string) => string | null
  onApply: (picks: Array<[string, string]>) => Promise<void>
}) {
  const ask = useConfirm()
  const name = list[0]?.finalists.find((f) => f.candidate_id === personId)?.name ?? '?'
  const [keep, setKeep] = useState<string | null>(null)
  const others = list.filter((c) => c.category_id !== keep)
  const [up, setUp] = useState<Record<string, string | null>>({})
  // ao escolher onde fica, nas outras sobe o seguinte mais votado que ainda não ganha
  // nenhuma categoria nem prémio especial (2º lugar, se não, 3º, e por aí fora)
  useEffect(() => {
    if (!keep) return
    const next: Record<string, string | null> = {}
    for (const c of list)
      if (c.category_id !== keep)
        next[c.category_id] = bestFree(
          c.finalists.filter((f) => f.candidate_id !== personId),
          (f) => winsOf(f.candidate_id, [c.category_id]).length > 0 || Boolean(secretOf(f.name)),
        )
    setUp(next)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keep])
  const ready = Boolean(keep) && others.every((c) => up[c.category_id])

  const confirm = async () => {
    if (!keep || !ready) return
    const keepName = list.find((c) => c.category_id === keep)?.name
    const ok = await ask({
      title: 'Confirmar?',
      message: (
        <div className="space-y-1">
          <p>
            {name} fica com <strong className="text-gold-100">{keepName}</strong>.
          </p>
          {others.map((c) => (
            <p key={c.category_id}>
              Em {c.name} sobe {c.finalists.find((f) => f.candidate_id === up[c.category_id])?.name}.
            </p>
          ))}
        </div>
      ),
      confirmText: 'Confirmar',
    })
    if (!ok) return
    await onApply([[keep, personId], ...others.map((c) => [c.category_id, up[c.category_id]!] as [string, string])])
  }

  return (
    <IssueCard title={`${name} está em 1º lugar em ${list.length} categorias`}>
      <p className="text-sm text-gold-100/70">Em que categoria fica {name}?</p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {list.map((c) => {
          const v = c.finalists.find((f) => f.candidate_id === personId)?.votes ?? 0
          const on = keep === c.category_id
          return (
            <button
              key={c.category_id}
              onClick={() => setKeep(c.category_id)}
              className={cn(
                'rounded-xl border px-3 py-2.5 text-left text-sm transition',
                on ? 'border-gold-400/60 bg-gold-400/15 text-gold-50' : 'border-white/10 text-gold-50/75 hover:border-gold-400/30',
              )}
            >
              <span className="flex items-center gap-2">
                {on && <Crown className="h-4 w-4 shrink-0 text-gold-300" />}
                <span className="flex-1">{c.name}</span>
                <span className="text-xs tabular-nums text-gold-100/50">{plural(v, 'voto', 'votos')}</span>
              </span>
            </button>
          )
        })}
      </div>

      {keep &&
        others.map((c) => (
          <div key={c.category_id} className="mt-4 rounded-xl border border-white/10 p-3">
            <p className="text-sm text-gold-100/80">
              Em <strong className="text-gold-50">{c.name}</strong>, quem sobe?
            </p>
            <Choices
              name={`up-${personId}-${c.category_id}`}
              options={c.finalists.filter((f) => f.candidate_id !== personId)}
              value={up[c.category_id] ?? null}
              onChange={(id) => setUp((u) => ({ ...u, [c.category_id]: id }))}
              winsElsewhere={(id) => winsOf(id, [c.category_id])}
              secretOf={secretOf}
            />
          </div>
        ))}

      {keep && (
        <div className="mt-4 flex justify-end">
          <button onClick={confirm} disabled={!ready} className="btn-gold btn-sm">
            <Crown className="h-4 w-4" /> Confirmar
          </button>
        </div>
      )}
    </IssueCard>
  )
}

/**
 * Quem sobe: o mais votado que ainda não ganha nada (desce do 2º para o 3º lugar e por aí
 * fora). Se estiver empatado com o seguinte livre, fica por escolher.
 */
function bestFree(list: Fin[], taken: (f: Fin) => boolean): string | null {
  const free = [...list].filter((f) => !taken(f)).sort((a, b) => b.votes - a.votes)
  if (!free.length) return null
  if (free.length > 1 && free[0].votes === free[1].votes) return null
  return free[0].candidate_id
}

function IssueCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-cvp-500/50 bg-cvp-500/10 p-4">
      <div className="mb-2 flex items-start gap-2 font-display text-lg text-red-50">
        <AlertTriangle className="mt-1 h-4 w-4 shrink-0 text-cvp-400" /> {title}
      </div>
      {children}
    </div>
  )
}

/** Lista de escolha com os votos; avisa logo se a pessoa escolhida já ganha outra categoria ou um prémio especial. */
function Choices({
  name,
  options,
  value,
  onChange,
  winsElsewhere,
  secretOf,
}: {
  name: string
  options: Fin[]
  value: string | null
  onChange: (id: string) => void
  winsElsewhere: (id: string) => string[]
  secretOf: (name: string) => string | null
}) {
  const sorted = [...options].sort((a, b) => b.votes - a.votes)
  const chosen = sorted.find((f) => f.candidate_id === value)
  const special = chosen ? secretOf(chosen.name) : null
  const clash = chosen ? [...winsElsewhere(chosen.candidate_id), ...(special ? [special] : [])] : []
  return (
    <>
      <ul className="mt-2 space-y-1.5" role="radiogroup">
        {sorted.map((f) => {
          const on = value === f.candidate_id
          return (
            <li key={f.candidate_id}>
              <label
                className={cn(
                  'flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm transition',
                  on ? 'border-gold-400/50 bg-gold-400/10 text-gold-50' : 'border-white/10 text-gold-50/70 hover:border-gold-400/25',
                )}
              >
                <input type="radio" name={name} checked={on} onChange={() => onChange(f.candidate_id)} className="h-4 w-4 accent-[#e3b53a]" />
                <span className="flex-1">{f.name}</span>
                <span className="text-xs tabular-nums text-gold-100/50">{plural(f.votes, 'voto', 'votos')}</span>
                {on && <Crown className="h-4 w-4 text-gold-300" />}
              </label>
            </li>
          )
        })}
      </ul>
      {clash.length > 0 && (
        <p className="mt-2 flex items-start gap-2 rounded-lg border border-cvp-500/50 bg-cvp-500/15 p-2 text-xs text-red-50">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cvp-400" />
          Atenção: {chosen!.name} já ganha {clash.join(' e ')}.
        </p>
      )}
    </>
  )
}

function Picker({
  category,
  options,
  initial,
  winsElsewhere,
  secretOf,
  confirmLabel,
  onConfirm,
}: {
  category: Cat
  options: Fin[]
  initial: string | null
  winsElsewhere: (id: string) => string[]
  secretOf: (name: string) => string | null
  confirmLabel: string
  onConfirm: (id: string) => void
}) {
  const [value, setValue] = useState<string | null>(initial)
  return (
    <>
      <Choices
        name={`pick-${category.category_id}`}
        options={options}
        value={value}
        onChange={setValue}
        winsElsewhere={winsElsewhere}
        secretOf={secretOf}
      />
      <div className="mt-3 flex justify-end">
        <button onClick={() => value && onConfirm(value)} disabled={!value} className="btn-gold btn-sm">
          <Crown className="h-4 w-4" /> {confirmLabel}
        </button>
      </div>
    </>
  )
}
