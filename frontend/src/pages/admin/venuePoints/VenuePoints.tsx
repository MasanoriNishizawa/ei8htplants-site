import { useCallback, useEffect, useRef, useState } from 'react'
import { api, type VenueResolveResult } from '../../../lib/api/api'
import { generateUuid } from '../../../lib/cart/checkout/checkoutId'
import {
  VENUE_IDLE_MS, VENUE_LARGE_AMOUNT_YEN, VENUE_RESULT_MS, parseVenueAmount, venueBreakdown, venueGrantError, venueResolveError,
} from '../../../lib/venuePoints/venuePoints'
import QrCameraScanner from '../../../components/admin/QrCameraScanner'
import VenueGrantHistory from './VenueGrantHistory'

/** 画面の段階（idle=読み取り前 / scanning=カメラ表示中 / resolving=確認中 / ready=金額の入力 / granting=付与の送信中 / unknown=結果が分からない / done=付与の完了） */
type Stage = 'idle' | 'scanning' | 'resolving' | 'ready' | 'granting' | 'unknown' | 'done'

/** 付与の 1 回の操作の内容（再送で同じ内容・同じ operation_id を送るために保存する） */
interface PendingGrant {
  /** 金額（円） */
  amount: number
  /** QR に結びついた使用ポイント（確認の応答の use_points） */
  used: number
  /** 画面が見せた付与ポイント */
  expected: number
  /** この操作の UUID */
  operationId: string
}

/** 付与の完了の表示 */
interface DoneInfo {
  /** 付与したポイント */
  points: number
  /** 使ったポイント（0 なら使用なし） */
  used: number
  /** 使用と付与のあとの残高。表示を消したあとは null */
  balance: number | null
  /** 同じ操作がすでに済んでいた（再送の結果）か */
  duplicate: boolean
}

/** 白い枠 */
const panelStyle: React.CSSProperties = { background: '#fff', border: '1px solid var(--c-border)', padding: '16px', margin: '0 0 20px' }
/** 大きな主ボタン（スマホで片手で押せる高さ） */
const primaryButtonStyle: React.CSSProperties = { width: '100%', minHeight: 56, fontSize: 18, border: 'none', background: 'var(--c-green)', color: '#fff', cursor: 'pointer', fontFamily: 'inherit' }
/** 副ボタン */
const secondaryButtonStyle: React.CSSProperties = { width: '100%', minHeight: 48, fontSize: 16, border: '1px solid var(--c-border)', background: '#fff', cursor: 'pointer', fontFamily: 'inherit', marginTop: 12 }
/** エラーの枠 */
const errorStyle: React.CSSProperties = { fontSize: 14, color: '#721c24', background: '#f8d7da', padding: '10px 14px', margin: '0 0 16px', lineHeight: 1.7 }
/** 警告の枠（二重付与の注意） */
const warnStyle: React.CSSProperties = { fontSize: 14, color: '#856404', background: '#fff3cd', padding: '10px 14px', margin: '0 0 16px', lineHeight: 1.7 }
/** QR に結びついた使用ポイントの大きな表示（管理者が見落とさないよう、太い枠と大きな文字にする） */
const useBannerStyle: React.CSSProperties = { fontSize: 22, fontWeight: 500, textAlign: 'center', border: '2px solid var(--c-ink)', padding: '12px 8px', margin: '0 0 16px', color: 'var(--c-ink)' }
/** 内訳の表（項目名と値の 2 列） */
const breakdownStyle: React.CSSProperties = { margin: '12px 0', fontSize: 16, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 16px', background: 'var(--c-surface)', padding: '12px 14px' }

/**
 * 日時を日本時間の「14:05」の形にする
 * @param iso - ISO 形式の日時
 * @returns 表示用の文字列
 */
function formatClock(iso: string): string {
  return new Date(iso).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hour12: false })
}

