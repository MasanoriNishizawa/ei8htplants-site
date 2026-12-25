# backend/migrations 一覧

Supabase の SQL Editor で、人が番号順に貼り付けて実行する SQL の置き場です（プログラムは自動では実行しません）。手順と本番の状況は [移行計画書](../../doc/05_OP/01_移行計画書.md) を見てください。次の番号は `ls` の最後の番号 + 1 です（今は 046）。

## 読み方の注意

- **001 はありません**。初版の表（events・event_images・workshop_reservations・gallery_images・stockists など）は `supabase/schema.sql` が 001 の代わりです。ただし `schema.sql` は初版だけで、今の構成は、この一覧を番号順に見てください。
- `chat_logs`・`chat_qa`・`pot_artists`・`media_appearances` の 4 つの表は、作る SQL がありません（Supabase の画面で直接作ったため。[データベース詳細](../../doc/02_DD/05_データベース詳細.md) の該当の節を参照）。
- **021 は 2 本あります**（`021_price_calc_entries_mode.sql` と `021_site_assets_grants.sql`）。別の機能の変更で、どちらも本番に流し済みです。
- **039 は 041 に置き換えられました**。新しい環境では 039 を流しません。テストは 039 → 041 の順に流した状態を再現するので、ファイルは残しています。
- **042 の関数は 043 が上書きします**（会員証の発行・会場の確定・取り消し・退会など）。041・042 を流し直したら、そのあとに 043 も流し直します。
- `attempt_save_order`（注文の保存の DB 関数）は 030 → 033 → 038 → 041 → 044 の順に作り直されています。最後の 044 が今の版です（本番には 2026-12-25 に流した）。
- `attempt_reserve_v2`（在庫とポイントの確保の DB 関数）は 041 で作り、044 で作り直しています。041 を流し直したら、そのあとに 044 も流し直します。
- 016・017・018 はセットです（016 で管理情報を別の表へ写し、018 で権限を付け、017 で元の列を消す。順番は移行計画書の「5-1」）。

## ファイルを動かさない理由

- 古いファイルをまとめたり、別のフォルダへ移したりしません。テスト約 10 本がこのフォルダのファイルのパスを読んでいること、設計書がファイル名で参照していることが理由です。
- 整理したのは「この一覧で、どれが今も有効かが分かる」ことです。

## 一覧

「置き換え」の列は、後の番号で作り直されて、今は後の版が有効なものです。「本番」の列は、移行計画書に日付があるものだけ書いています（それ以外は「実行済み」とだけ書かれているもの、または移行計画書を見てください）。

