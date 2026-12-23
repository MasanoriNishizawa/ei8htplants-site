"""環境変数から設定値を読み込むモジュール。

ローカルではプロジェクトルートの .env を読み、本番（Render）では Render の環境変数を使う
（load_dotenv は既にある環境変数を上書きしないため、本番は Render の値が優先される）。
秘密の値（キー・トークン）はここで読むだけにし、ログや応答には出さない。
"""
import os

from dotenv import load_dotenv

# プロジェクトルートの .env を読み込む（本番はRenderの環境変数が優先される）
load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '../../.env'))

# ---------------------------------------------------------------------------
# Supabase（必須。無いと起動時に KeyError で止まる）
# ---------------------------------------------------------------------------

# Supabase のプロジェクトの URL。フロントと共用のため Next.js 由来の環境変数名をそのまま使う
SUPABASE_URL = os.environ['NEXT_PUBLIC_SUPABASE_URL']
# 公開用のキー（anon）。RLS で許可された読み取りとログインの確認（auth.get_user）に使う
SUPABASE_ANON_KEY = os.environ['NEXT_PUBLIC_SUPABASE_ANON_KEY']
# 管理用のキー（service_role）。RLS を通らずに読み書きできるので、サーバーの中だけで使う（ログに出さない）
SUPABASE_SERVICE_ROLE_KEY = os.environ['SUPABASE_SERVICE_ROLE_KEY']

# ---------------------------------------------------------------------------
# Resend（メール送信。未設定ならメールを送らない）
# ---------------------------------------------------------------------------

# ei8ht plants 名義のメール（問い合わせ・注文）に使う API キー
RESEND_API_KEY = os.getenv('RESEND_API_KEY', '')
# Habitat Oides 名義のメール（ワークショップ予約）に使う API キー
HABITAT_RESEND_API_KEY = os.getenv('HABITAT_RESEND_API_KEY', '')
# 問い合わせ・注文の通知を受け取る管理者のメールアドレス
CONTACT_TO_EMAIL = os.getenv('CONTACT_TO_EMAIL', '')
# ei8ht plants 名義のメールの送信元アドレス
CONTACT_FROM_EMAIL = os.getenv('CONTACT_FROM_EMAIL', 'noreply@ei8htplants.com')
# Habitat Oides 名義のメールの送信元アドレス
HABITAT_FROM_EMAIL = os.getenv('HABITAT_FROM_EMAIL', 'noreply@habitatoides.com')
# ワークショップ予約の通知を受け取る Habitat Oides の管理者のメールアドレス
HABITAT_ADMIN_EMAIL = os.getenv('HABITAT_ADMIN_EMAIL', 'info@habitatoides.com')

# ---------------------------------------------------------------------------
# Square（オンラインショップの決済）
# ---------------------------------------------------------------------------

# Square の API のアクセストークン（未設定なら注文 API は 500 を返す）
SQUARE_ACCESS_TOKEN = os.getenv('SQUARE_ACCESS_TOKEN', '')
# 決済を記録する Square の店舗（ロケーション）ID
SQUARE_LOCATION_ID = os.getenv('SQUARE_LOCATION_ID', '')
# 接続先。'sandbox'（テスト環境）か 'production'（本番）
SQUARE_ENVIRONMENT = os.getenv('SQUARE_ENVIRONMENT', 'sandbox')

# ---------------------------------------------------------------------------
# Gemini（植物相談チャット）
# ---------------------------------------------------------------------------

# Gemini API のキー（未設定ならチャット API は 503 を返す）
GEMINI_API_KEY = os.getenv('GEMINI_API_KEY', '')

# ---------------------------------------------------------------------------
# 広報部エージェント（発信案の生成。app/services/pr・app/routes/pr.py）
# ---------------------------------------------------------------------------

# 広報の生成専用の Gemini API のキー。チャットの GEMINI_API_KEY とは分け、費用と権限を別に管理する。
# 未設定なら生成の API（手動の追加生成・cron）は 503 を返して何もしない（GEMINI_API_KEY には切り替えない）
PR_GEMINI_API_KEY = os.getenv('PR_GEMINI_API_KEY', '')

# 広報の生成に使う Gemini のモデル名の既定値。
# 別名（'-latest' など）は中身が予告なく変わり、文体・費用・出力の形が変わりうるため、版の固定された安定版の名前にする
PR_GEMINI_MODEL_DEFAULT = 'gemini-2.5-flash'
# 実際に使うモデル名。環境変数 PR_GEMINI_MODEL で差し替えられる（空なら既定値）
PR_GEMINI_MODEL = os.getenv('PR_GEMINI_MODEL', '').strip() or PR_GEMINI_MODEL_DEFAULT

# 1 か月（日本時間の暦月）に Gemini を呼んでよい回数の既定の上限。
# DB の pr_settings.monthly_call_limit が正（DB 関数がこちらを見る）。これは設定の行が読めないときの表示用の既定値
PR_MONTHLY_CALL_LIMIT_DEFAULT = 200
# 管理画面からの手動の追加生成を 1 日に何回まで許すかの既定値（正は pr_settings.manual_daily_limit）
PR_MANUAL_DAILY_LIMIT_DEFAULT = 5

# ---------------------------------------------------------------------------
# サイト共通の値（環境変数ではなく固定値）
# ---------------------------------------------------------------------------

# 公開サイトの URL（末尾のスラッシュなし）。メール内のリンク・SEO の絶対 URL・本番ドメインへの転送に使う
SITE_ORIGIN = 'https://ei8htplants.com'

# Resend の "from" に表示される送信者名（ei8ht plants 名義）
SENDER = f'ei8ht plants <{CONTACT_FROM_EMAIL}>'
# Resend の "from" に表示される送信者名（Habitat Oides 名義）
HABITAT_SENDER = f'Habitat Oides <{HABITAT_FROM_EMAIL}>'

# ei8ht plants 名義のテキストメールの末尾に付ける「返信不可」の注記
NO_REPLY_NOTE = (
    '\n\n─────────────────\n'
    '※ このメールは送信専用です。このメールへの返信はお受けできません。\n'
    f'  お問い合わせは {SITE_ORIGIN}/official/contact よりお願いいたします。'
)

# ---------------------------------------------------------------------------
# 定期処理（Render の cron から呼ぶ API の合言葉）
# ---------------------------------------------------------------------------

# 定期処理の API（/api/cron/...）を呼ぶときの合言葉。'Authorization: Bearer <この値>' で送る。
# 未設定なら定期処理の API は 503 を返して動かない（長くて推測されにくい値にし、ログに出さない）
CRON_SECRET = os.getenv('CRON_SECRET', '')

# ---------------------------------------------------------------------------
# 複数のファイルで同じ値を使う定数（DB の値と合わせるものを含む）
# ---------------------------------------------------------------------------

# Authorization ヘッダーの先頭に付く文字列（'Bearer <トークン>'）。auth.py・members.py・cron.py で共用する
BEARER_PREFIX = 'Bearer '

# 会員の情報を入れる DB 表の名前（migrations/038_members.sql で作る）。auth.py・members.py で共用する
MEMBERS_TABLE = 'members'

# 一覧のページ番号の上限（大きすぎる OFFSET で DB に負担をかけない）。members.py・venue_points.py で共用する
MAX_PAGE = 1000

# ポイントを使うときの単位（100 の倍数だけ使える）。
# DB の point_use_unit（注文）と venue_use_config の use_unit（会場。043）と同じ値にする。変えるときは DB も合わせる
POINT_USE_UNIT = 100
