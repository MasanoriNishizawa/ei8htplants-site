import { Outlet, NavLink, useLocation } from 'react-router-dom'
import { Suspense, useEffect, useState } from 'react'
import type { Session } from '@supabase/supabase-js'
import { supabase } from '../../../lib/supabase'
import { api, ApiError } from '../../../lib/api/api'
import { SKIP_ADMIN_AUTH } from '../../../lib/devAuth'
import PageLoading from '../../../components/loadError/PageLoading'
import { UnsavedChangesProvider, useConfirmLeave } from './UnsavedChanges'
import { preloadAdminPages } from '../pageEditor/adminPages'

/** サイドメニューのグループの見出し（group: 見出しの文字） */
type NavGroup = { group: string }
/**
 * 管理画面の中のページへのリンク
 * to: リンク先のパス / label: 表示名 / end: パスが完全に一致するときだけ選択中にする（ダッシュボード用）/ sub: グループの中の項目として字下げする
 */
type NavLink_ = { to: string; label: string; end?: boolean; sub?: boolean }
/** 管理画面の外（別サービス）を新しいタブで開くリンク（href: 開く URL / label: 表示名） */
type NavExternal = { href: string; label: string }
/** サイドメニューの1項目（グループの見出し・管理画面内のリンク・外部リンクのどれか。持っているキーで見分ける） */
type NavItem = NavGroup | NavLink_ | NavExternal

/**
 * 分析ダッシュボード（analytics/ の Streamlit。Streamlit Community Cloud で公開）の URL。
 * 管理画面と同じ Supabase アカウントでログインして見る
 */
const ANALYTICS_URL = 'https://ei8htplants-analytics.streamlit.app'

/** サイドメニューに上から並べる項目 */
const NAV_ITEMS: NavItem[] = [
  { to: '/admin', label: 'ダッシュボード', end: true },
  { href: ANALYTICS_URL, label: '分析' },
  { to: '/admin/events', label: 'イベント' },
  { to: '/admin/event-applications', label: '応募一覧' },
  { to: '/admin/gallery', label: 'ギャラリー' },
  // 3ブランドと公式サイトの固定画像を、ページを見ながら差し替える統合編集画面
  { to: '/admin/page-editor', label: 'ページ画像の編集' },
  { to: '/admin/stockists', label: '取扱店' },
  { to: '/admin/reservations', label: 'WS予約' },
  { to: '/admin/collaborations', label: 'コラボレーション' },
  { to: '/admin/contacts', label: 'お問い合わせ' },
  { to: '/admin/products', label: '商品管理' },
  { to: '/admin/orders', label: '注文管理' },
  // 会員（お客様）の一覧と詳細
  { to: '/admin/members', label: '会員' },
  // ポイントの付与率・スイッチ・変更履歴
  { to: '/admin/points', label: 'ポイント' },
  // 会場で会員の QR 会員証を読み取ってポイントを付与する（スマホで使う）
  { to: '/admin/venue-points', label: '会場ポイント' },
  { to: '/admin/shipping-rates', label: '送料設定' },
  { to: '/admin/articles', label: '記事管理' },
  { to: '/admin/pr', label: '広報' },
  // 収支グループ
  { group: '収支' },
  { to: '/admin/finances', label: '全体の収支', sub: true },
  { to: '/admin/helper-payment', label: '支払い集計', sub: true },
  { to: '/admin/ws-summary', label: 'ワークショップ集計', sub: true },
  { to: '/admin/price-calc', label: '販売価格計算' },
  { to: '/admin/pot-artists', label: '鉢作家管理' },
  { to: '/admin/media', label: 'メディア管理' },
  { to: '/admin/docs', label: '設計書' },
  { to: '/admin/chat-qa', label: 'チャットQ&A' },
  { to: '/admin/chat-logs', label: 'チャット履歴' },
]

/**
 * サイドメニューのリンクの見た目
 * @param state.isActive - 今いる画面のリンクか
 * @param sub - グループの中の項目（字下げして小さくする）か
 * @returns ナビゲーション項目の選択状態を反映した CSSProperties
 * @param isActive - リンク先が現在のページかどうか
 */
