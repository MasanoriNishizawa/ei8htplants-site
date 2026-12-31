# 基本設計書（BD） — インデックス

購入時の受け取り方法（通常発送・まとめて発送・イベント受け取り）は [Checkout](pages/public/16_Checkout.md)、発送後の着払い送料通知は [注文管理](pages/admin/09_Orders.md) を参照。デプロイ前の準備は [移行計画書](../05_OP/01_移行計画書.md) に記載する。

## 設計書

| ファイル | 内容 |
|---|---|
| [01_システム構成.md](01_システム構成.md) | アーキテクチャ・技術スタック・環境変数・デプロイ |
| [02_画面遷移図.md](02_画面遷移図.md) | 画面遷移・ルーティング・レイアウト構造 |
| [03_論理データモデル.md](03_論理データモデル.md) | 概念ER図・エンティティ定義・関係性 |
| [04_インターフェース設計.md](04_インターフェース設計.md) | 外部システム連携（Supabase・Resend・Square・Gemini・GA4・Render・Streamlit Community Cloud・Cloudflare Email Routing・Instagram）と送信メールの一覧 |
| [05_バッチ処理一覧.md](05_バッチ処理一覧.md) | 決まった時刻に動く処理はないこと・管理者が手で行う作業の記録 |

---

# 機能設計書 — インデックス

ポイント機能（段階 2-2。購入で貯まり、次の購入で使える。2026-12-23 実装・スイッチを ON にするまでは動かない。段階 2-3 として、会場で会員の QR 会員証を読み取ってポイントを付与する機能と、管理画面のポイントの概要を 2026-12-23 に追加。同じ日に、会場でポイントを使う機能（1 回の読み取りで使用と付与を同時に行う。043）も追加し、管理画面の「ポイント」ページは会員ページの折りたたみ欄に移した）は [FT-29 ポイント機能](features/18_ポイント機能.md) を参照。

## ページ設計書

### 公開ページ

