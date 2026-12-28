# ei8ht plants — Official Website

植物ブランド **ei8ht plants** の公式サイトです。

**サイト URL**: https://ei8htplants.com/

**ブランド別ドメイン**:

| ブランド | 公開ドメイン | サイト設定 |
|---|---|---|
| ei8ht plants | https://ei8htplants.com/ | `frontend/src/sites/ei8htplants/`（既存サイト・管理画面） |
| Habitat Oides | https://habitatoides.com/ | `frontend/src/sites/habitat-oides/` |
| HUE by ei8ht plants | https://huebyei8htplants.com/ | `frontend/src/sites/hue/` |

同じ Render Web Service で公開し、リクエストのホスト名に応じてサイトのルートとレイアウトを切り替えます。新しいドメインを公開する前に、Render の既存 Web Service に `habitatoides.com` と `huebyei8htplants.com` を Custom Domains として追加し、Render に表示される DNS レコードをドメイン管理会社側で設定してください。Render は追加したルートドメインに対応する `www` も登録します。旧 ei8htplants.com の Habitat Oides・HUE ページ URL は、それぞれの新しいドメインへ転送されます。

---

## Brand Lines

| ブランド | テーマ |
|---|---|
| **ei8ht plants** | アガベ・塊根植物・灌木などビザールプランツの提供ライン |
| **Habitat Oides** | 自生地の風景を仕立てた作品と、自分で仕立てる楽しさを提案するハビタットスタイルライン |
| **HUE by ei8ht plants** | 暮らしに植物を添える、陶器の鉢に仕立てた一鉢のライン |

---

## Tech Stack

| 区分 | 技術 |
|---|---|
| Frontend | React 19 + TypeScript + Vite |
| Backend | Python 3.12 / FastAPI / uvicorn |
| Database | Supabase (PostgreSQL + Row Level Security) |
| Auth | Supabase Auth (管理画面ログイン) |
| Payment | Square Web Payments SDK + Square API |
| Email | Resend SDK |
| Styling | インラインスタイル（React CSSProperties）+ index.css |
| Routing | react-router-dom v7 |

---

## Directory Structure

