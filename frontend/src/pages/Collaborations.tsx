import { api, type Collaboration } from '../lib/api/api'
import PageMeta from '../components/PageMeta'
import ShareButtons from '../components/ShareButtons'
import LoadError from '../components/loadError/LoadError'
import { useApi } from '../hooks/useApi'
import { useLang, useT } from '../lib/lang/lang'
import { parseLocalDate } from '../lib/localDate'

/**
 * Habitat Oides のコラボレーション作品・活動記録を一覧表示するページ
 * @returns コラボレーション一覧の画面
 */
export default function Collaborations() {
  // 現在の表示言語に合わせて文言を選ぶ翻訳関数
  const t = useT()
  // 今の表示言語（日付の書式に使う）
  const { lang } = useLang()

  // コラボレーションの一覧（失敗は error に入り、「近日公開予定」とは分けて案内する）
  const { data, loading, error, reload } = useApi(() => api.collaborations.list(), [])
  // 表示するコラボレーション（取得前・失敗時は空）
  const items: Collaboration[] = data ?? []

  return (
    <>
      <PageMeta title="Collaborations" description={t('コラボレーションの作品と活動の記録。', 'Collaborative works and projects.')} ogImage="/img/habitatOides/habitat_oides_hero.jpg" />
      {/* ページの見出し（公式サイト共通の地の色。ブランド名の小さなラベルは付けない） */}
      <div style={{ textAlign: 'center', padding: '72px 24px 48px', background: 'var(--c-bg)' }}>
        <h1 style={{ fontFamily: "var(--font-heading)", fontSize: 'clamp(32px, 6vw, 56px)', fontWeight: 'var(--font-heading-weight)', letterSpacing: 'var(--font-heading-tracking)', margin: 0 }}>
          {t('コラボレーション', 'Collaborations')}
        </h1>
      </div>

      <div style={{ maxWidth: 900, margin: '0 auto', padding: '56px 24px 104px' }}>
        {loading && <p role="status" style={{ textAlign: 'center', padding: '64px 0', color: 'var(--c-muted)' }}>{t('読み込み中...', 'Loading...')}</p>}

        {/* 通信の失敗は「近日公開予定」と分けて案内する */}
        {!loading && error && <LoadError onRetry={reload} />}

        {!loading && !error && items.length === 0 && (
          <p style={{ textAlign: 'center', padding: '104px 0', color: 'var(--c-muted)', fontSize: 16 }}>
            {t('掲載情報は準備中です。', 'Coming soon.')}
          </p>
        )}

        {/* コラボレーションのカードを縦に並べる */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 40 }}>
          {items.map((item) => (
            <article
              key={item.id}
              style={{ background: 'var(--c-surface)', border: '1px solid var(--c-border)', overflow: 'hidden' }}
            >
              {/* 画像（マウスを乗せると少し拡大する） */}
              {item.image_url && (
                <div style={{ width: '100%', aspectRatio: '16/9', overflow: 'hidden', background: 'var(--c-placeholder, #f0f0f5)' }}>
                  <img loading="lazy" decoding="async"
                    src={item.image_url}
                    alt={item.title}
                    style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block', transition: 'transform 0.6s ease' }}
                    onMouseEnter={(e) => (e.currentTarget.style.transform = 'scale(1.03)')}
                    onMouseLeave={(e) => (e.currentTarget.style.transform = 'scale(1)')}
                  />
                </div>
              )}

              {/* 画像が無いときだけ動画を音なしで自動再生する */}
              {item.video_url && !item.image_url && (
                <div style={{ width: '100%', aspectRatio: '16/9', background: '#000', overflow: 'hidden' }}>
                  <video
                    src={item.video_url}
                    autoPlay
                    loop
                    muted
                    playsInline
                    style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                  />
                </div>
              )}

              {/* 相手先・日付・タイトル・説明・シェアボタン */}
              <div style={{ padding: '32px 32px' }}>
                <div style={{ display: 'flex', gap: 16, alignItems: 'baseline', flexWrap: 'wrap', marginBottom: 16 }}>
                  {item.partner_name && (
                    <span style={{ fontSize: 'var(--brand-type-caption)', letterSpacing: '0.04em', color: 'var(--c-muted)' }}>
                      {item.partner_name}
                    </span>
                  )}
                  {item.event_date && (
                    <span style={{ fontSize: 'var(--brand-type-caption)', letterSpacing: 2, color: 'var(--c-muted)' }}>
                      {parseLocalDate(item.event_date).toLocaleDateString(lang === 'ja' ? 'ja-JP' : 'en-US', { year: 'numeric', month: 'long', day: 'numeric' })}
                    </span>
                  )}
                </div>
                <h2 style={{ fontSize: 'clamp(18px, 2.5vw, 24px)', fontWeight: 'var(--font-heading-weight)', letterSpacing: 'var(--font-heading-tracking)', color: 'var(--c-ink)', margin: '0 0 16px', lineHeight: 1.4 }}>
                  {item.title}
                </h2>
                {item.description && (
                  <p style={{ fontSize: 16, color: 'var(--c-body)', lineHeight: 1.9, margin: '0 0 24px', whiteSpace: 'pre-wrap' }}>
                    {item.description}
                  </p>
                )}
                <ShareButtons url={`${window.location.origin}/official/collaborations`} text={item.title} />
              </div>
            </article>
          ))}
        </div>
      </div>
    </>
  )
}
