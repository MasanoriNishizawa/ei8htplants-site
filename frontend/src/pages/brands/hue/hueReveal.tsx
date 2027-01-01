import { LazyMotion, MotionConfig, domAnimation, m, useScroll, useTransform, type MotionValue } from 'motion/react'
import { useRef, type CSSProperties, type ReactNode } from 'react'
import { HUE_EASE } from './hueMotionState'
import { thumbProps, THUMB_SIZES } from '../../../lib/image/thumb'

/**
 * HUE のページ全体を包む、Motion の土台。
 * LazyMotion（domAnimation・strict）で必要な機能だけを読み込み、MotionConfig で OS の「動きを減らす」設定に従う。
 * strict なので、この中では motion.* ではなく m.* だけを使う。
 * @param props.children - 包むページの中身
 * @returns Motion の設定を効かせた React 要素
 */
export function HueMotionProvider({ children }: { children: ReactNode }) {
  return (
    <LazyMotion features={domAnimation} strict>
      <MotionConfig reducedMotion="user">{children}</MotionConfig>
    </LazyMotion>
  )
}

/** Reveal の引数 */
interface RevealProps {
  /** true なら動きを使わず、そのまま表示する（編集モード・動きを減らす設定） */
  still: boolean
  /** 付けるクラス */
  className?: string
  /** 付けるインラインスタイル */
  style?: CSSProperties
  /** 動き出すまでの待ち時間（秒）。並んだ要素を順に出すときに使う */
  delay?: number
  /** 下から上がってくる距離（px） */
  rise?: number
  /** 中身 */
  children: ReactNode
}

/**
 * 画面に入ったときに、ゆっくり下から浮かび上がって現れるまとまり（1 度だけ動く）。
 * 見出し・本文・カードなど、各セクションの要素の登場に使う。
 * @param props - RevealProps
 * @returns 動きを付けた div（still のときは動きの無い div）
 */
export function Reveal({ still, className, style, delay = 0, rise = 26, children }: RevealProps) {
  // 1. 動きを止めるときは、ふつうの div にして最初から見せる
  if (still) return <div className={className} style={style}>{children}</div>
  // 2. 画面に入ったら（1 度だけ）、透明・少し下の状態から元の位置へ 1.1 秒かけて移す
  return (
    <m.div
      className={className}
      style={style}
      initial={{ opacity: 0, y: rise }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, amount: 0.2, margin: '0px 0px -6% 0px' }}
      transition={{ duration: 1.1, ease: HUE_EASE, delay }}
    >
      {children}
    </m.div>
  )
}

/** RiseLines の引数 */
interface RiseLinesProps {
  /** true なら動きを使わず、そのまま表示する */
  still: boolean
  /** 見出しの行（1 行ごとに下から現れる） */
  lines: ReactNode[]
  /** 強調する行の番号（0 始まり。土の色の em にする。省略すると強調しない） */
  emphasisIndex?: number
  /** 動き出すまでの待ち時間（秒） */
  delay?: number
  /** true なら画面に入ったときに動く（false なら表示された直後に動く。最初の画面は false） */
  inView?: boolean
}

/**
 * 見出しを行ごとに、下から現れる文字の帯（マスク）として出す。
 * 日本語なので 1 文字ずつではなく行単位。行は 0.14 秒ずつずらして順に上がる。
 * 行ごとに span を作る（見出しの中身は、読み上げでは 1 つの文として続けて読まれる）。
 * @param props - RiseLinesProps
 * @returns 行ごとの span の並び
 */
export function RiseLines({ still, lines, emphasisIndex, delay = 0, inView = false }: RiseLinesProps) {
  return (
    <>
      {lines.map((line, index) => {
        // 強調の行は em で包む
        const content = index === emphasisIndex ? <em>{line}</em> : line
        // 動きを止めるときは、行を並べるだけ
        if (still) return <span className="hue-line" key={index}><span className="hue-line-inner">{content}</span></span>
        // 動かすときは、帯（観察する対象）が画面に入ったら、中身を帯の下から 1.2 秒かけて上げる。
        // 中身は帯の外にあって隠れているので、中身ではなく帯のほうを観察する（隠れた要素は画面に入ったと判定されないため）
        return (
          <m.span
            className="hue-line"
            key={index}
            initial="hidden"
            {...(inView ? { whileInView: 'shown', viewport: { once: true, amount: 0.6 } } : { animate: 'shown' })}
          >
            <m.span
              className="hue-line-inner"
              variants={{ hidden: { y: '112%' }, shown: { y: '0%' } }}
              transition={{ duration: 1.2, ease: HUE_EASE, delay: delay + index * 0.14 }}
            >
              {content}
            </m.span>
          </m.span>
        )
      })}
    </>
  )
}

