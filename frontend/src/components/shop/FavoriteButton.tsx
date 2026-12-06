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
      <svg width={size * 0.55} height={size * 0.55} viewBox="0 0 24 24" fill={active ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M12 21s-7.5-4.6-9.5-9.2C1.3 8.6 3 5.5 6.2 5.5c1.9 0 3.2 1 3.8 2.1.6-1.1 1.9-2.1 3.8-2.1 3.2 0 4.9 3.1 3.7 6.3C19.5 16.4 12 21 12 21z" />
      </svg>
    </button>
  )
}