/**
 * 会場ポイントの画面（/admin/venue-points）。会場で会員の QR 会員証をカメラで読み取り、購入金額に応じてポイントを付与する。
 * 会員が自分のスマホで「使うポイント」を選んで出した QR なら、1 回の操作で使用と付与を同時に行う
 * （付与 P = floor((購入金額 A − 使用 U) × 付与率)。U は QR に結びついた値で、管理者は入力・変更できない）。
 * 流れ: 1. QR を読み取る → 2. 確認（お名前・残高・使用ポイント・残り秒数・直近の付与）→ 3. 金額を入れて内訳を見る → 4. 確認ダイアログ → 5. 使用と付与 → 6. 次の人へ
 * 守っていること:
 * - 読み取ったトークンは state（メモリ）だけに置く。URL・localStorage・コンソールには出さない
 * - operation_id は 1 回の付与の操作ごとに 1 つ作り、通信が切れて結果が分からないときは同じ値で再送する（二重付与にならない）
 * - 5 分操作がなければ、読み取った情報を画面から消す（結果が分からない状態では消さない）。付与の成功のあと、お名前と残高は 10 秒で消す
 * - 付与できない会員（blocked_reason がある）には、金額の入力を出さない
 * @returns 会場ポイントの画面
 */
export default function VenuePoints() {
  // 画面の段階
  const [stage, setStage] = useState<Stage>('idle')
  // 読み取ったトークン（メモリだけ。画面・URL・保存・ログには出さない）
  const [token, setToken] = useState<string | null>(null)
  // 確認の結果（お名前・残高・付与率など）
  const [info, setInfo] = useState<VenueResolveResult | null>(null)
  // 確認した時刻（ミリ秒。残り秒数の計算の基準）
  const [resolvedAt, setResolvedAt] = useState(0)
  // 今の時刻（ミリ秒。1 秒ごとに更新して、残り秒数を動かす）
  const [now, setNow] = useState(() => Date.now())
  // 金額の入力欄の文字
  const [amountInput, setAmountInput] = useState('')
  // 案内・エラーの文
  const [error, setError] = useState('')
  // 付与の完了の表示
  const [done, setDone] = useState<DoneInfo | null>(null)
  // 付与の一覧を読み直す合図（付与が成功するたびに増やす）
  const [refreshKey, setRefreshKey] = useState(0)
  // 結果が分からないとき再送するための、1 回の付与の操作の内容（操作の途中だけ持つ。画面には関係しないので ref）
  const pendingRef = useRef<PendingGrant | null>(null)

  /**
   * 読み取った情報をすべて消して、最初の状態に戻す
   * @param nextError - 戻ったあとに出す案内（省略すると出さない）
   * @returns なし
   */
  const reset = useCallback((nextError = '') => {
    pendingRef.current = null
    setToken(null); setInfo(null); setAmountInput(''); setDone(null)
    setError(nextError); setStage('idle')
  }, [])

  // 残り秒数を動かす（確認から付与までの間だけ 1 秒ごとに時刻を更新する）
  useEffect(() => {
    if (stage !== 'ready' && stage !== 'unknown') return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [stage])

  // 5 分操作がなければ、読み取った情報を消す（段階か入力が変わるたびに数え直す。
  // 送信中と、結果が分からない（unknown）ときは消さない: 消すと再送に使う operation_id が失われ、二重付与の恐れがあるため）
  useEffect(() => {
    if (stage !== 'ready') return
    const id = window.setTimeout(() => reset('しばらく操作がなかったため、読み取った情報を消しました。'), VENUE_IDLE_MS)
    return () => window.clearTimeout(id)
  }, [stage, amountInput, reset])

  // 付与の成功のあと、10 秒でお名前（付与した本人の表示）と残高を画面から消す
  useEffect(() => {
    if (stage !== 'done' || !done || done.balance === null) return
    const id = window.setTimeout(() => setDone((d) => (d ? { ...d, balance: null } : d)), VENUE_RESULT_MS)
    return () => window.clearTimeout(id)
  }, [stage, done])

  /**
   * QR を読み取れたときの処理: トークンを確認する
   * 1. カメラを閉じて確認中にする 2. resolve を呼ぶ 3. 成功なら金額の入力へ、失敗なら案内を出して読み取り前に戻る
   * @param text - 読み取った文字列（会員証のトークン）
   * @returns 終わったら解決する Promise
   */
  const handleDetect = useCallback(async (text: string) => {
    setStage('resolving'); setError(''); pendingRef.current = null
    try {
      /** 確認の結果 */
      const r = await api.venuePoints.resolve(text)
      setToken(text); setInfo(r); setResolvedAt(Date.now()); setNow(Date.now()); setAmountInput(''); setStage('ready')
    } catch (e) {
      reset(venueResolveError(e))
    }
  }, [reset])

  /** 入力した金額（正しくなければ null） */
  const amount = parseVenueAmount(amountInput)
  /** QR に結びついた使用ポイント（確認の結果が無ければ 0） */
  const usedPoints = info?.use_points ?? 0
  /** 内訳（金額が正しく、確認の結果があるとき） */
  const breakdown = amount !== null && info ? venueBreakdown(amount, usedPoints, info.rate_bp) : null
  /** 付与されるポイント（内訳が出せるとき） */
  const points = breakdown ? breakdown.points : null
  /** 使用ポイントが購入金額を超えているか */
  const exceeds = breakdown?.exceeds ?? false
  /** 使用ポイントが残高を超えているか（QR を出したあとに残高が減ったときなど） */
  const balanceShort = info !== null && usedPoints > info.balance
  /** 使用なしで、金額が付与ポイントが 1 になる最小金額（min_amount_yen）に届かないか（使用ありのときは付与 0 でも確定できるので見ない） */
  const belowMin = usedPoints === 0 && amount !== null && info !== null && info.min_amount_yen != null && amount < info.min_amount_yen
  /** トークンの残り秒数（0 未満にはしない） */
  const remaining = info ? Math.max(0, info.ttl_seconds - Math.floor((now - resolvedAt) / 1000)) : 0
  /**
   * 確定のボタンを押せるか
   * - 内訳が出せて、使用が金額・残高を超えておらず、QR が期限内で、入力の段階であること
   * - 使用なしなら付与が 1 以上（今までどおり）。使用ありなら付与 0 でもよい（使用だけを行う）
   */
  const canGrant = breakdown !== null && !exceeds && !balanceShort && remaining > 0 && stage === 'ready'
    && (usedPoints > 0 || (breakdown.points > 0 && !belowMin))

  /**
   * 付与の API を呼び、結果に応じて画面を動かす
   * 1. 送信中にする 2. grant を呼ぶ（本文は pending の内容。使用ポイントも送る。再送でも同じ operation_id）
   * 3. 成功: 読み取った情報を消して完了の表示へ 4. 失敗: 理由ごとに、読み取り直し・確認のやり直し・入力に戻る・再送の案内にする
   * @param pending - この操作の内容
   * @param tokenValue - 読み取ったトークン
   * @returns 終わったら解決する Promise
   */
  const sendGrant = async (pending: PendingGrant, tokenValue: string) => {
    setStage('granting'); setError('')
    try {
      /** 付与の結果 */
      const r = await api.venuePoints.grant({
        token: tokenValue, amount_yen: pending.amount, used_points: pending.used, expected_points: pending.expected, operation_id: pending.operationId,
      })
      pendingRef.current = null
      setToken(null); setInfo(null); setAmountInput('')
      // 完了の表示はサーバーが記録した値を使う（duplicate のときも、前回記録された使用・付与を出す）
      setDone({ points: r.points, used: r.used_points ?? 0, balance: r.balance, duplicate: r.result === 'duplicate' })
      setRefreshKey((k) => k + 1)
      setStage('done')
    } catch (e) {
      /** 失敗の案内 */
      const f = venueGrantError(e)
      if (f.action === 'unknown') {
        // 結果が分からない: 内容と operation_id を残したまま、再送できる状態にする
        setError(f.message); setStage('unknown'); return
      }
      // 受け付けられなかったので、この操作は終わり（次の付与は新しい operation_id）
      pendingRef.current = null
      if (f.action === 'rescan') { reset(f.message); return }
      if (f.action === 'reresolve') {
        // 付与率が変わった: 同じトークンで確認をやり直し、新しい付与率で金額を確かめ直してもらう
        setError(f.message)
        try {
          /** 確認のやり直しの結果 */
          const r = await api.venuePoints.resolve(tokenValue)
          setInfo(r); setResolvedAt(Date.now()); setNow(Date.now()); setStage('ready')
        } catch (e2) { reset(venueResolveError(e2)) }
        return
      }
      setError(f.message); setStage('ready')
    }
  }

  /**
   * 「ポイントを付与する」（使用ありは「ポイントを使用・付与する」）を押したときの処理: 確認ダイアログのあと、新しい operation_id で送る
   * 1. 押せない状態なら何もしない
   * 2. 確認ダイアログ（お名前・金額・使用・お支払い・付与。大きい金額は追加の文つき）
   * 3. 新しい operation_id で送る
   * @returns 終わったら解決する Promise
   */
  const handleGrant = async () => {
    // 1. 押せない状態
    if (!info || !token || amount === null || !breakdown || !canGrant) return
    // 2. 確認ダイアログ
    /** 確認ダイアログの文 */
    const lines = [
      `${info.display_name} さん`,
      `購入金額: ${amount.toLocaleString('ja-JP')} 円`,
    ]
    if (usedPoints > 0) {
      lines.push(`使用ポイント: ${usedPoints.toLocaleString('ja-JP')} ポイント`)
      lines.push(`お客様のお支払い: ${breakdown.payYen.toLocaleString('ja-JP')} 円`)
    }
    lines.push(`付与するポイント: ${breakdown.points.toLocaleString('ja-JP')} ポイント`)
    if (amount >= VENUE_LARGE_AMOUNT_YEN) lines.push('', '金額に間違いがないか、もう一度ご確認ください。')
    lines.push('', usedPoints > 0 ? 'この内容でポイントを使用・付与します。よろしいですか？' : 'この内容でポイントを付与します。よろしいですか？')
    if (!window.confirm(lines.join('\n'))) return
    // 3. 新しい操作: operation_id を新しく作る
    /** この操作の内容 */
    const pending: PendingGrant = { amount, used: usedPoints, expected: breakdown.points, operationId: generateUuid() }
    pendingRef.current = pending
    await sendGrant(pending, token)
  }

  /**
   * 「同じ内容で再送する」を押したときの処理: 結果が分からない操作を、同じ operation_id・同じ内容で送り直す
   * @returns 終わったら解決する Promise
   */
  const handleRetry = async () => {
    if (!pendingRef.current || !token) return
    await sendGrant(pendingRef.current, token)
  }

  return (
    <div style={{ maxWidth: 560 }}>
      <h2 style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 28, fontWeight: 300, margin: '0 0 20px' }}>会場ポイント</h2>
      {error && <p role="alert" style={errorStyle}>{error}</p>}

      {/* 読み取り前 */}
      {stage === 'idle' && (
        <section style={panelStyle}>
          <p style={{ fontSize: 14, lineHeight: 1.8, margin: '0 0 16px' }}>お客様のマイページの会員証（QR）をカメラで読み取り、購入金額に応じてポイントを付与します。お客様が使うポイントを選んで出した QR なら、使用も同時に行います。</p>
          <button type="button" style={primaryButtonStyle} onClick={() => { setError(''); setStage('scanning') }}>QR を読み取る</button>
        </section>
      )}

      {/* カメラ（画像は端末の中だけで調べ、保存・送信しない） */}
      {stage === 'scanning' && (
        <section style={panelStyle}>
          <QrCameraScanner onDetect={(text) => { void handleDetect(text) }} onClose={() => setStage('idle')} />
        </section>
      )}

      {stage === 'resolving' && <p role="status" style={{ fontSize: 15 }}>会員証を確認しています...</p>}

      {/* 確認と金額の入力・結果が分からないとき */}
      {(stage === 'ready' || stage === 'granting' || stage === 'unknown') && info && (
        <section style={panelStyle}>
          {/* QR に結びついた使用ポイント（お客様が選んだ値。管理者は変えられない） */}
          <p data-testid="venue-use-banner" style={useBannerStyle}>
            {usedPoints > 0 ? `この QR は ${usedPoints.toLocaleString('ja-JP')} ポイント使用` : '使用なし（付与のみ）'}
          </p>
          <dl style={{ margin: '0 0 12px', fontSize: 15, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 16px' }}>
            <dt style={{ color: 'var(--c-muted)' }}>お名前</dt><dd style={{ margin: 0 }}>{info.display_name}</dd>
            <dt style={{ color: 'var(--c-muted)' }}>残高</dt><dd style={{ margin: 0 }}>{info.balance.toLocaleString('ja-JP')} ポイント</dd>
            {/* 使用ありのときだけ、残高で使えるかを出す */}
            {usedPoints > 0 && <><dt style={{ color: 'var(--c-muted)' }}>使用できるか</dt><dd style={{ margin: 0, color: balanceShort ? '#721c24' : undefined }}>{balanceShort ? '残高が足りません' : '使用できます'}</dd></>}
            <dt style={{ color: 'var(--c-muted)' }}>QR の残り</dt>
            <dd style={{ margin: 0 }}>{remaining > 0 ? `${remaining} 秒` : '有効期限が切れました'}</dd>
          </dl>
          {remaining === 0 && stage !== 'unknown' && (
            <p style={warnStyle}>QR の有効期限が切れました。お客様の画面の QR を、もう一度読み取ってください。</p>
          )}
          {info.recent.length > 0 && (
            <div role="alert" style={warnStyle}>
              <strong>直近に付与があります。二重付与に注意してください。</strong>
              <ul style={{ margin: '6px 0 0', paddingLeft: 20 }}>
                {info.recent.map((r, i) => (
                  <li key={`${r.created_at}-${r.amount_yen}-${i}`}>
                    {formatClock(r.created_at)} ・ {r.amount_yen.toLocaleString('ja-JP')} 円{(r.used_points ?? 0) > 0 ? `（使用 ${(r.used_points ?? 0).toLocaleString('ja-JP')} ポイント）` : ''} → {r.points.toLocaleString('ja-JP')} ポイント{r.revoked ? '（取り消し済み）' : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* 付与できない会員 */}
          {/* 残高が足りないときは確定させず、QR を出し直してもらう */}
          {balanceShort && info.grantable && stage !== 'unknown' && (
            <p role="alert" style={errorStyle}>残高が足りません。お客様に QR を出し直してもらってください。</p>
          )}

          {!info.grantable && (
            <p role="alert" style={errorStyle}>{info.blocked_reason === 'zero_points' ? '付与率が 0% のため付与できません。' : (info.blocked_message ?? 'この会員にはポイントを付与できません。')}</p>
          )}

          {/* 金額の入力と付与 */}
          {info.grantable && stage !== 'unknown' && (
            <div>
              <label htmlFor="venue-amount" style={{ fontSize: 14, display: 'block', marginBottom: 6 }}>購入金額（円・半角数字・1〜{info.max_amount_yen.toLocaleString('ja-JP')}）</label>
              <input id="venue-amount" type="text" inputMode="numeric" autoComplete="off" value={amountInput} disabled={stage === 'granting'}
                onChange={(e) => setAmountInput(e.target.value.trim())}
                style={{ width: '100%', boxSizing: 'border-box', minHeight: 52, fontSize: 22, padding: '0 12px', border: '1px solid var(--c-border)', fontFamily: 'inherit' }} />
              {amountInput !== '' && amount === null && <p role="alert" style={{ ...errorStyle, marginTop: 8 }}>金額は半角数字で、1〜{info.max_amount_yen.toLocaleString('ja-JP')} 円の範囲で入力してください。</p>}
              {/* 内訳（購入金額・使用ポイント・お支払い・付与ポイント） */}
              {breakdown && !exceeds && (
                <dl aria-label="内訳" style={breakdownStyle}>
                  <dt style={{ color: 'var(--c-muted)' }}>購入金額</dt><dd style={{ margin: 0 }}>{breakdown.amountYen.toLocaleString('ja-JP')} 円</dd>
                  <dt style={{ color: 'var(--c-muted)' }}>使用ポイント</dt><dd style={{ margin: 0 }}>{usedPoints > 0 ? `− ${usedPoints.toLocaleString('ja-JP')} ポイント` : 'なし'}</dd>
                  <dt style={{ color: 'var(--c-muted)' }}>お客様のお支払い</dt><dd style={{ margin: 0 }}><strong>{breakdown.payYen.toLocaleString('ja-JP')} 円</strong></dd>
                  <dt style={{ color: 'var(--c-muted)' }}>付与ポイント</dt><dd style={{ margin: 0 }}><strong>{breakdown.points.toLocaleString('ja-JP')} ポイント</strong></dd>
                </dl>
              )}
              {/* 使用が金額を超えている: 確定できない */}
              {exceeds && <p role="alert" style={{ ...errorStyle, marginTop: 12 }}>使用ポイントが購入金額を超えています</p>}
              {/* 使用ありで付与が 0: 確定はできる（使用だけ行う）ことを明示する */}
              {usedPoints > 0 && breakdown && !exceeds && breakdown.points === 0 && <p style={{ ...warnStyle, marginTop: 12 }}>付与ポイントは 0 です（使用のみ行います）</p>}
              {/* 使用なしで付与が 0: 今までどおり最小金額を案内する */}
              {usedPoints === 0 && (points === 0 || belowMin) && <p style={{ ...warnStyle, marginTop: 12 }}>この金額では付与ポイントが 0 になります{info.min_amount_yen != null ? `（${info.min_amount_yen.toLocaleString('ja-JP')} 円以上）` : ''}</p>}
              <button type="button" style={{ ...primaryButtonStyle, marginTop: 12, opacity: canGrant ? 1 : 0.5 }}
                disabled={!canGrant} onClick={() => { void handleGrant() }}>
                {stage === 'granting' ? '送信しています...' : usedPoints > 0 ? 'ポイントを使用・付与する' : 'ポイントを付与する'}
              </button>
            </div>
          )}

          {/* 結果が分からないとき: 同じ内容・同じ操作 ID で再送する */}
          {stage === 'unknown' && (
            <div>
              <button type="button" style={primaryButtonStyle} onClick={() => { void handleRetry() }}>同じ内容で再送する</button>
              <p style={{ fontSize: 12, color: 'var(--c-muted)', lineHeight: 1.7, margin: '8px 0 0' }}>
                再送しても二重には付与されません。うまくいかないときは、付与の一覧で付与されたかを確かめてから、QR を読み直してください。
              </p>
            </div>
          )}

          {stage !== 'granting' && <button type="button" style={secondaryButtonStyle} onClick={() => reset()}>別の会員を読み取る（この表示を消す）</button>}
        </section>
      )}

      {/* 付与の完了 */}
      {stage === 'done' && done && (
        <section style={panelStyle}>
          <p role="status" style={{ fontSize: 18, lineHeight: 1.7, margin: '0 0 12px' }}>
            {done.duplicate ? 'この操作はすでに処理済みでした。' : ''}
            {done.used > 0 ? `${done.used.toLocaleString('ja-JP')} ポイントを使用し、` : ''}
            {done.points.toLocaleString('ja-JP')} ポイントを付与しました{done.balance !== null ? `（残高 ${done.balance.toLocaleString('ja-JP')}）` : ''}
          </p>
          <button type="button" style={primaryButtonStyle} onClick={() => { reset(); setStage('scanning') }}>次のお客様を読み取る</button>
          <button type="button" style={secondaryButtonStyle} onClick={() => reset()}>閉じる</button>
        </section>
      )}

      <VenueGrantHistory refreshKey={refreshKey} />
    </div>
  )
}
