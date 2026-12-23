import { useCallback, useEffect, useState } from 'react'
import { api } from '../../../lib/api/api'
import { useDirtyTracker, useUnsavedChanges } from '../layout/UnsavedChanges'
import { failMessage, statusOf } from '../shared/errorMessage'
import { MAX_SIDE_CM, MAX_SIDE_CM_FRAGILE, SHIPPING_SIZE_LIMITS } from '../../../lib/shop/shippingSizes'

/** 送料の上限（円）。バックエンドの検証と同じ値 */
const MAX_FEE = 100000

/** 地域の見出しと、そこに含まれる都道府県（北から順）。表示の区切りに使う */
const REGIONS: { name: string; prefectures: string[] }[] = [
  { name: '北海道', prefectures: ['北海道'] },
  { name: '東北', prefectures: ['青森県', '岩手県', '宮城県', '秋田県', '山形県', '福島県'] },
  { name: '関東', prefectures: ['茨城県', '栃木県', '群馬県', '埼玉県', '千葉県', '東京都', '神奈川県'] },
  { name: '中部', prefectures: ['新潟県', '富山県', '石川県', '福井県', '山梨県', '長野県', '岐阜県', '静岡県', '愛知県'] },
  { name: '近畿', prefectures: ['三重県', '滋賀県', '京都府', '大阪府', '兵庫県', '奈良県', '和歌山県'] },
  { name: '中国', prefectures: ['鳥取県', '島根県', '岡山県', '広島県', '山口県'] },
  { name: '四国', prefectures: ['徳島県', '香川県', '愛媛県', '高知県'] },
  { name: '九州沖縄', prefectures: ['福岡県', '佐賀県', '長崎県', '熊本県', '大分県', '宮崎県', '鹿児島県', '沖縄県'] },
]

/** 入力欄の表のキー（発送サイズと都道府県の組）を作る
 * @param size - 発送サイズ
 * @param pref - 都道府県名
 * @returns 表のキー（例: 60/北海道）
 */
function keyOf(size: number, pref: string): string {
  return `${size}/${pref}`
}

/**
 * 入力欄の文字列を検証する
 * 1. 空欄（前後の空白だけも含む）ならエラー
 * 2. 半角数字だけの整数の形式でなければエラー（負数・小数・全角は不可）
 * 3. 範囲（MAX_FEE 以下）を超えていればエラー
 * @param value - 入力欄の文字列
 * @returns 問題が無ければ null、あれば画面に出す日本語のエラー
 */
function validateFee(value: string): string | null {
  // 1. 空欄
  if (value.trim() === '') return '送料を入力してください'
  // 2. 整数の形式
  if (!/^\d+$/.test(value.trim())) return '0 以上の整数で入力してください'
  // 3. 範囲
  if (Number(value.trim()) > MAX_FEE) return `${MAX_FEE.toLocaleString()} 円以下で入力してください`
  return null
}

/**
 * 管理画面の「送料設定」。発送サイズ（60〜200）× 47 都道府県の送料（税込・円）を、サイズのタブと地域ごとの表で編集して保存する
 * 1. 画面を開いたときに一覧を取得し、入力欄用の文字列にして持つ（全サイズぶんを 1 つの表で持つので、タブを切り替えても入力は残る）
 * 2. 入力のたびに全サイズを検証し、不正な行があれば保存ボタンを押せなくする
 * 3. 保存すると 376 件すべてを PUT し、返ってきた一覧で表示と「未保存」の基準を置き直す
 * @returns 送料設定の画面
 */