| ID | ファイル | URL | 使用機能 |
|---|---|---|---|
| PG-01 | [公式サイト Home](pages/public/01_Home.md) | `/`（2026-12-06 から。旧 `/official` は `/` へ転送。2026-12-17 にギャラリーの写真の表示を外した） | FT-03 |
| PG-02 | [Events](pages/public/02_Events.md) | `/official/events` | FT-03 |
| PG-03 | [Gallery](pages/public/03_Gallery.md) | `/official/gallery`（ナビには無く、フッターの More 列から開く。2026-12-17 から） | FT-04 |
| PG-04 | [Concept](pages/public/04_Concept.md) | `/official/concept` | — |
| PG-05 | [Contact](pages/public/05_Contact.md) | `/official/contact` | FT-05 |
| PG-06 | [Stockists](pages/public/06_Stockists.md) | `/official/stockists` | FT-10 (read) |
| PG-07 | [Collaborations](pages/public/07_Collaborations.md) | `habitatoides.com/collaborations`・`ei8htplants.com/official/collaborations` | FT-08, FT-27 (read) |
| PG-08 | [ei8ht plants](pages/public/08_Ei8htPlants.md) | `/ei8htplants`・`/ei8htplants/about`・`/ei8htplants/plants`（2026-12-06 から。旧 `/about`・`/plants` は転送） | FT-27 |
| PG-09 | [Habitat Oides](pages/public/09_HabitatOides.md) | `habitatoides.com/`（旧 `/habitatoides` は、サーバーと画面の両方で転送） | FT-07, FT-27 |
| PG-10 | [HabitatOides Workshop](pages/public/10_HabitatOidesWorkshop.md) | `habitatoides.com/workshop`（旧 `/habitatoides/workshop` は、サーバーと画面の両方で転送） | FT-07, FT-27 |
| PG-11 | [HUE](pages/public/11_Hue.md) | `huebyei8htplants.com/`・`/about`・`/choose`・`/living`（旧 `ei8htplants.com/hue` は、サーバーと画面の両方で転送） | FT-27 |
| PG-12 | [Reserve](pages/public/12_Reserve.md) | `/official/reserve` | FT-06 |
| PG-13 | [予約キャンセル](pages/public/13_CancelReservation.md) | `/official/cancel` | FT-06 |
| PG-14 | [Shop](pages/public/14_Shop.md) | `/official/shop`（ブランドのチェックボックスで絞り込み。2026-12-09 に開いたブランド別ショップ `ei8htplants.com/ei8htplants/shop`・`/habitatoides/shop`・`/hue/shop` は、2026-12-31 から公式ショップへ転送） | FT-13, FT-27 |
| PG-15 | [ShopProduct](pages/public/15_ShopProduct.md) | `/official/shop/:id`（ブランド別ショップの `…/shop/:id` は 2026-12-31 から公式の商品ページへ転送） | FT-13, FT-27 |
| PG-16 | [Checkout](pages/public/16_Checkout.md) | `/official/checkout` | FT-13 |
| PG-17 | [OrderComplete](pages/public/17_OrderComplete.md) | `/official/order/complete` | FT-13 |
| PG-18 | [Journal](pages/public/18_Journal.md) | `/official/journal` | FT-14 |
| PG-19 | [JournalArticle](pages/public/19_JournalArticle.md) | `/official/journal/:id` | FT-14, FT-13 |
| PG-20 | [EventSite](pages/public/20_EventSite.md) | `/official/events/:id` | FT-03 |
| PG-21 | [LegalPage](pages/public/21_LegalPage.md) | `/official/legal` | — |
| PG-22 | [Chat（AI コンシェルジュ）](pages/public/22_Chat.md) | `/official/chat` | FT-24 |
| PG-23 | [Media（出演情報）](pages/public/23_Media.md) | `/official/media` | — |
| PG-24 | [PrivacyPolicy（プライバシーポリシー）](pages/public/24_PrivacyPolicy.md) | `/official/privacy` | — |
| PG-25 | [RestockConfirm（再入荷通知の確認）](pages/public/25_RestockConfirm.md) | `/official/restock-confirm?token=...` | FT-13（2026-12-06 追加） |
| PG-26 | [Cart（カート）](pages/public/26_Cart.md) | `/official/cart`（ブランド別の `…/shop/cart` は 2026-12-31 から公式のカートへ転送） | FT-13, FT-27（2026-12-11 追加） |
| PG-27 | [会員の画面](pages/public/27_Member.md) | `/member` 以下の 12 画面（`/member`・`/member/login`・`/member/register`・`/member/forgot-password`・`/member/profile`・`/member/orders`・`/member/orders/:orderId`・`/member/card`・`/member/withdraw`・`/member/withdrawn`・`/member/auth/confirm`・`/member/auth/reset-password`）。公開フラグ `VITE_MEMBERS_ENABLED` が `true` のときだけ出る（2026-12-21 追加） | FT-28 |
| PG-28 | [MemberTerms（会員規約）](pages/public/28_MemberTerms.md) | `/official/member-terms`（ページは常に開ける。フッターのリンクは公開フラグが `true` のときだけ。2026-12-21 追加） | FT-28 |

PG-01〜PG-07・PG-12〜PG-28 の公式サイトページは `Layout`（ショップ・ジャーナルは `StoreLayout`）で表示する。`/ei8htplants` とその配下（`/ei8htplants/about`・`/ei8htplants/plants`）の ei8ht plants ブランドページも `Layout` のルート配下だが、専用の `Ei8htPlantsHeader` を使う。PG-09〜PG-11 は各ブランド専用の `BrandSiteLayout` を使う。予約とキャンセルは公式サイト配下の `Layout` で表示する。

公式サイトのヘッダーのナビは 6 項目（Brands・Events・Shop・Stockists・Concept・Contact）。Gallery・Collaborations・Media・Journal はフッターの「More」列から開く（ページとルートは今までどおり。2026-12-17）。詳しくは [画面遷移図](02_画面遷移図.md) を参照。

