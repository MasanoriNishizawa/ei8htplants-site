import { useEffect, useState } from 'react'
import { PRODUCT_BRAND_LABELS } from './productBrandLabels'
import { api, type Product, type ProductBody, type ProductUpdateBody, type ProductCategory, type ProductBrand, PRODUCT_CATEGORIES, PRODUCT_BRANDS } from '../../../lib/api/api'
import BlockEditor from '../../../components/BlockEditor'
import { blockImageUrls, type Block, parseBlocks, serializeBlocks } from '../../../lib/blocks'
import { confirmDiscard, dirtySnapshotJson, useEscapeToClose, useUnsavedChanges } from '../layout/UnsavedChanges'
import { failMessage } from '../shared/errorMessage'
import ProductList from './ProductList'
import { MobileModalStyle, useMobileModal } from '../shared/useMobileModal'
import { DEFAULT_SHIPPING_SIZE, SHIPPING_SIZES, shippingSizeLabel } from '../../../lib/shop/shippingSizes'
import { compactControlStyle, errorBoxStyle } from '../shared/adminStyles'
import { BULK_PUBLISH_MAX, areAllSelected, bulkConfirmMessage, bulkResultMessage, pruneSelection, toggleAllVisible, toggleSelected } from './productBulk'
import { CATEGORY_FILTER_OPTIONS, STOCK_FILTER_OPTIONS, filterProducts, type CategoryFilter, type StockFilter } from './productFilters'



/**
 * 編集モーダルの入力の状態を、変更があるかの比較用に1つの文字列にする
 * @param form - フォームの値
 * @param blocks - 本文のブロック
 * @param tagInput - 追加前のタグの入力欄
 * @returns 比較用の文字列
 */
function snapshotOf(form: ProductBody, blocks: Block[], tagInput: string): string {
  // '' と null は dirtySnapshotJson で同じ扱いにする（読み込んだ値と、入力して消した値の違いで「変更あり」にしない）
  return dirtySnapshotJson({ form, blocks, tagInput })
}

/** 新規作成のときのフォームの初期値 */
const BLANK: ProductBody = {
  name: '', description: '', price: 0, stock: 0,
  image_urls: [], tags: [], is_published: false, display_order: 0, category: null,
  // 新規の既定は ei8ht plants のショップに出す
  brands: ['ei8htplants'],
  // 発送サイズの既定は 60
  shipping_size: DEFAULT_SHIPPING_SIZE,
}

/**
 * 商品管理。一覧表示・新規作成・編集・公開切替・削除を行うページ
 * @returns 商品の表と編集モーダル
 */