```
ei8htplants-site/
├── frontend/                 # React SPA（Render がデプロイのたびにビルドして配信。ビルド結果の dist/ はコミットしない）
│   ├── src/
│   │   ├── sites/            # ホスト名ごとのサイト設定とルート（ei8htplants / habitat-oides / hue）
│   │   ├── pages/            # 画面（機能ごとのフォルダ。テストは各フォルダの __tests__/）
│   │   │   ├── admin/        # 管理画面（認証必須）。articles・chat・content・dashboard・docs・eventInfo・eventSite・events・finances・layout・orders・pageEditor・priceCalc・products・reservations・shared
│   │   │   ├── brands/       # ブランドページ。ei8htplants・habitat-oides（motion/ に動きの部品）・hue
│   │   │   ├── home/         # 公式ホーム
│   │   │   ├── shop/         # Shop・商品・注文手続き・注文完了
│   │   │   ├── journal/      # Journal・記事
│   │   │   ├── reserve/      # WS 予約フォーム・予約キャンセル
│   │   │   ├── chat/         # AI チャット
│   │   │   ├── events/       # イベント一覧・イベントサイト
│   │   │   └── *.tsx         # そのほかの公開ページ（Concept・Contact・Gallery・Stockists など）
│   │   ├── components/       # 共通部品。layout/（ヘッダー・フッター）・checkout/（注文手続きの部品）・loadError/（読み込み失敗の案内）・BlockEditor・PageMeta など
│   │   ├── lib/              # api/（API クライアント・apiDomains/・apiTypes/）・cart/（checkout/ を含む）・lang/・brand/・pageImages/（画像の枠の定義）・reserve/ ほか
│   │   ├── hooks/            # 共通フック（useApi など）
│   │   ├── mocks/            # テスト用の API モック（MSW）
│   │   └── test/             # Vitest の共通設定
│   ├── e2e/                  # 画面テスト（Playwright）
│   ├── public/               # 画像・動画などの静的ファイル（img/ の下にブランド別）
│   ├── dist/                 # ビルド結果（コミットしない。.gitignore で除外）
│   └── .env                  # VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY / VITE_SQUARE_*（コミットしない）
│
├── backend/
│   ├── app/
│   │   ├── main.py           # FastAPI アプリ・CORS・SPA フォールバック
│   │   ├── config.py         # 環境変数（ルートの .env を読む）
│   │   ├── auth.py / db.py   # 管理 API の認証（Supabase JWT）・Supabase クライアント
│   │   ├── mail.py           # メール送信（Resend）
│   │   ├── spa/              # SPA の配信・キャッシュ・転送（URL の入れ替えなど）
│   │   ├── routes/           # 各 API（events・reserve・orders・products・articles・chat・site_assets など）。seo/ は検索エンジン向け情報
│   │   ├── services/         # 予約の定員・方針・メール文面などの業務ロジック
│   │   └── utils/            # 日付・ID・書式・キャッシュなどの共通関数
│   ├── migrations/           # Supabase SQL マイグレーション（002〜043。手で SQL Editor に貼って実行する。一覧は backend/migrations/README.md）
│   ├── tests/                # pytest（機能ごとのフォルダ: seo・spa・reservations・orders・chat・admin・security・content）
│   └── requirements.txt
│
├── analytics/                # 分析ダッシュボード（Streamlit。別アプリ。詳しくは analytics/README.md）
├── scripts/                  # テスト実行（run_tests.py）・Codex レビュー（codex_review.sh）とそのテスト
├── supabase/schema.sql       # DB のテーブル定義（SQL Editor で実行する元の定義。変更の履歴は backend/migrations/）
├── .streamlit/               # Streamlit Community Cloud 用の設定（analytics 用。リポジトリ直下に置く決まり）
├── .claude/agents/           # Claude の担当定義（Codex と共有する運用ルール）
├── CLAUDE.md / AGENTS.md     # 開発ルール（Claude / Codex）
├── .env                      # バックエンド用（SUPABASE_SERVICE_ROLE_KEY 等。コミットしない）
└── doc/                      # 設計書（RD / BD / DD / PM / TEST / OP）
```

---

## Local Development

### 前提

- Node.js 20+
- Python 3.12+

### 1. 環境変数の設定

`.env`（プロジェクトルート、バックエンド用）:

```
NEXT_PUBLIC_SUPABASE_URL=https://xxxx.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=...
SUPABASE_SERVICE_ROLE_KEY=...
RESEND_API_KEY=...
CONTACT_TO_EMAIL=...
CONTACT_FROM_EMAIL=noreply@ei8htplants.com
SQUARE_ACCESS_TOKEN=...
SQUARE_LOCATION_ID=...
SQUARE_ENVIRONMENT=sandbox
```

`frontend/.env`（フロントエンド用）:

```
VITE_SUPABASE_URL=https://xxxx.supabase.co
VITE_SUPABASE_ANON_KEY=...
VITE_SQUARE_APP_ID=...
VITE_SQUARE_LOCATION_ID=...
VITE_SQUARE_ENVIRONMENT=sandbox
```

### 2. バックエンド起動