どのページにも当たらない URL を開いたときは、`Layout` の中に「お探しのページは見つかりませんでした。」のページ（`pages/NotFound.tsx`。ID は付けていない。2026-10-22 追加）を出す。内容は [画面遷移図](02_画面遷移図.md) の「ルーティング定義」を参照。

### 管理ページ（要認証）

| ID | ファイル | URL | 使用機能 |
|---|---|---|---|
| PG-A01 | [Dashboard](pages/admin/01_Dashboard.md) | `/admin` | FT-01, FT-12（出店料の支払い・今後の搬入予定。2026-10-21 追加） |
| PG-A02 | [イベント管理](pages/admin/02_Events.md) | `/admin/events` | FT-01, FT-12 |
| PG-A03 | [ギャラリー管理](pages/admin/03_Gallery.md) | `/admin/gallery` | FT-01, FT-04 |
| PG-A04 | [取扱店管理](pages/admin/04_Stockists.md) | `/admin/stockists` | FT-01, FT-10 |
| PG-A05 | [WS予約管理](pages/admin/05_Reservations.md) | `/admin/reservations` | FT-01, FT-11 |
| PG-A06 | [コラボレーション管理](pages/admin/06_Collaborations.md) | `/admin/collaborations` | FT-01, FT-08 |
| PG-A07 | [お問い合わせ管理](pages/admin/07_Contacts.md) | `/admin/contacts` | FT-01, FT-09 |
| PG-A08 | [商品管理](pages/admin/08_Products.md) | `/admin/products` | FT-01, FT-13 |
| PG-A09 | [注文管理](pages/admin/09_Orders.md) | `/admin/orders` | FT-01, FT-13 |
| PG-A10 | [記事管理](pages/admin/10_Articles.md) | `/admin/articles` | FT-01, FT-14 |
| PG-A11 | イベント収支管理（ページ設計書は未作成） | `/admin/events/:id/finances` | FT-01, FT-12, FT-23 |
| PG-A12 | イベント予約一覧（ページ設計書は未作成。内容は [FT-11](features/11_予約ステータス管理.md) を参照） | `/admin/events/:id/reservations` | FT-01, FT-11 |
| PG-A13 | イベントサイト編集（ページ設計書は未作成） | `/admin/events/:id/site` | FT-01, FT-12 |
| PG-A14 | [全体の収支](pages/admin/11_Finances.md) | `/admin/finances` | FT-01, FT-23 |
| PG-A15 | [支払い集計](pages/admin/15_HelperPayment.md) | `/admin/helper-payment` | FT-01, FT-23 |
| PG-A16 | [ワークショップ集計](pages/admin/16_WsSummary.md) | `/admin/ws-summary` | FT-01, FT-23 |
| PG-A17 | [販売価格計算](pages/admin/17_PriceCalc.md) | `/admin/price-calc` | FT-01 |
| PG-A18 | [鉢作家管理](pages/admin/18_PotArtists.md) | `/admin/pot-artists` | FT-01 |
| PG-A19 | [メディア管理](pages/admin/19_Media.md) | `/admin/media` | FT-01 |
| PG-A20 | [設計書](pages/admin/20_Docs.md) | `/admin/docs` | FT-01 |
| PG-A21 | [チャットQ&A](pages/admin/21_ChatQA.md) | `/admin/chat-qa` | FT-01, FT-24 |
| PG-A22 | [チャット履歴](pages/admin/22_ChatLogs.md) | `/admin/chat-logs` | FT-01, FT-24 |
| PG-A23 | [Habitat Oides 画像（廃止）](pages/admin/23_HabitatImages.md) | `/admin/habitat-images`（開くと `/admin/page-editor/habitat-oides` に移る） | 2026-11-05 に廃止し PG-A24 に一本化（設計書は廃止と転送先だけを残す） |
| PG-A24 | [ページ画像の編集](pages/admin/24_PageEditor.md) | `/admin/page-editor/:brand/:page?`（プレビューは `/admin/page-preview/:brand/:page?`） | FT-01, FT-15, FT-27（2026-11-02 追加） |
| PG-A25 | [応募一覧](pages/admin/25_EventApplications.md) | `/admin/event-applications`（サイドメニューの「イベント」の次。2026-12-11 追加） | FT-01, FT-12 |
| PG-A26 | [送料設定](pages/admin/26_ShippingRates.md) | `/admin/shipping-rates`（サイドメニューの「会場ポイント」の次。2026-12-14 追加。2026-12-21 までは「注文管理」の次、2026-12-23 までは「会員」の次、2026-12-23 に会場ポイントを足すまでは「ポイント」の次） | FT-01, FT-13 |
| PG-A27 | [広報](pages/admin/27_Pr.md) | `/admin/pr`（サイドメニューの「記事管理」の次。毎朝 AI が作る SNS・記事の発信案を見て、直す・採用する・却下する。2026-12-17 追加。段階 1 は自動投稿なし） | FT-01 |
| PG-A28 | [会員一覧・会員詳細](pages/admin/28_Members.md) | `/admin/members`・`/admin/members/:userId`（サイドメニューの「会員」。「注文管理」の次。2026-12-21 追加。会員の一覧・検索・詳細・退会の削除待ちの再試行。2026-12-23 に詳細へポイントの残高・履歴・手動調整を追加） | FT-01, FT-28, FT-29 |
| PG-A29 | [ポイントの設定と概要](pages/admin/29_PointSettings.md) | 会員ページ `/admin/members` の上部の折りたたみ欄「ポイントの設定と概要」（2026-12-23 追加。ポイント機能のスイッチ・付与率・変更履歴・ポイントの概要。当初は独立の `/admin/points` ページだったが同日に廃止。`/admin/points` は `/admin/members?points=open` に移る。サイドメニューの「ポイント」は無くなった） | FT-01, FT-29 |
| PG-A30 | [会場ポイント](pages/admin/30_VenuePoints.md) | `/admin/venue-points`（サイドメニューの「会場ポイント」。「会員」の次。2026-12-23 追加。スマホで会員の QR 会員証を読み取り、購入金額に応じてポイントを付与する。会員が選んだ使用ポイントがあれば、使用と付与を同時に行う。一覧と取り消し） | FT-01, FT-28, FT-29 |

