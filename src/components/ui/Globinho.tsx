import { useId } from 'react'
import { cn } from '../../lib/cn'

export type GlobinhoMood = 'wave' | 'pull' | 'cheer' | 'walk' | 'idle' | 'no' | 'sleep' | 'sit' | 'yawn'

/**
 * Globinho: a mascote dos Globos da Cruz (o troféu dourado em versão boneco).
 * Braços e pernas estão desenhados por trás do globo e rodam a partir do ombro e
 * da anca (ver index.css), por isso nunca se soltam do corpo.
 * A cruz da CVP aparece sempre correta: vermelha sobre branco, na placa do peito.
 */
export function Globinho({ mood = 'wave', className }: { mood?: GlobinhoMood; className?: string }) {
  const id = useId().replace(/:/g, '')
  return (
    <svg
      viewBox="0 0 200 240"
      className={cn('globinho overflow-visible', mood !== 'wave' && `gl-${mood}`, className)}
      role="img"
      aria-label="Globinho, a mascote dos Globos da Cruz"
    >
      <defs>
        <radialGradient id={`gb${id}`} cx=".35" cy=".3" r=".8">
          <stop offset="0" stopColor="#fffbea" />
          <stop offset=".3" stopColor="#f3dc8f" />
          <stop offset=".72" stopColor="#d4a12a" />
          <stop offset="1" stopColor="#6b4c16" />
        </radialGradient>
        <linearGradient id={`gl${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ecc95a" />
          <stop offset="1" stopColor="#9a6d1d" />
        </linearGradient>
      </defs>

      <g className="gl-body">
        {/* pernas (começam dentro do globo: a anca fica escondida) */}
        <g className="gl-leg-l">
          <rect x="79" y="146" width="10" height="56" rx="5" fill={`url(#gl${id})`} />
          <ellipse cx="80" cy="204" rx="14" ry="7.5" fill="#7a5416" />
        </g>
        <g className="gl-leg-r">
          <rect x="111" y="146" width="10" height="56" rx="5" fill={`url(#gl${id})`} />
          <ellipse cx="120" cy="204" rx="14" ry="7.5" fill="#7a5416" />
        </g>

        {/* braços (o ombro fica escondido por trás do globo) */}
        <g className="gl-arm-l">
          <rect x="12" y="113" width="44" height="10" rx="5" fill={`url(#gl${id})`} />
          <circle cx="13" cy="118" r="8.5" fill="#ecc95a" stroke="#9a6d1d" strokeWidth="1" />
        </g>
        <g className="gl-arm-r">
          <rect x="144" y="113" width="44" height="10" rx="5" fill={`url(#gl${id})`} />
          <circle cx="187" cy="118" r="8.5" fill="#ecc95a" stroke="#9a6d1d" strokeWidth="1" />
        </g>

        {/* globo */}
        <circle cx="100" cy="100" r="62" fill={`url(#gb${id})`} />
        <g fill="none" stroke="#8a611b" strokeOpacity=".35" strokeWidth="1.6">
          <ellipse cx="100" cy="100" rx="62" ry="21" />
          <ellipse cx="100" cy="100" rx="25" ry="62" />
          <ellipse cx="100" cy="100" rx="47" ry="62" />
        </g>
        <ellipse cx="78" cy="65" rx="16" ry="9" fill="#fffbea" opacity=".55" transform="rotate(-30 78 65)" />

        {/* cara */}
        <ellipse cx="82" cy="93" rx="11" ry="13" fill="#fff" />
        <ellipse cx="118" cy="93" rx="11" ry="13" fill="#fff" />
        <circle cx="84" cy="95" r="6.5" fill="#2b1a07" />
        <circle cx="120" cy="95" r="6.5" fill="#2b1a07" />
        <circle cx="86.5" cy="92" r="2.2" fill="#fff" />
        <circle cx="122.5" cy="92" r="2.2" fill="#fff" />
        <ellipse className="gl-lid" cx="82" cy="93" rx="11.5" ry="13.5" fill="#c99a33" />
        <ellipse className="gl-lid" cx="118" cy="93" rx="11.5" ry="13.5" fill="#c99a33" />
        <ellipse cx="69" cy="113" rx="7" ry="4" fill="#ff7b7b" opacity=".45" />
        <ellipse cx="131" cy="113" rx="7" ry="4" fill="#ff7b7b" opacity=".45" />
        <g className="gl-smile">
          <path d="M86 113 Q100 129 114 113" fill="#5a1d0a" stroke="#3b1406" strokeWidth="2" strokeLinecap="round" />
          <path d="M92 119 Q100 125 108 119" fill="#ff8f8f" />
        </g>
        {/* boca aberta (só quando boceja) */}
        <ellipse className="gl-yawn-mouth" cx="100" cy="119" rx="9" ry="12" fill="#5a1d0a" stroke="#3b1406" strokeWidth="2" />

        {/* placa da CVP: cruz vermelha sobre branco, sem alterações */}
        <rect x="87" y="134" width="26" height="18" rx="3" fill="#fff" stroke="#8a611b" strokeWidth="1" />
        <path d="M98 137h4v4h4v4h-4v4h-4v-4h-4v-4h4z" fill="#e30613" />
      </g>
    </svg>
  )
}
