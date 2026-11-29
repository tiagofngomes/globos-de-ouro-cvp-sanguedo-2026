import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { celebrate, fireworks } from '../../lib/celebrate'
import { cn } from '../../lib/cn'
import { Globinho, type GlobinhoMood } from './Globinho'

/**
 * O Globinho e a cortina por cima do botão grande da página inicial.
 *
 * - À espera da 2ª fase:
 *   1ª vez neste aparelho: aparece, fecha a cortina, deixa uma mensagem e senta-se
 *   encostado à cortina a dormir. Nas vezes seguintes já lá está a dormir.
 * - 2ª fase aberta:
 *   ainda a dormir; acorda, boceja, abre a cortina e sai de vez.
 *   Daí em diante, o botão aparece normalmente, sem mascote.
 * - 2ª fase terminada: volta a fechar a cortina ("vemo-nos na gala") e adormece.
 * - Resultados publicados: acorda, agradece, abre a cortina com fogo de artifício
 *   (aparece "Ver vencedores"), festeja e sai; fica uma faixa dourada de recordação.
 *
 * "Neste aparelho" fica guardado só no próprio browser (não identifica ninguém).
 * A mascote nunca recebe toques: não tapa nada.
 */
const STORE = 'globos-cvp-globinho'

type Store = { closed?: boolean; opened?: boolean; ended?: boolean; finale?: boolean }
function readStore(): Store {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? '{}')
  } catch {
    return {}
  }
}
function writeStore(patch: Store) {
  try {
    localStorage.setItem(STORE, JSON.stringify({ ...readStore(), ...patch }))
  } catch {
    /* sem armazenamento: volta a ver a cena na próxima visita */
  }
}

/** waiting: à espera da 2ª fase · open: 2ª fase · ended: 2ª fase terminada · results: resultados publicados */
export type MascotMode = 'waiting' | 'open' | 'ended' | 'results'
/** cenas em que ele fecha a cortina (as outras abrem) */
const CLOSES: MascotMode[] = ['waiting', 'ended']
/** o que fica guardado no aparelho depois de cada cena */
const DONE: Record<MascotMode, keyof Store> = { waiting: 'closed', open: 'opened', ended: 'ended', results: 'finale' }
type Scene = 'hidden' | 'enter' | 'asleep' | 'wake' | 'gone'