管理ページの設計書のファイル名の番号は、PG-A01〜PG-A10 は ID の番号と同じ、PG-A14 は `11_Finances.md`、PG-A15 以降は ID の番号と同じ（`15_`〜`25_`。`23_`・`24_` は 2026-11-02 追加、`25_` は 2026-12-11 追加、`26_` は 2026-12-14 追加、`27_` は 2026-12-17 追加、`28_` は 2026-12-21 追加、`29_`・`30_` は 2026-12-23 追加）。

このほか、イベント管理の中に次の画面がある（ID は付けず、[PG-A02 イベント管理](pages/admin/02_Events.md) に書いている）: イベントの新規作成・編集（`/admin/events/new`・`/admin/events/:id/edit`）、管理情報の確認・編集（`/admin/events/:id/admin-info`・`/admin/events/:id/admin-info/edit`）、画像ダウンロード（`/admin/events/:id/images`）。

管理画面の中で、どの画面にも当たらない URL（`/admin/〜`）を開いたときは、サイドメニューを残したまま「ページが見つかりません」とダッシュボードへのボタンを出す（`pages/admin/layout/AdminNotFound.tsx`。ID は付けていない。2026-10-22 追加）。

サイドメニューにあった「サイト画像」（`/admin/site-images`。HUE のトップページの6枚の写真。ID もページ設計書もなかった）は、2026-11-05 に PG-A23 と一緒に廃止した。開くと `/admin/page-editor/hue`（PG-A24 の「HUE」のタブ）に移る。ページの画像を変える管理画面は PG-A24 だけになり、前に保存した画像はそのまま使う。

---

## 機能設計書