export default function AdminProducts() {
  /** 商品の一覧（非公開も含む） */
  const [products, setProducts] = useState<Product[]>([])
  /** 一覧を読み込み中か */
  const [loading, setLoading] = useState(true)
  /** 編集中の商品（'new' なら新規作成、null ならモーダルを閉じている） */
  const [editing, setEditing] = useState<Product | null | 'new'>(null)
  // 編集モーダルのオーバーレイ要素への参照（スマホで背景スクロール停止・キーボード対応に使う）
  const modalOverlayRef = useMobileModal(editing !== null)
  /** 編集モーダルのフォームの値 */
  const [form, setForm] = useState<ProductBody>(BLANK)
  /** 保存中か */
  const [saving, setSaving] = useState(false)
  /** タグの入力欄（Enter か「追加」で form.tags に入る） */
  const [tagInput, setTagInput] = useState('')
  /** 本文・画像のブロック */
  const [blocks, setBlocks] = useState<Block[]>([])
  /** モーダルを開いたときの入力の状態（snapshotOf の値。変更があるかの判定に使う） */
  const [initialSnapshot, setInitialSnapshot] = useState('')
  /** 一覧の操作（読み込み・削除・公開切り替え）の失敗の文言（一覧の上に出す） */
  const [pageError, setPageError] = useState('')
  /** 保存の失敗の文言（モーダルの中に出す） */
  const [saveError, setSaveError] = useState('')
  /** 削除・公開切り替えを処理中の商品の id（二重押しを防ぐ） */
  const [busyId, setBusyId] = useState<string | null>(null)
  /** 一覧の在庫の絞り込み（初期値はすべて） */
  const [stockFilter, setStockFilter] = useState<StockFilter>('all')
  /** 一覧のカテゴリーの絞り込み（初期値はすべて） */
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')
  /** どちらかの絞り込みが「すべて」以外か */
  const isFiltering = stockFilter !== 'all' || categoryFilter !== 'all'
  /** 在庫・カテゴリーの両方に合う商品だけの一覧（絞り込みなしなら全件） */
  const visibleProducts = filterProducts(products, stockFilter, categoryFilter)
  /** 一括設定のために選んでいる商品 ID の集合 */
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set())
  /** 一括設定を送信中か（二重送信と、1 件ずつの操作との衝突を防ぐ） */
  const [bulkBusy, setBulkBusy] = useState(false)
  /** 一括設定の成功の文言（一覧の上に出す。空なら出さない） */
  const [bulkNotice, setBulkNotice] = useState('')
  /** 選択のうち、いま一覧に出ているものだけ（絞り込みで消えた商品を一括操作しないため、描画ごとに求める） */
  const selectedVisible = pruneSelection(selectedIds, visibleProducts)
  /** 選んでいる件数 */
  const selectedCount = selectedVisible.size
  /** 選んだ件数が一度に変えられる上限を超えているか */
  const overBulkLimit = selectedCount > BULK_PUBLISH_MAX

  // 絞り込み・削除で一覧から消えた商品を、選択の state からも外す（変化が無ければ同じ集合なので再描画しない）
  useEffect(() => { setSelectedIds((prev) => pruneSelection(prev, visibleProducts)) }, [visibleProducts])

  /** 編集モーダルに、開いたときから変更があるか */
  const isDirty = editing !== null && snapshotOf(form, blocks, tagInput) !== initialSnapshot
  // 編集中に変更があれば、サイドメニューでの移動・再読み込みでも確認を出す
  useUnsavedChanges(isDirty)

  /**
   * 一覧を読み込む（非公開も含む）。失敗したら「商品がありません」と区別できるようエラーを出す
   * @returns なし
   */
  const load = () => {
    api.products.list(true)
      .then(setProducts)
      .catch((e: unknown) => setPageError(failMessage('商品の読み込みに失敗しました', e)))
      .finally(() => setLoading(false))
  }
  // 画面を開いたときに一覧を読み込む
  useEffect(load, [])

  /**
   * モーダルを開き、入力の初期値と比較用の状態を入れる
   * @param target - 編集する商品か 'new'
   * @param nextForm - フォームの初期値
   * @param nextBlocks - 本文のブロックの初期値
   * @returns なし
   */
  const openModal = (target: Product | 'new', nextForm: ProductBody, nextBlocks: Block[]) => {
    setEditing(target)
    setForm(nextForm)
    setBlocks(nextBlocks)
    setTagInput('')
    setSaveError('')
    setInitialSnapshot(snapshotOf(nextForm, nextBlocks, ''))
  }
  /**
   * 新規作成のモーダルを開く（表示順は末尾）
   * @returns なし
   */
  const openNew = () => openModal('new', { ...BLANK, display_order: products.length }, [])
  /**
   * 既存の商品の編集モーダルを開く
   * @param p - 編集する商品
   * @returns なし
   */
  const openEdit = (p: Product) => openModal(
    p,
    { name: p.name, description: p.description ?? '', price: p.price, stock: p.stock, image_urls: p.image_urls, tags: p.tags ?? [], is_published: p.is_published, display_order: p.display_order, category: p.category ?? null, brands: p.brands?.length ? p.brands : ['ei8htplants'], shipping_size: p.shipping_size ?? DEFAULT_SHIPPING_SIZE },
    parseBlocks(p.description),
  )
  /**
   * モーダルを閉じて入力を捨てる
   * @returns なし
   */
  const closeModal = () => { setEditing(null); setForm(BLANK); setBlocks([]); setSaveError('') }
  /**
   * モーダルの外側のクリック・「キャンセル」ボタン・Esc で閉じるとき。保存中は閉じず、変更があれば確認してから閉じる
   * @returns なし
   */
  const closeByBackdrop = () => {
    if (saving) return
    if (confirmDiscard(isDirty)) closeModal()
  }
  // モーダルを開いているあいだは Esc キーでも閉じる（書きかけなら確認、保存中は閉じない）。
  // 日本語の変換中の Esc と、ほかの部品が preventDefault で受け取り済みの Esc では閉じない（useEscapeToClose）
  useEscapeToClose(editing !== null, closeByBackdrop)

  /**
   * タグの入力欄の値を form.tags に足す（空・重複は足さない）
   * @returns なし
   */
  const addTag = () => {
    /** 前後の空白を除いたタグ */
    const t = tagInput.trim()
    if (t && !form.tags.includes(t)) set('tags', [...form.tags, t])
    setTagInput('')
  }
  /**
   * 表示するブランドのチェックを切り替える（入っていれば外し、無ければ足す。並びは PRODUCT_BRANDS の順に保つ）
   * @param brand - 切り替えるブランド
   * @returns なし
   */
  const toggleBrand = (brand: ProductBrand) => {
    // 1. チェックの入れ外しを反映した一覧を作る
    /** 切り替え後のブランド一覧 */
    const next = form.brands.includes(brand) ? form.brands.filter((b) => b !== brand) : [...form.brands, brand]
    // 2. 並びを PRODUCT_BRANDS の順に揃えてフォームへ入れる（保存内容が選んだ順で変わらないように）
    set('brands', PRODUCT_BRANDS.filter((b) => next.includes(b)))
  }
  /**
   * タグを外す
   * @param t - 外すタグ
   * @returns なし
   */
  const removeTag = (t: string) => set('tags', form.tags.filter((x) => x !== t))

  /**
   * フォームの1項目を書き換える
   * @param k - 項目名
   * @param v - 新しい値
   * @returns なし
   */
  const set = <K extends keyof ProductBody>(k: K, v: ProductBody[K]) =>
    setForm((f) => ({ ...f, [k]: v }))

  /**
   * モーダルの内容を保存する
   * 1. ブロック内の画像 URL を image_urls にも入れる（一覧のサムネイル・後方互換のため）
   * 2. 新規なら作成、既存なら更新し、一覧に反映してモーダルを閉じる
   * 3. 失敗したらモーダルを開いたまま（入力は残る）エラーを出す
   * @returns なし
   */
  const handleSave = async () => {
    // 0. ブランドが 1 つも選ばれていなければ保存しない（どのショップにも出ない商品になるため）
    if (form.brands.length === 0) {
      setSaveError('表示するブランドを 1 つ以上選んでください。')
      return
    }
    setSaving(true)
    setSaveError('')
    // 1. 画像 URL の同期
    /** 送る内容（本文はブロックを文字列にしたもの） */
    const payload = { ...form, description: serializeBlocks(blocks), image_urls: blockImageUrls(blocks) }
    try {
      // 2. 保存
      if (editing === 'new') {
        // 新規商品の API 登録結果を一覧へ追加する。
        const p = await api.products.create(payload)
        setProducts((prev) => [...prev, p])
      } else if (editing) {
        // 既存商品の API 更新結果で、一覧の該当商品を差し替える。
        // 発送サイズ・在庫は、開いた時点から変えていなければ送らない（別画面や注文で変わった値を、古い値で巻き戻さない）
        // 1. 送る内容から shipping_size と stock をいったん外す
        const { shipping_size: sizeInForm, stock: stockInForm, ...rest } = payload
        // 2. 発送サイズを変えたときだけ足す
        const sizeChanged = sizeInForm !== undefined && sizeInForm !== (editing.shipping_size ?? DEFAULT_SHIPPING_SIZE)
        // 3. 在庫欄を実際に編集した（開いた時点の値と違う）ときだけ足す
        const stockChanged = stockInForm !== editing.stock
        const body: ProductUpdateBody = {
          ...rest,
          ...(sizeChanged ? { shipping_size: sizeInForm } : {}),
          ...(stockChanged ? { stock: stockInForm } : {}),
        }
        const p = await api.products.update(editing.id, body)
        setProducts((prev) => prev.map((x) => x.id === p.id ? p : x))
      }
      closeModal()
    } catch (e) {
      // 3. 失敗
      setSaveError(failMessage('保存に失敗しました', e))
    } finally {
      setSaving(false)
    }
  }

  /**
   * 商品を削除する（確認のあと）。失敗したら一覧に残したままエラーを出す
   * @param p - 削除する商品
   * @returns なし
   */
  const handleDelete = async (p: Product) => {
    if (!confirm(`「${p.name}」を削除しますか？`)) return
    setBusyId(p.id)
    setPageError('')
    try {
      await api.products.delete(p.id)
      setProducts((prev) => prev.filter((x) => x.id !== p.id))
    } catch (e) {
      setPageError(failMessage(`「${p.name}」の削除に失敗しました`, e))
    } finally {
      setBusyId(null)
    }
  }

  /**
   * 一覧から直接公開状態を切り替える（モーダルを開かずに切り替え可能）。失敗したら表示は元のままエラーを出す
   * @param p - 切り替える商品
   * @returns なし
   */
  const togglePublish = async (p: Product) => {
    setBusyId(p.id)
    setPageError('')
    try {
      // 公開状態を反転して保存し、返された商品データで一覧を更新する。
      const updated = await api.products.update(p.id, {
        name: p.name, description: p.description, price: p.price, image_urls: p.image_urls,
        // stock は送らない（省略するとサーバーは保存済みの在庫を保つ。一覧の古い在庫で、注文で減った分を戻さない）
        tags: p.tags ?? [], is_published: !p.is_published, display_order: p.display_order, category: p.category,
        // shipping_size は送らない（省略するとサーバーは保存済みの値を保つ。一覧の古い値で別画面の変更を巻き戻さない）
        // brands は送らない（省略するとサーバーは保存済みのブランドを保つ。一覧の古い値で上書きしない）
      })
      setProducts((prev) => prev.map((x) => x.id === updated.id ? updated : x))
    } catch (e) {
      setPageError(failMessage(`「${p.name}」の公開状態の切り替えに失敗しました`, e))
    } finally {
      setBusyId(null)
    }
  }

  /**
   * 選んだ商品の公開・非公開を一括で設定する（確認のあと）
   * 1. 0 件・上限超え・送信中なら何もしない
   * 2. 確認し、OK なら送信中にして API を呼ぶ
   * 3. 成功: 返った行で一覧を置き換え、選択を解除し、成功の文言を出す。見つからなかった商品があれば一覧を読み直して外す
   * 4. 失敗: エラーを出し、結果が分からないので一覧を読み直す（選択は残す）
   * @param publish - true なら公開にする、false なら非公開にする
   * @returns なし
   */
  const handleBulkPublish = async (publish: boolean) => {
    // 1. 送れない状態なら止める
    if (bulkBusy || selectedCount === 0 || overBulkLimit) return
    // 2. 確認
    if (!confirm(bulkConfirmMessage(selectedCount, publish))) return
    /** 送る商品 ID（いま見えている選択だけ） */
    const ids = [...selectedVisible]
    setBulkBusy(true)
    setPageError('')
    setBulkNotice('')
    try {
      // 3. 成功
      const res = await api.products.bulkPublish(ids, publish)
      /** 返った行を ID で引く表 */
      const updatedById = new Map(res.products.map((p) => [p.id, p]))
      setProducts((prev) => prev.map((x) => updatedById.get(x.id) ?? x))
      setSelectedIds(new Set())
      setBulkNotice(bulkResultMessage(res.products.length, publish, res.missing_ids.length))
      if (res.missing_ids.length > 0) load()
    } catch (e) {
      // 4. 失敗（結果が分からないことがあるので、今の状態を読み直す）
      setPageError(failMessage('公開状態の一括設定に失敗しました', e))
      load()
    } finally {
      setBulkBusy(false)
    }
  }

  /** 編集モーダルの入力欄（商品名・価格・在庫・タグ）の共通の見た目。横幅いっぱい */
  const inputStyle: React.CSSProperties = {
    width: '100%', boxSizing: 'border-box', padding: '9px 12px',
    border: '1px solid #dddde8', fontSize: 14, fontFamily: 'inherit',
    color: 'var(--c-ink)', background: '#fff', outline: 'none',
  }

  return (
    <div>
      {/* 見出しと商品追加ボタン */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 }}>
        <h2 style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 28, fontWeight: 300, margin: 0 }}>商品管理</h2>
        <button onClick={openNew} style={{ padding: '9px 20px', background: 'var(--c-ink)', color: '#fff', border: 'none', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}>
          + 商品追加
        </button>
      </div>

      {/* 一覧の操作の失敗 */}
      {pageError && <p role="alert" style={errorBoxStyle}>{pageError}</p>}

      {/* 商品一覧の表示は専用コンポーネントへ渡し、操作処理はこの画面に残す */}
      {/* 絞り込み（在庫・カテゴリー。両方に合う商品だけを出す。スマホでは折り返す） */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px 20px', margin: '0 0 16px' }}>
        <div>
          <label htmlFor="product-filter-stock" style={{ display: 'block', fontSize: 13, color: 'var(--c-body)', marginBottom: 6 }}>在庫</label>
          <select id="product-filter-stock" value={stockFilter} onChange={(e) => setStockFilter(e.target.value as StockFilter)} style={compactControlStyle}>
            {STOCK_FILTER_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="product-filter-category" style={{ display: 'block', fontSize: 13, color: 'var(--c-body)', marginBottom: 6 }}>カテゴリー</label>
          <select id="product-filter-category" value={categoryFilter} onChange={(e) => setCategoryFilter(e.target.value as CategoryFilter)} style={compactControlStyle}>
            {CATEGORY_FILTER_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </div>
      </div>
      {/* 絞り込み中だけ、該当の件数と全体の件数を出す */}
      {isFiltering && !loading && (
        <p style={{ margin: '0 0 12px', fontSize: 12, color: 'var(--c-muted)' }}>{visibleProducts.length} 件（全 {products.length} 件）</p>
      )}

      {/* 一括設定の成功の文言（緑の控えめな表示） */}
      {bulkNotice && <p role="status" style={{ color: '#155724', fontSize: 13, margin: '0 0 16px', padding: '8px 14px', background: '#d4edda', borderRadius: 4, border: '1px solid #c3e6cb' }}>{bulkNotice}</p>}

      {/* 一括操作の帯（1 件以上選んでいるときだけ） */}
      {selectedCount > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px 12px', margin: '0 0 16px', padding: '10px 14px', background: 'var(--c-surface)', border: '1px solid var(--c-border)' }}>
          <span style={{ fontSize: 13, color: 'var(--c-ink)' }}>{selectedCount} 件を選んでいます</span>
          <button onClick={() => handleBulkPublish(true)} disabled={bulkBusy || overBulkLimit} style={{ padding: '5px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>公開にする</button>
          <button onClick={() => handleBulkPublish(false)} disabled={bulkBusy || overBulkLimit} style={{ padding: '5px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>非公開にする</button>
          <button onClick={() => setSelectedIds(new Set())} disabled={bulkBusy} style={{ padding: '5px 14px', border: 'none', background: 'none', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit', color: 'var(--c-muted)', textDecoration: 'underline' }}>選択を解除</button>
          {overBulkLimit && <span role="alert" style={{ fontSize: 12, color: '#c0392b' }}>一度に変えられるのは {BULK_PUBLISH_MAX} 件までです。選びなおしてください</span>}
        </div>
      )}

      <ProductList
        selectedIds={selectedVisible}
        allSelected={areAllSelected(selectedVisible, visibleProducts)}
        bulkBusy={bulkBusy}
        onToggleSelect={(p) => setSelectedIds(toggleSelected(selectedVisible, p.id))}
        onToggleSelectAll={() => setSelectedIds(toggleAllVisible(selectedVisible, visibleProducts))}
        products={visibleProducts}
        filtered={isFiltering}
        loading={loading}
        pageError={pageError}
        busyId={busyId}
        onTogglePublish={togglePublish}
        onEdit={openEdit}
        onDelete={handleDelete}
      />

      {/* 編集モーダル（暗い背景を押すと、変更があれば確認してから閉じる） */}
      {editing !== null && (
        <div ref={modalOverlayRef} className="admin-modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', zIndex: 200, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }} onClick={closeByBackdrop}>
          {/* スマホ幅だけ、上寄せ・スクロール・ボタン固定にする CSS（PC は変わらない） */}
          <MobileModalStyle />
          <div className="admin-modal-box" role="dialog" aria-modal="true" aria-labelledby="product-modal-title" style={{ background: '#fff', maxWidth: 600, width: '100%', maxHeight: '90vh', overflowY: 'auto', padding: 32 }} onClick={(e) => e.stopPropagation()}>
            <h3 id="product-modal-title" style={{ margin: '0 0 24px', fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontWeight: 300, fontSize: 22 }}>
              {editing === 'new' ? '商品追加' : '商品編集'}
            </h3>

            <div style={{ marginBottom: 16 }}>
              <label htmlFor="product-name" style={{ display: 'block', fontSize: 11, color: '#999', letterSpacing: 1, marginBottom: 6 }}>商品名 *</label>
              <input id="product-name" required style={inputStyle} value={form.name} onChange={(e) => set('name', e.target.value)} />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginBottom: 16 }}>
              <div>
                <label htmlFor="product-price" style={{ display: 'block', fontSize: 11, color: '#999', letterSpacing: 1, marginBottom: 6 }}>価格（円・税込）*</label>
                <input id="product-price" required type="number" min={0} style={inputStyle} value={form.price} onChange={(e) => set('price', Number(e.target.value))} />
              </div>
              <div>
                <label htmlFor="product-stock" style={{ display: 'block', fontSize: 11, color: '#999', letterSpacing: 1, marginBottom: 6 }}>在庫数 *</label>
                <input id="product-stock" required type="number" min={0} style={inputStyle} value={form.stock} onChange={(e) => set('stock', Number(e.target.value))} />
              </div>
            </div>
            {/* 発送サイズ（ヤマト運輸のサイズ。送料の計算に使う） */}
            <div style={{ marginBottom: 16 }}>
              <label htmlFor="product-shipping-size" style={{ display: 'block', fontSize: 11, color: '#999', letterSpacing: 1, marginBottom: 6 }}>発送サイズ *</label>
              <select
                id="product-shipping-size" style={inputStyle}
                value={form.shipping_size ?? DEFAULT_SHIPPING_SIZE}
                onChange={(e) => set('shipping_size', Number(e.target.value))}
              >
                {SHIPPING_SIZES.map((size) => <option key={size} value={size}>{shippingSizeLabel(size)}</option>)}
              </select>
              <p style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--c-muted)' }}>ヤマト運輸のサイズ。送料に使われます</p>
            </div>
            <div style={{ marginBottom: 20 }}>
              {/* ブロックエディタは複数の入力欄の集まりなので、label ではなく見出しの文字にする */}
              <p style={{ display: 'block', fontSize: 11, color: '#999', letterSpacing: 1, margin: '0 0 10px' }}>本文・画像</p>
              <BlockEditor blocks={blocks} onChange={setBlocks} enableImageShape />
            </div>
            <fieldset style={{ border: 'none', padding: 0, margin: '0 0 20px', minWidth: 0 }}>
              <legend style={{ display: 'block', fontSize: 11, color: '#999', letterSpacing: 1, marginBottom: 10, padding: 0 }}>カテゴリー</legend>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer', color: 'var(--c-body)' }}>
                  <input
                    type="radio"
                    name="category"
                    checked={form.category === null}
                    onChange={() => set('category', null)}
                  />
                  未設定
                </label>
                {PRODUCT_CATEGORIES.map((cat) => (
                  <label key={cat} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer', color: 'var(--c-body)' }}>
                    <input
                      type="radio"
                      name="category"
                      checked={form.category === cat}
                      onChange={() => set('category', cat as ProductCategory)}
                    />
                    {cat}
                  </label>
                ))}
              </div>
            </fieldset>

            {/* 表示するブランド（チェックを入れたブランドのショップに並ぶ。1 つ以上必須） */}
            <fieldset style={{ border: 'none', padding: 0, margin: '0 0 20px', minWidth: 0 }}>
              <legend style={{ display: 'block', fontSize: 11, color: '#999', letterSpacing: 1, marginBottom: 10, padding: 0 }}>表示するブランド（1 つ以上）</legend>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px' }}>
                {PRODUCT_BRANDS.map((brand) => (
                  <label key={brand} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer', color: 'var(--c-body)' }}>
                    <input
                      type="checkbox"
                      name="brands"
                      checked={form.brands.includes(brand)}
                      onChange={() => toggleBrand(brand)}
                    />
                    {PRODUCT_BRAND_LABELS[brand]}
                  </label>
                ))}
              </div>
              {form.brands.length === 0 && <p role="alert" style={{ margin: '8px 0 0', fontSize: 12, color: '#c0392b' }}>ブランドを 1 つ以上選んでください。</p>}
            </fieldset>

            {/* タグ（付いているタグの一覧と、追加の入力欄） */}
            <div style={{ marginBottom: 20 }}>
              <label htmlFor="product-tag-input" style={{ display: 'block', fontSize: 11, color: '#999', letterSpacing: 1, marginBottom: 6 }}>タグ</label>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                {form.tags.map((t) => (
                  <span key={t} style={{ fontSize: 12, padding: '4px 10px', background: '#f0f0f5', display: 'flex', alignItems: 'center', gap: 6 }}>
                    {t}
                    <button onClick={() => removeTag(t)} aria-label={`タグ「${t}」を外す`} style={{ border: 'none', background: 'none', cursor: 'pointer', color: '#999', padding: 0, fontSize: 12, lineHeight: 1 }}>×</button>
                  </span>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  id="product-tag-input"
                  style={{ ...inputStyle, flex: 1 }}
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addTag() } }}
                  placeholder="タグを入力して Enter"
                />
                <button onClick={addTag} style={{ padding: '9px 16px', border: '1px solid #dddde8', background: '#fff', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit', whiteSpace: 'nowrap' }}>追加</button>
              </div>
            </div>

            <div style={{ marginBottom: 24 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 14, color: 'var(--c-ink)' }}>
                <input type="checkbox" checked={form.is_published} onChange={(e) => set('is_published', e.target.checked)} />
                公開する
              </label>
            </div>

            {/* 保存の失敗 */}
            {saveError && <p role="alert" style={errorBoxStyle}>{saveError}</p>}

            <div className="admin-modal-actions" style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>
              <button onClick={closeByBackdrop} style={{ padding: '10px 20px', border: '1px solid #dddde8', background: '#fff', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}>キャンセル</button>
              <button onClick={handleSave} disabled={saving} style={{ padding: '10px 24px', background: 'var(--c-ink)', color: '#fff', border: 'none', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}>
                {saving ? '保存中...' : '保存'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