export function MascotStage({
  mode,
  when,
  replay = false,
  children,
}: {
  mode: MascotMode
  /** a data das mensagens: abertura da 2ª fase (waiting) ou dia da gala (ended) */
  when?: string
  /** demonstração: a cena repete-se sempre (não fica guardada no aparelho) */
  replay?: boolean
  children: ReactNode
}) {
  const reduce = !!useReducedMotion()
  const saved = useRef(replay ? {} : readStore()).current
  // a cena de cada momento só acontece uma vez neste aparelho
  const closes = CLOSES.includes(mode)
  const done = !!saved[DONE[mode]]
  const initial: Scene = closes
    ? done || reduce
      ? 'asleep' // já fechou a cortina noutra visita: está lá a dormir
      : 'enter' // vai aparecer e fechar a cortina
    : done || reduce
      ? 'gone' // já abriu a cortina (ou sem animações): só o botão
      : 'wake' // está a dormir; vai acordar e abrir
  const [scene, setScene] = useState<Scene>(initial === 'enter' ? 'hidden' : initial)
  const [closed, setClosed] = useState(() => (closes ? initial !== 'enter' : initial === 'wake'))
  // resultados: a faixa de recordação fica para sempre depois da cena final
  const [banner, setBanner] = useState(mode === 'results' && initial === 'gone')
  // durante a cena nada na página aceita cliques (o botão só funciona quando ele acaba)
  const [playing, setPlaying] = useState(false)
  const [spin, setSpin] = useState(0)
  const [mood, setMood] = useState<GlobinhoMood>(initial === 'wake' || initial === 'asleep' ? 'sit' : 'walk')
  const [bubble, setBubble] = useState<string | null>(null)
  const [x, setX] = useState(0)
  const [dur, setDur] = useState(0)
  const [facing, setFacing] = useState<1 | -1>(1)
  const slotRef = useRef<HTMLDivElement>(null)
  const size = useRef(typeof window !== 'undefined' && window.innerWidth < 640 ? 64 : 80).current
  const height = size * 1.2

  useEffect(() => {
    // na demonstração nada fica guardado (a cena repete-se sempre)
    const store = (patch: Store) => !replay && writeStore(patch)
    const markDone = () => store({ [DONE[mode]]: true })
    // sem animações no aparelho: guarda o estado final e não faz cena
    if (reduce) markDone()
    if (initial !== 'enter' && initial !== 'wake') return
    let alive = true
    const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms))
    const say = async (text: string, ms: number) => {
      if (!alive) return
      setBubble(text)
      await wait(ms)
      if (alive) setBubble(null)
    }
    /** distância até fora do ecrã, à esquerda, a partir da cortina */
    const offLeft = () => -((slotRef.current?.getBoundingClientRect().left ?? 0) + size + 20)

    // ecrã trancado durante a cena, para a pessoa ver tudo (destranca sempre ao fim de 50 s)
    const block = (e: Event) => e.preventDefault()
    const blockKeys = (e: KeyboardEvent) => {
      if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', ' ', 'Home', 'End'].includes(e.key)) e.preventDefault()
    }
    let safety = 0
    const unlock = () => {
      window.clearTimeout(safety)
      window.removeEventListener('wheel', block)
      window.removeEventListener('touchmove', block)
      window.removeEventListener('keydown', blockKeys)
      if (alive) setPlaying(false)
    }
    const lock = async () => {
      // a cena já não vai acontecer (a página mudou entretanto): não tranca nada
      if (!alive) return
      // tranca primeiro e só depois centra a cortina, de uma vez (um deslizar suave
      // podia ser interrompido pelo dedo e o ecrã ficava trancado noutro sítio)
      window.addEventListener('wheel', block, { passive: false })
      window.addEventListener('touchmove', block, { passive: false })
      window.addEventListener('keydown', blockKeys)
      setPlaying(true)
      safety = window.setTimeout(unlock, 50_000)
      const center = () => slotRef.current?.scrollIntoView({ block: 'center', behavior: 'auto' })
      center()
      // volta a centrar: o embalo de um scroll no telemóvel pode desviá-lo
      await wait(150)
      center()
      await wait(300)
      center()
      await wait(350)
    }

    const enter = async () => {
      await lock()
      if (!alive) return
      // entra a andar pela esquerda, até à ponta da cortina
      setX(offLeft())
      setDur(0)
      setScene('enter')
      await wait(50)
      setFacing(1)
      setMood('walk')
      setDur(3.2) // a passo calmo
      setX(-size * 0.2)
      await wait(3200)
      if (!alive) return
      setMood('pull')
      await wait(700)
      setClosed(true)
      markDone()
      await wait(800)
      setMood('wave')
      if (mode === 'ended') {
        await say('As votações terminaram!', 3500)
        setMood('cheer')
        await say('Obrigado por votar!', 3300)
        setMood('wave')
        await say(when ? `Vemo-nos na gala, a ${when}!` : 'Vemo-nos na gala!', 3900)
        setMood('idle')
        await say('Até lá, vou descansar…', 3500)
      } else {
        await say(`A 2ª fase abre a ${when}.`, 3900)
        setMood('idle')
        await say('Até lá, vou descansar…', 3500)
      }
      setMood('yawn')
      await wait(2400)
      if (!alive) return
      setMood('sit')
      setScene('asleep')
      unlock()
    }

    const wake = async () => {
      await lock()
      if (!alive) return
      // um bocadinho a dormir, já com a cortina ao centro, antes de acordar
      await wait(2000)
      if (!alive) return
      if (mode === 'results') return finale()
      // primeiro boceja, só depois fala
      setMood('yawn')
      await say('Aaaaaah…', 3400)
      setMood('idle')
      await say('Hã?!', 2500)
      await say('Chegou a 2ª fase!', 3000)
      // a categoria "Apenas 2ª fase" só aparece agora: ele avisa
      setMood('wave')
      await say('Já foi ver as categorias?', 3500)
      await say('Parece que algo mudou…\nVá dar uma vista de olhos!', 4100)
      // grande final: puxa, abre a cortina, confettis e despedida, tudo junto
      setMood('pull')
      await wait(800)
      if (!alive) return
      setClosed(false)
      markDone()
      celebrate('soft')
      setMood('cheer')
      await say('Boas votações!', 3300)
      // sai de vez, pela esquerda
      setFacing(-1)
      setMood('walk')
      setDur(3.2)
      setX(offLeft())
      await wait(3300)
      if (alive) setScene('gone')
      unlock()
    }

    // resultados publicados: o grande final
    const finale = async () => {
      // primeiro boceja, só depois fala
      setMood('yawn')
      await say('Aaaaaah…', 3400)
      setMood('idle')
      await say('Hã?! Adormeci e perdi a gala?!', 3200)
      await say('Ainda bem que ficou tudo registado!', 3500)
      setMood('wave')
      await say('Obrigado a todos por participarem!', 3500)
      setMood('pull')
      await wait(800)
      if (!alive) return
      setClosed(false)
      markDone()
      fireworks()
      setMood('cheer')
      await say('Os vencedores estão aqui!', 3300)
      // pirueta de alegria
      setSpin((s) => s + 360)
      await say('Foi incrível!', 2600)
      setMood('wave')
      await say('Para o ano voltamos a ver-nos!', 3300)
      await say('Até lá, um feliz Natal\ne um bom Ano Novo!', 4200)
      setMood('wave')
      await wait(600)
      // sai com outra chuva de confettis
      celebrate('grand')
      setFacing(-1)
      setMood('walk')
      setDur(3.2)
      setX(offLeft())
      await wait(3300)
      if (!alive) return
      setScene('gone')
      setBanner(true)
      unlock()
    }

    // começa quando a cortina está bem à vista (logo, ou quando a pessoa desce até lá)
    const visible = () => {
      const r = slotRef.current?.getBoundingClientRect()
      return !!r && r.top >= 0 && r.bottom <= window.innerHeight - 20
    }
    /** pelo menos metade da cortina está no ecrã */
    const halfVisible = () => {
      const r = slotRef.current?.getBoundingClientRect()
      if (!r || r.height === 0) return false
      const shown = Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0)
      return shown >= r.height * 0.5
    }
    let started = false
    let startTimer = 0
    const begin = (delay: number) => {
      if (started) return
      started = true
      window.removeEventListener('scroll', onScroll)
      // toma conta do ecrã: tranca, centra a cortina (mesmo a meio de um scroll) e começa
      startTimer = window.setTimeout(() => {
        if (!alive) return
        if (initial === 'enter') enter()
        else wake()
      }, delay)
    }
    // assim que a pessoa faz scroll e a cortina aparece no ecrã, a cena começa,
    // mesmo que continue a fazer scroll (não fica à espera que pare)
    const onScroll = () => {
      if (halfVisible()) begin(150)
    }
    // ao abrir o site: só começa sozinha se a cortina já estiver toda à vista
    // (se estiver meio escondida no fundo, espera que a pessoa comece a descer)
    if (visible()) begin(900)
    else window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      alive = false
      window.clearTimeout(startTimer)
      unlock()
      window.removeEventListener('scroll', onScroll)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const sitting = mood === 'sit'
  const showMascot = scene !== 'hidden' && scene !== 'gone'

  return (
    <div ref={slotRef} className="relative mx-auto mt-12 w-full max-w-xs sm:mt-16">
      {/* resultados: a faixa dourada de recordação (fica para sempre) */}
      {banner && <ThanksBanner />}
      <div className={cn('transition-opacity duration-500', closed ? 'opacity-40' : 'opacity-100', (closed || playing) && 'pointer-events-none')}>
        {children}
      </div>
      {/* durante a cena: nada na página aceita cliques (retira-se sempre no fim) */}
      {playing && createPortal(<div data-scene-shield className="fixed inset-0 z-[60]" />, document.body)}
      <Curtain closed={closed} />

      {showMascot && (
        <motion.div
          aria-hidden
          className="pointer-events-none absolute z-20"
          style={{ width: size, height, left: 0, bottom: -height * 0.12 - 8 }}
          initial={false}
          // sentado: desce até ao chão e encosta-se para trás
          animate={{ x: sitting ? -size * 0.3 : x, y: sitting ? height * 0.2 : 0, rotate: sitting ? -10 : 0 }}
          transition={{ x: { duration: sitting ? 0.4 : dur, ease: 'linear' }, default: { duration: 0.4 } }}
        >
          <AnimatePresence>
            {bubble && (
              <motion.div
                key={bubble}
                data-bubble
                initial={{ opacity: 0, y: 6, scale: 0.9 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -4 }}
                transition={{ duration: 0.2 }}
                className="absolute bottom-full left-0 mb-1 w-max max-w-[220px] whitespace-pre-line rounded-2xl border border-gold-400/40 bg-gala-950/95 px-3 py-1.5 text-left text-xs leading-snug text-gold-50 shadow-gold"
              >
                {bubble}
              </motion.div>
            )}
          </AnimatePresence>
          {/* Zzz a subir, enquanto dorme */}
          {sitting && (
            <div className="absolute -top-2 right-0 font-display text-sm font-bold text-gold-200">
              {['Z', 'z', 'z'].map((z, k) => (
                <span key={k} className="zzz absolute" style={{ animationDelay: `${k * 0.8}s`, left: k * 8 }}>
                  {z}
                </span>
              ))}
            </div>
          )}
          {/* pirueta de alegria (resultados) */}
          <motion.div className="h-full w-full" animate={{ rotate: spin }} transition={{ duration: 0.8, ease: 'easeInOut' }}>
            <div style={{ transform: `scaleX(${facing})` }} className="h-full w-full">
              <Globinho mood={mood} className="h-full w-full" />
            </div>
          </motion.div>
        </motion.div>
      )}
    </div>
  )
}