| ID | ファイル | 機能名 | 使用ページ |
|---|---|---|---|
| FT-01 | [認証](features/01_認証.md) | Supabase Auth ログイン・セッション管理・管理者の確認（管理者の名簿 admin_users。2026-12-17） | PG-A01〜PG-A24（AdminLayout共通） |
| FT-02 | [APIクライアント](features/02_APIクライアント.md) | `lib/api/api.ts` リクエスト処理・型定義 | 全ページ |
| FT-03 | [イベント表示](features/03_イベント表示.md) | EventPreview レンダリング・画像スライドショー・EventSite | PG-01, PG-02, PG-20 |
| FT-04 | [ギャラリー](features/04_ギャラリー.md) | ブランドフィルタータブ・グリッド・ライトボックス・管理画面での追加・削除・並べ替え | PG-01, PG-03, PG-A03 |
| FT-05 | [お問い合わせフォーム](features/05_お問い合わせフォーム.md) | フォーム送信・メール通知・DB保存 | PG-05 |
| FT-06 | [予約フォーム](features/06_予約フォーム.md) | ワークショップ予約・URLパラメータ連携・キャンセル・受付メールのカレンダー添付（.ics）・前日リマインドメール（2026-12-06 追加） | PG-12, PG-13 |
| FT-07 | [ブランドサブナビゲーション](features/07_ブランドサブナビゲーション.md) | IntersectionObserver スクロール連動ナビ | PG-08, PG-09, PG-10, PG-11 |
| FT-08 | [コラボレーションCRUD](features/08_コラボレーションCRUD.md) | コラボ記事の一覧・追加・削除・動画と画像のファイルアップロード | PG-07, PG-A06 |
| FT-09 | [お問い合わせ管理](features/09_お問い合わせ管理.md) | 一覧・既読管理・アコーディオン展開・管理画面からのメール返信 | PG-A07 |
| FT-10 | [取扱店管理](features/10_取扱店管理.md) | 一覧・追加・編集モーダル・削除・ブランドチップ | PG-06, PG-A04 |
| FT-11 | [予約ステータス管理](features/11_予約ステータス管理.md) | ステータスバッジ・インライン更新・当日参加の登録・印刷 | PG-A05, PG-A12 |
| FT-12 | [イベント管理](features/12_イベント管理.md) | イベントCRUD・イベントの公開／非公開（2026-12-11 追加）・出店の応募の記録と「出店」でのイベント追加（応募一覧。2026-12-11 追加）・画像管理・ブランド選択・収支・サイト編集・管理情報（出店要項を含む。2026-10-16 に確認画面を追加）・画像ダウンロード（2026-10-16 追加）・ワークショップの実施日と日ごとの時間枠（2026-11-13 追加） | PG-A02, PG-A11〜PG-A13, PG-A25 |
| FT-13 | ショップ／EC（機能設計書は未作成） | カート・決済(Square)・注文・商品カテゴリーフィルター・一覧の並び替えと絞り込み・お気に入り（端末内）・売り切れ商品の再入荷通知（登録 → 確認メール → リンクで確認の二重オプトイン。2026-12-06 追加。ページ設計は PG-14・PG-15・PG-25）・公式ショップのブランドのチェックボックス（2026-12-31 追加。ショップ統合の段階 1。ei8ht plants・Habitat Oides・HUE を複数選んで絞り込み、選んだ内容は URL の `?brand=` に残る。ジャーナルは商品一覧の下に移動。商品ページから「ショップに戻る」と直前の一覧の条件に戻る。段階 2（2026-12-31）で、ブランド別ショップの URL を公式ショップへの転送に置き換えた。ブランドのサイトのリンクの付け替え・Habitat Oides のフッターの商標の注記・商品と記事の取得の分離も同時に実装。公開日は本番に反映した日）・商品の「表示するブランド」とブランド別ショップ（2026-12-09 追加。Habitat Oides・HUE・ei8ht plants の各ブランドのショップを、カートを共有するためすべて ei8htplants.com に置き、そのブランドの商品だけを売る。habitatoides.com・huebyei8htplants.com の `/shop` は 2026-12-31 から公式ショップへ転送。FT-27 も参照）・商品の本文の画像の切り抜き（長方形／正方形。2026-12-11 に「今のサイズ」から表示名を変更）・カートのページ（2026-12-11 追加。ヘッダーと右下の Cart ボタンはカートを開き、カートから購入手続きへ進む。ページ設計は PG-26）・都道府県別の送料の管理画面からの変更（2026-12-14 追加。送料設定。ページ設計は PG-A26） | PG-14〜PG-17, PG-19, PG-26, PG-A08, PG-A09, PG-A26 |
| FT-14 | ジャーナル（機能設計書は未作成） | 記事一覧・タグフィルター・ブロックエディタ・関連商品リンク | PG-18, PG-19, PG-A10 |
| FT-15 | ファイルアップロード（機能設計書は未作成） | 画像(images bucket)・動画(videos bucket) Supabase Storage 保存 | 管理画面全般（PG-A24 の画像の差し替えを含む） |
| FT-23 | 収支（機能設計書は未作成） | イベントごとの収支の入力・全体の収支・手伝いの支払い集計・ワークショップ集計 | PG-A11, PG-A14〜PG-A16 |
| FT-24 | [AIチャット](features/13_AIチャット.md) | Gemini による植物相談・ワークショップ案内のチャット。管理画面での Q&A 登録・会話履歴の確認 | PG-22, PG-A21, PG-A22 |
| FT-25 | [分析ダッシュボード](features/14_分析ダッシュボード.md) | 収支・予約・注文・問い合わせ・アクセス数のグラフ（Streamlit Community Cloud で公開。管理画面と同じアカウントでログイン。2026-10-17 追加） | PG-A01（サイドメニュー「分析 ↗」から新しいタブで開く） |
| FT-26 | [検索エンジン・SNS 向けの情報](features/15_検索エンジン・SNS向け情報.md) | ページを返すときにタイトル・説明・SNS のプレビュー用の情報（OGP）・正式な URL・構造化データを入れる。`robots.txt`・`sitemap.xml`（2026-10-21 追加） | 公開ページ全部（管理画面などには noindex） |
| FT-27 | [ブランド別ドメインとサイト表示](features/16_ブランド別ドメインとサイト表示.md) | 3ブランドのドメイン判定、専用レイアウト、管理画面への転送、旧URLの転送（2026-10-26 追加） | PG-01, PG-09, PG-10, PG-11, PG-A01〜PG-A24（PG-A24 のプレビューは3ブランドと公式サイトの対象ページの部品を使う） |
| FT-28 | [会員機能](features/17_会員機能.md) | 会員登録・ログイン・パスワード再設定・マイページ・購入履歴・会員証（QR）・退会・購入画面への自動入力・管理画面の会員一覧（2026-12-21 追加。段階 2-0・2-1。ポイントは FT-29） | PG-27, PG-28, PG-16, PG-17, PG-A28, PG-A09 |
| FT-29 | [ポイント機能](features/18_ポイント機能.md) | 会員が購入でポイントを貯め、次の購入で使える（1 ポイント = 1 円・100 ポイント単位・付与率の初期値 1%・有効期限は最後の購入から 1 年）。管理画面のスイッチ・付与率・会員詳細の手動調整・専用のキャンセル（2026-12-23 追加。段階 2-2）。会場で会員の QR 会員証を読み取って付与・取り消す機能・管理画面のポイントの概要・「会員登録するとポイントが貯まる」の案内（2026-12-23 追加。段階 2-3）。会場でのポイントの**使用**（会員が会員証で量を選び、読み取りで使用と付与を同時に行う。2026-12-23 追加。DB の 043 は本番では未実行） | PG-15, PG-16, PG-17, PG-26, PG-27, PG-A28, PG-A29, PG-A30, PG-A09 |