/** MaskPhoto の引数 */
interface MaskPhotoProps {
  /** true なら動きを使わず、そのまま表示する */
  still: boolean
  /** 写真の URL（空文字なら写真なし。釉薬のような面だけ見せる） */
  src: string
  /** 写真の代替テキスト（飾りの写真は空文字） */
  alt: string
  /** 写真を遅れて読み込むか（最初の画面以外は true） */
  lazy?: boolean
  /** 動き出すまでの待ち時間（秒） */
  delay?: number
  /** 視差の大きさ（写真の高さに対する割合。省略は 0.06） */
  drift?: number
  /** 横方向のゆるいずれ（場面を横に流すとき、列の進み具合から作った値を渡す） */
  shift?: MotionValue<string>
}

/** 写真の窓が開く前の切り抜き（四方を少し内側から始める） */
const MASK_CLOSED = 'inset(14% 14% 14% 14%)'
/** 写真の窓が開いたあとの切り抜き（全体が見える） */
const MASK_OPEN = 'inset(0% 0% 0% 0%)'

/**
 * 写真の置き場所（枠の中いっぱい）。画面に入ると、clip-path で写真が窓のように開いて現れ、
 * 現れる間に写真がわずかに縮んで落ち着く。動かすときは、スクロールに合わせて写真がゆるく上下にずれる（視差）。
 * 写真が無いときは、枠の釉薬のような面（CSS の data-empty）だけが同じように開く。
 * 枠（親）に position: relative と大きさが必要。写真は枠の中に絶対配置で敷く。
 * @param props - MaskPhotoProps
 * @returns 写真を入れた span
 */
export function MaskPhoto(props: MaskPhotoProps) {
  const { still, src, alt, lazy = true } = props
  // 1. 動きを止めるときは、窓を開いた状態のまま表示する
  if (still) {
    return (
      <span className="hue-mask">
        <span className="hue-mask-zoom">
          {src && <img decoding="async" {...thumbProps(src, THUMB_SIZES.cover)} alt={alt} loading={lazy ? 'lazy' : 'eager'} />}
        </span>
      </span>
    )
  }
  // 2. 動かすときは、視差のあるほうを使う（スクロールの測定は動かすときだけ行う）
  return <MaskPhotoMoving {...props} />
}

/**
 * MaskPhoto の動くほう。窓が開く動きと、スクロールに合わせた視差を付ける。
 * @param props - MaskPhotoProps
 * @returns 写真を入れた m.span
 */
function MaskPhotoMoving({ src, alt, lazy = true, delay = 0, drift = 0.06, shift }: MaskPhotoProps) {
  // 窓の要素（スクロールの進み具合を測る対象）
  const ref = useRef<HTMLSpanElement>(null)
  // 窓が画面に入ってから出るまでの進み具合（0〜1）
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'end start'] })
  // 進み具合に合わせた写真の縦のずれ（上端が入るときは上寄り・出るときは下寄り）
  const y = useTransform(scrollYProgress, [0, 1], [`${-drift * 100}%`, `${drift * 100}%`])
  return (
    <m.span
      ref={ref}
      className="hue-mask"
      initial={{ clipPath: MASK_CLOSED, opacity: 0 }}
      whileInView={{ clipPath: MASK_OPEN, opacity: 1 }}
      viewport={{ once: true, amount: 0.15 }}
      transition={{ duration: 1.4, ease: HUE_EASE, delay }}
    >
      <m.span
        className="hue-mask-zoom"
        initial={{ scale: 1.14 }}
        whileInView={{ scale: 1 }}
        viewport={{ once: true, amount: 0.15 }}
        transition={{ duration: 1.8, ease: HUE_EASE, delay }}
      >
        {src && <m.img decoding="async" {...thumbProps(src, THUMB_SIZES.cover)} alt={alt} loading={lazy ? 'lazy' : 'eager'} style={{ y, x: shift, scale: 1.14 }} />}
      </m.span>
    </m.span>
  )
}