/** Faixa dourada de agradecimento, por cima do botão "Ver vencedores", com brilhos. */
function ThanksBanner() {
  return (
    <motion.div
      data-banner
      initial={{ opacity: 0, y: -12, scale: 0.9 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.8, ease: [0.22, 1, 0.36, 1] }}
      className="relative -mx-3 mb-4"
    >
      <div
        className="bg-gradient-to-r from-gold-700 via-gold-200 to-gold-700 px-6 py-2 text-center font-display text-[11px] font-bold uppercase leading-tight tracking-[0.18em] text-gala-900 shadow-gold sm:text-xs"
        style={{ clipPath: 'polygon(0 0, 100% 0, 96% 50%, 100% 100%, 0 100%, 4% 50%)' }}
      >
        Obrigado, CVP Sanguedo!
        <span className="block text-[10px] tracking-[0.3em] sm:text-[11px]">Até 2027</span>
      </div>
      {/* brilhos a cintilar */}
      {[
        { l: '6%', t: '-10px', d: '0s' },
        { l: '48%', t: '-14px', d: '0.7s' },
        { l: '90%', t: '-8px', d: '1.4s' },
        { l: '24%', t: '100%', d: '1s' },
        { l: '72%', t: '100%', d: '0.3s' },
      ].map((s, k) => (
        <span key={k} aria-hidden className="absolute animate-twinkle text-sm text-gold-200" style={{ left: s.l, top: s.t, animationDelay: s.d }}>
          ✦
        </span>
      ))}
    </motion.div>
  )
}

