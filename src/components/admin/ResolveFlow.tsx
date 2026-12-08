import { AlertTriangle, CheckCircle2, Crown, LockKeyhole, ShieldCheck, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useApi } from '../../api/ApiContext'
import type { SuperOverview, SuperSession } from '../../api/types'
import { cn } from '../../lib/cn'
import { plural } from '../../lib/format'
import { Modal, Spinner, useConfirm, useToast } from '../ui/Feedback'

type Cat = NonNullable<SuperOverview['categories']>[number]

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
    for (const i of issues.filter((x) => x.kind === 'multi' && x.token)) multi.set(i.token!, [...(multi.get(i.token!) ?? []), i.category_id])
    return { ties, multi: [...multi.entries()] }
  }, [ov])
  const total = groups.ties.length + groups.multi.length

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-gala-950" role="dialog" aria-modal="true" aria-label="Super Admin">
      <div className="mx-auto max-w-6xl px-4 pb-16 pt-6 sm:px-6">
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

            {total > 0 &&
              (() => {
                const catName = (id: string) => cats.find((c) => c.category_id === id)?.name ?? '?'
                const personName = (id: string) => cats.flatMap((c) => c.finalists).find((f) => f.token === id)?.name ?? '?'
                const sections: Section[] = [
                  ...groups.ties.map((id) => ({
                    key: `t-${id}`,
                    title: `Empate no 1º lugar: ${catName(id)}`,
                    intro: 'Escolha quem ganha esta categoria.',
                    startCats: [id],
                  })),
                  ...groups.multi.map(([pid, ids]) => ({
                    key: `m-${pid}`,
                    title: `${personName(pid)} está em 1º lugar em ${ids.length} categorias`,
                    intro: 'Só pode ganhar uma. Escolha quem ganha cada categoria.',
                    startCats: ids,
                  })),
                ]
                return <ResolveBoard key={sections.map((x) => x.key).join()} sections={sections} cats={cats} onApply={apply} />
              })()}
          </div>
        )}
      </div>
    </div>
  )
}

interface Section {
  key: string
  title: string
  intro: string
  startCats: string[]
}

/**
 * Todas as situações num só ecrã, cada uma no seu cartão (empate; pessoa em 1º em várias
 * categorias). Cada cartão tem um bloco por categoria, com a classificação completa, e em
 * cada bloco escolhe-se quem ganha. Se a pessoa escolhida já ganha outra categoria, essa
 * categoria entra logo no cartão onde foi feita a escolha. A verificação olha para TODAS
 * as escolhas ao mesmo tempo: blocos verdes quando é possível, vermelhos quando alguém fica
 * a ganhar duas vezes (mesmo em cartões diferentes). Um único Confirmar, no fim.
 */
