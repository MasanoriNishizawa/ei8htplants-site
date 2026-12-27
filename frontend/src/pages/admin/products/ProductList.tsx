import type { Product } from '../../../lib/api/api'
import { formatYen } from '../../../lib/format'
import { PRODUCT_BRAND_LABELS } from './productBrandLabels'
import { OFFICIAL_SHOP_SCOPE } from '../../../lib/shop/shopScope'
import { DEFAULT_SHIPPING_SIZE } from '../../../lib/shop/shippingSizes'

/** 選択の既定値（選択の props を渡さない場合の空の集合） */
const EMPTY_SELECTION: ReadonlySet<string> = new Set()

/** 商品一覧の表示に必要な値と、行ごとの操作を親画面へ渡すための型 */
interface ProductListProps {
  /** 一覧に表示する商品 */
  products: Product[]
  /** 商品一覧を読み込み中か */
  loading: boolean
  /** 商品一覧の操作で発生したエラー。空の場合はエラーなし */
  pageError: string
  /** 削除または公開切り替えを処理中の商品 ID */
  busyId: string | null
  /** 商品の公開状態を切り替える親画面の処理 */
  onTogglePublish: (product: Product) => void
  /** 商品の編集モーダルを開く親画面の処理 */
  onEdit: (product: Product) => void
  /** 商品を削除する親画面の処理 */
  onDelete: (product: Product) => void
  /** 絞り込み中か（0 件のときの案内を「該当する商品がありません。」にする。省略時は絞り込みなし） */
  filtered?: boolean
  /** 選んでいる商品 ID の集合 */
  selectedIds?: ReadonlySet<string>
  /** 表示中の商品がすべて選ばれているか（見出しのチェックの状態） */
  allSelected?: boolean
  /** 一括設定を送信中か（true の間は 1 件ずつの切り替え・削除も無効にする） */
  bulkBusy?: boolean
  /** 1 件の選択を入れ外しする親画面の処理 */
  onToggleSelect?: (product: Product) => void
  /** 表示中の商品をすべて選ぶ／すべて外す親画面の処理 */
  onToggleSelectAll?: () => void
}

/**
 * 管理画面の商品一覧を表示し、操作を親画面へ通知する。
 * 1. 読み込み中は読み込み表示を出す
 * 2. 商品の表と、エラーがない場合だけ空一覧の案内を表示する
 * @param props - 表示する商品、状態、親画面の操作関数
 * @returns 商品一覧の表示
 */