const navStyle = ({ isActive }: { isActive: boolean }, sub = false): React.CSSProperties => ({
  display: 'block',
  padding: sub ? '8px 16px 8px 26px' : '10px 16px',
  textDecoration: 'none',
  borderRadius: 4, fontSize: sub ? 13 : 14, letterSpacing: 1,
  background: isActive ? '#1c2417' : 'transparent',
  color: isActive ? '#fff' : '#3a4535',
  whiteSpace: 'nowrap',
})

/** メニューを出さずにページ本体だけを出す管理画面のパスの頭（「ページ画像の編集」の iframe の中のプレビュー） */
const BARE_PATH_PREFIX = '/admin/page-preview/'

/** 管理者の確認の結果（ok: 管理者 / error: 通信エラー・500 などで確認できなかった） */
type AdminVerdict = { userId: string; status: 'ok' | 'error' }

/** 管理者でない会員でログインしたときにログイン画面へ出す文言 */
const MSG_FORBIDDEN = 'このアカウントには管理画面の権限がありません。'
/** 認証が切れていた（401）ときにログイン画面へ出す文言 */
const MSG_EXPIRED = 'ログインの有効期限が切れました。もう一度ログインしてください。'
/** 管理者の確認ができなかったときに出す文言 */
const MSG_VERIFY_FAILED = '確認できませんでした。時間をおいてもう一度お試しください。'

/**
 * セッションから「ユーザーが変わったか」を見分ける ID を取り出す
 * @param session - Supabase のセッション（無ければ null）
 * @returns ユーザー ID（セッションが無ければ null。ユーザー情報が取れないモックでは固定の文字列）
 */
function sessionKey(session: Session | null): string | null {
  if (!session) return null
  return session.user?.id ?? 'session'
}

/**
 * 管理画面全体のレイアウト。Supabase 認証を担い、未認証時はログインフォームを表示する
 * 「ページ画像の編集」のプレビュー（/admin/page-preview/:brand/:page?）は、ログインを確かめたうえで、メニューを出さずにページ本体だけを出す
 * ログインしていても、サーバーで管理者と確認できる（GET /api/admin/me が 200）まで中身は出さない
 * @returns 確認中は何も出さず、未ログインならログインフォーム、管理者と確認できたら管理画面の枠（プレビューならページ本体だけ）。
 *          確認できなかったときは再試行の画面
 */