function ResolveBoard({ sections, cats, onApply }: { sections: Section[]; cats: Cat[]; onApply: (picks: Array<[string, string]>) => Promise<void> }) {
  const ask = useConfirm()
  const byId = (id: string) => cats.find((c) => c.category_id === id)
  const currentWinner = (c: Cat | undefined) => c?.finalists.find((f) => f.is_winner)?.token ?? null
  const nameOf = (id: string) => cats.flatMap((c) => c.finalists).find((f) => f.token === id)?.name ?? '?'
  // escolhas feitas à mão; sem escolha, cada bloco começa com quem está à frente agora
  const [sel, setSel] = useState<Record<string, string>>({})
  const pick = (catId: string) => sel[catId] ?? currentWinner(byId(catId))

  // blocos de cada cartão: as categorias da situação e, a seguir, as de quem foi escolhido
  // e já ganha outra (cada categoria aparece num só cartão)
  const taken = new Set(sections.flatMap((x) => x.startCats))
  const layout = sections.map((sec) => {
    const ids = [...sec.startCats]
    for (let i = 0; i < ids.length; i++) {
      const chosen = pick(ids[i])
      if (!chosen) continue
      for (const c of cats)
        if (!taken.has(c.category_id) && currentWinner(c) === chosen) {
          taken.add(c.category_id)
          ids.push(c.category_id)
        }
    }
    return { sec, blocks: ids.map(byId).filter((c): c is Cat => Boolean(c)) }
  })
  const allBlocks = layout.flatMap((l) => l.blocks)

  // um quadro que desaparece esquece a escolha feita nele: se voltar a aparecer, começa do zero
  // (com quem está à frente pelos votos) e quem resolve tem de decidir outra vez
  const shownKey = allBlocks.map((c) => c.category_id).join()
  useEffect(() => {
    const shown = new Set(shownKey.split(','))
    setSel((x) => {
      const gone = Object.keys(x).filter((k) => !shown.has(k))
      if (!gone.length) return x
      const next = { ...x }
      for (const k of gone) delete next[k]
      return next
    })
  }, [shownKey])

  // quem está escolhido em mais do que um bloco (em qualquer cartão)
  const count = new Map<string, string[]>()
  for (const c of allBlocks) {
    const chosen = pick(c.category_id)
    if (chosen) count.set(chosen, [...(count.get(chosen) ?? []), c.name])
  }
  const status = (c: Cat): 'ok' | 'conflict' | 'pending' => {
    const chosen = pick(c.category_id)
    if (!chosen) return 'pending'
    return (count.get(chosen)?.length ?? 0) > 1 ? 'conflict' : 'ok'
  }
  const clashes = [...count.entries()].filter(([, list]) => list.length > 1)
  const allOk = allBlocks.every((c) => status(c) === 'ok')
  const pending = allBlocks.filter((c) => status(c) === 'pending')

  const confirm = async () => {
    if (!allOk) return
    const ok = await ask({
      title: 'Confirmar?',
      message: (
        <div className="space-y-1">
          {allBlocks.map((c) => {
            const f = c.finalists.find((x) => x.token === pick(c.category_id))
            return (
              <p key={c.category_id}>
                {c.name}: ganha <strong className="text-gold-100">{f?.name}</strong> ({plural(f?.votes ?? 0, 'voto', 'votos')}).
              </p>
            )
          })}
        </div>
      ),
      confirmText: 'Confirmar',
    })
    if (!ok) return
    await onApply(allBlocks.map((c) => [c.category_id, pick(c.category_id)!] as [string, string]))
  }

  return (
    <>
      {layout.map(({ sec, blocks }) => {
        const secClashes = clashes.filter(([, list]) => blocks.some((b) => list.includes(b.name)))
        return (
          <IssueCard key={sec.key} title={sec.title}>
            <p className="text-sm text-gold-100/70">{sec.intro}</p>
            <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {blocks.map((c) => (
                <CategoryBlock
                  key={c.category_id}
                  cat={c}
                  state={status(c)}
                  chosen={pick(c.category_id)}
                  onChoose={(id) => setSel((x) => ({ ...x, [c.category_id]: id }))}
                />
              ))}
            </div>
            {secClashes.length > 0 && (
              <div className="mt-3 space-y-1">
                {secClashes.map(([id, list]) => (
                  <p key={id} className="flex items-start gap-2 text-xs text-red-100">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cvp-400" />
                    {nameOf(id)} fica a ganhar {list.join(' e ')}. Só pode ganhar uma.
                  </p>
                ))}
              </div>
            )}
          </IssueCard>
        )
      })}

      {/* um único Confirmar para tudo */}
      <div className="flex flex-col items-end gap-2 pt-2">
        {!allOk && (
          <p className="text-right text-xs text-gold-100/60">
            {clashes.length > 0
              ? 'Há pessoas a ganhar mais do que uma categoria (a vermelho).'
              : pending.length > 0
                ? `Falta escolher quem ganha: ${pending.map((c) => c.name).join(', ')}.`
                : ''}
          </p>
        )}
        <button onClick={confirm} disabled={!allOk} className="btn-gold">
          <Crown className="h-4 w-4" /> Confirmar tudo
        </button>
      </div>
    </>
  )
}

/** Uma categoria: a classificação completa, com a escolha de quem ganha. */
function CategoryBlock({
  cat: c,
  state: st,
  chosen,
  onChoose,
}: {
  cat: Cat
  state: 'ok' | 'conflict' | 'pending'
  chosen: string | null
  onChoose: (candidateId: string) => void
}) {
  const sorted = [...c.finalists].sort((a, b) => b.votes - a.votes)
  return (
    <div
      data-block={st}
      className={cn(
        'rounded-xl border p-3 transition',
        st === 'ok' && 'border-emerald-400/60 bg-emerald-500/10',
        st === 'conflict' && 'border-cvp-500/70 bg-cvp-500/15',
        st === 'pending' && 'border-white/15 bg-white/[.02]',
      )}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-sm font-semibold text-gold-50">{c.name}</span>
        <span
          className={cn(
            'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.12em]',
            st === 'ok' && 'bg-emerald-500/20 text-emerald-200',
            st === 'conflict' && 'bg-cvp-500/25 text-red-100',
            st === 'pending' && 'bg-white/10 text-gold-100/60',
          )}
        >
          {st === 'ok' ? 'Possível' : st === 'conflict' ? 'Em conflito' : 'Por escolher'}
        </span>
      </div>
      <ul className="space-y-1" role="radiogroup" aria-label={c.name}>
        {sorted.map((f) => {
          const on = chosen === f.token
          // empatados ficam com o mesmo lugar
          const place = 1 + sorted.filter((x) => x.votes > f.votes).length
          return (
            <li key={f.token}>
              <label
                className={cn(
                  'flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-sm transition',
                  on ? 'border-gold-400/50 bg-gold-400/10 text-gold-50' : 'border-white/10 text-gold-50/70 hover:border-gold-400/25',
                )}
              >
                <input type="radio" name={`bloco-${c.category_id}`} checked={on} onChange={() => onChoose(f.token)} className="h-4 w-4 accent-[#e3b53a]" />
                <span className="w-6 shrink-0 text-xs tabular-nums text-gold-100/50">{place}º</span>
                <span className="min-w-0 flex-1 leading-snug">{f.name}</span>
                <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-gold-100/50">{plural(f.votes, 'voto', 'votos')}</span>
                {on && <Crown className="h-4 w-4 shrink-0 text-gold-300" />}
              </label>
            </li>
          )
        })}
      </ul>
    </div>
  )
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