FT-16〜FT-22 は使っていない（欠番）。

### 機能設計書のファイル名と機能 ID

`features/` のファイル名の番号は、FT-01〜FT-12 は機能 ID と同じだが、13 以降は違う。ファイル名は変えず、次の表で紐づける。

| ファイル | 機能 ID |
|---|---|
| `features/13_AIチャット.md` | FT-24 |
| `features/14_分析ダッシュボード.md` | FT-25 |
| `features/15_検索エンジン・SNS向け情報.md` | FT-26 |
| `features/17_会員機能.md` | FT-28 |
| `features/18_ポイント機能.md` | FT-29 |

---

## 機能 ID・画面 ID の対照表（旧 要件定義の ID → 今の ID）

要件定義書（`doc/00_RD`）の古い版で使っていた ID と、この索引の ID の対応。古い資料を読むときに使う（2026-10-22 追加）。

### 機能 ID

| 旧 要件定義の ID | 今の ID |
|---|---|
| FT-13（OGP） | FT-26 |
| FT-14 | FT-15 |
| FT-15・FT-16 | FT-03 の一部 |
| FT-17 | FT-01・FT-12 の一部 |
| FT-18 | FT-04 |
| FT-19 | FT-23 |
| FT-20〜FT-22 | FT-11・FT-12 の一部 |