/** Cortina simples de veludo vermelho, por cima do botão. */
function Curtain({ closed }: { closed: boolean }) {
  const velvet =
    'linear-gradient(90deg, rgba(0,0,0,.3), transparent 25%, transparent 75%, rgba(0,0,0,.3)),' +
    'repeating-linear-gradient(90deg, #6e0a11 0 5px, #a3121c 5px 13px, #cf1f2b 13px 17px, #9b111a 17px 24px, #6e0a11 24px 28px)'
  const panel = 'absolute inset-y-0 w-1/2 shadow-[inset_0_-8px_14px_rgba(0,0,0,.35)]'
  return (
    <div aria-hidden className="pointer-events-none absolute -inset-x-2 -inset-y-2 z-10 overflow-hidden rounded-2xl">
      <motion.div
        className={cn(panel, 'left-0 origin-left')}
        style={{ background: velvet }}
        initial={false}
        animate={{ scaleX: closed ? 1 : 0 }}
        transition={{ duration: 0.9, ease: [0.65, 0, 0.35, 1] }}
      />
      <motion.div
        className={cn(panel, 'right-0 origin-right')}
        style={{ background: velvet }}
        initial={false}
        animate={{ scaleX: closed ? 1 : 0 }}
        transition={{ duration: 0.9, ease: [0.65, 0, 0.35, 1] }}
      />
      <motion.div
        className="absolute inset-x-0 top-0 h-1.5 bg-gradient-to-r from-gold-700 via-gold-200 to-gold-700"
        initial={false}
        animate={{ opacity: closed ? 1 : 0 }}
        transition={{ duration: 0.5 }}
      />
    </div>
  )
}
