import { useT } from '../../lib/lang/lang'

/** FavoriteButton の引数 */
interface FavoriteButtonProps {
  /** お気に入りに入っているか */
  active: boolean
  /** 押したときの処理 */
  onToggle: () => void
  /** 商品名（読み上げ用ラベルに使う） */
  productName: string
  /** 見た目の大きさ（px）。既定 32 */
  size?: number
}

/**
 * お気に入りのハート型トグルボタン。線画の SVG で、入っているときは塗りつぶす（絵文字は使わない）。
 * 商品カードではリンクの兄弟として置くので、クリックがリンク遷移に伝わることはない。
 * @param props - active・onToggle・productName・size
 * @returns ボタン要素
 */
export default function FavoriteButton({ active, onToggle, productName, size = 32 }: FavoriteButtonProps) {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  return (
    <button
      type="button"
      aria-pressed={active}
      aria-label={active
        ? t(`${productName} をお気に入りから外す`, `Remove ${productName} from favorites`)
        : t(`${productName} をお気に入りに追加`, `Add ${productName} to favorites`)}
      // 押したらお気に入りを切り替える（type=button なのでフォーム内でも送信されない）
      onClick={onToggle}
      // ボタン: 円形・白の半透明背景・中央にハート
      style={{ width: size, height: size, borderRadius: '50%', border: 'none', background: 'rgba(255,253,249,0.85)', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 0, color: active ? '#c0392b' : 'var(--c-ink)' }}
    >
      {/* ハートの線画。x=12 を軸に左右が完全に対称になるよう座標を合わせている（以前の形は右半分が細く歪んでいた）。
          線の角と端は丸めて、上のくぼみと下の先がとがりすぎないようにする */}
      <svg width={size * 0.55} height={size * 0.55} viewBox="0 0 24 24" fill={active ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
        <path d="M12 20.5S3 15 3 9.2C3 6.3 5.2 4.5 7.5 4.5c1.9 0 3.6 1.1 4.5 2.8.9-1.7 2.6-2.8 4.5-2.8 2.3 0 4.5 1.8 4.5 4.7C21 15 12 20.5 12 20.5z" />
      </svg>
    </button>
  )
}
