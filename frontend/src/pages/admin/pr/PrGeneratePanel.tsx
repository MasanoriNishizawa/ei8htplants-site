import { useRef, useState } from 'react'
import { api, ApiError, type PrBrand, type PrGenerateBody, type PrGenerateResult, type PrStatusInfo } from '../../../lib/api/api'
import { statusOf } from '../shared/errorMessage'
import { BRAND_LABELS, BRAND_ORDER } from './prText'

/** 「今回書いてほしい内容」の最大文字数（サーバーの DIRECTION_MAX_CHARS と同じ） */
const DIRECTION_MAX_CHARS = 500

/** PrGeneratePanel が受け取る値 */
interface PrGeneratePanelProps {
  /** 広報の状態（今日の手動生成の残りと、鍵の設定を見るため。読めていなければ null） */
  info: PrStatusInfo | null
  /** 生成が済んだとき（一覧と状態を取り直すため）に呼ぶ */
  onGenerated: () => void
}

/**
 * 「もう一案つくる」の部分。ブランドと記事の指定、生成の実行、結果とエラーの表示を持つ
 * @param props - 状態と生成後のコールバック
 * @returns 生成のパネル
 */
export default function PrGeneratePanel({ info, onGenerated }: PrGeneratePanelProps) {
  /** 作るブランドの選択（空なら全ブランド） */
  const [brands, setBrands] = useState<PrBrand[]>([])
  /** 記事も作るか */
  const [includeArticle, setIncludeArticle] = useState(false)
  /** 記事だけ作るか（true の間は SNS の案を作らず、「記事も作る」は外れて押せない） */
  const [articlesOnly, setArticlesOnly] = useState(false)
  /** 今回書いてほしい内容（空なら AI が決める） */
  const [direction, setDirection] = useState('')
  /** 生成を実行中か（二重に押せないようにする） */
  const [running, setRunning] = useState(false)
  /** 直近の生成の結果 */
  const [result, setResult] = useState<PrGenerateResult | null>(null)
  /** 失敗の文言 */
  const [error, setError] = useState('')
  /** 通信が切れて結果が分からないとき、同じ request_id で送り直せる状態か */
  const [canResend, setCanResend] = useState(false)
  /** 今の操作で送る内容（request_id を含む。再送は同じ内容を使う。成功・確定した失敗・条件の変更で捨てて作り直す） */
  const pendingBodyRef = useRef<PrGenerateBody | null>(null)

  /**
   * ブランドの選択を切り替える。条件が変わるので、再送用の内容は捨てる
   * @param b - 切り替えるブランド
   * @returns なし
   */
  const toggleBrand = (b: PrBrand) => {
    setBrands((cur) => cur.includes(b) ? cur.filter((x) => x !== b) : [...cur, b])
    pendingBodyRef.current = null
    setCanResend(false)
  }

  /**
   * 生成を実行する
   * 1. 再送でなければ、新しい request_id と今の指定で送る内容を作る（再送は前の内容をそのまま使う）
   * 2. POST して結果を出し、一覧と状態を取り直す
   * 3. 失敗はステータスごとの文言にする。通信が切れたときだけ「もう一度送る」を出す
   * @param resend - true なら前と同じ request_id で送り直す
   * @returns なし
   */
  const generate = async (resend: boolean) => {
    if (running) return
    // 1. 送る内容を決める（再送なら前の内容、そうでなければ新しい request_id）
    /** 送る内容 */
    const body: PrGenerateBody = resend && pendingBodyRef.current
      ? pendingBodyRef.current
      : {
        request_id: crypto.randomUUID(),
        ...(brands.length > 0 ? { brands } : {}),
        // 書いてほしい内容は、前後の空白を除いて、空でなければ送る
        ...(direction.trim() ? { direction: direction.trim() } : {}),
        // 記事だけのときは articles_only を送り、include_article は送らない（false 扱い）
        ...(articlesOnly ? { articles_only: true } : includeArticle ? { include_article: true } : {}),
      }
    pendingBodyRef.current = body
    setRunning(true)
    setError('')
    setResult(null)
    setCanResend(false)
    try {
      // 2. 生成を依頼し、結果を出して一覧と状態を取り直す
      setResult(await api.pr.generate(body))
      pendingBodyRef.current = null
      onGenerated()
    } catch (e) {
      // 3. 失敗のステータスから文言を決める
      /** 失敗のステータス（通信が切れたときは null） */
      const status = statusOf(e)
      if (status === null) {
        setError('通信が切れて、結果を確かめられませんでした。同じ内容でもう一度送っても、案が二重にできることはありません。')
        setCanResend(true)
        return
      }
      pendingBodyRef.current = null
      if (status === 429) setError('今日の手動生成の上限に達しました')
      else if (status === 503) setError('広報用の鍵が設定されていないか、設定を読めませんでした')
      else if (status === 409) setError('実行中です。しばらくしてから確かめてください')
      else if (status === 401) setError('ログインの期限が切れました。ログインし直してください')
      else if (status === 400) setError('作れるブランドがありません。ブランドの選択を確かめてください')
      else if (status === 502) setError('どのブランドの案も作れませんでした。しばらくしてからもう一度お試しください')
      else setError(e instanceof ApiError && status < 500 ? '作成できませんでした。入力を確かめてください' : '作成に失敗しました。しばらくしてからもう一度お試しください')
      onGenerated()
    } finally {
      setRunning(false)
    }
  }

  /** 鍵が未設定か（未設定なら押せない） */
  const notConfigured = info !== null && !info.configured
  /** 今日の手動生成の残りが 0 か */
  const noRemaining = info !== null && info.manual_remaining_today <= 0

  return (
    <section style={{ border: '1px solid #dddde8', background: '#fff', padding: 16, marginBottom: 24, borderRadius: 4 }}>
      <h3 style={{ fontSize: 15, fontWeight: 500, margin: '0 0 10px', color: 'var(--c-ink)' }}>もう一案つくる</h3>
      {/* ブランドの選択（選ばなければすべてのブランド） */}
      <fieldset style={{ border: 'none', padding: 0, margin: '0 0 10px' }}>
        <legend style={{ fontSize: 13, color: 'var(--c-body)', marginBottom: 6 }}>ブランド（選ばなければすべて）</legend>
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
          {BRAND_ORDER.map((b) => (
            <label key={b} style={{ fontSize: 14, color: 'var(--c-body)' }}>
              <input type="checkbox" checked={brands.includes(b)} onChange={() => toggleBrand(b)} disabled={running} /> {BRAND_LABELS[b]}
            </label>
          ))}
        </div>
      </fieldset>
      {/* 記事の指定（「記事も作る」と「記事だけ作る」は同時に選べない） */}
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 12 }}>
        <label style={{ fontSize: 14, color: 'var(--c-body)' }}>
          <input
            type="checkbox"
            checked={includeArticle && !articlesOnly}
            onChange={(e) => { setIncludeArticle(e.target.checked); pendingBodyRef.current = null; setCanResend(false) }}
            disabled={running || articlesOnly}
          /> 記事も作る
        </label>
        <label style={{ fontSize: 14, color: 'var(--c-body)' }}>
          <input
            type="checkbox"
            checked={articlesOnly}
            onChange={(e) => {
              // 記事だけを選んだら「記事も作る」は外す
              setArticlesOnly(e.target.checked)
              if (e.target.checked) setIncludeArticle(false)
              pendingBodyRef.current = null
              setCanResend(false)
            }}
            disabled={running}
          /> 記事だけ作る
        </label>
      </div>
      {/* 今回書いてほしい内容（任意。書かなければ AI が資料から話題を選ぶ） */}
      <div style={{ marginBottom: 12 }}>
        <label htmlFor="pr-direction" style={{ display: 'block', fontSize: 13, color: 'var(--c-body)', marginBottom: 6 }}>
          今回書いてほしい内容（任意）
        </label>
        <textarea
          id="pr-direction"
          value={direction}
          maxLength={DIRECTION_MAX_CHARS}
          rows={3}
          disabled={running}
          placeholder="例: 冬の管理について、初心者向けにやさしく。今週末のイベントにも少し触れる"
          onChange={(e) => { setDirection(e.target.value); pendingBodyRef.current = null; setCanResend(false) }}
          style={{ width: '100%', boxSizing: 'border-box', padding: 8, border: '1px solid #dddde8', borderRadius: 4, fontSize: 14, fontFamily: 'inherit', resize: 'vertical' }}
        />
        <p style={{ fontSize: 12, color: 'var(--c-muted)', margin: '4px 0 0' }}>
          話題・切り口・伝えたいことを書くと、それに沿って作ります（{direction.length} / {DIRECTION_MAX_CHARS} 文字）。価格・日付などの事実は、登録済みの情報から自動で入ります。書かなければ、AI が話題を選びます。
        </p>
      </div>
      <button
        onClick={() => generate(false)}
        disabled={running || notConfigured || noRemaining}
        style={{ padding: '9px 20px', background: 'var(--c-ink)', color: '#fff', border: 'none', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit', opacity: running || notConfigured || noRemaining ? 0.5 : 1 }}
      >
        もう一案つくる
      </button>
      {info && !notConfigured && (
        <span style={{ marginLeft: 12, fontSize: 12, color: 'var(--c-muted)' }}>今日の残り {info.manual_remaining_today} 回</span>
      )}

      {running && <p role="status" style={{ fontSize: 13, color: 'var(--c-body)', margin: '12px 0 0' }}>作成中です（数十秒かかります）</p>}

      {/* 結果 */}
      {result && (
        <p role="status" style={{ fontSize: 13, color: 'var(--c-body)', margin: '12px 0 0' }}>
          {result.status === 'duplicate'
            ? '同じ操作はすでに受け付け済みです。一覧を確かめてください。'
            : `${result.status === 'partial' ? '一部のブランドだけ作れました。' : '作成しました。'}保存 ${result.proposals_saved} 件、条件に合わず捨てたもの ${result.discarded_count} 件`}
        </p>
      )}
      {error && (
        <div role="alert" style={{ color: '#c0392b', fontSize: 13, margin: '12px 0 0', padding: '8px 14px', background: '#fdf0ee', borderRadius: 4, border: '1px solid #f5c6c0' }}>
          <p style={{ margin: 0 }}>{error}</p>
          {canResend && (
            <button onClick={() => generate(true)} disabled={running} style={{ marginTop: 8, padding: '5px 14px', border: '1px solid #dddde8', background: '#fff', fontSize: 12, cursor: 'pointer', fontFamily: 'inherit' }}>
              もう一度送る
            </button>
          )}
        </div>
      )}
    </section>
  )
}