| 番号 | ファイル | 目的 | 置き換え | 本番 |
|---|---|---|---|---|
| 002 | `002_admin_features.sql` | collaborations・contacts の表の追加 | - | 実行済み |
| 003 | `003_fix_rls.sql` | 問い合わせの公開書き込み権限を閉じる | - | 実行済み |
| 004 | `004_site_assets.sql` | サイト内画像の URL 設定の表 | - | 実行済み |
| 005 | `005_event_finances.sql` | イベントの収支の表 | - | 実行済み |
| 006 | `006_ws_sessions.sql` | ワークショップの開催枠の表 | - | 実行済み |
| 007 | `007_reservation_datetime.sql` | 予約に希望日・希望時間の列 | - | 実行済み |
| 008 | `008_event_page_content.sql` | イベントの公開ページ本文の列 | - | 実行済み |
| 009 | `009_event_daily_times.sql` | イベントの日ごとの時間の列 | - | 実行済み |
| 010 | `010_shop.sql` | 商品・注文・注文明細の表 | - | 実行済み |
| 011 | `011_articles_and_tags.sql` | ジャーナル記事・タグの表 | - | 実行済み |
| 012 | `012_article_product_links.sql` | 記事に関連商品の列 | - | 実行済み |
| 013 | `013_increment_stock.sql` | 在庫を戻す DB 関数 | - | 実行済み |
| 014 | `014_order_shipping_info.sql` | 注文に配送会社・追跡番号の列 | 本番では流れておらず、発送済みにできなかった。2026-12-23 に流し、`NOTIFY pgrst, 'reload schema';` で反映 | 2026-12-23 |
| 015 | `015_product_category.sql` | 商品のカテゴリーの列 | - | 実行済み |
| 016 | `016_event_admin_info.sql` | イベントの管理情報を専用の表へ（手順 1/2） | 017・018 とセット | 実行済み |
| 017 | `017_drop_events_admin_info.sql` | events の管理情報の列を削除（手順 2/2） | 016・018 とセット | 実行済み |
| 018 | `018_grant_event_admin_info.sql` | event_admin_info にサーバーの権限を付ける | 016・017 とセット | 実行済み |
| 019 | `019_security_hardening.sql` | データベースの権限を絞る | - | 実行済み |
| 020 | `020_price_calc_entries.sql` | 販売価格計算の登録リストの表 | - | 2026-10-24〜25 |
| 021 | `021_price_calc_entries_mode.sql` | 登録リストに種類（生産・仕入れ）の列 | - | 2026-10-25 |
| 021 | `021_site_assets_grants.sql` | site_assets の読み取り・管理の権限 | - | 実行済み |
| 022 | `022_price_calc_entries_seedling.sql` | 登録リストの種類に「実生」を追加 | - | 実行済み |
| 023 | `023_workshop_dates_and_session_date.sql` | ワークショップの実施日・日ごとの時間枠 | - | 実行済み |
| 024 | `024_workshop_reservations_cancel_token_text.sql` | 予約の合言葉の列を TEXT に | - | 2026-12-06 |
| 025 | `025_workshop_reservations_reminder_sent_at.sql` | 前日リマインドの送信日時の列 | - | 移行計画書を参照 |
| 026 | `026_restock_subscriptions.sql` | 再入荷通知の登録の表 | - | 移行計画書を参照 |
| 027 | `027_product_brands.sql` | 商品のブランドの列 | - | 移行計画書を参照 |
| 028 | `028_event_applications.sql` | イベントの公開／非公開と応募一覧の表 | - | 移行計画書を参照 |
| 029 | `029_orders_checkout_id.sql` | 注文に購入ごとの ID（二重保存の防止） | - | 実行済み |
| 030 | `030_checkout_attempts.sql` | 決済の途中経過の表と DB 関数 | `attempt_save_order` は 033・038・041 で作り直し | 実行済み（2026-12-20 に確認） |
| 031 | `031_shipping_rates.sql` | 都道府県別の送料の表 | - | 移行計画書を参照 |
| 032 | `032_product_shipping_size.sql` | 発送サイズ別の送料の表 | - | 移行計画書を参照 |
| 033 | `033_order_delivery_methods.sql` | 受け取り方法・引換番号・着払い送料 | `attempt_save_order` は 038・041 で作り直し | 実行済み（2026-12-20 に確認） |
| 034 | `034_shipping_rates_atomic_save.sql` | 送料表の保存を 1 つの処理にする関数 | - | 移行計画書を参照 |
| 035 | `035_recover_seal_checkout.sql` | 注文なしと確認した購入 ID を封鎖 | - | 実行済み（2026-12-20 に確認） |
| 036 | `036_admin_users.sql` | 管理者の名簿の表 | - | 2026-12-17 |
| 037 | `037_pr_agent.sql` | 広報部エージェントの表と DB 関数 | - | 移行計画書を参照 |
| 038 | `038_members.sql` | 会員の表・会員用の DB 関数 | `attempt_save_order` は 041・044 で作り直し | 2026-12-21 |
| 039 | `039_points_foundation.sql` | ポイントの古い基盤 | 041 に置き換え（新しい環境では流さない） | 流れていたが表は空 |
| 040 | `040_order_fulfillment_dates.sql` | 配達日・会場引渡日の履歴 | - | 2026-12-23 |
| 041 | `041_points.sql` | ポイントの表・DB 関数一式 | `attempt_reserve_v2`・`attempt_save_order` は 044 で作り直し | 2026-12-23 |
| 042 | `042_venue_points.sql` | 会場でのポイント付与 | 関数は 043 が上書き | 2026-12-23 |
| 043 | `043_venue_use.sql` | 会場でのポイント使用 | - | 2026-12-23 |
| 044 | `044_free_points_order.sql` | 全額ポイント払い（カードの請求 0 円の注文）を受け付ける | - | 2026-12-25 |
| 045 | `045_pickup_codes.sql` | イベント受け取りの引換番号（6 文字）を重複なく確保する表と DB 関数（サーバーのデプロイより先に流す） | - | 未実行 |
