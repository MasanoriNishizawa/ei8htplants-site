import { useCallback, useEffect, useRef, useState } from 'react'
import {
  api, type PrBrand, type PrChannel, type PrProposal, type PrRun, type PrStatus, type PrStatusInfo,
} from '../../../lib/api/api'
import { todayJst } from '../../../lib/localDate'
import { failMessage } from '../shared/errorMessage'
import PrGeneratePanel from './PrGeneratePanel'
import PrProposalCard from './PrProposalCard'
import PrRunsTable from './PrRunsTable'
import { BRAND_LABELS, BRAND_ORDER, CHANNEL_LABELS, CHANNEL_ORDER, STATUS_LABELS, runStatusLabel } from './prText'

/** 絞り込みの入力欄の見た目 */
const selectStyle: React.CSSProperties = { padding: '7px 10px', border: '1px solid #dddde8', fontFamily: 'inherit', fontSize: 14, background: '#fff', maxWidth: '100%' }

/** 状態の絞り込みの選択肢の並び（'' はすべて） */
const STATUS_OPTIONS: (PrStatus | '')[] = ['proposed', 'adopted', 'rejected', 'drafted', '']

/**
 * 管理画面「広報」。AI が作った発信案の確認・編集・コピー・採用・却下・記事の下書き化と、実行の履歴を扱う
 * @returns 広報ページ
 */