export default function AdminLayout() {
  /** 今のパス（メニューを出さないプレビューかを見分ける） */
  const { pathname } = useLocation()
  /** 最初のセッションの確認中か（確認中は何も表示しない） */
  const [checking, setChecking] = useState(true)
  /** ログイン中のユーザーの ID（未ログインなら null。開発用のログイン省略モードでは固定の文字列） */
  const [userId, setUserId] = useState<string | null>(null)
  /** 管理者の確認の結果（どのユーザーについての結果かを持つ。まだ結果が無ければ null） */
  const [verdict, setVerdict] = useState<AdminVerdict | null>(null)
  /** 管理者の確認をやり直した回数（再試行ボタンで増やし、確認の effect を動かし直す） */
  const [retryCount, setRetryCount] = useState(0)
  /** ログイン画面に出す、管理画面に入れなかった理由（403・401 のとき。無ければ空） */
  const [notice, setNotice] = useState('')
  /** ログインフォームの ID（メールアドレス） */
  const [email, setEmail] = useState('')
  /** ログインフォームのパスワード */
  const [password, setPassword] = useState('')
  /** ログインの失敗の文言 */
  const [error, setError] = useState('')
  /** ログインを送信中か（ボタンを無効にして二重送信を防ぐ） */
  const [submitting, setSubmitting] = useState(false)

  /*
   * ログイン状態を初期化し、その後の変化を追いかける
   * 1. 開発用のログイン省略モードならログイン済みにする
   * 2. 今のセッションを確認する（失敗したら未ログインとして扱い、ログイン画面を出す）
   * 3. onAuthStateChange でセッションの変化（期限切れ・別タブでのログアウト・トークンの更新）を受け取り、
   *    セッションが無くなったらログイン画面に戻す
   */
  useEffect(() => {
    // 1. 開発用のログイン省略モード（本番ビルドでは常に false）。判定は lib/devAuth.ts にまとめている
    if (SKIP_ADMIN_AUTH) {
      setUserId('dev-skip-auth')
      setVerdict({ userId: 'dev-skip-auth', status: 'ok' })
      setChecking(false)
      return
    }
    if (!supabase) { setChecking(false); return }
    /** 認証の通知（onAuthStateChange）を 1 回でも受け取ったか。受け取ったあとに届いた初回 getSession の結果は古いので捨てる */
    let authEventSeen = false
    // 2. 今のセッション（より新しい認証の通知を受け取っていたら、この結果は反映しない）
    supabase.auth.getSession()
      .then(({ data }) => { if (!authEventSeen) setUserId(sessionKey(data.session)) })
      .catch(() => { if (!authEventSeen) setUserId(null) })
      .finally(() => setChecking(false))
    // 3. 変化の購読（テストのモックなどで onAuthStateChange が無い場合は購読しない）
    /** 購読の登録結果（画面を閉じるときに購読をやめるため） */
    const sub = supabase.auth.onAuthStateChange?.((_event, session) => {
      // 通知のほうが新しいので、まだ getSession が返っていなくても確認中を終える
      authEventSeen = true
      setChecking(false)
      // 同じユーザーのままなら値が変わらず再描画されない（トークンの更新で確認をやり直さない）
      setUserId(sessionKey(session))
      // ログアウト・セッション切れなら確認の結果も捨てる（同じユーザーで入り直したときに確認をやり直すため）
      if (!session) { setVerdict(null); setPassword('') }
    })
    return () => sub?.data.subscription.unsubscribe()
  }, [])

  /*
   * ログイン中のユーザーが管理者かをサーバーに確かめる（ユーザーが変わったとき・再試行したときだけ）
   * 1. 未ログイン・開発用のログイン省略モード・結果がすでにあるユーザーなら何もしない
   * 2. api.admin.me() を呼ぶ。画面を離れた・ユーザーが変わったあとに終わった結果は無視する（cancelled）
   * 3. 200: 管理者として表示する。403: ログアウトして権限なしの文言つきでログイン画面へ。
   *    401: ログアウトして有効期限切れの文言つきでログイン画面へ。それ以外（通信エラー・500）: 入れずに再試行の画面を出す
   */
  useEffect(() => {
    // 1. 確認が要らない場合
    if (SKIP_ADMIN_AUTH || !userId || verdict?.userId === userId) return
    /** この確認が古くなった（画面を離れた・ユーザーが変わった）か */
    let cancelled = false
    /** この確認の対象のユーザー ID */
    const target = userId
    // 2. サーバーに確かめる
    //    確認の直前に getSession() で取ったセッションの「ユーザー ID」と「トークン」を同じものとして使い、
    //    確認のあとにも同じユーザーのままかを確かめる（別タブでアカウントが切り替わったときに、別人の結果を記録しない）
    void (async () => {
      /** この確認に使ったアクセストークン（401・403 のとき、今のセッションのものと一致するかを確かめるため。取る前は null） */
      let usedToken: string | null = null
      try {
        // 2-1. 確認の直前のセッション。対象ユーザーと違えば（別タブで切り替わった）この確認は捨て、今のユーザーで確認し直す
        const { data: before } = await supabase!.auth.getSession()
        if (cancelled) return
        if (sessionKey(before.session) !== target) { setUserId(sessionKey(before.session)); return }
        // 2-2. そのセッションのトークンで確認する（トークンが無いモックでは api.ts の既定の取得に任せる）
        usedToken = before.session?.access_token ?? null
        /** 管理者確認 API の応答（実行時には { ok: true } 以外が来ることもあるので、型を信用せず値で確かめる） */
        const response: { ok?: unknown } | null | undefined = await api.admin.me(before.session?.access_token)
        if (cancelled) return
        // 2-3. 結果を反映する前にも、対象が変わっていないことを確かめる
        const { data: after } = await supabase!.auth.getSession()
        if (cancelled) return
        if (sessionKey(after.session) !== target) { setUserId(sessionKey(after.session)); return }
        // 2-4. 200 でも { ok: true } でなければ管理者とは確認できない（signOut はせず、再試行の画面にする）
        if (response?.ok !== true) { setVerdict({ userId: target, status: 'error' }); return }
        setVerdict({ userId: target, status: 'ok' })
      } catch (err: unknown) {
        if (cancelled) return
        // 401: トークンが無い・無効（取得できなかった場合のローカルの 401 も含む）
        /** 401 か（セッション切れの扱いにする） */
        const unauthorized = err instanceof ApiError ? err.status === 401 : err instanceof Error && err.message === '401 Unauthorized'
        /** 403 か（管理者でない会員の扱いにする） */
        const forbidden = err instanceof ApiError && err.status === 403
        // 3-0. 401・403 のときは、signOut の前に今のセッションが確認に使ったものと同じかを確かめる。
        //      別タブで別ユーザーに切り替わった・トークンが更新された場合、古いトークンの結果で今のセッションを
        //      ログアウトしないよう、結果を捨てて最新のセッションで確認し直す
        if (forbidden || unauthorized) {
          /** 今のセッション（取得に失敗したら null 扱いにせず、確認エラーとして再試行の画面に倒す） */
          let current: Session | null
          try {
            current = (await supabase!.auth.getSession()).data.session
          } catch {
            if (!cancelled) setVerdict({ userId: target, status: 'error' })
            return
          }
          if (cancelled) return
          if (sessionKey(current) !== target) {
            // 別のユーザー（または未ログイン）に変わっていた: そのユーザーで確認し直す
            setUserId(sessionKey(current))
            return
          }
          if ((current?.access_token ?? null) !== usedToken) {
            // 同じユーザーでトークンだけ更新された: userId が変わらないので、再試行の回数を増やして確認を動かし直す
            setVerdict(null)
            setRetryCount((n) => n + 1)
            return
          }
        }
        if (forbidden) {
          // 3. 管理者でない会員はこの端末だけログアウトして戻す
          //    （既定の global だと、ほかの端末の会員のセッションまで切れるため local にする）
          // 文言を先に入れる（signOut 中に届く SIGNED_OUT の通知でこの確認が cancelled になっても、文言が消えないように）
          setNotice(MSG_FORBIDDEN)
          setPassword('')
          await supabase?.auth.signOut({ scope: 'local' }).catch(() => undefined)
          if (cancelled) return
          setUserId(null)
        } else if (unauthorized) {
          // 文言を先に入れる（signOut 中に届く SIGNED_OUT の通知でこの確認が cancelled になっても、文言が消えないように）
          setNotice(MSG_EXPIRED)
          setPassword('')
          await supabase?.auth.signOut({ scope: 'local' }).catch(() => undefined)
          if (cancelled) return
          setUserId(null)
        } else {
          // 通信エラー・500 は、権限が確認できないので入れない側に倒す
          setVerdict({ userId: target, status: 'error' })
        }
      }
    })()
    return () => { cancelled = true }
    // verdict は effect の中で読むだけ。結果が入ったあとに再実行して二重に呼ばないよう、依存は userId と retryCount だけにする
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, retryCount])

  /**
   * 管理者の確認をやり直す（通信エラーの画面の「もう一度確認する」ボタン）
   * @returns 戻り値なし。
   */
  const retryVerify = () => {
    setVerdict(null)
    setRetryCount((n) => n + 1)
  }

  /**
   * ログインフォームの送信
   * 1. 送信中にする
   * 2. ID・パスワードでログインする
   * 3. 失敗したら文言を出す
   * 4. 送信中を戻す
   * @param e - フォームの submit イベント
   * @returns 戻り値なし。
   */
  const login = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!supabase) { setError('Supabase not configured'); return }
    if (submitting) return
    // 1. 送信中にする
    setSubmitting(true)
    setError('')
    try {
      // 2. ログイン（Supabase の失敗は error で返る）
      const { data, error } = await supabase.auth.signInWithPassword({ email, password })
      if (error) { setError(error.message); return }
      // ログイン成功。管理者かどうかの確認は userId の変化を受けて effect が行う
      setNotice('')
      // 認証に成功したらパスワードを state から消す（あとでログアウトされても入力値が残らないように。メールアドレスは残す）
      setPassword('')
      setUserId(sessionKey(data?.session ?? null) ?? 'session')
    } catch (err) {
      // 3. 通信の失敗など
      setError(err instanceof Error ? err.message : 'ログインに失敗しました')
    } finally {
      // 4. 送信中を戻す
      setSubmitting(false)
    }
  }

  /**
   * ログアウトしてログイン画面に戻す
   * @returns ログアウトが終わる Promise
   */
  const logout = async () => {
    if (!supabase) return
    // パスワードの入力値が次のログイン画面に残らないよう、先に消す
    setPassword('')
    await supabase.auth.signOut()
    setPassword('')
    setVerdict(null)
    setUserId(null)
  }

  /** 今のユーザーについての確認の結果（結果が無い・別のユーザーのものなら確認中） */
  const status: 'checking' | 'ok' | 'error' = verdict?.userId === userId ? (verdict?.status ?? 'checking') : 'checking'

  // 最初のセッションの確認中は何も出さない（ログイン画面が一瞬見えるのを防ぐ）
  if (checking) return null

  // 未ログインならログインフォーム
  if (!userId) return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', background: '#f5f5f7', padding: '20px' }}>
      <form onSubmit={login} style={{ background: '#ffffff', padding: 40, borderRadius: 4, boxShadow: '0 2px 24px rgba(40,35,20,0.08)', width: '100%', maxWidth: 320, display: 'flex', flexDirection: 'column', gap: 16 }}>
        <h1 style={{ margin: '0 0 8px', fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 24, fontWeight: 300 }}>Admin</h1>
        <input required type="email" inputMode="email" aria-label="ID" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="ID" value={email} onChange={(e) => setEmail(e.target.value)}
          style={{ padding: '10px 14px', border: '1px solid #dddde8', borderRadius: 4, fontSize: 16, fontFamily: 'inherit' }} />
        <input required type="password" aria-label="パスワード" autoComplete="current-password" placeholder="パスワード" value={password} onChange={(e) => setPassword(e.target.value)}
          style={{ padding: '10px 14px', border: '1px solid #dddde8', borderRadius: 4, fontSize: 16, fontFamily: 'inherit' }} />
        {(error || notice) && <p role="alert" style={{ color: '#c0392b', fontSize: 13, margin: 0 }}>{error || notice}</p>}
        <button type="submit" disabled={submitting} style={{ padding: '12px', background: 'var(--c-ink)', color: '#fff', border: 'none', borderRadius: 4, fontSize: 15, cursor: submitting ? 'default' : 'pointer', opacity: submitting ? 0.6 : 1 }}>
          {submitting ? 'ログイン中...' : 'ログイン'}
        </button>
      </form>
    </div>
  )

  // 管理者の確認中: 中身（子の画面）は出さず、読み込み中の表示だけを出す
  if (status === 'checking') return (
    <div style={{ minHeight: '100vh', display: 'flex' }}>
      <PageLoading />
    </div>
  )

  // 確認できなかった（通信エラー・500）: 管理画面は出さず、再試行とログアウトの手段を出す
  if (status === 'error') return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', background: '#f5f5f7', padding: '20px' }}>
      <div style={{ background: '#ffffff', padding: 40, borderRadius: 4, boxShadow: '0 2px 24px rgba(40,35,20,0.08)', width: '100%', maxWidth: 360, display: 'flex', flexDirection: 'column', gap: 16 }}>
        <p role="alert" style={{ margin: 0, fontSize: 14, color: 'var(--c-body)' }}>{MSG_VERIFY_FAILED}</p>
        <button type="button" onClick={retryVerify} style={{ padding: '12px', background: 'var(--c-ink)', color: '#fff', border: 'none', borderRadius: 4, fontSize: 15, cursor: 'pointer' }}>もう一度確認する</button>
        <button type="button" onClick={logout} style={{ padding: '10px', background: 'none', border: '1px solid #dddde8', borderRadius: 4, fontSize: 13, cursor: 'pointer', color: 'var(--c-muted)' }}>ログアウト</button>
      </div>
    </div>
  )

  // 「ページ画像の編集」のプレビュー: メニューを出さずにページ本体だけを出す（iframe の中で公開ページと同じ見た目にするため）
  if (pathname.startsWith(BARE_PATH_PREFIX)) {
    return (
      <Suspense fallback={<PageLoading />}>
        <Outlet />
      </Suspense>
    )
  }

  // 未保存の変更の確認（サイドメニュー）を使えるよう、ログイン後の画面全体を Provider で包む
  return (
    <UnsavedChangesProvider>
      <AdminShell onLogout={logout} />
    </UnsavedChangesProvider>
  )
}