export default function ProductList({
  products,
  loading,
  pageError,
  busyId,
  onTogglePublish,
  onEdit,
  onDelete,
  filtered = false,
  selectedIds = EMPTY_SELECTION,
  allSelected = false,
  bulkBusy = false,
  onToggleSelect,
  onToggleSelectAll,
}: ProductListProps) {
  if (loading) return <p style={{ color: 'var(--c-muted)' }}>読み込み中...</p>

  return (
    <div style={{ overflowX: 'auto' }}>
      {/* スマホではカード状に縦に並べる（index.css の .admin-card-table。各セルの data-label が項目名になる） */}
      <table className="admin-card-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14 }}>
        <thead>
          <tr style={{ borderBottom: '2px solid #dddde8', textAlign: 'left' }}>
            {/* 先頭: 表示中の商品をすべて選ぶ／外すチェック */}
            <th style={{ padding: '10px 14px', width: 24 }}>
              <input type="checkbox" aria-label="表示中の商品をすべて選ぶ" checked={allSelected} onChange={() => onToggleSelectAll?.()} disabled={bulkBusy || products.length === 0} />
            </th>
            {/* 「操作」の列はスマホでは右端に固定する（index.css の .admin-sticky-col。横にスクロールしても編集・削除が見える） */}
            {['画像', '商品名', '状態', 'ブランド', 'カテゴリー', '価格', '在庫', '操作'].map((heading) => (
              <th
                key={heading}
                className={heading === '操作' ? 'admin-sticky-col' : undefined}
                style={{ padding: '10px 14px', fontWeight: 500, color: 'var(--c-body)', whiteSpace: 'nowrap', ...(heading === '操作' ? { background: 'var(--c-bg)' } : {}) }}
              >
                {heading}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {products.map((product) => (
            <tr key={product.id} style={{ borderBottom: '1px solid #f0f0f5' }}>
              {/* 選ぶためのチェック */}
              <td data-label="" style={{ padding: '10px 14px' }}>
                <input type="checkbox" aria-label={`「${product.name}」を選ぶ`} checked={selectedIds.has(product.id)} onChange={() => onToggleSelect?.(product)} disabled={bulkBusy} />
              </td>
              {/* 1枚目の画像（無ければ灰色の四角） */}
              <td data-label="" style={{ padding: '10px 14px' }}>
                {product.image_urls[0] ? (
                  <img loading="lazy" decoding="async" src={product.image_urls[0]} alt="" style={{ width: 48, height: 48, objectFit: 'cover', display: 'block', border: '1px solid #dddde8' }} />
                ) : <div style={{ width: 48, height: 48, background: '#f5f5f8', border: '1px solid #dddde8' }} />}
              </td>
              <td data-label="商品名" style={{ padding: '10px 14px' }}>
                <span>{product.name}

                {/* 発送サイズ（商品名の下に小さく。送料の計算に使う） */}
                <span style={{ display: 'block', fontSize: 11, color: 'var(--c-muted)', marginTop: 2 }}>発送 {product.shipping_size ?? DEFAULT_SHIPPING_SIZE} サイズ</span>
                </span>
              </td>
              {/* 公開状態（押すとその場で切り替える。スマホで横スクロールしても見えるよう商品名の右隣に置く） */}
              <td data-label="状態" style={{ padding: '10px 14px' }}>
                <button
                  onClick={() => onTogglePublish(product)}
                  disabled={busyId === product.id || bulkBusy}
                  aria-label={`「${product.name}」の公開状態を切り替える（いまは${product.is_published ? '公開中' : '非公開'}）`}
                  style={{
                    padding: '3px 10px', borderRadius: 4, border: 'none', cursor: 'pointer',
                    fontSize: 12, fontFamily: 'inherit',
                    background: product.is_published ? '#d4edda' : '#f0f0f5',
                    color: product.is_published ? '#155724' : '#666',
                  }}
                >
                  {product.is_published ? '公開中' : '非公開'}
                </button>
              </td>
              {/* 表示するブランド（小さく並べる） */}
              <td data-label="ブランド" style={{ padding: '10px 14px', fontSize: 11, color: 'var(--c-muted)' }}>{(product.brands ?? []).map((b) => PRODUCT_BRAND_LABELS[b]).join(' / ') || '—'}</td>
              <td data-label="カテゴリー" style={{ padding: '10px 14px', fontSize: 12, color: 'var(--c-muted)', whiteSpace: 'nowrap' }}>{product.category ?? '—'}</td>
              <td data-label="価格" style={{ padding: '10px 14px', whiteSpace: 'nowrap' }}>{formatYen(product.price)}</td>
              <td data-label="在庫" style={{ padding: '10px 14px', color: product.stock === 0 ? '#c0392b' : '#1c2417' }}>{product.stock}</td>
              {/* 編集・削除（スマホでは右端に固定する） */}
              <td data-label="" className="admin-sticky-col" style={{ padding: '10px 14px', background: 'var(--c-bg)', whiteSpace: 'nowrap' }}>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {/* 公開側の商品ページを新しいタブで開く（非公開の商品も、ログイン中の管理者には表示される。?preview=1 で認証付きの取得になる） */}
                  <a
                    href={`${OFFICIAL_SHOP_SCOPE.shopPath}/${product.id}?preview=1`}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ padding: '5px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit', color: 'inherit', textDecoration: 'none' }}
                  >プレビュー</a>
                  <button onClick={() => onEdit(product)} style={{ padding: '5px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>編集</button>
                  <button onClick={() => onDelete(product)} disabled={busyId === product.id || bulkBusy} style={{ padding: '5px 14px', border: '1px solid #f8d7da', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit', color: '#c0392b' }}>削除</button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {products.length === 0 && !pageError && <p style={{ textAlign: 'center', padding: '40px 0', color: 'var(--c-muted)' }}>{filtered ? '該当する商品がありません。' : '商品がありません。'}</p>}
    </div>
  )
}