export default function AdminPr() {
  /** 表示中のタブ（提案の一覧・実行の履歴） */
  const [tab, setTab] = useState<'proposals' | 'runs'>('proposals')
  /** 状態の絞り込み（'' はすべて。既定は提案中） */
  const [statusFilter, setStatusFilter] = useState<PrStatus | ''>('proposed')
  /** ブランドの絞り込み（'' はすべて） */
  const [brandFilter, setBrandFilter] = useState<PrBrand | ''>('')
  /** チャンネルの絞り込み（'' はすべて） */
  const [channelFilter, setChannelFilter] = useState<PrChannel | ''>('')
  /** 日付の絞り込み（YYYY-MM-DD。既定は今日。'' は全日付） */
  const [dateFilter, setDateFilter] = useState(todayJst())
  /** 提案の一覧 */
  const [proposals, setProposals] = useState<PrProposal[]>([])
  /** 実行の履歴 */
  const [runs, setRuns] = useState<PrRun[]>([])
  /** 広報の状態（読めていなければ null） */
  const [info, setInfo] = useState<PrStatusInfo | null>(null)
  /** 提案の一覧を読み込み中か */
  const [loading, setLoading] = useState(true)
  /** 提案の一覧の読み込みの失敗の文言 */
  const [error, setError] = useState('')
  /** 状態の帯の読み込みが失敗したか（鍵の未設定と区別するため） */
  const [infoFailed, setInfoFailed] = useState(false)
  /** 履歴を読み込み中か */
  const [runsLoading, setRunsLoading] = useState(false)
  /** 履歴の読み込みの失敗の文言 */
  const [runsError, setRunsError] = useState('')

  /** 一覧の取得の連番（最後に始めた取得だけが結果を画面に反映できるようにする） */
  const proposalsSeqRef = useRef(0)
  /** 最新の絞り込みで一覧を取る関数（生成完了など、古い描画の関数から呼ばれても最新の条件を使うため） */
  const loadProposalsRef = useRef<() => Promise<void>>(async () => {})
  /** 今開いているタブ（生成完了のコールバックが古い描画の値を見ないようにする） */
  const tabRef = useRef(tab)

  /**
   * 提案の一覧を、今の絞り込みで取り直す。応答の順番が前後しても、最後に始めた取得の結果だけを反映する
   * 1. 連番を進めて自分の番号を控え、読み込み中にして前のエラーを消す
   * 2. 値のある絞り込みだけを付けて取得し、自分が最新のときだけ一覧に入れる
   * 3. 失敗したら、自分が最新のときだけ文言を出す
   * 4. 自分が最新のときだけ読み込み中を解く
   * @returns 戻り値なし
   */
  const loadProposals = useCallback(async () => {
    // 1. 自分の番号を控える
    proposalsSeqRef.current += 1
    /** この取得の番号 */
    const seq = proposalsSeqRef.current
    setLoading(true)
    setError('')
    try {
      // 2. 絞り込みを付けて取得し、最新のときだけ反映する
      /** 取得した提案 */
      const list = await api.pr.listProposals({
        ...(statusFilter ? { status: statusFilter } : {}),
        ...(brandFilter ? { brand: brandFilter } : {}),
        ...(channelFilter ? { channel: channelFilter } : {}),
        ...(dateFilter ? { date: dateFilter } : {}),
      })
      if (seq === proposalsSeqRef.current) setProposals(list)
    } catch (e) {
      // 3. 古い取得の失敗は画面に出さない
      if (seq === proposalsSeqRef.current) setError(failMessage('提案の読み込みに失敗しました', e))
    } finally {
      // 4. 最新の取得が終わったときだけ読み込み中を解く
      if (seq === proposalsSeqRef.current) setLoading(false)
    }
  }, [statusFilter, brandFilter, channelFilter, dateFilter])

  /**
   * 広報の状態（帯の表示用）を取り直す。失敗しても一覧は使えるので、帯を出さないだけにする
   * @returns 戻り値なし
   */
  const loadInfo = useCallback(async () => {
    try {
      setInfo(await api.pr.status())
      setInfoFailed(false)
    } catch {
      setInfoFailed(true)
    }
  }, [])

  /**
   * 実行の履歴を取り直す
   * @returns 戻り値なし
   */
  const loadRuns = useCallback(async () => {
    setRunsLoading(true)
    setRunsError('')
    try {
      setRuns(await api.pr.listRuns())
    } catch (e) {
      setRunsError(failMessage('履歴の読み込みに失敗しました', e))
    } finally {
      setRunsLoading(false)
    }
  }, [])

  // 最新の取得関数とタブを控える（生成完了のコールバックから使う）
  useEffect(() => { loadProposalsRef.current = loadProposals; tabRef.current = tab }, [loadProposals, tab])
  // 絞り込みが変わるたびに一覧を取り直す
  useEffect(() => { void loadProposals() }, [loadProposals])
  // 開いたときに状態の帯を読む
  useEffect(() => { void loadInfo() }, [loadInfo])
  // 履歴のタブを開いたときに履歴を読む
  useEffect(() => { if (tab === 'runs') void loadRuns() }, [tab, loadRuns])

  /**
   * 提案が更新されたとき、一覧の同じ行を置き換え、状態の帯も取り直す
   * @param next - 更新後の提案
   * @returns 戻り値なし
   */
  const handleUpdated = (next: PrProposal) => {
    setProposals((prev) => prev.map((p) => p.id === next.id ? next : p))
    void loadInfo()
  }

  /**
   * 生成が終わったとき、一覧・状態・（開いていれば）履歴を取り直す。
   * 生成中に絞り込みやタブが変わっていても、最新の条件で取り直す（ref 経由）
   * @returns 戻り値なし
   */
  const handleGenerated = () => {
    void loadProposalsRef.current()
    void loadInfo()
    if (tabRef.current === 'runs') void loadRuns()
  }

  /** 状態の帯に出す文（上から優先） */
  let bandText = ''
  /** 帯が警告（赤）か */
  let bandWarn = false
  if (info) {
    if (!info.configured) { bandText = '広報用の鍵が設定されていません'; bandWarn = true }
    else if (info.latest_run && info.latest_run.target_date === info.today && info.latest_run.status === 'failed' && !info.has_proposals_today) {
      bandText = '今日の提案は作れませんでした'; bandWarn = true
    }
  }

  return (
    <div>
      <h2 style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 28, fontWeight: 300, margin: '0 0 16px' }}>広報</h2>

      {/* 注意書き（常に出す） */}
      <p style={{ fontSize: 13, color: 'var(--c-body)', margin: '0 0 12px', padding: '8px 14px', background: '#fff8e6', border: '1px solid #f0e0a8', borderRadius: 4 }}>
        AI が作った案です。価格・日付・事実を確認してから使ってください。
      </p>

      {/* 状態の帯 */}
      {info && (
        <div style={{ fontSize: 13, color: 'var(--c-body)', margin: '0 0 20px', padding: '10px 14px', background: '#f8f8fb', border: '1px solid #dddde8', borderRadius: 4, display: 'flex', flexWrap: 'wrap', gap: '4px 20px' }}>
          {bandText && <strong style={{ color: bandWarn ? '#c0392b' : 'var(--c-body)' }}>{bandText}</strong>}
          <span>今日の提案: {info.has_proposals_today ? `${info.proposals_today} 件` : 'まだありません'}</span>
          <span>今月の AI 呼び出し: {info.monthly_calls} / {info.monthly_limit} 回</span>
          <span>今日の手動生成の残り: {info.manual_remaining_today} 回</span>
          <span>直近の実行: {info.latest_run ? `${info.latest_run.target_date}（${runStatusLabel(info.latest_run.status)}）` : 'まだありません'}</span>
        </div>
      )}
      {infoFailed && <p style={{ fontSize: 12, color: 'var(--c-muted)', margin: '0 0 16px' }}>状態を読み込めませんでした。</p>}

      <PrGeneratePanel info={info} onGenerated={handleGenerated} />

      {/* タブ */}
      <div role="tablist" style={{ display: 'flex', gap: 4, borderBottom: '1px solid #dddde8', marginBottom: 16 }}>
        {([['proposals', '提案'], ['runs', '実行の履歴']] as const).map(([key, label]) => (
          <button
            key={key}
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            style={{
              padding: '8px 18px', border: 'none', background: 'none', cursor: 'pointer', fontFamily: 'inherit', fontSize: 14,
              color: tab === key ? 'var(--c-ink)' : 'var(--c-muted)',
              borderBottom: tab === key ? '2px solid var(--c-ink)' : '2px solid transparent',
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'proposals' ? (
        <div>
          {/* 絞り込み */}
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 16 }}>
            <label style={{ fontSize: 12, color: 'var(--c-muted)' }}>
              <span style={{ display: 'block', marginBottom: 2 }}>状態</span>
              <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as PrStatus | '')} style={selectStyle}>
                {STATUS_OPTIONS.map((s) => <option key={s || 'all'} value={s}>{s ? STATUS_LABELS[s] : 'すべて'}</option>)}
              </select>
            </label>
            <label style={{ fontSize: 12, color: 'var(--c-muted)' }}>
              <span style={{ display: 'block', marginBottom: 2 }}>ブランド</span>
              <select value={brandFilter} onChange={(e) => setBrandFilter(e.target.value as PrBrand | '')} style={selectStyle}>
                <option value="">すべて</option>
                {BRAND_ORDER.map((b) => <option key={b} value={b}>{BRAND_LABELS[b]}</option>)}
              </select>
            </label>
            <label style={{ fontSize: 12, color: 'var(--c-muted)' }}>
              <span style={{ display: 'block', marginBottom: 2 }}>チャンネル</span>
              <select value={channelFilter} onChange={(e) => setChannelFilter(e.target.value as PrChannel | '')} style={selectStyle}>
                <option value="">すべて</option>
                {CHANNEL_ORDER.map((c) => <option key={c} value={c}>{CHANNEL_LABELS[c]}</option>)}
              </select>
            </label>
            <label style={{ fontSize: 12, color: 'var(--c-muted)' }}>
              <span style={{ display: 'block', marginBottom: 2 }}>日付</span>
              <input type="date" value={dateFilter} onChange={(e) => setDateFilter(e.target.value)} style={selectStyle} />
            </label>
            <button onClick={() => setDateFilter(todayJst())} style={{ padding: '7px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}>今日</button>
          </div>

          {/* 読み込み中・エラー・空・カード一覧 */}
          {loading ? (
            <p style={{ color: 'var(--c-muted)' }}>読み込み中...</p>
          ) : error ? (
            <div role="alert" style={{ color: '#c0392b', fontSize: 13, padding: '8px 14px', background: '#fdf0ee', borderRadius: 4, border: '1px solid #f5c6c0' }}>
              <p style={{ margin: 0 }}>{error}</p>
              <button onClick={() => void loadProposals()} style={{ marginTop: 8, padding: '5px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>再読み込み</button>
            </div>
          ) : proposals.length === 0 ? (
            <p style={{ textAlign: 'center', padding: '40px 0', color: 'var(--c-muted)' }}>この条件の案はありません。</p>
          ) : (
            proposals.map((p) => <PrProposalCard key={p.id} proposal={p} onUpdated={handleUpdated} />)
          )}
        </div>
      ) : (
        <div>
          {runsLoading ? (
            <p style={{ color: 'var(--c-muted)' }}>読み込み中...</p>
          ) : runsError ? (
            <div role="alert" style={{ color: '#c0392b', fontSize: 13, padding: '8px 14px', background: '#fdf0ee', borderRadius: 4, border: '1px solid #f5c6c0' }}>
              <p style={{ margin: 0 }}>{runsError}</p>
              <button onClick={() => void loadRuns()} style={{ marginTop: 8, padding: '5px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>再読み込み</button>
            </div>
          ) : (
            <PrRunsTable runs={runs} />
          )}
        </div>
      )}
    </div>
  )
}
