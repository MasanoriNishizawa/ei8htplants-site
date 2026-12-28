import { Link, useLocation } from 'react-router-dom'
import PageMeta from '../components/PageMeta'
import { useT } from '../lib/lang/lang'

/**
 * 存在しない URL を開いたときのページ（App.tsx の path="*"）。公開サイトのレイアウトの中に出す。
 * サーバーも存在しないページに noindex を付けているが、サイト内の移動でここへ来たときのために
 * 画面側でも検索エンジンに登録しないよう noindex を付ける
 * @returns 見つからない旨の案内とトップへのリンク
 */
export default function NotFound() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 現在の URL パス（公式サイトとブランドサイトの戻り先判定用）
  const { pathname } = useLocation()
  // ei8ht plants ブランドページ配下（/ei8htplants/...）の404はブランドホームへ、それ以外（公式サイト）の404は公式ホーム（/）へ戻す。
  const homePath = pathname.startsWith('/ei8htplants/') ? '/ei8htplants' : '/'
  return (
    <>
      <PageMeta title={t('ページが見つかりません', 'Page Not Found')} description={t('お探しのページは見つかりませんでした。', 'The page you are looking for could not be found.')} />
      <meta name="robots" content="noindex" />
      {/* 案内の枠。中身の領域いっぱいに広げて中央に置く */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center', padding: '96px 24px' }}>
        <p style={{ fontFamily: "var(--font-heading)", fontSize: 'clamp(48px, 10vw, 88px)', fontWeight: 500, letterSpacing: '0.08em', color: 'var(--c-muted)', margin: '0 0 8px', lineHeight: 1 }}>
          404
        </p>
        {/* 案内は 1 文だけにする */}
        <h1 style={{ fontSize: 'clamp(20px, 3vw, 26px)', fontWeight: 'var(--font-heading-weight)', letterSpacing: 'var(--font-heading-tracking)', color: 'var(--c-ink)', margin: '0 0 32px', lineHeight: 1.6 }}>
          {t('お探しのページは見つかりませんでした。', 'This page could not be found.')}
        </h1>
        {/* トップへ戻るリンク（塗りの角ボタン。index.css の .site-btn） */}
        <Link to={homePath} className="site-btn">
          {t('トップページへ', 'Back to home')}
        </Link>
      </div>
    </>
  )
}