```bash
cd backend
python -m venv venv
source venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

### 3. フロントエンド起動

```bash
cd frontend
npm install
npm run dev
```

フロントエンド（`localhost:5173`）は `/api` を `localhost:8000` へプロキシします。

> Note: Square 決済は localhost では動作しません。本番サイト（ei8htplants.com）で確認してください。

---

## Admin Panel

管理画面は `/admin` から Supabase Auth でログイン後アクセス可能です。
モバイルではハンバーガーメニューからサイドバーを開きます。

| URL | 機能 |
|---|---|
| `/admin` | ダッシュボード（未読お問い合わせ・未確認予約・未発送注文・公開中イベント数） |
| `/admin/events` | イベントCRUD・複製・今後/過去分割表示 |
| `/admin/events/:id/reservations` | イベント別WS予約一覧・ステータス管理・CSV |
| `/admin/events/:id/finances` | イベント収支登録・精算計算 |
| `/admin/events/:id/site` | イベント専用サイトのコンテンツ編集 |
| `/admin/gallery` | ギャラリー画像追加・削除・表示順変更 |
| `/admin/stockists` | 取扱店管理 |
| `/admin/reservations` | 全イベント横断WS予約一覧・CSV エクスポート |
| `/admin/collaborations` | コラボレーション管理 |
| `/admin/contacts` | お問い合わせ一覧・既読管理・返信モーダル |
| `/admin/products` | 商品CRUD・在庫管理・BlockEditorで説明文編集 |
| `/admin/orders` | 注文一覧・ステータス管理・発送情報入力（配送会社・お問い合わせ番号）・発送通知メール |
| `/admin/articles` | ジャーナル記事CRUD・商品リンク設定 |

---

## Database Migrations

`backend/migrations/` に番号順で SQL ファイルがあります。Supabase SQL エディターで順番に実行してください。

| ファイル | 内容 |
|---|---|
| （001 は無い） | 初版スキーマ（events / event_images / gallery_images / stockists / workshop_reservations）は `supabase/schema.sql` が 001 の代わり |
| `002_admin_features.sql` | collaborations / contacts テーブル追加 |
| `003_fix_rls.sql` | contacts の不要な anon INSERT ポリシーを削除 |
| `004_site_assets.sql` | site_assets テーブル追加 |
| `005_event_finances.sql` | event_finances テーブル追加 |
| `006_ws_sessions.sql` | ws_sessions テーブル追加、workshop_reservations に session_id 等追加 |
| `007_reservation_datetime.sql` | workshop_reservations に preferred_date / preferred_time 追加 |
| `008_event_page_content.sql` | events に page_content (JSONB) 追加 |
| `009_event_daily_times.sql` | events に daily_times (JSONB) 追加 |
| `010_shop.sql` | products / orders / order_items テーブル・decrement_stock RPC |
| `011_articles_and_tags.sql` | articles テーブル追加 |
| `012_article_product_links.sql` | articles に product_ids (uuid[]) 追加 |
| `013_increment_stock.sql` | increment_stock RPC（在庫ロールバック用） |
| `014_order_shipping_info.sql` | orders に carrier / tracking_number カラム追加 |

015〜043 を含む全ファイルの一覧（目的・置き換え関係・本番の適用状況）は `backend/migrations/README.md` を見てください。

手動適用が必要な追加変更:

```sql
-- ws_sessions: デノーマライズ済み予約数カラム
ALTER TABLE ws_sessions ADD COLUMN IF NOT EXISTS reserved_count integer NOT NULL DEFAULT 0;

-- workshop_reservations: キャンセルトークン
ALTER TABLE workshop_reservations ADD COLUMN IF NOT EXISTS cancel_token text;
CREATE INDEX IF NOT EXISTS idx_reservations_cancel_token ON workshop_reservations (cancel_token);
```

---

## Security Notes

- `.env` および `secret_key.json` は `.gitignore` で管理し、絶対にコミットしないこと
- `SUPABASE_SERVICE_ROLE_KEY` はバックエンドのみで使用し、フロントエンドには公開しないこと
- Admin API は Supabase JWT で認証済みのリクエストのみ受け付ける
- Square の本番キー（`SQUARE_ACCESS_TOKEN`）は絶対にフロントエンドに含めないこと

---

## Documentation

詳細設計は `doc/` ディレクトリに格納されています。

| ディレクトリ | 内容 |
|---|---|
| `doc/00_RD/` | 要件定義書 |
| `doc/01_BD/` | 基本設計書（画面遷移・データモデル・API） |
| `doc/02_DD/` | 詳細設計書（モジュール・型・ロジック） |
| `doc/03_PM/` | プロジェクト管理（スケジュール・課題管理） |
| `doc/04_TEST/` | テスト仕様書 |
| `doc/05_OP/` | 運用・移行マニュアル |

---

## License

© ei8ht plants. All rights reserved.