export default function ShippingRates() {
  /** 「サイズ/都道府県名」→ 入力欄の文字列（全サイズぶん） */
  const [fees, setFees] = useState<Record<string, string>>({})
  /** 読み込み・保存した直後の入力（サイズごとに変更があるかを調べる基準） */
  const [baseline, setBaseline] = useState<Record<string, string>>({})
  /** 選べる発送サイズ（サーバーが返したもの。小さい順） */
  const [sizes, setSizes] = useState<number[]>([])
  /** いま表示しているサイズのタブ */
  const [activeSize, setActiveSize] = useState<number | null>(null)
  /** 一覧を読み込み中か */
  const [loading, setLoading] = useState(true)
  /** 読み込みに失敗したときの文言（null なら失敗していない） */
  const [loadError, setLoadError] = useState<string | null>(null)
  /** 保存中か（ボタンを無効にして二重送信を防ぐ） */
  const [saving, setSaving] = useState(false)
  /** 取得した送料表の版（保存のとき PUT 本文に入れる。他の画面で変更されたかの判定に使う） */
  const [version, setVersion] = useState('')
  /** 保存が 409（他の画面で変更済み）で失敗したか（再読み込みボタンを出す） */
  const [conflict, setConflict] = useState(false)
  /** 保存の失敗の文言 */
  const [saveError, setSaveError] = useState('')
  /** 保存成功の文言（入力を変えたら消す） */
  const [notice, setNotice] = useState('')
  /** 読み込み・保存した直後の値を基準にした未保存の変更の判定 */
  const { isDirty, resetBaseline } = useDirtyTracker(fees)
  // 未保存の変更があるとき、サイドメニュー・戻る・タブを閉じる操作で確認を出す
  useUnsavedChanges(isDirty)

  /**
   * サーバーの一覧を入力欄の形に直して画面と基準に反映する
   * @param rates - サーバーが返した送料の一覧（サイズ × 都道府県）
   * @param nextSizes - サーバーが返した発送サイズの一覧
   * @param nextVersion - サーバーが返した送料表の版
   * @returns なし
   */
  const applyRates = useCallback((rates: { size: number; prefecture: string; fee: number }[], nextSizes: number[], nextVersion: string) => {
    /** 入力欄に入れる文字列の表 */
    const next: Record<string, string> = {}
    for (const r of rates) next[keyOf(r.size, r.prefecture)] = String(r.fee)
    setFees(next)
    setBaseline(next)
    setSizes(nextSizes)
    // 表示中のタブが新しい一覧に無ければ先頭のサイズにする
    setActiveSize((cur) => (cur !== null && nextSizes.includes(cur) ? cur : (nextSizes[0] ?? null)))
    setVersion(nextVersion)
    resetBaseline(next)
  }, [resetBaseline])

  /**
   * 一覧を読み込む
   * 1. 読み込み中にしてエラーを消す
   * 2. 取得して反映する（失敗したらエラー表示）
   * 3. 読み込み中を戻す
   * @returns 読み込みが終わる Promise
   */
  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    setConflict(false)
    setSaveError('')
    try {
      /** 取得した一覧と版 */
      const res = await api.shipping.listRates()
      applyRates(res.rates, res.sizes, res.version)
    } catch (e) {
      setLoadError(failMessage('送料の読み込みに失敗しました', e))
    } finally {
      setLoading(false)
    }
    // 最初の 1 回だけ読み込めばよい（applyRates は基準の置き直しだけで中身は変わらない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 画面を開いたときに読み込む
  useEffect(() => { load() }, [load])

  /** 行ごとのエラー（「サイズ/都道府県名」→ 文言。問題のない行は入れない。全サイズぶんを検証する） */
  const errors: Record<string, string> = {}
  /** 入力に不正があるサイズ */
  const errorSizes = new Set<number>()
  /** 入力が基準から変わっているサイズ（タブに印を付ける） */
  const changedSizes = new Set<number>()
  for (const size of sizes) {
    for (const region of REGIONS) {
      for (const pref of region.prefectures) {
        /** この行のキー */
        const key = keyOf(size, pref)
        /** この行の検証結果 */
        const err = validateFee(fees[key] ?? '')
        if (err) { errors[key] = err; errorSizes.add(size) }
        if ((fees[key] ?? '') !== (baseline[key] ?? '')) changedSizes.add(size)
      }
    }
  }
  /** 入力に不正があるか */
  const hasError = errorSizes.size > 0

  /**
   * 1 行の入力を更新する
   * @param key - 「サイズ/都道府県名」のキー
   * @param value - 入力された文字列
   * @returns なし
   */
  const setFee = (key: string, value: string) => {
    setFees((prev) => ({ ...prev, [key]: value }))
    setNotice('')
  }

  /**
   * 表示中のサイズで、地域の都道府県をまとめて同じ金額にする（金額はダイアログで聞く）
   * 1. 金額を聞く（キャンセルなら何もしない）
   * 2. 不正な金額なら理由を出して止める
   * 3. 表示中のサイズの、地域の全行に同じ金額を入れる
   * @param region - 対象の地域
   * @returns なし
   */
  const fillRegion = (region: { name: string; prefectures: string[] }) => {
    if (activeSize === null) return
    // 1. 金額を聞く
    /** 入力された金額（キャンセルなら null） */
    const answer = window.prompt(`${activeSize} サイズの${region.name}の送料を、まとめて何円にしますか？（0〜${MAX_FEE.toLocaleString()} の整数）`)
    if (answer === null) return
    // 2. 検証
    /** 金額の検証結果 */
    const err = validateFee(answer)
    if (err) { window.alert(err); return }
    // 3. 反映
    setFees((prev) => {
      /** 更新後の入力 */
      const next = { ...prev }
      for (const pref of region.prefectures) next[keyOf(activeSize, pref)] = String(Number(answer.trim()))
      return next
    })
    setNotice('')
  }

  /**
   * 保存する
   * 1. 不正な入力・保存中なら何もしない
   * 2. 全サイズ × 47 都道府県（376 件）と取得時の版を、サイズ昇順・北から順に PUT する
   * 3. 成功したら返ってきた一覧と版で表示と基準を更新し、「保存しました」を出す。
   *    失敗したら日本語のエラーを出し、409（他の画面で変更済み）なら再読み込みボタンも出す
   * @returns 保存が終わる Promise
   */
  const save = async () => {
    // 1. ガード
    if (hasError || saving) return
    setSaving(true)
    setSaveError('')
    setConflict(false)
    setNotice('')
    try {
      // 2. 送信
      /** 送る一覧（376 件） */
      const rates = sizes.flatMap((size) => REGIONS.flatMap((r) => r.prefectures).map((prefecture) => ({ size, prefecture, fee: Number(fees[keyOf(size, prefecture)].trim()) })))
      /** 保存後の一覧 */
      const saved = await api.shipping.saveRates({ rates, version })
      // 3. 反映
      applyRates(saved.rates, saved.sizes ?? sizes, saved.version)
      setNotice('保存しました')
    } catch (e) {
      setSaveError(failMessage('保存できませんでした', e))
      // 版が古い（409）ときは、最新を読み直すボタンを出す
      setConflict(statusOf(e) === 409)
    } finally {
      setSaving(false)
    }
  }

  return (
    /* 画面全体の枠。最大幅 760px で中央寄せ */
    <div style={{ maxWidth: 760 }}>
      {/* 見出し */}
      <h1 style={{ fontSize: 22, fontWeight: 600, color: '#1c2417', margin: '0 0 12px' }}>送料設定</h1>
      {/* 管理者向けの説明文 */}
      <p style={{ fontSize: 13, lineHeight: 1.8, color: '#555', margin: '0 0 20px' }}>
        サイズごと・お届け先の都道府県ごとの送料（税込・円）です。各商品に設定した発送サイズに合わせて、購入手続きの送料と決済の金額に使われます。
        商品を複数買ったときは、1 個ごとの送料を合計します。変更はすぐに反映されます。
      </p>

      {loading && <p style={{ fontSize: 14, color: '#888' }}>読み込み中...</p>}

      {!loading && loadError && (
        /* 読み込み失敗の表示と再読み込みボタン */
        <div role="alert" style={{ fontSize: 14, color: '#b3261e' }}>
          <p style={{ margin: '0 0 12px' }}>{loadError}</p>
          <button onClick={load} style={{ padding: '8px 18px', fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}>再読み込み</button>
        </div>
      )}

      {!loading && !loadError && (
        <>
          {/* 発送サイズのタブ。変更があるサイズには印（小さな丸）、入力に誤りがあるサイズには赤い印を付ける。狭い画面では折り返す */}
          <div role="tablist" aria-label="発送サイズ" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 20 }}>
            {sizes.map((size) => (
              <button
                key={size} type="button" role="tab" aria-selected={activeSize === size}
                onClick={() => setActiveSize(size)}
                aria-label={`${size} サイズ${errorSizes.has(size) ? '（入力に誤りあり）' : changedSizes.has(size) ? '（未保存の変更あり）' : ''}`}
                style={{ padding: '8px 14px', fontSize: 14, fontFamily: 'inherit', cursor: 'pointer', borderRadius: 4, border: '1px solid #dddde8', background: activeSize === size ? '#1c2417' : '#fff', color: activeSize === size ? '#fff' : '#3a4535', display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                {size}
                {(errorSizes.has(size) || changedSizes.has(size)) && (
                  /* 変更ありの印（橙の丸）。誤りがあるときは赤 */
                  <span aria-hidden="true" data-testid={`size-tab-mark-${size}`} style={{ width: 8, height: 8, borderRadius: '50%', background: errorSizes.has(size) ? '#b3261e' : '#e08a00', display: 'inline-block' }} />
                )}
              </button>
            ))}
          </div>

          {/* ヤマト運輸の規格の目安。表示中のサイズの 3 辺合計・重量の目安と、一辺の長さの上限の注記（小さな補足文字） */}
          {activeSize !== null && (
            <p style={{ fontSize: 12, color: '#6b6b7b', lineHeight: 1.8, margin: '0 0 20px' }}>
              {SHIPPING_SIZE_LIMITS[activeSize]
                ? `${activeSize} サイズの目安: 3 辺の合計 ${SHIPPING_SIZE_LIMITS[activeSize].maxEdgeCm}cm 以内・${SHIPPING_SIZE_LIMITS[activeSize].maxKg}kg 以内。`
                : ''}
              一辺の長さは {MAX_SIDE_CM}cm までです。上下逆さまにできないなど輸送状態に定めがある荷物は、一辺 {MAX_SIDE_CM_FRAGILE}cm までです。
            </p>
          )}

          {activeSize !== null && REGIONS.map((region) => (
            /* 地域ごとのまとまり。下に余白、上に区切り線 */
            <section key={region.name} style={{ marginBottom: 24 }}>
              {/* 地域の見出しと一括設定ボタンを横に並べる（狭いと折り返す） */}
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, borderBottom: '1px solid #dddde8', paddingBottom: 8, marginBottom: 10 }}>
                <h2 style={{ fontSize: 15, fontWeight: 600, color: '#1c2417', margin: 0 }}>{region.name}</h2>
                {region.prefectures.length > 1 && (
                  <button
                    type="button" onClick={() => fillRegion(region)} disabled={saving}
                    aria-label={`${region.name}をまとめて同じ金額にする`}
                    style={{ padding: '6px 12px', fontSize: 12, cursor: 'pointer', background: '#fff', border: '1px solid #dddde8', borderRadius: 4, fontFamily: 'inherit', color: '#3a4535' }}
                  >
                    地域をまとめて同じ金額にする
                  </button>
                )}
              </div>
              {/* 都道府県の行を並べる格子。幅に応じて列数が変わり、スマホでは 1 列 */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: '10px 24px' }}>
                {region.prefectures.map((pref) => {
                  /** この行のキー（表示中のサイズ × 都道府県） */
                  const key = keyOf(activeSize, pref)
                  return (
                  <div key={key}>
                    {/* 1 行: 都道府県名と入力欄と「円」 */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <label htmlFor={`fee-${key}`} style={{ flex: 1, fontSize: 14, color: '#1c2417' }}>{pref}</label>
                      {/* 金額の入力欄。右揃え・スマホで数字キーボード。エラー時は枠を赤にする */}
                      <input
                        id={`fee-${key}`} type="text" inputMode="numeric" value={fees[key] ?? ''}
                        onChange={(e) => setFee(key, e.target.value)}
                        disabled={saving}
                        aria-invalid={errors[key] ? true : undefined}
                        aria-describedby={errors[key] ? `fee-err-${key}` : undefined}
                        style={{ width: 110, boxSizing: 'border-box', padding: '8px 10px', fontSize: 16, textAlign: 'right', fontFamily: 'inherit', border: `1px solid ${errors[key] ? '#b3261e' : '#dddde8'}`, borderRadius: 4 }}
                      />
                      <span style={{ fontSize: 13, color: '#555' }}>円</span>
                    </div>
                    {errors[key] && (
                      /* 行ごとのエラー文言（赤・小さめ） */
                      <p id={`fee-err-${key}`} style={{ fontSize: 12, color: '#b3261e', margin: '4px 0 0', textAlign: 'right' }}>{errors[key]}</p>
                    )}
                  </div>
                  )
                })}
              </div>
            </section>
          ))}

          {/* 保存ボタンと結果の表示。画面下に貼り付けて、長い表でも押しやすくする（スマホでは帯を画面の横幅いっぱいにする: index.css の .admin-sticky-save） */}
          <div className="admin-sticky-save" style={{ position: 'sticky', bottom: 0, background: '#fff', padding: '12px 0', borderTop: '1px solid #dddde8', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
            <button
              onClick={save} disabled={saving || hasError}
              style={{ padding: '10px 28px', fontSize: 14, background: '#1c2417', color: '#fff', border: 'none', borderRadius: 4, fontFamily: 'inherit', cursor: saving || hasError ? 'not-allowed' : 'pointer', opacity: saving || hasError ? 0.5 : 1 }}
            >
              {saving ? '保存中...' : '保存'}
            </button>
            {hasError && <span style={{ fontSize: 12, color: '#b3261e' }}>入力に誤りがあるため保存できません（{[...errorSizes].join('・')} サイズ）</span>}
            {notice && <span role="status" style={{ fontSize: 13, color: '#2e7d32' }}>{notice}</span>}
            {saveError && <span role="alert" style={{ fontSize: 13, color: '#b3261e' }}>{saveError}</span>}
            {conflict && (
              /* 他の画面で変更されたときの再読み込みボタン（押すと最新の送料を読み直す。入力中の内容は破棄される） */
              <button type="button" onClick={load} style={{ padding: '8px 18px', fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}>再読み込み</button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