/**
 * ログイン後の管理画面の枠（サイドメニュー・モバイルのヘッダー・中身）
 * UnsavedChangesProvider の内側で描画し、メニューのリンクを押したときに未保存の変更があれば確認を出す
 * @param props.onLogout - ログアウトボタンを押したときの処理
 * @returns 管理画面の枠
 * @param onLogout - ログアウトを実行する処理
 */
function AdminShell({ onLogout }: { onLogout: () => void }) {
  /** モバイルでサイドメニュー（ドロワー）を開いているかどうか */
  const [menuOpen, setMenuOpen] = useState(false)
  /** 今いる画面のパス（同じ画面へのリンクでは確認を出さないため） */
  const { pathname } = useLocation()
  /** 未保存の変更があれば確認ダイアログを出す関数（移動してよければ true） */
  const confirmLeave = useConfirmLeave()

  // ログイン後の画面が出たら、ほかの管理ページも手が空いたときに先に読み込み、ページ移動で待たないようにする
  useEffect(() => {
    preloadAdminPages()
  }, [])

  /**
   * 管理画面内のメニューリンクを押したときの処理
   * 1. Ctrl・Cmd・Shift・Alt を押しながらのクリックや左以外のボタンは、新しいタブ・ウィンドウで開く操作で
   *    今の画面は残り入力も消えないので、確認を出さずブラウザの既定の動きに任せる（メニューもそのまま）
   * 2. 今いる画面と同じリンクなら、入力は消えないので確認しない
   * 3. 未保存の変更があれば確認し、キャンセルならリンクの移動を止める（メニューも開いたまま）
   * 4. 移動するときはモバイルのメニューを閉じる
   * @param e - クリックイベント
   * @param to - リンク先のパス
   * @returns 戻り値なし。
   */
  const handleNavClick = (e: React.MouseEvent<HTMLAnchorElement>, to: string) => {
    // 1. 新しいタブ・ウィンドウで開く操作はブラウザに任せる
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
    // 2. 3. 別の画面へ移るときだけ確認し、キャンセルなら移動を止める
    if (to !== pathname && !confirmLeave()) {
      e.preventDefault()
      return
    }
    // 4. モバイルのメニューを閉じる
    setMenuOpen(false)
  }

  /**
   *  ログアウトボタンの処理。ログアウトすると編集中の入力も消えるので、未保存の変更があれば確認する
   * @returns 戻り値なし。
   */
  const handleLogout = () => {
    if (!confirmLeave()) return
    onLogout()
  }

  return (
    <div className="admin-root">
      {/* モバイルオーバーレイ（メニューを開いているあいだ後ろを暗くし、押すと閉じる） */}
      {menuOpen && (
        <div
          onClick={() => setMenuOpen(false)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.3)', zIndex: 199 }}
        />
      )}

      {/* サイドバー */}
      <aside
        className={`admin-sidebar${menuOpen ? ' drawer-open' : ''}`}
        style={{
          width: 200,
          background: '#ffffff',
          borderRight: '1px solid #dddde8',
          padding: 16,
          flexShrink: 0,
          flexDirection: 'column',
          gap: 4,
        }}
      >
        {/* サイト名と、モバイルでメニューを閉じるボタン（PC では CSS で隠す） */}
        <div style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 18, fontWeight: 300, marginBottom: 12, letterSpacing: 2, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span>ei8ht admin</span>
          <button
            onClick={() => setMenuOpen(false)}
            className="admin-menu-close"
            aria-label="メニューを閉じる"
            style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 18, color: 'var(--c-muted)', padding: '0 4px', lineHeight: 1 }}
          >
            ×
          </button>
        </div>
        {NAV_ITEMS.map((item, i) => {
          // グループヘッダー
          if ('group' in item) {
            return (
              <div key={`g-${i}`} style={{ fontSize: 10, letterSpacing: 2, color: '#aaa', textTransform: 'uppercase', padding: '12px 16px 4px', marginTop: 4 }}>
                {item.group}
              </div>
            )
          }
          // 別サービスへのリンク（新しいタブで開く。管理画面内の現在地にはならないので常に非選択の見た目）
          // 今の画面はそのまま残り入力は消えないので、未保存の変更があっても確認しない
          if ('href' in item) {
            return (
              <a
                key={item.href}
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                style={navStyle({ isActive: false })}
                onClick={() => setMenuOpen(false)}
              >
                {item.label} <span aria-hidden="true" style={{ fontSize: 12 }}>↗</span>
                {/* 読み上げだけに伝える補足（画面には出さない） */}
                <span style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>（新しいタブで開きます）</span>
              </a>
            )
          }
          // 通常のナビリンク
          return (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              style={(state) => navStyle(state, item.sub)}
              onClick={(e) => handleNavClick(e, item.to)}
            >
              {item.label}
            </NavLink>
          )
        })}
        {/* ログアウトボタン（メニューの一番下） */}
        <div style={{ marginTop: 'auto', paddingTop: 16 }}>
          <button onClick={handleLogout} style={{ width: '100%', padding: '10px', background: 'none', border: '1px solid #dddde8', borderRadius: 4, fontSize: 13, cursor: 'pointer', color: 'var(--c-muted)' }}>ログアウト</button>
        </div>
      </aside>

      {/* メインコンテンツ */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        {/* モバイルヘッダー（メニューを開くボタンとサイト名。PC では隠し、狭い幅で CSS が表示する） */}
        <div className="admin-mobile-header" style={{ display: 'none', padding: '12px 16px', background: '#fff', borderBottom: '1px solid #dddde8', alignItems: 'center', gap: 12, flexShrink: 0, zIndex: 100 }}>
          <button
            onClick={() => setMenuOpen(true)}
            aria-label="メニューを開く"
            aria-expanded={menuOpen}
            style={{ background: 'none', border: '1px solid #dddde8', borderRadius: 4, padding: '6px 10px', cursor: 'pointer', fontSize: 16, lineHeight: 1, color: 'var(--c-body)' }}
          >
            ☰
          </button>
          <span style={{ fontFamily: "'Cormorant Garamond', 'Noto Serif JP', serif", fontSize: 16, fontWeight: 300, letterSpacing: 2 }}>ei8ht admin</span>
        </div>

        <main style={{ flex: 1, padding: 'clamp(16px, 3vw, 40px)', overflowY: 'auto', minWidth: 0 }}>
          {/* 各ページは画面ごとに別ファイルで読み込む（App.tsx の lazy）。読み込み中はサイドメニューを残したまま中身だけに表示を出す */}
          <Suspense fallback={<PageLoading />}>
            <Outlet />
          </Suspense>
        </main>
      </div>
    </div>
  )
}