### 画面 ID

| 旧 要件定義の ID | 今の ID |
|---|---|
| PG-A08 | PG-A11 |
| PG-A09 | PG-A12 |
| PG-13（`/chat`） | PG-22 |

*最終更新: 2026-12-31（FT-13: ショップ統合の段階 2 を追記）／2026-12-31（FT-13: ショップ統合の段階 1 を追記）／2026-12-28（PG-11 の旧 URL `/hue` の画面側の転送を追記）／2026-12-28（FT-13 の「残りわずか表示」を外した。商品管理に絞り込みと公開・非公開の一括設定を追加。PG-A08）／2026-12-23（会場でのポイント使用を追加。PG-A29 を会員ページの折りたたみ欄に変更）／2026-12-23（段階 2-3: PG-A30 会場ポイントを追加。PG-A29 に概要、FT-29 に会場の付与・案内を追記）／2026-12-23（ポイント機能: FT-29・PG-A29 を追加。旧「ポイント機能の設計案」を FT-29 に置き換え）／2026-12-21（PG-28 会員規約を追加）／2026-12-21（会員機能: PG-27・PG-A28・FT-28 を追加）／2026-12-17（公式サイトのナビ 6 項目・フッター More 列・PG-01 のギャラリー表示の取りやめを反映）／2026-12-17（PG-A27 広報を追加）／2026-12-17（FT-01 の説明に管理者の確認を追記）／2026-12-14（PG-A26 送料設定を追加。FT-13 に送料の変更を追記）／2026-12-11（PG-A25 応募一覧を追加。FT-12 にイベントの公開／非公開と応募一覧を追記）／2026-12-11（PG-26 カートを追加。切り抜きの表示名を変更）／2026-12-09（ブランド別ショップを ei8htplants.com に一本化した内容に修正）／2026-12-09（FT-13 にブランド別ショップ・表示するブランド・画像の切り抜きを追記）／2026-12-06（FT-06 に .ics 添付と前日リマインド、FT-13 に並び替え・お気に入り・再入荷通知を追記）／2026-12-06（フォルダ構成の整理（ファイルの移動のみ。動作は変えていない）。ファイルの場所の記載を新しいパスに更新）／2026-12-06（ei8htplants.com の URL の入れ替え: PG-01・PG-08 の URL を直した）／2026-11-13（FT-12 にワークショップの実施日と日ごとの時間枠を追加）／2026-11-05（PG-A23 と「サイト画像」を廃止して PG-A24 に一本化。PG-A24 の URL にページを追加し、公式サイトに対応）／2026-11-02（管理ページ PG-A23 Habitat Oides 画像・PG-A24 ページ画像の編集を追加）／2026-10-26（3ブランドのドメイン別ページURLとFT-27を追加）／2026-10-22（存在しない URL のページ（公開サイト・管理画面）を追記）／2026-10-22（PG-15〜PG-17・PG-19〜PG-24、PG-A15〜PG-A22 のページ設計書を追加。FT-23・FT-24 を索引に追加。旧 ID の対照表を追加）*
