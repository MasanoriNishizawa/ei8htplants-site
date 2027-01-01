# DD-06 — API仕様

## 配達日・会場引渡日（040 は 2026-12-23 に本番で実行済み）

管理者認証が必要。`GET /api/orders/{order_id}/fulfillment-date` は最新の記録 `current`（未登録なら null）と新しい版からの `history` を返す。各記録は `date`・`revision`・`recorded_at`・`recorded_by`・`reason` を含む。

`PUT /api/orders/{order_id}/fulfillment-date` は `date`（YYYY-MM-DD）、`expected_revision`（初回 0）、`operation_id`（UUID）、任意の `reason`（500 文字以内）を受け取り、認証された管理者 ID とともに DB に渡す。成功時は保存された 1 件を返す。未来日等は 400、不正な本文は 422、注文なしは 404、注文状態・版・操作 ID の競合は 409、DB 障害等は 503。同一操作の再送は同じ内容に限って受け付ける。返金の確認やポイント処理は行わない。

## ポイント（2026-12-23 追加）

ポイントの API は、購入（`POST /api/orders`）・注文のキャンセル（`POST /api/orders/{order_id}/cancel`）・会員のポイント API・管理者のポイント API・ポイントの設定 API・公開の状態（`GET /api/points/status`）。それぞれ下の「Orders」と「ポイントの API」に書いている。仕様は [FT-29 ポイント機能](../01_BD/features/18_ポイント機能.md)、DB は [DD-05](05_データベース詳細.md) の「ポイントの表（041）」。本番では、041 の SQL を流してサーバーを新しくし、スイッチを ON にするまで使われない。

## 受け取り方法と着払い通知（2026-12-15）

`POST /api/orders` は `delivery_method` に `standard`（省略時）・`combined`・`event` を受け付ける。`event` のときだけ `event_id` が必須。イベントは公開中かつ終了前であることを決済前に検証し、イベント名と英大文字・数字 6 文字の引換番号（読み間違えやすい 0・O・1・I・L は使わない。2026-12-25 に実装。本番には 2026-12-27 に出した。それ以前の注文は 16 文字。DB に登録して他の注文と重ならないようにする。045）を注文に保存する。引換番号を確保できないときは、在庫・ポイントの確保と決済より前に `503`（`detail` は文字列「注文の受付を確認できません。時間をおいてお試しください。」）を返し、お金・在庫・ポイントは動かない。リクエストの形と成功時の応答は変わらない。決済が成功したのに注文を保存できない場合などの管理者への緊急通知には、イベント受け取りのときだけ「受け取りイベント／引換番号」の行が入る（お客様には出ない）。`combined` と `event` は送料 0 円で、`expected_shipping_fee` が 0 以外なら 409。確認メールには選択した受け取り情報を記載する。

`POST /api/orders/{order_id}/cod-shipping-notification` は管理者認証が必要。本文は `{"fee": 送料の整数}`（0〜100000 円）。発送済み・配達完了の `combined` 注文にだけ通知し、成功時は更新後の注文を返す。通知済み・結果確認が必要な場合は 409、メール未設定は 503、送信結果が不明なら 502 とし、重複防止のため自動再送しない。

ベースURL（開発）: `http://localhost:8000/api`  
ベースURL（本番）: `https://<ドメイン>/api`

全リクエスト `Content-Type: application/json`（アップロードエンドポイントを除く）

---

## 共通エラーレスポンス形式

```json
{
  "detail": "エラーメッセージ"
}
```

| HTTPステータス | 原因 |
|---|---|
| 400 Bad Request | すでにキャンセル済みの予約に対してキャンセル操作を行った・予約受付が終わったイベント・未対応の都道府県・非公開の商品の注文 など |
| 401 Unauthorized | Bearerトークン未送信・形が違う・トークンが空（`Bearer ` だけ）・無効。`POST /api/reserve/webhook/resend` は、`RESEND_WEBHOOK_SECRET` を設定しているときに署名が正しくない・古い場合 |
| 403 Forbidden | （会員の API では、`detail` が辞書 `{"code": ..., "message": ...}`。`email_not_confirmed`・`admin_account`・`member_not_initialized`・`member_withdrawn`・`reauth_required`。「Members」の節を参照）ログインはできているが、管理者ではない（管理者の名簿 `admin_users` に登録がなく、`ADMIN_ALLOWED_EMAILS` の一覧にもない。一覧にあってもメールの確認が済んでいない場合も）。会員（購入者）のログインはここに当たる。管理者だけの API で起きる（本文は `Forbidden`）。ログインの有無で応答が変わる API（`optional_auth`）では 403 にせず、管理者でない人として公開のデータだけを返す。判定の詳しい決まりは下の「管理者の判定」 |
| 402 Payment Required | Square の決済に失敗した（`POST /api/orders`） |
| 404 Not Found | リソースが存在しない。`POST /api/orders/recover` は封鎖が確定した場合 `detail.code = checkout_sealed` を返す。 |
| 409 Conflict | WSセッションが満席・在庫不足・送料表が他の画面で変更された（`PUT /api/shipping/rates`）・商品の価格が購入画面の表示と違う（`POST /api/orders` の `detail` が辞書 `{"code": "price_changed", ...}`。2026-12-15）・注文の送料が購入画面の送料と違う（`POST /api/orders`。`detail` は辞書） |
| 422 Unprocessable Entity | Pydanticバリデーションエラー（型不一致・必須フィールド欠如・長さや数量の上限を超えた・管理者が入れる URL が `http://`・`https://` で始まらない等） |
| 429 Too Many Requests | 公開の書き込み API の送りすぎ。同じ送り元 IP から、お問い合わせ・WS予約・予約のキャンセル・注文はそれぞれの API ごとに 1 分間 5 回まで、AI チャットは 1 分間 10 回まで（下の「回数制限の送り元 IP」） |
| 500 Internal Server Error | Supabase接続エラー・メール設定不備・注文の保存の失敗（お支払いは完了）・予期しない例外（`サーバーでエラーが発生しました。時間をおいて再度お試しください。`）等 |
| 502 Bad Gateway | 決済サービス（Square）につながらない・応答が読めない・応答を待つ間に時間切れ（結果が分からない失敗は同じキーで 1 回再送してもなお失敗した場合）・Square の注文の作成に失敗した・注文の合計が合わない（`POST /api/orders`） |
| 503 Service Unavailable | AI チャットの設定（`GEMINI_API_KEY`）が無い・送料表を確認できない（送料の API・注文。2026-12-14）・イベント受け取りの引換番号を確保できない（`POST /api/orders` の `detail` は文字列「注文の受付を確認できません。時間をおいてお試しください。」。2026-12-25）・前回の注文の状況をいま確認できない（`POST /api/orders/recover` の `detail` が辞書 `{"code": "recover_unavailable", ...}`。2026-12-15）・管理者かどうかを確かめられない（ログインの確認先の Supabase Auth や、管理者の名簿 `admin_users` の検索の障害。管理者だけの API と、管理者の判定を使う公開の API で起きる。2026-12-17） |

**2026-10-22 からの変更（確定）**

- `GET /api/articles?all=true`・`GET /api/products?all=true` はログインが必要。ログインしていないときの `GET /api/articles/{id}`・`GET /api/products/{id}` は公開中のものだけ返す
- `GET /api/docs/tree`・`GET /api/docs/content` はログインが必要
- `POST /api/reserve/cancel` の応答は `{"ok": true}` だけ
- 存在しない ID を指定したときは `404` を返す
- お問い合わせ・WS予約・注文の入力に、長さや数量の上限を設ける。超えたときは `422`。値は次のとおり（各 API の節にも書いている）

| API | 上限 |
|---|---|
| `POST /api/orders` | 名前 1〜100 文字・電話 30・郵便番号 1〜10・都道府県 1〜10・市区町村 1〜100・番地 1〜200・建物名 200・備考 2,000・品目 1〜50・1品目の数量 1〜99・商品 ID 64・カードのトークン 1〜512 |
| `PATCH /api/orders/{id}` | 配送会社 50・追跡番号 100（`tracking_number`）・追跡番号のリスト 10 件まで・1 件 30 文字まで・英数字とハイフンだけ・送るリストは空欄を含めて 50 件まで（`tracking_numbers`） |
| `POST /api/reserve` | 名前 1〜100 文字・電話 30・備考 2,000・人数 1〜10・イベント ID と時間枠 ID 64・希望時間 100・言語 10・希望日は `YYYY-MM-DD` |
| `POST /api/reserve/cancel` | キャンセル ID 1〜64 文字 |
| `POST /api/contact` | 名前 1〜100 文字・本文 1〜5,000 文字 |
| `POST /api/contacts/{id}/reply` | 件名 1〜200 文字・本文 1〜20,000 文字 |
| `POST /api/chat` | 会話 1〜40 件・1件 1〜2,000 文字 |

### 管理者が入れる URL の形（2026-12-11 追加）

管理画面から保存する URL は、`javascript:` などの危険な形が公開ページのリンクや画像に入らないよう、`backend/app/utils/urls.py` の `normalize_url` で確かめる。合わない値は `422` を返し、保存しない。

- 前後の空白は取り除く。空文字・空白だけの値は、任意の項目では「未設定」（`null`）として受け付ける。必須の項目（`gallery.url`・`media_appearances.youtube_url`）では `422`
- 途中に空白・制御文字・バックスラッシュ（`\`）が入っていたら拒否する。全角スペースなど Unicode の空白・制御文字も対象
- `http://`・`https://` で始まり、ホスト名（サイトの名前の部分）があるものは受け付ける（大文字小文字は区別しない。`https://` だけ・`http://` だけは不可で `422`）
- 下の表で「相対パス可」の欄だけは、サイト内の `/` で始まるパスも受け付ける（`//` 始まりは不可）
- `javascript:`・`data:`・`ftp://` などは `422`

| API の項目 | 受け付ける形 |
|---|---|
| イベント（`POST`・`PUT /api/events`）の `official_url` | `http://`・`https://` だけ |
| 応募（`/api/event-applications`）の `official_url` | `http://`・`https://` だけ |
| 取扱店（`/api/stockists`）の `url` | `http://`・`https://` だけ |
| メディア掲載（`/api/media-appearances`）の `youtube_url` | `http://`・`https://` だけ |
| コラボ（`/api/collaborations`）の `video_url` | `http://`・`https://` だけ |
| ギャラリー（`/api/gallery`）の `url` | `http://`・`https://`、または `/` で始まる相対パス可 |
| コラボ（`/api/collaborations`）の `image_url` | `http://`・`https://`、または `/` で始まる相対パス可 |

### 管理者の判定（2026-12-17 に変更）

会員（購入者）も同じログイン基盤（Supabase Auth）を使うため、ログインできただけでは管理者として扱わない。管理者になれるのは、次のどちらかに当てはまる人だけ。

- 管理者の名簿（DB の `admin_users` 表）にユーザー ID が登録されている人
- 環境変数 `ADMIN_ALLOWED_EMAILS`（カンマ区切り。大文字小文字・前後の空白は無視）にメールアドレスが載っていて、そのメールの確認が済んでいる人（これまでの運用との互換のための経路）

以前は「`ADMIN_ALLOWED_EMAILS` が未設定ならログインできる人は全員管理者」だったが、これをやめた。未設定・空・有効な項目が 0 件（`,` だけなど）のときは、誰も許可リストでは通らない（名簿に登録のある人だけが通る）。

| 状況 | 管理者だけの API | `optional_auth` を使う API（イベント・記事・チャット Q&A など、公開と管理画面で共用） |
|---|---|---|
| ヘッダーなし | `401` | 未ログインとして公開のデータだけ返す |
| トークンが空・無効・期限切れ | `401` | `401` |
| 有効なトークンだが管理者ではない（会員など） | `403` | 管理者でない人として公開のデータだけ返す（`403` にはしない） |
| 管理者 | 通常どおり | 非公開のデータも返す |
| 認証基盤や `admin_users` の検索の障害 | `503`（管理情報は返さない） | `503`（非公開のデータは返さない） |

許可リストで通る人は `admin_users` を見ないので、`admin_users` の障害の影響を受けない。バックエンドの動きは [DD-04](04_バックエンドロジック.md) の 31 章を参照。

### ID の形が違うとき・存在しないとき（2026-10-23 追加）

URL や入力の ID が UUID の形でない文字（例 `abc`）のとき、それまではデータベースがエラーを返して `500` になっていた。今は「見つからない」と同じ扱いにする（`backend/app/db_utils.py` の `execute_or_404` など）。

| API | ID が UUID の形でない | 存在しない UUID |
|---|---|---|
| `GET /api/events/{id}/sessions` | `404`（`イベントが見つかりません`） | `200` で `[]` |
| `GET /api/events/{id}/sessions?date=…` で date が `YYYY-MM-DD` の形でない | `400`（`日付の形が正しくありません`） | — |
| `PUT /api/events/{id}`・`PUT /api/events/{id}/finances`・`PUT /api/events/{id}/sessions`・`PATCH /api/events/{id}/page`・`PUT /api/events/{id}/admin-info` | `404` | `404`（`イベントが見つかりません`） |
| `DELETE /api/events/{id}`・`GET /api/events/{id}/finances`・`GET /api/events/{id}/admin-info` | `404` | 従来どおり（DELETE は `{"ok": true}`、GET は空の値） |
| 管理用の `PATCH`・`DELETE`（collaborations・pot-artists・media-appearances・price-calc-entries・chat-qa・gallery・stockists・articles・products（`/stock` も）・contacts・orders・reserves） | `404` | PATCH は `404`。DELETE は従来どおり `{"ok": true}`（[課題表](../03_PM/04_課題・リスク管理表.md) の I-12） |
| `GET /api/reserves?event_id=…` | `404`（`イベントが見つかりません`） | `200` で `[]` |
| `POST /api/orders` のカートの `product_id` | `404`（`商品が見つかりません`） | `404`（同じ） |
| `POST /api/reserve/walkin` の `event_id`・`session_id` | `400`（`イベントまたは時間枠が正しくありません`） | `400`（同じ） |

### 回数制限の送り元 IP（2026-10-23 変更）

公開の書き込み API は、送り元の IP ごとに回数を数え、超えたら `429`（`送信回数の上限に達しました。しばらく待ってから再試行してください。`）を返す（`backend/app/rate_limit.py`）。お問い合わせ（`POST /api/contact`）・WS予約（`POST /api/reserve`）・予約のキャンセル（`POST /api/reserve/cancel`）・注文（`POST /api/orders`）・再入荷通知の登録と確認（`POST /api/restock-subscriptions`・`POST /api/restock-subscriptions/confirm`。2 つで 1 つの数え方を共有。2026-12-06 追加）はそれぞれの API ごとに 1 分間 5 回まで、AI チャット（`POST /api/chat`）は 1 分間 10 回まで。本番は Cloudflare → Render の中継を通るため、送り元の IP は `client_ip()` で次の順に決める。

1. `CF-Connecting-IP`（Cloudflare が付ける、利用者の IP）
2. `X-Forwarded-For` の**右端**（Render の中継が付け足す「接続してきた相手」の IP）。先頭は利用者が自由に書けるので使わない
3. 接続してきた相手の IP（ローカルで動かすときやテスト）

- それまでは接続してきた相手（中継）の IP で数えていたため、全員が同じ IP として数えられ、ほかの人の送信で正しい利用者が `429` になるおそれがあった
- IP は 64 文字までに切ってから数える。覚えておく IP は最大 1 万件で、超えたら古いものから捨てる（でたらめな値を大量に送られてメモリを使い切らないため）
- Cloudflare を通さずに Render の URL へ直接送られたときは、`CF-Connecting-IP` を利用者が書けるので、制限をすり抜けられる（[課題表](../03_PM/04_課題・リスク管理表.md) の I-19）
- 数はサーバーのメモリにだけ持つ（再起動で消える）

### サーバーの文言を変えるときの注意（2026-10-23 追加）

画面は、次のサーバーの説明（`detail`）の文字を見て、利用者への案内を出し分けている。文言を変えるときは画面も合わせて直す（[DD-07](07_エラーハンドリング.md) の「サーバーの文言に合わせて出し分けている箇所」）。

- `POST /api/reserve` の `400` の4種: `このイベントの予約受付は終了しています`・`この日の予約受付は終了しています`・`予約日がイベントの開催期間外です`・`ワークショップの時間枠が正しくありません`（画面 `pages/reserve/Reserve.tsx`）
  - 2026-11-13 に5種を足した: `この日はワークショップを実施していません`・`この時間枠は選んだ日には使えません`・`時間枠を選んでください`・`予約日を選んでください`・`このワークショップは予約不要です。当日会場へお越しください。`。見分ける文言の一覧は今は `lib/reserve/errorMessage.ts` にある
- `POST /api/orders` の `500`「…お支払いは完了しています…」と `502`「決済の結果を確認できませんでした…」（画面 `pages/shop/Checkout.tsx`。取り違えると二重払いにつながる）

---

## Admin（管理者の確認。2026-12-17 追加）

### GET /api/admin/me

いまのログインが管理者かどうかを確かめる。管理画面が、ログインしたあとに中身を表示してよいかを判断するために呼ぶ。

**認証**: Bearer JWT 必須（管理者のみ）

**レスポンス `200`**: `{"ok": true}`（メールアドレスなどの個人情報は返さない）

| ステータス | 意味 | 管理画面の動き |
|---|---|---|
| `200` | 管理者 | 管理画面を表示する |
| `401` | トークンが無い・形が違う・空、または Supabase が無効・期限切れと答えた（401・403、または無効を示すコード） | 「ログインの有効期限が切れました。もう一度ログインしてください。」と出してログイン画面に戻す |
| `403` | ログインはできているが管理者ではない（会員など） | 「このアカウントには管理画面の権限がありません。」と出してログイン画面に戻す |
| `503` | 認証基盤や管理者の名簿の障害で確かめられない（タイムアウト・混雑（429）・サーバーの不具合（5xx）・無効と決めつけられない 4xx も含む。詳しい分け方は [DD-04](04_バックエンドロジック.md) の 31 章） | 「確認できませんでした。時間をおいてもう一度お試しください。」と「もう一度確認する」「ログアウト」を出す |

---

## Upload

### POST /api/upload

画像ファイルを Supabase Storage にアップロードし、公開URLを返す。

**認証**: Bearer JWT 必須

**リクエスト**: `multipart/form-data`

| フィールド | 型 | 説明 |
|---|---|---|
| `file` | File | アップロードするファイル |

**制約**

| 項目 | 値 |
|---|---|
| 許可 MIME タイプ | `image/jpeg`, `image/png`, `image/webp`, `image/gif` |
| 最大ファイルサイズ | 10MB |
| ファイル名 | `{uuid}.{拡張子}` で保存。拡張子は申告された種類（Content-Type）から決める（元のファイル名は使わない） |
| 中身の確認 | ファイルの先頭のバイトが、申告された種類のものかを確かめる（違えば `400`「ファイルの中身が形式と一致しません」） |
| 自動の縮小（2026-12-25 追加） | 保存の前に、長辺 2400px 超なら 2400px に縮小し、EXIF を消し、JPEG・WebP は品質 85 で圧縮する（形式は変えない。GIF は触らない）。保存される画像は、送った画像より小さいことがある。縦 × 横が JPEG 8000 万（プログレッシブ・CMYK は 3000 万）・PNG 2500 万・WebP 1000 万ピクセルを超えると `400`。保存した画像は、中身に合った Content-Type と `Cache-Control: max-age=31536000` で配信される。詳しくは [DD-04](04_バックエンドロジック.md) 16章 |

保存先のバケット（`images`）は、プロセスで最初のアップロードのときに「無ければ作る」を呼び、作れた・「already exists」「duplicate」で既にあると分かったら、以後は呼ばない。それ以外の失敗のときは、次のアップロードでもう一度確かめる（2026-10-22 変更。[DD-04](04_バックエンドロジック.md) 16章）。

**レスポンス `200`**

```json
{
  "url": "https://xxxx.supabase.co/storage/v1/object/public/images/abcd-1234.jpg"
}
```

**エラー**

| ステータス | 原因 |
|---|---|
| `400` | 許可されていない MIME タイプ・ファイルサイズが 10MB 超・中身が申告と違う・画像のピクセル数が多すぎる（「画像が大きすぎます…」） |
| `401` | Bearerトークン未送信または無効 |

---

### POST /api/upload/video

動画ファイルを Supabase Storage `videos` バケットにアップロードし、公開URLを返す。

**認証**: Bearer JWT 必須

**リクエスト**: `multipart/form-data`

| フィールド | 型 | 説明 |
|---|---|---|
| `file` | File | アップロードするファイル |

**制約**

| 項目 | 値 |
|---|---|
| 許可 MIME タイプ | `video/mp4`, `video/quicktime`, `video/webm`, `video/x-m4v` |
| 最大ファイルサイズ | 500MB |
| ファイル名 | `{uuid}.{拡張子}` で保存（拡張子は Content-Type から） |
| 中身の確認・バケットの確認 | 画像と同じ（バケットは `videos`） |

**レスポンス `200`**

```json
{ "url": "https://xxxx.supabase.co/storage/v1/object/public/videos/abcd-1234.mp4" }
```

---

## Events

### GET /api/events

イベント一覧取得。

**クエリパラメータ**

| パラメータ | 型 | デフォルト | 説明 |
|---|---|---|---|
| `past` | boolean | `false` | `true`で過去イベント、`false`で開催予定 |

**レスポンス `200`**

```json
[
  {
    "id": "uuid",
    "name": "イベント名",
    "start_date": "2024-10-01",
    "end_date": "2024-10-02",
    "time": "11:00〜17:00",
    "location": "会場名",
    "booth_number": "A-01",
    "address": "東京都...",
    "official_url": "https://example.com",
    "brands": ["ei8ht plants", "Habitat Oides"],
    "has_workshop": true,
    "ws_requires_reservation": true,
    "ws_dates": null,
    "is_past": false,
    "display_order": 0,
    "images": [
      { "id": "uuid", "url": "https://...", "display_order": 0 }
    ]
  }
]
```

- **公開／非公開（2026-12-11 追加）**: 各イベントに `is_published`（公開なら `true`、非公開なら `false`）が付く。ログインなし（公開サイト）には、非公開のイベントを返さない。管理者としてログインして呼ぶと、非公開も含めた全件を返す（管理画面のイベント一覧）。データベースに 028 を実行する前や、値が無い古い行は公開として扱う
- 管理者専用の管理情報（`admin_info`。搬入・宿泊・出店料・出店要項など）は応答に含めない（2026-10-16 修正。それ以前は誰でも見られる応答に含まれていた）。管理情報は認証が必要な `GET /api/events/{event_id}/admin-info` で取得する
- 2026-10-16 対策済み（017 の実行で完了）: 以前は FastAPI の応答から除いていても、events テーブルに管理情報の列があったため、Supabase に直接問い合わせると読める状態だった。管理情報は未ログインでは読めない専用テーブル `event_admin_info` に移した（events の古い `admin_info` 列は 017 マイグレーションで削除する。[データベース詳細](05_データベース詳細.md) の event_admin_info の節を参照）。017 を実行するまでは古い列が残るため、応答から `admin_info` を取り除く処理はそのまま残している。017 を実行するまでは events の `admin_info` 列に古い管理情報が残り、未ログインでも Supabase に直接問い合わせると読める。対策が完了するのは 017 の実行後

---

### GET /api/events/{event_id}

イベント単件取得。

**パスパラメータ**: `event_id`（URL スラッグか UUID。スラッグで先に探し、無ければ UUID で探す）

**レスポンス `200`**: 上記配列の要素1件（一覧と同じく `admin_info` は含めない）  
**レスポンス `404`**: `{"detail": "Not Found"}`。2026-12-11 から、非公開のイベントは、管理者としてログインしていないと `404`（`イベントが見つかりません`）になる

この取得処理は POST `/api/events`・PUT `/api/events/{event_id}`・PATCH `/api/events/{event_id}/page` の応答を作るときにも使われるため、それらの応答にも `admin_info` は含まれない。

---

### POST /api/events

イベント作成。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "name": "イベント名",              // required
  "slug": "plant-market-2026",      // optional（URL スラッグ。空文字は null として保存）
  "start_date": "2024-10-01",       // required, "YYYY-MM-DD"
  "location": "会場名",             // required
  "end_date": "2024-10-02",         // optional
  "time": "11:00〜17:00",           // optional
  "booth_number": "A-01",           // optional
  "address": "東京都...",            // optional
  "official_url": "https://...",    // optional
  "brands": ["ei8ht plants"],       // optional, default []
  "has_workshop": true,             // optional, default false
  "ws_requires_reservation": true,  // optional, default true
  "daily_times": {"2026-10-24": "10:00〜17:00"}, // optional（日ごとの開催時間）
  "ws_dates": ["2026-10-24"],       // optional, default null（ワークショップの実施日。2026-11-13 追加）
  "is_published": true,             // optional（公開するか。省略すると公開。false で非公開。2026-12-11 追加）
  "sessions": [                     // optional, default null（時間枠。送れば本体と1回で保存する。2026-11-13 追加）
    { "id": "uuid", "time_label": "10:00〜11:00", "max_participants": 4, "session_date": "2026-10-24" }
  ],
  "image_urls": ["https://..."]     // optional, default []
}
```

**レスポンス `200`**: 作成後のイベント（imagesを含む）

**`is_published`（公開／非公開。2026-12-11 追加）**: `false` を送ると、非公開のイベントとして作る。省略または `true` なら公開。日程の保存のあとに別に書き込む。PUT では、送ったときだけ公開状態を変え、省略すると今の状態のまま（古い画面が保存しても、非公開が公開に戻らない）。

**`ws_dates`（ワークショップの実施日。2026-11-13 追加）**

- `null` は「開催期間の全日程で実施」（今までと同じ）。配列なら、その日だけワークショップを行う
- 効くのは `has_workshop` が true で、複数日（`end_date` が `start_date` より後）のイベントだけ。それ以外のイベントでは、送られた値に関係なく `null` にそろえて保存する
- 保存する前に次を確かめ、合わなければ `422` を返して何も保存しない（`_normalize_ws_dates`）

| detail | いつ |
|---|---|
| `実施日を1日以上選んでください` | 空の配列 `[]` |
| `ワークショップの実施日の形が正しくありません（YYYY-MM-DD）` | 文字列でない・`YYYY-MM-DD` の形でない・暦に無い日（`2026-02-30` など） |
| `ワークショップの実施日が開催期間の外です` | `start_date`〜`end_date` の外の日がある。開催期間を縮めて外れた日も、サーバーは黙って外さずに `422` にする（管理画面が先に外してから送る） |
| `ワークショップの実施日が重なっています` | 同じ日が2回以上ある |

- 開催期間のすべての日を選んだ配列も `null` にはまとめない（時間枠を日ごとに設定する設定のまま保存する）
- 日付の順に並べ替えて保存する
- `PUT /api/events/{event_id}` も同じ。こちらは、この確かめをイベントがあるかを確かめる（`404`）より先に行う

**`sessions`（時間枠をまとめて保存。2026-11-13 追加）**

- 送ったとき: イベント本体と時間枠を、DB の関数 `save_event_schedule` で1つのトランザクションで保存する（[DD-05](05_データベース詳細.md) の「日程の保存」）。既存の予約は、同じ時間・同じ日の新しい枠へ付け替える。どこかで失敗したら、本体・時間枠・付け替えのどれも残らない
- 省いたとき（`null`）: 作成（POST）では、今までどおりイベント本体だけを保存する。更新（PUT）では下の「PUT /api/events/{event_id}」のとおり、時間枠は変えないが、必ず同じ関数を通して予約を確かめる
- 各枠の形と、日付の決まり（`422`）は下の `PUT /api/events/{event_id}/sessions` と同じ。保存後のイベントの `ws_dates` に合うかを、関数を呼ぶ前に確かめる
- 画像（`image_urls`）は、このトランザクションのあとに別に保存する（トランザクションの外。画像の保存だけが失敗したときは、本体と時間枠は保存済みのままエラーになる）
- **制限（将来の改善候補。今回は直していない）**: 上のとおり画像の保存が関数の外にあるため、新規作成で関数が成功したあとに画像の保存が失敗すると、イベントは作られたままエラーの応答になる。URL スラッグの無いイベントをそのまま送り直すと、同じイベントが2件できる（前からある問題）
- 管理画面のイベント登録は、2026-11-13 から本体と時間枠をこの1回で保存する（それまでは本体の保存のあとに `PUT /sessions` を別に呼んでいた）

**レスポンス `409`**（予約の行き先が無くなるとき。予約の入っている日時の枠を消した・時間の表示を変えた、その日を実施日から外した、開催期間を縮めた、ワークショップをなしにした、など）。何も保存しない。更新（PUT）では `sessions` を送らなくても起きる。

```json
{
  "detail": "予約が入っている日時を変更・削除しようとしています。先に予約をキャンセルするか、別の日時へ変更してください。",
  "conflicts": [
    { "date": "2026-07-02", "time_label": "11:00〜12:00", "count": 1, "participants": 2 }
  ]
}
```

| 項目 | 中身 |
|---|---|
| `date` | 予約日（`YYYY-MM-DD`。予約日の無い古い予約は `null`） |
| `time_label` | 予約していた枠の時間の表示。時間の指定の無い予約（その日に枠が無かった予約）では `null` |
| `count` | その日時の予約の件数（キャンセルを除く） |
| `participants` | その日時の予約の人数の合計 |

- 一覧は日時ごとにまとめ、日付・時間の表示の順に並ぶ（`null` は先）。DB の例外の中身を読めなかったときは `conflicts` が空の配列になる（409 は返す）
- 確かめるのはキャンセル以外の予約すべて。保存前から実施日でなかった古い予約（前からある食い違ったデータ）は、日付では止めない

`is_past` は送らない（2026-10-22 に削除。過去かどうかは取得のたびに日付から決める）。

---

### PUT /api/events/{event_id}

イベント更新。画像を全置換。

**認証**: Bearer JWT 必須

**リクエストボディ**: POST と同形式  
**レスポンス `200`**: 更新後のイベント

**2026-11-13 変更**

- `sessions` があってもなくても、必ず DB の関数 `save_event_schedule` を通して保存する（日程を変えたときに、予約の確認と付け替えを抜かさないため）
  - `sessions` を送ったとき: その一覧で時間枠を保存する
  - `sessions` を省いたとき: 今の時間枠をそのまま入力として扱い、実施日との食い違いと予約の確認だけを行う。実施日や開催期間を変えて、今の枠の日付が合わなくなるときは `422`「時間枠の日付がワークショップの実施日と合わなくなります。時間枠も一緒に保存してください」
- `ws_dates` の項目を本文から省いたとき（古い画面など）は、今の `ws_dates` を残す（`null` を送ったときは全日程にする）
- 確かめの `422`（空の `ws_dates`・開催期間の外の日など）は、関数の中でも保存後の値で確かめ直す。文言は関数のものをそのまま返す
- ID が UUID の形でなければ `404`
- 予約の行き先が無くなるときは、上の `POST /api/events` の「レスポンス `409`」と同じ形の `409`

---

### DELETE /api/events/{event_id}

イベント削除。`event_images` はカスケード削除。

**認証**: Bearer JWT 必須

**レスポンス `200`**: `{"ok": true}`

---

### GET /api/events/finances

全イベントの収支データ一括取得。

**認証**: Bearer JWT 必須

**レスポンス `200`**: 下記オブジェクトの配列（収支登録済みイベントのみ）

---

### GET /api/events/{event_id}/finances

イベント単件の収支データ取得。未登録の場合はデフォルト値を返す。

**認証**: Bearer JWT 必須

**レスポンス `200`**

```json
{
  "id": "uuid",
  "event_id": "uuid",
  "sales": 150000,
  "booth_fee": 20000,
  "distance": 80,
  "gas_price": 170,
  "expressway_toll": 3000,
  "accommodation": 0,
  "ws_participants": 10,
  "payment_flag": true,
  "other_expenses": 5000,
  "other_expenses_note": "消耗品",
  "notes": "備考",
  "updated_at": "2024-10-01T10:00:00+09:00"
}
```

---

### PUT /api/events/{event_id}/finances

イベントの収支データを登録・更新（upsert）。

**認証**: Bearer JWT 必須

**リクエストボディ**: `GET` レスポンスから `id`, `event_id`, `updated_at` を除いた形式

**レスポンス `200`**: upsert後のレコード

---

### GET /api/events/{event_id}/sessions

イベントに紐付くWSセッション一覧と各セッションの予約数を取得。

**クエリパラメータ**

| パラメータ | 型 | デフォルト | 説明 |
|---|---|---|---|
| `date` | string (YYYY-MM-DD) | なし | 指定すると該当日の予約数のみを `reserved_count` に反映する。複数日イベントで日付ごとの空き枠を表示する際に使用。省略時は全日合計。`YYYY-MM-DD` の形でなければ `400`（2026-10-23） |

**非公開のイベント（2026-12-11 追加）**: 管理者としてログインしていないとき、非公開のイベントの枠は `[]` を返す（予約画面に枠が出ない）。管理者には、公開状態に関係なく返す。

**`date` を付けたときの絞り込み（2026-11-13 追加）**

- その日がワークショップを実施しない日なら `[]` を返す。実施しない日は、イベントが無い・`has_workshop` が false・開催期間の外・`ws_dates` があってその中に無い日
- 実施する日なら、全日程で共通の枠（`session_date` が `null`）と、その日だけの枠（`session_date` がその日）だけを返す。ほかの日だけの枠は返さない
- `date` を付けないときは、今までどおり全部の枠を返す（管理画面のイベント登録が、共通の枠と日ごとの枠に分けるのに使う）

`event_id` が UUID の形でなければ `404`（2026-10-23）。存在しない UUID なら `[]`。

**レスポンス `200`**

```json
[
  {
    "id": "uuid",
    "event_id": "uuid",
    "time_label": "10:00〜11:30",
    "max_participants": 8,
    "reserved_count": 3,
    "display_order": 0,
    "session_date": null
  }
]
```

`display_order` 昇順。セッションが未登録の場合は空配列 `[]`。`session_date`（2026-11-13 追加）は、その枠を使う日（`null` なら全日程で共通の枠）。023 の前に作った枠でも `null` を入れて返す。

`reserved_count` はライブ計算値（毎回DBから集計）。`ws_sessions.reserved_count` カラムのデノーマライズ値を使わず、`workshop_reservations` の `participants` 合計で算出する。`session_id` が無効な予約は `preferred_time` 文字列でフォールバック照合する。2026-11-13 から、この照合は「時間の表示と日付の組」で行う。予約の希望日（`preferred_date`）の日だけの枠にまず当てはめ、無ければ全日程で共通の枠に当てはめる（日ごとの枠で同じ時間の表示があっても、別の日の予約を数えないため）。

---

### PATCH /api/events/{event_id}/page

イベント専用サイトのコンテンツを更新。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "page_content": {
    "hero": { "image_url": "https://...", "tagline": "...", "subtitle": "..." },
    "venue": { "address": "...", "access": "...", "map_url": "..." },
    "concept": "テキスト",
    "lineup": [{ "title": "...", "description": "...", "image_url": "..." }],
    "workshop": { "title": "...", "description": "...", "note": "..." },
    "guests": [{ "name": "...", "role": "...", "bio": "...", "image_url": "...", "instagram_url": "..." }],
    "archive": { "enabled": true, "title": "...", "message": "...", "gallery": ["url1"] }
  }
}
```

**レスポンス `200`**: 更新後のイベント（imagesを含む）

---

### GET /api/events/admin-info/dashboard

管理画面のダッシュボード（「出店料の支払い」「今後の搬入予定」）用に、イベントごとの管理情報をまとめて返す（2026-10-21 追加）。

**認証**: Bearer JWT 必須

**対象のイベント**（今日は日本時間）

- 終了日（無ければ開始日）が今日以降のイベント全部
- 終了済みでも、出店料が未払い（`booth_fee_paid` が false）で、出店料（0・空以外）か支払い期限が入っているイベント

**並び順**: 開始日の昇順

**レスポンス `200`**

```json
{
  "items": [
    {
      "event_id": "uuid",
      "name": "秋の植物市",
      "start_date": "2026-10-24",
      "end_date": "2026-10-25",
      "location": "代々木公園",
      "carry_in_time": "2026-10-24T08:00",
      "carry_in_end_time": "09:00",
      "carry_out_time": "2026-10-25T17:00",
      "carry_out_end_time": null,
      "hotel_name": null,
      "booth_fee": 14000,
      "booth_fee_pay_method": "事前振込",
      "booth_fee_due": "2026-10-18",
      "booth_fee_paid": false
    }
  ]
}
```

- `carry_in_end_time`・`carry_out_end_time`（2026-12-20 追加）は搬入・搬出の終了時刻（"HH:MM"。開始と同じ日）。終了を決めていなければ `null`
- 管理情報（`event_admin_info`）が無いイベントは、管理情報の項目がすべて `null`、`booth_fee_paid` は `false`
- 「出店料の支払い」「今後の搬入予定」への振り分けと並べ替えは画面側で行う（[DD-03](03_フロントエンドロジック.md) 22節）
- `/api/events/{event_id}/...` より前に登録している（`admin-info` をイベントの ID と取り違えないため）

**エラー**

| ステータス | 原因 |
|---|---|
| `401` | Bearer トークン未送信または無効 |
| `500` | 読み取りエラー（`{"detail": "ダッシュボードの管理情報の取得に失敗しました"}`） |

---

### GET /api/events/{event_id}/admin-info

イベントの管理情報（搬入・搬出時間、宿泊ホテル、出店料、出店要項など）を取得する。

**認証**: Bearer JWT 必須

**パスパラメータ**: `event_id` (UUID)

**レスポンス `200`**

```json
{
  "carry_in_time": "2026-10-24T09:00",
  "carry_in_end_time": "10:00",
  "carry_out_time": "2026-10-24T17:00",
  "carry_out_end_time": "18:00",
  "hotel_name": "〇〇ホテル",
  "hotel_fee": 12000,
  "booth_fee": 30000,
  "booth_fee_pay_method": "事前振込",
  "booth_fee_due": "2026-10-01",
  "booth_fee_paid": false,
  "booth_size": "3m×3m",
  "notes": "注意事項メモ",
  "guidelines_text": "主催者から届いた出店要項の本文",
  "guidelines_image_urls": ["https://.../guideline1.jpg"]
}
```

管理情報は専用テーブル `event_admin_info` から読み出す（2026-10-16 変更。それ以前は events テーブルの `admin_info` 列から読んでいた）。管理情報が未登録の場合（このイベントの行がない場合）は空オブジェクト `{}` を返す。保存されている内容をそのまま返すため、出店要項の項目（2026-10-16 追加）がなかった頃に保存した管理情報では `guidelines_text`・`guidelines_image_urls` が応答に含まれない。

**エラー**

| ステータス | 原因 |
|---|---|
| `401` | Bearer トークン未送信または無効 |
| `500` | Supabase 取得エラー |

---

### PUT /api/events/{event_id}/admin-info

イベントの管理情報を保存する。専用テーブル `event_admin_info` に1イベント1行で保存する（このイベントの行がすでにあれば上書き、なければ新しく作る）。保存時に `updated_at`（最終更新日時）も書き込む（2026-10-16 変更。それ以前は events テーブルの `admin_info` 列に上書き保存していた）。

処理の順番:
1. events テーブルに指定したイベントがあるか確かめる。なければ `404` を返して何も保存しない
2. `event_admin_info` に管理情報を保存する

送受信する項目（リクエスト・レスポンスの形）は変更前と同じ。

**認証**: Bearer JWT 必須

**パスパラメータ**: `event_id` (UUID)

**リクエストボディ**（`AdminInfoBody` スキーマ。全フィールド任意）

```json
{
  "carry_in_time": "2026-10-24T09:00",
  "carry_in_end_time": "10:00",
  "carry_out_time": "2026-10-24T17:00",
  "carry_out_end_time": "18:00",
  "hotel_name": "〇〇ホテル",
  "hotel_fee": 12000,
  "booth_fee": 30000,
  "booth_fee_pay_method": "事前振込",
  "booth_fee_due": "2026-10-01",
  "booth_fee_paid": false,
  "notes": "注意事項メモ",
  "guidelines_text": "主催者から届いた出店要項の本文",
  "guidelines_image_urls": ["https://.../guideline1.jpg", "https://.../guideline2.png"]
}
```

| フィールド | 型 | 説明 |
|---|---|---|
| `carry_in_time` | string \| null | 搬入の開始日時（例: "2026-10-24T09:00"） |
| `carry_in_end_time` | string \| null | 搬入の終了時刻（例: "10:00"。開始と同じ日。任意。2026-12-20 追加） |
| `carry_out_time` | string \| null | 搬出の開始日時 |
| `carry_out_end_time` | string \| null | 搬出の終了時刻（例: "18:00"。開始と同じ日。任意。2026-12-20 追加） |
| `hotel_name` | string \| null | 宿泊ホテル名 |
| `hotel_fee` | integer \| null | 宿泊料金（円） |
| `booth_fee` | integer \| null | 出店料（円） |
| `booth_fee_pay_method` | string \| null | 支払い方法（"当日現金" / "事前振込" / "その他"） |
| `booth_fee_due` | string \| null | 支払い期限（例: "2026-10-01"） |
| `booth_fee_paid` | boolean | 支払い済みフラグ（デフォルト: false） |
| `booth_size` | string \| null | ブースサイズ（例: "3m×3m"。2026-12-11 追加。省略・空は未入力） |
| `notes` | string \| null | 備考・メモ |
| `guidelines_text` | string \| null | 出店要項の文章（2026-10-16 追加） |
| `guidelines_image_urls` | string[] | 出店要項の画像 URL の一覧。アップロードした順（2026-10-16 追加。省略時は空の一覧 `[]`） |

**レスポンス `200`**: `{"ok": true}`

**エラー**

| ステータス | 原因 |
|---|---|
| `401` | Bearer トークン未送信または無効 |
| `404` | 指定した `event_id` のイベントが events テーブルに存在しない |
| `422` | Pydantic バリデーションエラー。搬入・搬出の終了時刻については、下の「終了時刻の確認」に当てはまるときも `422` |

**終了時刻の確認**（2026-12-20 追加。`carry_in_end_time`・`carry_out_end_time` は搬入・搬出それぞれ同じ決まり）:

- 空文字は未入力として扱い、`null` にそろえて保存する
- 半角の "HH:MM"（00:00〜23:59）でなければ `422`。秒がついた "HH:MM:SS" は "HH:MM" にそろえて保存する
- 終了があるのに、開始の日時（`carry_in_time`・`carry_out_time`）が無い・形式が違う・実在しない日時（例: 2026-02-30）なら `422`
- 終了が開始の時刻と同じか、それより前なら `422`（終了は開始と同じ日の時刻として比べる）
- 終了が無いときは、これらの確認をしない（従来どおり開始だけ保存できる）
| `500` | Supabase 保存エラー |

---

### PUT /api/events/{event_id}/sessions

イベントのWSセッションを全置換。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "sessions": [
    { "time_label": "10:00〜11:30", "max_participants": 8 },
    { "time_label": "13:00〜14:30", "max_participants": 8 }
  ]
}
```

`display_order` はリスト順に 0, 1, 2... を付与。（それまでこの節には「既存セッションを全削除して再挿入」と書いていたが、今のコードは下のとおり突き合わせて保存する。2026-11-13 に直した）

2026-11-13 補足:

- 各枠には `id`（既存の枠の ID。任意）と `session_date`（その枠を使う日。任意。空文字は `null` とみなす）も送れる。例: `{ "id": "uuid", "time_label": "10:00〜11:00", "max_participants": 4, "session_date": "2026-11-03" }`
- 実際は全部を消して入れ直すのではなく、既存の枠と突き合わせて更新・追加し、送られなかった枠だけを消す。突き合わせは、送られた `id` が既存の枠にあればその枠、無ければ「`time_label` と `session_date` の組」が同じ枠（日ごとの枠で同じ時間の表示があっても取り違えない）
- 保存の前に、`session_date` がイベントの実施日の設定に合うかを確かめ、合わなければ `422` を返して何も書き込まない（`_check_session_dates`）。イベントが無ければ `404`
- 保存は、イベントの保存（`sessions` 付き）と同じ DB の関数 `save_event_schedule` で行う（イベント本体は変えない）。既存の予約の付け替えも同じで、移し先の無い予約があれば何も保存せずに `409`（本文は上の `POST /api/events` の「レスポンス `409`」と同じ形）

| detail | いつ |
|---|---|
| `このイベントは全日程でワークショップを実施するため、時間枠に日付は指定できません` | イベントの `ws_dates` が効いていない（全日程で実施）のに、`session_date` のある枠がある |
| `時間枠ごとに実施日を指定してください` | イベントに `ws_dates` があるのに、`session_date` が `null` の枠がある（実施日のあるイベントでは全日程で共通の枠は使わない） |
| `時間枠の日付がワークショップの実施日ではありません` | `session_date` が `ws_dates` のどれでもない |

- 管理画面のイベント登録は、2026-11-13 からこの API を使わず、`POST`・`PUT /api/events` の `sessions` で1回で保存する

**レスポンス `200`**: 作成後のセッション配列

---

## Event Applications（イベントの応募一覧。2026-12-11 追加）

管理画面の「応募一覧」([PG-A25](../01_BD/pages/admin/25_EventApplications.md)) が使う API。**どれも管理者のログイン（Bearer JWT）が必要**で、ログインなしは `401`。公開サイトからは使えない。テーブルは [DD-05](05_データベース詳細.md) の `event_applications`。

状態（`status`）は `applied`（応募中）・`accepted`（出店確定）・`rejected`（落選）の3つ。

### GET /api/event-applications

応募の一覧を、開始日の新しい順で返す。

**クエリパラメータ**: `status`（任意。`applied`・`accepted`・`rejected` のどれか。省略で全件）。ほかの値は `400`（`status は applied・accepted・rejected のどれかにしてください`）。

**レスポンス `200`**: 応募の配列

```json
[
  {
    "id": "uuid",
    "name": "春のグリーンフェスタ",
    "start_date": "2027-03-20",
    "end_date": "2027-03-21",
    "time": "10:00〜17:00",
    "location": "大阪城公園",
    "address": "大阪府大阪市中央区大阪城1-1",
    "booth_fee": 15000,
    "booth_size": "3m×3m",
    "brands": ["ei8ht plants"],
    "official_url": "https://example.com",
    "apply_deadline": "2026-12-20",
    "result_date": null,
    "notes": null,
    "status": "applied",
    "event_id": null,
    "created_at": "2026-12-11T00:00:00+00:00",
    "updated_at": "2026-12-11T00:00:00+00:00"
  }
]
```

---

### POST /api/event-applications

応募を登録する。状態は `applied`（応募中）になる。

**リクエストボディ**

```json
{
  "name": "春のグリーンフェスタ",      // required（1文字以上）
  "start_date": "2027-03-20",          // required, "YYYY-MM-DD"
  "location": "大阪城公園",            // required（1文字以上）
  "end_date": "2027-03-21",            // optional
  "time": "10:00〜17:00",              // optional
  "address": "大阪府...",              // optional
  "booth_fee": 15000,                  // optional（0 以上の整数・円）
  "booth_size": "3m×3m",               // optional
  "brands": ["ei8ht plants"],          // optional, default []
  "official_url": "https://...",       // optional
  "apply_deadline": "2026-12-20",      // optional
  "result_date": "2027-01-10",         // optional
  "notes": "メモ"                      // optional
}
```

- 任意の項目に空文字を送ると、未設定（`null`）として保存する
- `status`・`event_id` は送れない（専用の操作でだけ変わる）

**レスポンス `200`**: 作成した応募（上の一覧の要素と同じ形）  
**レスポンス `422`**: 必須の項目が無い・出店料が負の数など

---

### PUT /api/event-applications/{application_id}

応募の内容を更新する（本文は POST と同じ）。状態と `event_id` は変えない。`updated_at` を今の時刻にする。

**レスポンス `200`**: 更新後の応募  
**レスポンス `404`**: 応募が無い・ID が UUID の形でない（`応募が見つかりません`）

---

### DELETE /api/event-applications/{application_id}

応募を削除する。「出店」で作ったイベントは消さない。

**レスポンス `200`**: `{"ok": true}`  
**レスポンス `404`**: ID が UUID の形でない

---

### POST /api/event-applications/{application_id}/accept

応募を出店確定にして、イベント一覧に **非公開で** 1 件追加する。

**処理**

1. 応募を読む。無ければ `404`。応募中（`applied`）でなければ `409`
2. 状態を変える前に、応募の内容（公式 URL など）がイベントとして保存できる形か確かめる。通らなければ `422`（`公式サイトの URL の形が正しくありません。応募の編集で直してください`）を返し、応募の状態は応募中のまま変えない（URL の確認を設ける前に保存された古い応募に、不正な URL が残っている場合に起きる）
3. 状態が `applied` のときだけ `accepted` に変える（条件付きの更新。同時に2回押されても、先に通った1回だけが成功し、後は `409`）
4. 応募の内容から events に1件作る。`is_published` は `false`。引き継ぐのは名前・開始日・終了日・時間・会場・住所・公式 URL・ブランド
5. 出店料（`booth_fee`）とブースサイズ（`booth_size`）を、そのイベントの管理情報（`event_admin_info`）に入れる
6. 応募に、作ったイベントの ID（`event_id`）を入れる

4〜6 のどこかで失敗したら、作ったイベントを消し、応募を応募中に戻してから `500`（`出店の確定に失敗しました`）を返す。

**レスポンス `200`**

```json
{
  "application_id": "uuid",
  "event_id": "作ったイベントの uuid",
  "application": { "...": "更新後の応募" }
}
```

**エラー**

| ステータス | 原因 |
|---|---|
| `404` | 応募が無い・ID が UUID の形でない |
| `409` | すでに出店確定している（`すでに出店確定しています`）・落選にした応募（`落選にした応募です。先に応募中に戻してください`） |
| `422` | 応募の公式 URL などがイベントの確認を通らない（`公式サイトの URL の形が正しくありません。応募の編集で直してください`）。状態は変えない |
| `500` | イベントの作成などに失敗した（取り消し済み） |

---

### POST /api/event-applications/{application_id}/reject

応募中の応募を落選（`rejected`）にする。**レスポンス `200`**: 更新後の応募。応募が無ければ `404`。応募中でなければ `409`（出店確定済みは `すでに出店確定しています`）。

---

### POST /api/event-applications/{application_id}/reopen

落選の応募を応募中（`applied`）に戻す（誤操作の取り消し）。**レスポンス `200`**: 更新後の応募。応募が無ければ `404`。落選でなければ `409`。

---

## Gallery

### GET /api/gallery

ギャラリー画像一覧取得。

**クエリパラメータ**

| パラメータ | 型 | デフォルト | 説明 |
|---|---|---|---|
| `brand` | string | なし | ブランド名でフィルタ。省略時は全件 |

**レスポンス `200`**

```json
[
  {
    "id": "uuid",
    "url": "https://...",
    "alt": "説明テキスト",
    "brand": "ei8ht plants",
    "display_order": 0
  }
]
```

`brand` が null の画像は全件取得に含まれる（特定ブランドフィルタからは除外される）。

---

### POST /api/gallery

ギャラリー画像追加。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "url": "https://...",    // required
  "alt": "説明",           // optional
  "brand": "HUE"           // optional, null で全ブランド共通
}
```

**レスポンス `200`**: 作成された画像レコード

---

### PATCH /api/gallery/{image_id}

ギャラリー画像の表示順を更新。隣接画像と `display_order` を swap する際に2回呼ぶ。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "display_order": 3
}
```

**レスポンス `200`**: 更新後のレコード

---

### DELETE /api/gallery/{image_id}

**認証**: Bearer JWT 必須

**レスポンス `200`**: `{"ok": true}`

---

## Stockists

### GET /api/stockists

**レスポンス `200`**

```json
[
  {
    "id": "uuid",
    "name": "店舗名",
    "area": "東京",
    "address": "東京都...",
    "url": "https://...",
    "brands": ["ei8ht plants", "HUE"],
    "display_order": 0
  }
]
```

---

### POST /api/stockists

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "name": "店舗名",     // required
  "area": "東京",       // optional
  "address": "住所",    // optional
  "url": "https://...", // optional
  "brands": []          // optional, default []
}
```

**レスポンス `200`**: 作成されたレコード

---

### PATCH /api/stockists/{stockist_id}

取扱店情報更新。

**認証**: Bearer JWT 必須

**リクエストボディ**: POST と同形式  
**レスポンス `200`**: 更新後のレコード

---

### DELETE /api/stockists/{stockist_id}

**認証**: Bearer JWT 必須

**レスポンス `200`**: `{"ok": true}`

---

## Contact

### POST /api/contact

お問い合わせ送信。DBへの保存とメール送信を行う。

**リクエストボディ**

```json
{
  "name": "山田太郎",           // required
  "email": "taro@example.com",  // required, EmailStr バリデーション
  "message": "お問い合わせ内容" // required
}
```

**入力の上限**: 名前 1〜100 文字・本文 1〜5,000 文字（超えたら `422`）。回数制限: 同じ送り元 IP から 1 分間に 5 回まで（超えたら `429`）

**レスポンス `200`**: `{"ok": true}`

DB に保存したあと、管理者への通知（件名 `[ei8ht plants] お問い合わせ: {名前}`）と、問い合わせた人への自動返信（件名 `お問い合わせを受け付けました | ei8ht plants`）を送る。メールを送れなくても、`RESEND_API_KEY` が未設定でも `200` を返す（2026-10-22 に修正。それまでは未設定のとき `500` と書いていた）。2026-10-22 から、名前・本文の長さに上限を設けた（上の「入力の上限」）。

---

### GET /api/contacts

お問い合わせ一覧取得（管理者用）。

**認証**: Bearer JWT 必須

**レスポンス `200`**

```json
[
  {
    "id": "uuid",
    "name": "山田太郎",
    "email": "taro@example.com",
    "message": "お問い合わせ内容",
    "is_read": false,
    "created_at": "2024-10-01T10:00:00+09:00"
  }
]
```

`created_at` 降順で返す。

---

### PATCH /api/contacts/{contact_id}

既読状態を更新。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "is_read": true
}
```

**レスポンス `200`**: 更新後のレコード

---

### POST /api/contacts/{contact_id}/reply

問い合わせ者へ返信メールを送信する。送信後、該当レコードを既読に更新する。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "subject": "Re: ei8ht plants お問い合わせ", // required
  "body": "メール本文テキスト"                 // required
}
```

**入力の上限**: 件名 1〜200 文字・本文 1〜20,000 文字（超えたら `422`）

**レスポンス `200`**: `{"ok": true}`  
**レスポンス `404`**: 対象の問い合わせが存在しない（ID の形が違うときも）  
**レスポンス `500`**: `RESEND_API_KEY` が未設定（`RESEND_API_KEY が設定されていません`）、またはメールを送れなかった（`メール送信に失敗しました。時間をおいて再度お試しください。`。失敗の中身は文言に入れず、ログに種類だけを残す）。送れなかったときは既読にしない

---

## Reserve

### POST /api/reserve

ワークショップ予約作成。予約者宛に確認メールを送信する。

**リクエストボディ**

```json
{
  "event_id": "uuid",           // required
  "name": "山田太郎",            // required
  "email": "taro@example.com",  // required, EmailStr
  "phone": "090-0000-0000",     // optional
  "participants": 2,            // optional, default 1
  "note": "備考テキスト",        // optional
  "session_id": "uuid",         // optional, WSセッションUUID
  "bring_plant": false,         // optional, default false
  "bring_pot": false,           // optional, default false
  "preferred_date": "2025-10-01", // optional, 複数日イベントで選択した日付（ワークショップのある複数日イベントでは必須。2026-11-13）
  "preferred_time": "13:00",    // optional（選んだ枠の時間の表示。2026-11-13 から画面が送る。時間枠があれば、保存するのはサーバーが枠から決めた表示名）
  "lang": "ja"                  // optional, "ja" | "en"。省略時は日本語メールを送信
}
```

定員チェックは `participants` カラムの合計値で行う（行数ではない）。

**入力の上限**（超えたら `422`）: 名前 1〜100 文字・電話 30 文字まで・備考 2,000 文字まで・人数 1〜10・`event_id`・`session_id` は 64 文字まで・`preferred_date` は `YYYY-MM-DD` の形・`preferred_time` 100 文字まで・`lang` 10 文字まで。メールアドレスはメールの形かを確かめる

**処理**:
1. 回数制限（同じ送り元 IP から 1 分間に 5 回まで。超えたら `429`）
2. イベントを読む（無ければ `404`。非公開のイベントも `404`（`イベントが見つかりません`）で、予約できない。2026-12-11 追加）。受付の期間か・予約日が開催期間の中かを確かめる（下の `400`）
   - ワークショップのあるイベント（`has_workshop` が true）なら、続けて日付と時間枠の決まりを確かめる（2026-11-13 追加。`_check_workshop_reservation`。下の `400`）
     - 予約不要のワークショップ（`ws_requires_reservation` が false）は受け付けない
     - 複数日のイベントは `preferred_date` が必須。1日のイベントで省いたら開始日とみなし、その日を `preferred_date` として保存する
     - 予約日がワークショップの実施日か（開催期間の中で、`ws_dates` があればその中の日）
     - その日に使える枠（全日程で共通の枠と、その日だけの枠）が1つ以上あれば、`session_id` が必須で、その日に使える枠であること
     - その日に使える枠が0件なら、`session_id` なしで受け付ける（人数の上限は確かめない）。それまでは画面が時間枠を選ばせていたため、枠の無い日に予約を送れなかった
     - `has_workshop` が false のイベントは、今までどおり何も確かめない
3. 時間枠があれば、そのイベントの時間枠かを確かめ（違えば `400`）、時間枠のロックの中で満席を確かめて保存する（満席なら `409`）
   - 2026-11-13 から、ワークショップのあるイベントでは確かめた予約日を必ず `preferred_date` に、時間枠があれば枠の時間の表示を `preferred_time` に入れて保存する（あとで時間枠を作り直したときに、新しい枠へ付け替える手がかり）
   - 時間枠を指定しない予約は、確かめたあとで管理者が同じ日に枠を足した直後だと、DB が止めて `400`「時間枠を選んでください」になることがある（トリガーの `P0411` `reservation_session_required`）。先に枠なしで受け付けた予約は、あとから枠が足されてもそのまま残る（2026-11-13、4回目の修正）
   - 日程の保存と予約の保存が重なったときは、DB が1つずつ順番に通す。日程の保存が先に終わってその日が実施日でなくなっていれば、予約は `400`「この日はワークショップを実施していません」になる（DB の例外 `P0412`）
   - 保存のとき DB のトリガー `check_reservation_session` がもう一度確かめる。枠がその日に使えなければ `400`「この時間枠は選んだ日には使えません」、枠が無い・別のイベントの枠なら `400`「ワークショップの時間枠が正しくありません」（DB の例外 `P0410`・`P0411` を 400 に変える）
4. キャンセルトークン（`secrets.token_urlsafe(16)`。英数字と `-` `_` の約22文字。2026-10-22 から。それまでは8桁の数字）を作って `cancel_token` に保存
5. `_send_confirmation()` で予約受付メールを送信（キャンセルリンク含む。備考は載せない（2026-12-11 変更。備考は管理者通知にだけ載る）。`lang` で日本語/英語を切り替え）。送れなければ `email_failed: true`。2026-12-06 から、カレンダー追加用の `.ics`（`workshop.ics`）を添付する（予約日、無ければ開始日の、時間枠の時間（日本時間）。時間が読めなければ終日の予定。日付が読めなければ添付なしで送る。作り方は `services/calendar_ics.py`）
6. `_send_admin_notification()` で管理者へ通知メールを送信

**レスポンス `200`**: 作成されたレコード（statusは"pending"。`cancel_token` を含む。メールを送れたら `resend_email_id`、送るときにエラーになったら `email_failed: true` も入る）

**エラー**

| ステータス | detail | いつ |
|---|---|---|
| `400` | `このイベントの予約受付は終了しています` | イベントの最終日（終了日、無ければ開始日）が日本時間の今日より前 |
| `400` | `予約日がイベントの開催期間外です` | `preferred_date` が開始日〜最終日の外 |
| `400` | `この日の予約受付は終了しています` | `preferred_date` が日本時間の今日より前 |
| `400` | `ワークショップの時間枠が正しくありません` | `session_id` の時間枠が無い・別のイベントの時間枠 |
| `400` | `このワークショップは予約不要です。当日会場へお越しください。` | 予約不要のワークショップ（2026-11-13 追加） |
| `400` | `予約日を選んでください` | ワークショップのある複数日のイベントで `preferred_date` が無い（2026-11-13 追加） |
| `400` | `この日はワークショップを実施していません` | 予約日がワークショップの実施日でない（2026-11-13 追加） |
| `400` | `時間枠を選んでください` | その日に使える枠があるのに `session_id` が無い（2026-11-13 追加） |
| `400` | `この時間枠は選んだ日には使えません` | `session_id` がこのイベントの、別の日だけの枠（2026-11-13 追加） |
| `404` | `イベントが見つかりません` | イベントが無い（ID の形が違うときも） |
| `409` | `このセッションは満席です` | `session_id` 指定時に定員超過 |
| `422` | 項目ごとのエラーの配列 | 入力の上限・形に合わない |
| `429` | `送信回数の上限に達しました。しばらく待ってから再試行してください。` | 同じ送り元 IP から 1 分間に 6 回目以降 |

`400` の4つの文言は、予約画面が文字で見分けて案内を出し分けている（上の「サーバーの文言を変えるときの注意」）。2026-11-13 に足した5つの文言も同じ（全部で9つ）。

---

### GET /api/reserves

予約一覧取得（管理者用）。

**認証**: Bearer JWT 必須

**クエリパラメータ**

| パラメータ | 型 | デフォルト | 説明 |
|---|---|---|---|
| `event_id` | string (UUID) | なし | 指定すると該当イベントの予約のみ返す |

**レスポンス `200`**

```json
[
  {
    "id": "uuid",
    "event_id": "uuid",
    "name": "山田太郎",
    "email": "taro@example.com",
    "phone": null,
    "participants": 2,
    "note": null,
    "status": "pending",
    "session_id": "uuid",
    "bring_plant": false,
    "bring_pot": true,
    "preferred_date": "2025-10-01",
    "preferred_time": null,
    "cancel_token": "例: 約22文字の英数字と - _（古い予約は8桁の数字）",
    "lang": "ja",
    "email_failed": null,
    "resend_email_id": "Resend のメール ID",
    "created_at": "2024-10-01T10:00:00+09:00"
  }
]
```

`created_at` 降順で返す。

---

### PATCH /api/reserves/{reservation_id}

予約ステータス更新（管理者用）。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "status": "pending"    // "pending" | "confirmed" | "cancelled"
}
```

`confirmed` は管理画面の当日参加（`POST /api/reserve/walkin`）で作る予約の状態。画面では `pending` と同じ「受付済」と出る。予約フォームの予約は `pending`。

**処理**:
1. 予約を読む（無い・ID の形が違うときは `404`）
2. 状態が変わらないときは何もせず、今の予約を返す（メールも送らない）
3. キャンセルから受付済などに戻すときで時間枠があれば、予約と同じ時間枠のロックの中で満席を確かめる。満席なら `409`
   - 2026-11-13 から、キャンセルから戻すときは DB の関数 `reinstate_reservation` で戻す（時間枠があれば、今までどおりアプリの時間枠のロックの中で呼ぶ）。関数はイベント → 枠 → 予約の順にロックを取り、次を確かめる（[DD-05](05_データベース詳細.md) の「キャンセルからの戻し」）
     - ワークショップのあるイベントで、予約日が実施する日か。違えば `400`「この日はワークショップを実施していません」
     - 枠が無い・別のイベントの枠、または枠の無い予約なのにその日に使える枠がある（予約の決まり「その日に枠があれば枠の指定が必須」と同じ）なら `400`「ワークショップの時間枠が正しくありません」
     - 日付のある枠で予約日が違えば `400`「この時間枠は選んだ日には使えません」
     - 満席なら `409`「この時間枠は満席のため、キャンセルを取り消せません」。予約が無ければ `404`
   - キャンセルにする変更だけは、状態を書き換える。キャンセル以外への変更は `reinstate_reservation` を通す（下の行）
   - 2026-11-13（4回目の修正）から: キャンセル以外への変更は、前に読んだ状態にかかわらず必ず `reinstate_reservation` を通す（関数はロックを取ったあとの状態がキャンセルでなければ状態だけを変え、キャンセルなら確かめて戻す。読んだあとで別の操作がキャンセルしていても取りこぼさない）。キャンセルへの変更だけが状態の書き換え。DB はキャンセルからの戻しを関数の中でしか認めず、ほかの経路で戻そうとすると `409`「予約の状態が変わりました。画面を読み込み直してください」（ふつうは出ない）
4. DBの `status` カラムを更新し、`session_id` がある場合は `_sync_reserved_count(session_id)` でデノーマライズ値を更新
5. `status = 'cancelled'` に変えたときだけ `_send_cancel_confirmation()` でキャンセル完了メールを予約者に送信（送れなくても状態の変更は成立）

**レスポンス `200`**: 更新後のレコード  
**レスポンス `404`**: `{"detail": "Not found"}`（予約が無い・ID の形が違う）  
**レスポンス `409`**: `{"detail": "この時間枠は満席のため、キャンセルを取り消せません"}`  
**レスポンス `400`**（2026-11-13 追加。キャンセルから戻すとき）: `この日はワークショップを実施していません`・`ワークショップの時間枠が正しくありません`・`この時間枠は選んだ日には使えません`  
**レスポンス `409`**（2026-11-13 追加。ほかの経路でキャンセルから戻そうとしたとき）: `{"detail": "予約の状態が変わりました。画面を読み込み直してください"}`

---

### POST /api/reserve/cancel

キャンセルトークンで予約をキャンセルする。認証不要（一般ユーザー向け）。

**リクエストボディ**

```json
{
  "token": "受付メールのキャンセル ID"    // 1〜64 文字（今は約22文字の英数字と - _。古い予約は8桁の数字）
}
```

**処理**:
1. 回数制限（同じ送り元 IP から 1 分間に 5 回まで。トークンの総当たり対策。超えたら `429`）
2. `cancel_token = token` の予約を新しい順に全件取得（ステータス不問）
3. 1件も存在しない場合 → `404`
4. 未キャンセルのものが存在しない場合 → `400`
5. 最新の未キャンセル行を `cancelled` に更新し、`_sync_reserved_count(session_id)` でデノーマライズ値を更新
6. キャンセルのメールを送る（送れなくてもキャンセルは成立）

**レスポンス `200`**: `{"ok": true}`（2026-10-22 から。予約者の名前・メールなどは返さない）  
**レスポンス `400`**: `{"detail": "この予約はすでにキャンセル済みです"}`  
**レスポンス `404`**: `{"detail": "キャンセルIDが見つかりません"}`  
**レスポンス `422`**: トークンが空・64 文字を超える  
**レスポンス `429`**: `{"detail": "送信回数の上限に達しました。しばらく待ってから再試行してください。"}`

---

## Chat

### POST /api/chat

Gemini（`gemini-flash-lite-latest`）を使った植物相談・ワークショップ案内チャット。会話履歴を送信し、モデルの返答を受け取る。

**認証**: 不要

**リクエストボディ**

```json
{
  "messages": [
    { "role": "user",  "content": "アガベの水やり頻度を教えてください" },
    { "role": "model", "content": "アガベは乾燥を好む植物です..." },
    { "role": "user",  "content": "冬はどうすれば良いですか？" }
  ]
}
```

| フィールド | 型 | 説明 |
|---|---|---|
| `messages` | `Message[]` | 会話履歴（最後の要素が今回の質問）。1〜40 件 |
| `messages[].role` | `"user"` \| `"model"` | 送り手。この2つ以外は受け付けない |
| `messages[].content` | `string` | 本文。1〜2,000 文字で、空白・改行だけは不可。前後の空白は削らずにそのまま使う |

**入力の条件（2026-10-20 追加）**

次のどれかに当てはまると `422` を返す。この判定は処理の最初に行うため、Gemini は呼ばず、送信回数の制限にも数えない。

| 条件 | 例 |
|---|---|
| `messages` が 0 件、または 41 件以上 | `{"messages": []}` |
| `role` が `user`・`model` 以外 | `"role": "system"` |
| `content` が空文字、または空白・改行だけ | `"content": " \n "` |
| `content` が 2,001 文字以上（過去の AI の返事も含めてどの1件でも） | — |
| 最後のメッセージの `role` が `user` でない | 最後が `model` |

上限は `backend/app/routes/chat.py` の定数 `MAX_MESSAGE_CHARS = 2000`・`MAX_MESSAGES = 40`。文字数は絵文字も 1 文字として数える（Python の文字数と同じ数え方）。画面側（`frontend/src/lib/chatHistory.ts`）も同じ上限で送る前に整える。

**バックエンド処理**

1. 入力の条件を確かめる（合わなければ `422`）
2. `GEMINI_API_KEY` が未設定なら `503`
3. 送り元の IP ごとに 1 分間 10 回までに制限（超えたら `429`）
4. `system_instruction` に ei8ht plants コンシェルジュ用プロンプトと、サイトの公開データ・有効な Q&A を設定（プロンプトの中のブランド紹介は、2026-12-06 から HUE を「暮らしに植物を添えるお手伝い。植物（ビザールプランツも含む）を陶器の鉢に仕立てた一鉢」と説明する。以前の「カラープランツセレクション（葉色・草姿にこだわった植物）」の書き方はやめた）
5. `messages` の末尾1件を今回のユーザーメッセージとし、それ以前を Gemini `history` として渡す
6. 返答を `chat_logs` テーブルに保存（失敗してもチャットは成功扱い）

**レスポンス `200`**

```json
{
  "reply": "冬のアガベは..."
}
```

AI が安全フィルタなどで本文を返さなかった場合、`reply` が空や `null` になることがある。画面はこのとき「うまくお答えできませんでした。言い方を変えてもう一度お試しください。」と表示し、その質問は次の送信に含めない。

**エラー**

| ステータス | 原因 |
|---|---|
| `422` | 入力の条件に合わない（上の表。2026-10-20 追加）。画面には「メッセージを送れませんでした。内容を短くするか、ページを開き直してください。」と出す |
| `429` | 送信回数の上限（1 分間に 10 回）を超えた |
| `503` | `GEMINI_API_KEY` が未設定（`{"detail": "Chat is not available"}`） |
| `500` | Gemini API 呼び出し失敗 |

---

## Collaborations

### GET /api/collaborations

コラボレーション一覧取得。

**レスポンス `200`**

```json
[
  {
    "id": "uuid",
    "title": "タイトル",
    "partner_name": "パートナー名",
    "description": "説明テキスト",
    "video_url": "https://...",
    "image_url": "https://...",
    "event_date": "2024-09-01",
    "display_order": 0,
    "created_at": "2024-09-01T00:00:00+09:00"
  }
]
```

`display_order` 昇順で返す。

---

### POST /api/collaborations

コラボレーション追加。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "title": "タイトル",          // required
  "partner_name": "パートナー", // optional
  "description": "説明",       // optional
  "video_url": "https://...",  // optional
  "image_url": "https://...",  // optional
  "event_date": "2024-09-01"   // optional, "YYYY-MM-DD"
}
```

**レスポンス `200`**: 作成されたレコード（display_order は既存件数）

---

### DELETE /api/collaborations/{collab_id}

**認証**: Bearer JWT 必須

**レスポンス `200`**: `{"ok": true}`

---

## Reserve（当日参加・Resend の知らせ）

### POST /api/reserve/walkin

予約なしで来た人を「当日参加」として登録する（管理画面の WS予約一覧の「当日参加を追加」）。確認メールは送らない。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "event_id": "uuid",              // required
  "participants": 1,               // optional, default 1
  "session_id": "uuid",            // optional, 時間枠
  "preferred_time": "10:00〜11:00", // optional
  "preferred_date": "2026-10-24"   // optional
}
```

**処理**:
0. 参加日を決めて確かめる（2026-11-13 追加）
   - 参加日は、送られた `preferred_date` があればその日。無ければ、1日のイベントは開始日（終わったイベントにあとから記録しても通るように）、複数日のイベントは日本時間の今日。決めた参加日を `preferred_date` として保存し、時間枠があれば枠の時間の表示を `preferred_time` に入れる（2026-11-13 変更）
   - 当日参加の印 `is_walkin` を true で保存する（2026-11-13 追加）。当日参加は、その日に枠があっても時間を手で入れた枠なしの登録を DB が通す。公開の `POST /api/reserve` には `is_walkin` の項目が無い
   - 保存のとき DB のトリガーがもう一度確かめ、枠が参加日に使えなければ `400`「この時間枠は選んだ日には使えません」、枠が無い・別のイベントの枠なら `400`「イベントまたは時間枠が正しくありません」
   - イベントが無い・`event_id` の形が違うときは `400`（`イベントまたは時間枠が正しくありません`）
   - 参加日がワークショップの実施日でない（ワークショップなし・開催期間の外・`ws_dates` に無い）ときは `400`（`この日はワークショップを実施していません`）
   - `session_id` があれば、このイベントの枠か（違えば `400` `イベントまたは時間枠が正しくありません`）、参加日に使える枠か（別の日だけの枠なら `400` `この時間枠は選んだ日には使えません`）を確かめる
1. 名前 `当日参加`・送らない用のダミーのメールアドレス（`walkin-{ランダムな12文字}@nomail.invalid`）・状態 `confirmed`・新しいキャンセル ID で予約を作る。`event_id`・`session_id` が UUID の形でない・存在しないときは `400`（`イベントまたは時間枠が正しくありません`。2026-10-23）
2. `session_id` があれば、その時間枠の予約人数（`reserved_count`）を数え直す

**レスポンス `200`**: 作成された予約の記録

満席かどうかの確認は、この API では行わない（2026-11-16 から、管理画面の当日参加はどちらの画面も満席の枠を選んで登録できる。会場で調整して記録するため。それまでは全イベントの予約一覧の画面で、残りの枠の数までしか選べないようにしていた）。

---

### POST /api/reserve/webhook/resend

Resend からの「メールの配信結果」の知らせ（Webhook）を受け取る。

**認証**: ログインは不要。環境変数 `RESEND_WEBHOOK_SECRET`（`whsec_...`）を**設定しているときだけ**、Resend（Svix 形式）の署名を確かめる。未設定のときは今までどおり確かめない（2026-12-11 追加）。

- 見るヘッダー: `svix-id`・`svix-timestamp`（UNIX 秒）・`svix-signature`（`v1,xxx` の形。空白で区切って複数あってもよく、どれか 1 つが合えば通る）
- 署名は「`svix-id`.`svix-timestamp`.本文（生のまま）」から計算した値と比べる
- ヘッダーが足りない・署名が合わない・`svix-timestamp` が現在時刻から 5 分（300 秒）より離れている（ちょうど 300 秒は通る）・`svix-timestamp` が数字だけの 12 桁以内でない・秘密の値が不正または空のときは `401`（`Unauthorized`）。秘密の値が不正・空のときは、設定を確認するよう警告をログに残す。DB は更新しない（古い知らせの使い回し対策）

**リクエストボディ**（Resend の形式。使う部分だけ）

```json
{
  "type": "email.bounced",           // "email.bounced" か "email.failed" のときだけ処理する
  "data": { "email_id": "Resend のメール ID" }  // email_id が無ければ data.id を使う
}
```

**処理**: 種類が `email.bounced`・`email.failed` で、メール ID があれば、`resend_email_id` が同じ予約の `email_failed` を `true` にする。そのほかの知らせ・読めない内容・更新の失敗は何もしない。

**レスポンス `200`**: 常に `{"ok": true}`

---

## Products

### GET /api/products

商品の一覧。`display_order` の小さい順。

**クエリパラメータ**

| パラメータ | 型 | デフォルト | 説明 |
|---|---|---|---|
| `all` | boolean | `false` | `true` で非公開の商品も含めた全件。`false` は公開中（`is_published = true`）だけ |
| `brand` | string | なし | 指定すると、そのブランドを「表示するブランド」（`brands`）に含む商品だけ返す。値は `ei8htplants`・`habitat-oides`・`hue` のどれか。これ以外の値（空文字 `brand=` も含む）は `422`。省くと絞り込まない（2026-12-09 追加）。ブランド別ショップはこれで自分のブランドの商品だけを取る |

**認証**: `all=false` は不要。**2026-10-22 から `all=true` はログイン（Bearer JWT）が必要**（それまでは誰でも全件を取れた）

**レスポンス `200`**（`brands` は 2026-12-09 追加。商品を出すブランドの一覧で、既存の商品はすべて `["ei8htplants"]`）

```json
[
  {
    "id": "uuid",
    "name": "アガベ チタノタ",
    "description": "BlockEditor の JSON 文字列",
    "price": 12000,
    "stock": 3,
    "image_urls": ["https://..."],
    "tags": ["アガベ"],
    "is_published": true,
    "display_order": 0,
    "category": "アガベ",
    "brands": ["ei8htplants"],
    "created_at": "2026-09-15T00:00:00+09:00"
  }
]
```

---

### GET /api/products/{product_id}

商品1件。

**認証**: 不要。**2026-10-22 から、ログインしていないときは公開中の商品だけ返す**（非公開の商品は `404`。それまでは非公開でも返していた）。ログインの情報（Authorization）を付けて呼ぶと、管理者には非公開の商品も返す。管理者でない人（会員など）は `403`（2026-12-17 から、管理者かどうかは管理者の名簿と許可リストで決める。2026-12-13 に追記。管理画面の商品一覧の「プレビュー」から開いた公開側の商品ページ `?preview=1` がこの呼び方をする）

**レスポンス `200`**: 商品1件（一覧と同じ形）
**レスポンス `404`**: `{"detail": "Not found"}`

---

### POST /api/products

商品の追加。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "name": "商品名",             // required
  "description": "...",        // optional（BlockEditor の JSON 文字列）
  "price": 12000,              // required（円・税込）
  "stock": 3,                  // optional, default 0
  "image_urls": [],            // optional
  "tags": [],                  // optional
  "is_published": false,       // optional, default false
  "display_order": 0,          // optional, default 0
  "category": "アガベ",         // optional。アガベ・塊根植物・灌木・サボテン・観葉植物・ハビタットスタイル・ハビタットスタイル資材・園芸資材・鉢 のどれか
  "brands": ["ei8htplants"]    // optional（2026-12-09 追加）。商品を出すブランド。ei8htplants・habitat-oides・hue から 1 つ以上。省くと ["ei8htplants"]
}
```

**`brands` の決まり（2026-12-09 追加）**: 同じブランドを重ねて送ると 1 つにまとめる（並びは送った順）。空の配列・上の 3 つ以外の値は `422`。

**レスポンス `200`**: 作成された商品

---

### PUT /api/products/{product_id}

商品の更新（POST と同じ形の全項目で上書き）。ただし `brands` を省いたときは、保存済みのブランドをそのまま残す（上書きしない。2026-12-09 追加。`brands` を送ったときは送った内容で上書き、空の配列は `422`）。`shipping_size`（発送サイズ）も、省いたときは保存済みの値を残す。**`stock`（在庫）も、省いたときは保存済みの在庫をそのまま残し、再入荷メールも予約しない**（2026-12-15 追加。作成（POST）では省いたとき在庫 0 で登録する点が違う）。注文で減った在庫を、古い数字で書き戻さないための仕組み。管理画面は、発送サイズの変更・公開／非公開の切り替えでは `stock` を送らず、在庫欄を書き換えたときだけ `stock` を送る。在庫が 0 以下から 1 以上になったときの再入荷メールは、`PATCH …/stock` と同じ（下の説明を参照）。

**認証**: Bearer JWT 必須
**レスポンス `200`**: 更新後の商品  
**レスポンス `404`**: 商品が無い・ID の形が違う（`Not found`）

---

### DELETE /api/products/{product_id}

**認証**: Bearer JWT 必須
**レスポンス `200`**: `{"ok": true}`

---

### PATCH /api/products/{product_id}/stock

在庫数だけを更新する。2026-12-06 から、在庫が **0 以下から 1 以上に変わったとき**、その商品の再入荷通知に登録した人（未通知の人）へ再入荷のメールを送る（`PUT /api/products/{product_id}` で在庫を同じように変えたときも同じ）。メールは管理画面への応答のあとに送るので、送れなくても更新は成功する。更新前の在庫が取れないとき・在庫が 0 のまま・1 以上から 1 以上・1 以上から 0 のときは送らない。

**認証**: Bearer JWT 必須
**リクエストボディ**: `{"stock": 5}`
**レスポンス `200`**: 更新後の商品

---

### PATCH /api/products/bulk-publish（2026-12-28 追加）

複数の商品の公開・非公開を、1 回でまとめて設定する。管理画面の商品管理で、チェックを入れた商品に「公開にする」「非公開にする」を押したときに呼ぶ。`is_published` の列だけを 1 回の更新で書き換え、価格・在庫・名前など他の項目には触れない（一覧に残った古い値で、別の人の変更を巻き戻さないため）。

**認証**: Bearer JWT 必須（管理者のみ）
**リクエストボディ**
| フィールド | 型 | 必須 | 説明 |
|---|---|---|---|
| `ids` | UUID の配列 | はい | 対象の商品 ID。1〜200 件。同じ ID を重ねて送ると 1 つにまとめる（送った順） |
| `is_published` | boolean | はい | `true` で公開、`false` で非公開。文字列（`"true"`）・数値・null は不可 |

**レスポンス `200`**: `{"products": [更新後の商品の行…], "missing_ids": ["見つからなかった商品の ID", …]}`。見つからなかった ID は `missing_ids` に入り、見つかった商品だけが更新される。全部見つからなくても `200`（`products` は空）
**レスポンス `401`**: ログインしていない（このとき DB には触れない）
**レスポンス `422`**: 形が違う（`ids` が無い・0 件・201 件以上・配列でない・UUID でない ID が混ざる、`is_published` が無い・真偽値でない、本文が空）
**レスポンス `500`**: DB の更新に失敗した。「公開状態の一括変更に失敗しました。時間をおいてもう一度お試しください」だけを返し、内部の詳しい内容は返さない（詳細はサーバーのログにだけ残す）

---

### POST /api/restock-subscriptions（2026-12-06 追加）

売り切れの商品について、再入荷のお知らせを受け取る登録をし、本人確認の**確認メール**を送る。商品ページ（売り切れのとき）の「再入荷を知らせる」フォームから呼ぶ。認証不要。

再入荷のお知らせは**二重オプトイン**で、この API で登録しただけでは送らない。確認メールのリンクを開いて `POST /api/restock-subscriptions/confirm` で確認された登録にだけ送る（他人のアドレスで勝手に登録されるのを防ぐため）。

**リクエストボディ**

```json
{
  "product_id": "uuid",              // required。公開中の商品の ID
  "email": "taro@example.com",       // required, EmailStr（形式と 254 文字まで）
  "lang": "ja"                       // optional, "ja" | "en"。省略時は "ja"（メールの言語）
}
```

**処理**:
1. 回数制限（同じ送り元 IP から 1 分間に 5 回まで。確認 API と共通の数え方。超えたら `429`）
2. 公開中（`is_published = true`）の商品を探す。無い・非公開・ID の形が違うときは `404`
3. 在庫が 1 以上なら受け付けない（`409`）。在庫が空（`null`）の商品は売り切れ扱い
4. 同じ商品×メール（小文字にそろえる）の登録を探して、次のように分ける
   - 無い: 確認トークンを作り（ハッシュだけ保存）、確認メールを送る
   - あるが未確認: 前回の確認メールから 10 分以上たっていれば、新しいトークンに差し替えて確認メールを再送する（古いリンクは無効になる）。10 分以内なら何もしない。同時の再登録で 2 通送らないよう、前回の送信日時を条件に更新して権利を取る
   - 確認済みで、まだ通知していない（`notified_at` が空）: **何も変えない**（言語も変えない。他人が同じアドレスで登録しても、状態を変えられないようにするため）
   - 確認済みで、すでに通知した（`notified_at` あり）: 次の入荷でまた通知してよいかを本人に確かめるため、新たな確認を必須にする。確認の印（`confirmed_at`）を空に戻し、新しいトークンのハッシュに差し替えて確認メールを送る（10 分以内は何もしない。前のリンクは無効）
5. 確認メールは、宛先（小文字にそろえたメールアドレス）ごとに **10 分に 3 通まで**。超えたら送らず、保存もせず、応答は同じ `{"ok": true}`（同じ宛先を複数の商品に登録して何通も送らせる使い方を防ぐ。数えるのはサーバーのメモリ上で、サーバーの再起動や複数台構成では数え直しになる。データベースでの確実な枠の確保は将来の改善候補）

**レスポンス `200`**: `{"ok": true}`。新規・重複・確認済み・未確認・10 分以内の再登録・**確認メールの送信失敗**のどれでも同じ応答（メールアドレスが登録済みかどうかを外から推測されないため。送信失敗はログに残し、次の再登録ですぐ再送できるよう送信日時を戻す）

**エラー**

| ステータス | detail | いつ |
|---|---|---|
| `404` | `Not found` | 商品が無い・非公開・ID の形が違う |
| `409` | `Product is in stock` | 商品に在庫がある（売り切れでない） |
| `422` | 項目ごとのエラーの配列 | メールアドレスの形が違う・`lang` が `ja` `en` 以外 |
| `429` | `送信回数の上限に達しました。しばらく待ってから再試行してください。` | 同じ送り元 IP から 1 分間に 6 回目以降 |
| `500` | `Internal error`（固定） | 保存に失敗した。DB の例外の詳細にメールアドレスが含まれうるため、本文には出さず、ログには例外の型とコードだけ残す |

### POST /api/restock-subscriptions/confirm（2026-12-06 追加）

確認メールのリンクの token で、再入荷通知の登録を確認済みにする。認証不要。確認メールのリンクは確認ページ `/official/restock-confirm?token=…` を開き、ページの「再入荷通知を登録する」ボタンを押したときにだけ、この API に POST する（GET でも、ページを開いただけでも確認しない。メールソフトのリンク検査・先読みで勝手に確認されないため）。

**リクエストボディ**: `{"token": "確認メールのリンクの token"}`（1〜200 文字）

**処理**:
1. 回数制限（同じ送り元 IP から 1 分間に 5 回まで。登録 API と共通。token の総当たり対策。超えたら `429`）
2. token を SHA-256 にして、`confirm_token_hash` が一致する登録を探す。無ければ `404`
3. 「ハッシュが一致し、かつ未確認」の行だけを更新して確認日時（`confirmed_at`）を入れ、**同じ更新で通知済みの印（`notified_at`）を空にする**（通知済みの商品を再登録して新しいリンクで確認すると、次の入荷でもう一度通知される。確認済みの行に同じリンクをもう一度送っても、通知の状態は変わらない）。更新される行が無かったときは、同じハッシュで確認済みの行があれば成功（同じリンクを何度開いても同じ応答）、なければ `404`（確認メールの再送でトークンが差し替わったあとの旧リンクは、確認できない）
4. 商品名を取って返す（商品が消えていれば空文字）

**レスポンス `200`**: `{"ok": true, "product_name": "商品名"}`

**エラー**

| ステータス | detail | いつ |
|---|---|---|
| `404` | `Not found` | token が不明（確認メールの再送で作り直されて古くなったリンクを含む） |
| `422` | 項目ごとのエラーの配列 | token が空・200 文字を超える |
| `429` | `送信回数の上限に達しました。しばらく待ってから再試行してください。` | 同じ送り元 IP から 1 分間に 6 回目以降 |
| `500` | `Internal error`（固定） | 取得・保存に失敗した（詳細はログに型とコードだけ残す） |

- 確認トークンに**有効期限は無い**。古くなるのは、確認メールを送り直して新しいトークンに差し替わったときだけ
- 確認済みの登録にだけ再入荷のメールを送る。再入荷のメールは、管理者が在庫を 0 から 1 以上にしたときに送る（上の `PATCH /api/products/{product_id}/stock`）。確認済みで未通知の登録がなくなるまで、1 回に 1000 件ずつ、最大 20 回（最大 2 万件）繰り返して送る
- 送るとき、`RESEND_API_KEY` が未設定・商品が非公開のときは送らず、登録は残る。1 人に送れなかったときは、その人の通知済みの印を戻して次回に回し、ほかの人へは送り続ける

---

## Shipping

送料は `shipping_size_rates`（032）の発送サイズ 8 種類 × 47 都道府県の 376 件。表が無いか空の場合だけコード内の既定額を使い、欠け・不正値・読み込み障害は 503。旧 `shipping_rates` は使わない。成功応答は `Cache-Control: no-store`。

### GET /api/shipping/rate

認証不要。`prefecture` を指定すると互換用の **60 サイズ**の送料 `{"fee": 940}` などを返す。未対応の都道府県は 400、読み込み障害は 503。

### GET /api/shipping/fees

認証不要。`prefecture` を指定すると `{"prefecture": "東京都", "fees": {"60": 940, ...}}` のように全 8 サイズの金額を返す。未対応の都道府県は 400、読み込み障害は 503。

### GET /api/shipping/table

認証不要。公開送料表用に `sizes`、`rates`（`size`・`prefecture`・`fee` の 376 件）、`size_info`（`size`・`max_edge_cm`・`max_kg`）を返す。読み込み障害は 503。

### GET /api/shipping/prefectures

認証不要。47 都道府県名の配列を返す。読み込み障害は 503。

### GET /api/shipping/rates

管理者認証が必要。`sizes`、`rates`、`size_info` と、保存時に送り返す 16 文字の `version` を返す。認証エラーは 401・403、読み込み障害は 503。

### PUT /api/shipping/rates

管理者認証が必要。`rates` に全 376 組を各 1 回、`version` に取得時の版を指定する。各行は `{"size": 60, "prefecture": "東京都", "fee": 940}` の形で、送料は 0〜100,000 の整数。保存後は GET と同じ形を返す。版が違えば 409、組の欠け・重複・不正値は 422、保存失敗は 500、今の送料表が欠けている（0 行でも 376 行でもない）ときは 503。版の照合と保存は DB 関数 `shipping_size_rates_save`（034）の 1 つのトランザクションで行い、保存どうしは直列なので、ほぼ同時に 2 人が保存しても後の保存は 409 になる（034 の実行前は、従来の「読む→照合→保存」の経路になり、この保護は働かない）。

---

## Orders

### POST /api/orders

注文と決済。購入手続きの画面（`/checkout`）から呼ぶ。

**認証**: 不要。ただし、会員として買うときは `Authorization: Bearer <会員のアクセストークン>` を付けてよい（2026-12-21 追加。管理者のトークンは付けない）。付いていても、**失敗は 401・403 にしない**: トークンが無効・期限切れ・メール未確認・管理者のアカウント・退会済み・会員の登録が未確定・認証や DB の障害のどれでも、ゲストの注文として続ける（注文・決済を会員の確認で止めない）。会員かどうかを確かめるのは、`checkout_id` 付きの流れで**新しい購入内容を確定するとき（既存の試行・注文の復旧の判定が済んだあと）だけ**。有効な会員なら、その会員のユーザー ID を注文の保存内容に入れ、保存の時点で DB が有効な会員かを確かめ直す（退会済みなら会員 ID なしで保存する。決済済みの注文は必ず保存する）。会員 ID は購入内容の指紋には含めず、同じ `checkout_id` の再送・復旧は最初に保存した状態のまま扱う（ゲストで作った購入をログイン後に再送してもゲストのまま、会員 A の購入を会員 B で再送しても A のまま）。`checkout_id` の無い従来の流れでは、会員のトークンを見ず、会員の注文にしない。購入画面は、認証の失敗（401・403）を「決済していない確定の失敗」とみなさず、購入 ID を捨てない。

**リクエストボディ**

```json
{
  "customer_name": "山田太郎",       // required
  "customer_email": "taro@example.com", // required, EmailStr
  "customer_phone": "090-...",       // optional
  "postal_code": "100-0001",         // standard・combined は required。event は optional（2026-12-25 から）
  "prefecture": "東京都",            // standard・combined は required（standard は送料の表にある都道府県。管理画面の「送料設定」の表）。event は optional
  "city": "千代田区",                // standard・combined は required。event は optional
  "address_line1": "1-1-1",          // standard・combined は required。event は optional
  "address_line2": "○○ビル 101",     // optional
  "note": "備考",                    // optional
  "items": [                         // required
    { "product_id": "uuid", "quantity": 1 }
  ],
  "source_id": "Square のカードのトークン", // optional（2026-12-24 から。044）。合計が 1 円以上なら必要。全額ポイント払い（合計 0 円）では送らない
  "checkout_id": "uuid",             // optional（2026-12-14 追加）。購入手続きごとの識別子（UUID）
  "expected_shipping_fee": 1000,     // optional。購入画面に出した送料（円）
  "expected_subtotal": 5000,         // optional（2026-12-15 追加）。購入画面に出した商品の小計（円。送料を除く）
  "delivery_method": "standard",    // optional。standard / combined / event
  "event_id": null,                 // event のとき必須の UUID。それ以外では指定しない
  "points_to_use": 0,               // optional（2026-12-23 追加）。使うポイント。既定 0。100 の倍数（整数だけ）
  "expected_points_used": 0,        // optional。購入画面に出した使用ポイント。points_to_use と違えば 409
  "expected_total": 13000           // optional。購入画面に出した支払い合計（円）= 小計 − 使用ポイント + 送料。違えば 409
}
```

**住所の入力ルール**（2026-12-25 追加。`routes/orders.py`。DB は変えないので本番 SQL は要らない）:
- 住所の 4 つ（`postal_code`・`prefecture`・`city`・`address_line1`）が必要かどうかは、受け取り方法（`delivery_method`）で決まる
- イベント受け取り（`event`）: 住所は送らなくてよい。4 つとも、キーが無い・空・空白だけ・`null` のどれでも注文を受け付け、空文字（`''`）で保存する。入力があれば前後の空白を除いて保存する。長さの上限は下の表のとおりで、超えたら `422`。建物名（`address_line2`）は従来どおり任意。送料の表との照合はしない（送料は 0 円）
- 通常発送（`standard`）・まとめて発送（`combined`）: 住所の 4 つが必須。どれかが無い・空・空白だけ・`null` なら `422`（`msg` は `Value error, お届け先の住所（郵便番号・都道府県・市区町村・番地）を入力してください`。エラー文に入力された住所の値は入れない）。この場合は在庫の確保も Square の呼び出しもしない
- 4 つのどれかに `null` が送られたときは、いったん `''` に読み替えてから上の判定をする（`_address_null_to_empty`）

**入力の上限**（超えたら `422`。2026-10-22 から）: 名前 1〜100 文字・電話 30・郵便番号 10 まで（通常発送・まとめて発送は 1 文字以上）・都道府県 10 まで（同）・市区町村 100 まで（同）・番地（`address_line1`）200 まで（同）・建物名（`address_line2`）200・備考 2,000・品目 1〜50・1品目の数量 1〜99・商品 ID 64・カードのトークン 1〜512・`checkout_id` 64。画面（`/checkout`）の入力欄も同じ上限にしている。`checkout_id` は UUID の形でなければ `422`（大文字・波括弧つきなどの表記は、小文字ハイフン区切りにそろえて扱う）

**処理**:
1. 回数制限（同じ送り元 IP から 1 分間に 5 回まで。超えたら `429`）。`SQUARE_ACCESS_TOKEN` が未設定なら `500`（`Square が設定されていません`）
2. 通常発送は商品ごとの発送サイズと個数、お届け先から送料を合計する（DB の `shipping_size_rates` 表。表に無い都道府県は `400`、送料表を確認できなければ `503`）。まとめて発送とイベント受け取りは送料 0 円で、送料表を読まない。イベント受け取りは対象イベントを決済前に確認する。`expected_shipping_fee` が付いていて、サーバーの送料と違えば、在庫の確保・決済の前に `409`（下の表）。商品代金 + 送料が 1 円未満なら `400`（`金額が 0 円の注文は受け付けられません。`）で、在庫の確保の前に断る（全額ポイント払いは除く。下の「全額ポイント払い」）。合計が 1 円以上なのに `source_id` が無ければ、合計と `expected_total` の照合のあとで `400`（`カード情報を確認できませんでした。ページを再読み込みして、もう一度お試しください。`。在庫の確保の前）。`checkout_id` が付いているときは、旧注文の照会のあと、新しい購入（または次の試行へ進むとき）にだけ送料を引く（支払い済みの再送の復旧は送料を読まない。[DD-04 の 32 章](04_バックエンドロジック.md)）
2-0. `checkout_id` が付いているときは、決済の途中経過と在庫の状態を表 `checkout_attempts` に記録しながら進める（2026-12-14 追加・同日作り直し。詳しくは [DD-04](04_バックエンドロジック.md) の「26-3-1」）。流れは、①旧注文（`orders.checkout_id`）を先に照会する（エラーなら表の行も作らず決済の前に `500`）、②購入内容の指紋（商品・数量・都道府県・受け取り方法・イベント ID。メールは含めない。イベント受け取りでは都道府県が空のことがある。指紋は、前後の空白を除いたあとの値で作る）で行を作る、③決済の前に購入内容（価格・送料・合計・お届け先など）を控え（`snapshot`）に確定して保存し、DB 関数で在庫を原子的に確保する、④Square の注文を作って ID を保存し、決済する（応答の `payment.status` が `COMPLETED` のときだけ決済成功。他は結果不明）、⑤控えの内容で DB 関数が注文・明細・完了を 1 度に保存する（完了で控えは消える）。同じ `checkout_id` の行が既にあるとき: 指紋が違えば `409`（`この購入手続きは別の内容で行われています。ページを再読み込みして、もう一度最初からお試しください。`。注文番号は返さない。メールだけが違う再送は同じ購入として扱い、最初の連絡先で保存する）、`completed` なら明細を確かめて既存の注文を返す、5 分以内の `processing` は `429`（`前の処理が続いています。少し待ってからご確認ください。`）、`uncertain`・`charged`・5 分を過ぎた `processing` は照会する。照会では、Square の注文の支払い ID を GetPayment で確かめ、状態 `COMPLETED`・金額が控えの合計と一致・通貨 `JPY`・注文 ID 一致・返金額が 0 または無し、のすべてがそろうときだけ支払い済み（`charged` で支払い ID を記録済みの遅れた保存でも同じ確認をする）として再決済せず注文を保存して成功を返す。未払いの確定は、Square の注文を取り消し、再取得して `CANCELED` かつ支払いなしと確認できたときだけで、在庫を 1 度だけ戻して新しい試行（試行番号 +1。Square のキーも別）でやり直す。確認できなければ `uncertain`（`charged` の保存前の確認なら `charged`）のまま `502` の `決済の確認中です。お問い合わせください。` と管理者通知「決済結果不明（再送）」。`failed` は試行番号を 1 増やしてやり直す。Square の注文 ID が無い試行（`charged` 以外）は、決済が行われていないと確定できるので、在庫を 1 度だけ戻して新しい試行に進む（次の試行への遷移はすべて DB 関数 `attempt_advance` で、行をロックして状態を確かめるので、同時に来た要求のうち 1 つだけが進み、負けた側は `429`）。カード拒否のあと在庫の返却自体が失敗したときは、お客様には `402` を返し、状態は `failed` にせず `processing`・確保中のまま残して管理者に通知（件名「在庫の返却に失敗」）する（5 分後の再送で自動回収される。購入画面は `402` で識別子を捨てるため、再送が来ないときは管理者が `attempt_release_stock` を SQL で呼ぶ）。⑤の注文の保存では、今回新しく保存した処理だけが確認メール・管理者通知を送る。在庫が確保中でない試行（手動などで戻された後）は注文を自動では保存せず、重大通知（件名「課金済みだが在庫が戻されている」）と `500` にする（状態は `charged` のまま）。既存の注文に明細が無いときは、試行を完了にせず「注文の明細欠落」の通知と `500` にする。再送で `charged` の保存に進むときも、GetPayment で `COMPLETED`・金額・通貨 `JPY`・注文 ID の一致・返金なしを確かめてから保存する（確認できなければ `502`。在庫が戻されていても新しい試行には進まず、この確認をする）。`checkout_attempts`・旧注文の照会・在庫の DB 関数でエラーになったときは、決済の前に `500`（`注文の受付に失敗しました。時間をおいて再度お試しください。`）で止める（お金は動かない）。表と関数の作成（migration 030）はデプロイの前に必要
2-1. `checkout_id` が付いていて、同じ値の注文が既に保存されていれば、決済も在庫の確保もせず、その注文に明細（`order_items`）が 1 件以上あることを確かめてから、成功応答（`{"order_id": "既存の注文の ID"}`）を返す。明細が無い・確認に失敗したときは、管理者に件名「注文の明細欠落」の重大通知メールを送って `500` を返す（2026-12-14 追加。決済は成功したのに応答が画面に届かず、お客様が押し直したときの二重請求を防ぐ）
3. 商品を読み、無ければ `404`（`商品が見つかりません`。商品 ID が UUID の形でないときも同じ。2026-10-23）、非公開なら `400`（`この商品は現在購入できません: 商品名`）
4. 在庫が足りなければ `409`（`在庫が不足しています: 商品名、…`）
5. 商品ごとに在庫を減らす（`decrement_stock`）。ほかの注文と同時で足りなくなったら、減らした分を戻して `409`
6-0. （`checkout_id` 付き。2026-12-15 追加。手順 5 の在庫の確保のあと、**手順 6 で Square の注文を作る直前**）その試行がまだ `processing`（試行の番号も同じ）かを 1 つの更新で確かめ、違えば `500`（注文の受付に失敗しました）で止めて Square には触れない。5 分を過ぎて止まっていた要求が再開したとき、その間に `POST /api/orders/recover` が `failed` に確定していた・別の要求が次の試行に進めていた場合に、決済へ進まないための確認
6. 小計 + 送料 を Square で決済する。まず Square の注文 API（`POST /v2/orders`）で、商品の明細（`line_items`。商品名・数量・税込単価）と送料（`service_charges`。名前は `送料`、`calculation_phase` は `TOTAL_PHASE`、固定額。送料が 0 円なら付けない）を分けた注文を作る（2026-12-14 追加。Square の売上・領収書に商品と送料が別々に出る）。Square の応答の注文 ID（空でない文字列）・合計（通貨 `JPY`・整数）・金額がサーバー計算の合計と一致することを確かめてから、決済 API（`POST /v2/payments`）に `order_id` と合計額を渡す。サイトの `orders` に小計・送料・合計を記録する。通常発送の送料は商品ごとの発送サイズと個数から合計し、まとめて発送とイベント受け取りは 0 円。結果ごとに次のとおり（2026-10-23 に今のコードに合わせた）
   - 注文 API の失敗・時間切れ・つながらない・応答の形が不正・通貨や金額の不一致 → まだ決済していないので在庫を戻して `502`（`決済サービスでエラーが発生しました。時間をおいて再度お試しください。`。接続の時間切れだけは `決済サービスにつながりませんでした。…`）。Square の詳細な説明は利用者に見せず、ログに残す。管理者への「決済結果不明」のメールは送らない
   - カードが拒否された・Square が 4xx（429 を含む）を返した → 在庫を戻して `402`（Square の説明。無ければ・本文が読めなければ固定文言 `決済に失敗しました`）。最初の送信（先行する不明な試行が無い）の 4xx は未決済と確定できるので再送せず、作った注文を取り消す。先行する不明な試行があるときは、`errors` 先頭の `category` が `PAYMENT_METHOD_ERROR`（カード拒否など）の 4xx だけを 402 とし、それ以外の 4xx（429・`category` なし・本文なし）は下の「決済されたか不明」と同じ扱い
   - Square につながらない（接続の時間切れ） → 決済はされていないので在庫を戻して `502`（`決済サービスにつながりませんでした。時間をおいて再度お試しください。`）
   - 注文 API の呼び出しで結果が分からない失敗（時間切れ・接続の切断・5xx・成功なのに本文が壊れている）→ 同じ `idempotency_key` で最大 1 回だけ再送する。再送しても失敗なら在庫を戻して `502`
   - 決済 API に最初から接続できなかった（`ConnectTimeout`）→ 在庫を戻して `502`（`決済サービスでエラーが発生しました。時間をおいて再度お試しください。`）
   - 決済 API の結果が分からず、同じキーで 1 回再送してもなお分からない（時間切れ・接続の切断・5xx・成功なのに本文が壊れている）→ 決済された可能性があるので**在庫は戻さず**、Square の注文も取り消さず、管理者に件名「決済結果不明」のメール（Square の注文 ID を含み、注文も取り消していないことを明記）を送り（Square の画面で決済の有無を確かめて手で処理してもらう）、`502`（`決済の結果を確認できませんでした。二重のお支払いを防ぐため、再度ご注文される前にお問い合わせページよりご連絡ください。`）。成功（2xx）の応答は `errors` キーの有無（`[]` や `null` でも）では判定せず、`payment.id` が無い・null・空・文字列でないときも同じ。3xx など 2xx・4xx 以外の応答も同じ。メールの本文は固定で、再送の有無では書き分けない（件名は「決済結果不明」、Square 注文 ID と、在庫も注文も戻していないことが入る）。最初の送信が結果不明だったあとの再送が接続の時間切れ（`ConnectTimeout`）になったときも、不明のまま同じ扱い。画面はこの文言を見て「注文し直さずに連絡して」と案内する（上の「サーバーの文言を変えるときの注意」）
   - 決済 API が `IDEMPOTENCY_KEY_REUSED`（同じキーで別の内容の決済が送られた）を返した → 先の決済でお金が動いたかもしれないので、上の「決済されたか不明」と同じ扱い（在庫は戻さず、Square の注文も取り消さず、管理者に件名「決済結果不明」のメールを送り、お客様には `502`）（2026-12-14 追加）
   - Square に渡すキー（`idempotency_key`）は、`checkout_id` が付いていれば `checkout_id` から決まる値にする（注文の作成・決済・取り消しで別の値。試行番号が 2 以降のときは、さらに別の値になる。2026-12-14 追加）。同じ購入の再送では同じキーになり、Square が元の結果を返す。`checkout_id` が無いときは従来どおり毎回新しいキー（2026-12-14 追加）
   - 決済が確実に失敗したとき（上の `402`・`502`、4xx、注文の合計の不一致、決済前の確認の失敗）は、作った Square の注文を取り消す（`PUT /v2/orders/{注文ID}`。注文作成の応答の `version` と店舗 ID を付け、`state` は `CANCELED`。時間切れなどのときは同じ内容で 1 回再送。2026-12-14 追加）。注文 API の応答の合計が壊れていても、注文 ID と `version` が読めれば取り消してから `502` にする。取り消しに失敗してもお客様に返すエラーは変えず、ログ（ステータスとエラーコードのみ）に残す。「決済されたか不明」のときは取り消さない
7. （`checkout_id` が付いているときは、上の 2-0 のとおり、在庫の確保・戻し・注文の保存を DB 関数で行う。次の記述は `checkout_id` が無い要求の従来の流れ）`orders`（状態 `paid`。`checkout_id` があれば一緒に）と `order_items` を記録する。`checkout_id` が既に保存されている（同時に 2 回送られた）ために保存が断られたときは、この要求で確保した在庫を戻し、先に保存された注文を、上と同じく明細を確かめてから成功応答として返す（明細が無いときは通知して `500`）（2026-12-14 追加）。`checkout_id` が無い要求では、`orders` の挿入に `checkout_id` の列を含めない（029 適用前の古い画面からの注文を失敗させないため）。それ以外の保存の失敗は、管理者に「CRITICAL: 課金済み注文レコード作成失敗」のメールを送り、`500`（`注文処理中にエラーが発生しました。お支払いは完了しています。…`）
8. 購入者に確認メール、管理者に新規注文のメールを送る（送れなくても注文は成功）。管理者へのメールの「お届け先」の行は、イベント受け取りで住所が全部空なら「お届け先: なし（イベント受け取り）」、イベント受け取りでも住所が 1 つでも入力されていれば通常どおり「お届け先: 都道府県市区町村番地」（2026-12-25）。購入者への確認メールは、イベント受け取りでは住所を載せない（従来どおり）

**レスポンス `200`**: `{"order_id": "uuid"}`（2026-12-23 から、`checkout_id` 付きで**新しく保存したとき**は `{"order_id", "points_used": 使ったポイント, "points_awarded": 付与ポイントの見込み, "total": 支払い合計}`。再送で既存の注文を返すとき・`checkout_id` の無い流れは `{"order_id"}` だけ。`points_awarded` は見込みで、保存の時点で会員が退会していたなど実際は付与されなかったときは、実際の値（注文の `points_awarded`）と違う）

**ポイントに関するステータス**（2026-12-23 追加。どれも在庫・ポイントの確保や Square の決済の前に止まるか、確保を戻して止まるので、お金は動かない。`409`・`503` の `detail` は辞書 `{"code": ..., "message": ...}`）:

| ステータス | `code` | 意味 |
|---|---|---|
| `400` | （文字の `detail`） | `checkout_id` の無い従来の流れで `points_to_use` か `expected_points_used` が 1 以上（確保したポイントを確実に戻せないため、ポイントは使えない） |
| `409` | `points_member_required` | ポイントを使うのに、会員を確かめられない（トークンが無い・無効・メール未確認・管理者・退会済み・Supabase Auth や DB の障害）。ゲストに切り替えて定価で決済することはしない。認証の障害のときは `retryable: true` と「時間をおいて再度」の文言 |
| `409` | `points_disabled` | ポイント機能のスイッチが OFF |
| `409` | `points_over_limit` | 使える上限を超えている。`max_points`（使える上限。100 の倍数）が付く。上限は `_max_points_for`（2026-12-24 に受け取り方法で分けた。044）: `event`・`combined` で送料 0 円なら、小計が 100 の倍数なら小計、そうでなければ「小計 − 100 円」を 100 単位に切り下げ。それ以外（`standard`）は「小計」「合計 − 100 円」の小さい方を 100 単位に切り下げ（100 円は Square の最小の決済額の仮の値。カードの請求は「0 円か 100 円以上」）。文言（`この注文で使えるポイントは N ポイントまでです。`）は変えていない |
| `409` | `points_insufficient` | 残高不足（期限切れは先に失効させて比べる）。`balance` が付くことがある |
| `409` | `points_changed` | `expected_points_used` が、サーバーの値（`points_to_use`）と違う。`points_used` が付く |
| `409` | `total_changed` | `expected_total` が、サーバーの計算（小計 − 使用ポイント + 送料）と違う。`subtotal`・`shipping_fee`・`points_used`・`total` が付く |
| `409` | `member_unavailable`・`invalid_points`・`invalid_items` | DB の確保（`attempt_reserve_v2`）が断った（確保の時点で会員が有効でない・使用の指定が正しくない・購入内容が正しくない）。何も変えていないので、試行は `failed` に確定する |
| `409` | （文字の `detail`） | 在庫不足は従来どおり文字列の `detail`（`code` なし。ポイントも確保していない） |
| `422` | — | `points_to_use` が整数でない・負・100 の倍数でない・上限（2,147,483,600）超。`expected_points_used`・`expected_total` が整数でない・範囲外 |
| `503` | `points_unavailable` | ポイントの設定や残高を読めない（OFF や 0 と取り違えず、決済しない） |

**使用ポイントを変えて同じ `checkout_id` で送ると**、購入内容の指紋（`points_to_use` を混ぜて作る。使わないときは従来のまま）が違うので 409（別の内容）になる。購入画面は、確定したポイント関係の失敗（上の 409）のあとは `checkout_id` を作り直し、**結果が分からない失敗（タイムアウト・5xx・通信断）のあとは作り直さない**（二重に決済しないため）。

**ポイントを使うときの流れ**: 会員を確かめる → スイッチ・上限・残高・`expected_*` を確かめる → 購入内容の控え（`snapshot`）に `points_used` と合計を入れる → DB 関数 `attempt_reserve_v2` で在庫とポイントを**一緒に**確保（付与に使う率もここで決まり、控えに入る）→ Square の注文に、ポイントの値引き（商品の行ごとに按分した `FIXED_AMOUNT`・商品の行だけに当て、送料には掛けない。合計は必ず使用ポイントと同じ）を付けて決済 → 注文の保存で、使用の確定・付与・最終購入日と期限の更新を同じ処理で行う。決済が確実に失敗したときは、在庫と一緒にポイントを戻す。結果不明のときは戻さない。Square が返した合計が、サーバーの計算（小計 − 使用ポイント + 送料）と違えば、決済せずに注文を取り消して 502。決済済みのまま保存できなかった購入の通知（重大通知）には「ポイント使用あり（N pt）」の行が入る。

**全額ポイント払い（合計 0 円・カードの決済なし）**（2026-12-24 追加。DB は 044）:

- **条件**: `checkout_id` 付きの流れで、次をすべて満たすとき（`_is_free_order`）。`delivery_method` が `event` か `combined`・送料 0・小計 1 円以上・`points_to_use` = 小計・会員を確かめられた・`expected_total` = 0 で送られている・`expected_points_used` が送られている（`points_to_use` と同じ）。0 円かどうかは、サーバーが DB の価格で計算した合計だけで決める（画面から「0 円の注文」の印は受け取らない）。合計 0 円で条件を満たさなければ `400`（`金額が 0 円の注文は受け付けられません。`）。`checkout_id` の無い流れでは、ポイントを使えないので全額ポイント払いもできない（`400`）
- **送る内容**（購入画面）: `source_id` を付けず、`delivery_method`（`event` なら `event_id`）・`points_to_use` = 小計・`expected_points_used` = 小計・`expected_total` = 0・`expected_shipping_fee` = 0・`expected_subtotal` = 小計。`source_id` が付いていても使わない
- **流れ**: 会員の確認 → 上限・残高・`expected_*` の確認 → `attempt_reserve_v2` で在庫とポイントを一緒に確保（044 で 0 円を通す） → **Square には触れず**（注文も決済も作らない）、`attempt_save_order` で注文を保存する（支払い ID は空。試行は `charged` にせず `processing` → `completed`）。付与は 0 になる。確認メールの【取引番号】は「カード決済なし（ポイントで全額）」、管理者への通知には「支払い: ポイントのみ（カード決済なし）」の行が入る
- **応答**: 新しく保存したときは `{"order_id", "points_used", "points_awarded": 0, "total": 0}`。既存の注文を採用したときは `{"order_id"}`
- **保存できなかったとき**（お金は動いていない。課金済みの重大通知は出さない）:

| ステータス | 意味 |
|---|---|
| `500` | `注文は確定していません。もう一度お試しください。` 保存に失敗し、確保した在庫とポイントを戻して試行を `failed` にできた（すでに戻っていた場合も含む） |
| `500` | `注文の状況を確認できませんでした。少し待ってから、もう一度お試しください。` 保存に失敗し、在庫とポイントを戻せたかを確かめられなかった（返却の呼び出しの失敗・別の要求が先に進めた・応答だけ失われて保存済みの可能性）。同じ `checkout_id` の再送で状況が分かる。返却の呼び出しが失敗したときは、管理者に件名「在庫とポイントの返却に失敗（全額ポイント払い）」の通知が届く |
| `409` | `invalid_points`。044 を流す前の DB に、新しいサーバーから全額ポイント払いを送ったとき（DB の確保が 0 円を断る）。何も変えていない |

**送料に関するステータス**（2026-12-14 追加。どれも在庫の確保・決済の前に止まるので、お金も在庫も動かない）:

| ステータス | 意味 |
|---|---|
| `409` | `expected_shipping_fee` がサーバーの送料と違う。`detail` は文字ではなく辞書: `{"code": "shipping_fee_changed", "message": "送料が変更されました。金額をご確認のうえ、もう一度お試しください。", "shipping_fee": 今の送料}`。購入画面は送料表と商品の情報を取り直して送料と合計を直し、「送料が変更されました（新しい送料: ○○円）。合計金額をご確認のうえ、もう一度購入ボタンを押してください。」と出す。`expected_shipping_fee` を付けないときは照合しない |
| `409` | `expected_subtotal` がサーバーの小計（DB の今の価格 × 個数の合計）と違う（2026-12-15 追加）。`detail` は辞書: `{"code": "price_changed", "message": "商品の価格が変わりました。最新の価格をご確認のうえ、もう一度お試しください。", "subtotal": 今の小計, "shipping_fee": 今の送料（計算できなければ null）}`。在庫の確保・Square より前に止まる。送料も違うときは、`shipping_fee_changed` ではなく **`price_changed` を優先** して返す。`checkout_id` 付きで、事前チェックが失敗した直後に同じ `checkout_id` の行を別タブが作っていれば、`shipping_fee_changed` と同じく行を読み直して既存の試行の判定に載せる。行を作ったあとの商品の読み直しでも、同じ照合をする（管理者が価格を変えた場合）。既に行がある再送では、購入内容の控え（`snapshot`）が正なので照合しない |
| `422` | `expected_subtotal` が整数でない・0 未満・上限（`MAX_ORDER_SUBTOTAL` = 50 行 × 99 個 × 1 個の価格の上限 2,147,483,647 円）超。`expected_shipping_fee` が整数でない（小数・文字・`true`/`false`）・0 未満・1,000,000,000（10 億円）超。上限は、入力の上限から出た理論上の最大（50 行 × 99 個 × 送料 1 件の上限 100,000 円 = 4.95 億円）に余裕を持たせた値。以前は 1 億円としていたが、個数ぶんの合計では足りないので 10 億円にした |
| `400` | 未対応の都道府県。または商品代金 + 送料が 1 円未満（`金額が 0 円の注文は受け付けられません。`。全額ポイント払いの条件を満たす 0 円は除く。2026-12-24）。または合計が 1 円以上なのに `source_id` が無い（`カード情報を確認できませんでした。ページを再読み込みして、もう一度お試しください。`。2026-12-24） |
| `503` | 通常発送で送料表を確認できない（`送料を確認できませんでした。時間をおいて、もう一度お試しください。`）。既定の金額では決済しない。`checkout_id` 付きでも、すでに支払い済みの再送の復旧では送料を読まないので、この `503` にはならない |

`expected_subtotal` を省くと、商品の小計は照合しない（古い画面との互換）。

**`checkout_id` を付けたときに増えるステータス**（2026-12-14 追加）:

| ステータス | 意味 |
|---|---|
| `409` | 同じ `checkout_id` が別の購入内容（商品・数量・都道府県・受け取り方法・イベント ID）で使われた（`この購入手続きは別の内容で行われています。…`。注文番号は返さない）。在庫不足（`在庫が不足しています: …`、在庫の確保の競合は `在庫が不足しています（他の注文と競合しました）`）の `409` もある |
| `429` | 同じ購入の前の処理が続いている、または同時に届いた別の要求との競合に負けた（`前の処理が続いています。少し待ってからご確認ください。`）。在庫にも Square にも触れていない。送りすぎの `429` とは別。**在庫を確保する時点で、自分の試行がほかの要求に追い越されていた場合も同じ `429`**（2026-12-15 追加。例: 止まっていた古い要求が再開したとき、その間に recover が試行を `failed` にし、別のタブが次の試行を始めていた）。この場合は在庫は減らさず、画面は購入 ID を保つ。**本当の在庫不足は従来どおり `409`**（`在庫が不足しています（他の注文と競合しました）`）で、画面は購入 ID を消してよい |
| `500` | `checkout_attempts`・旧注文の照会・在庫の DB 関数のエラー（`注文の受付に失敗しました。時間をおいて再度お試しください。`。決済の前に止めたので、お金は動いていない）。または、決済は成功したが注文の保存（`attempt_save_order`）に失敗した（`注文処理中にエラーが発生しました。お支払いは完了しています。…`。状態は決済済みのまま残り、管理者に「課金済み注文レコード作成失敗」の通知が届く。同じ購入の再送で保存だけがやり直される） |
| `502` | 結果不明の購入を Square に照会しても確認できない（`決済の確認中です。お問い合わせください。`）。在庫は戻さず、管理者に重大通知（件名「決済結果不明（再送）」）を送る |

---

### POST /api/orders/recover（2026-12-15 追加）

前回の注文（同じ `checkout_id` の購入）の状況を確かめ、決済済みで保存されていない注文があれば保存する。Square で決済が済んだのに注文の保存に失敗し、さらに送料表が読めない（503）ときでも、購入画面が復旧できるようにするための窓口。認証は不要（`POST /api/orders` と同じ）。

```json
{ "checkout_id": "uuid" }       // required。購入画面が購入ごとに作った UUID。UUID でなければ 422
```

**新しい決済は始めず、送料表も商品の価格も読まない**。判定と復旧は、表 `checkout_attempts` の行と、その購入内容の控え（`snapshot`）だけで行う。入力が `checkout_id` だけなので、購入内容の照合（指紋）はしない（控えを正とする）。回数制限は `POST /api/orders` と共有する（同じ送り元 IP から 1 分間に 5 回まで）。

**レスポンス `200`**: `{"order_id": "uuid"}`（`POST /api/orders` の成功と同じ形）。完了済みの注文、または今回復旧して保存した注文。

| ステータス | 意味 |
|---|---|
| `404` | 確認・復旧できる注文がなく、対象 ID の封鎖が確定した。`detail` は `{"code": "checkout_sealed", "message": "確認できる注文はありません。新しい購入手続きでご注文ください。"}`。遅れて到着した同じ ID の注文を防ぐ。封鎖不能・結果不明なら 503。 |
| `422` | `checkout_id` が UUID でない |
| `429` | 回数制限。または 5 分以内の処理中（前の処理が続いている。状態は変えない） |
| `500` | Square 未設定（照会が必要なとき）、`checkout_attempts`・注文の DB エラー、`completed` なのに注文が無い・明細が無い、決済済みの注文の保存に失敗 |
| `502` | Square で支払いを確認できない（`POST /api/orders` の再送と同じ。状態は `uncertain` のまま） |
| `503` | いまは状況を確認できない。`detail` は辞書 `{"code": "recover_unavailable", "message": "いまは注文の状況を確認できません。時間をおいてもう一度お試しください。"}`。次の場合: Square の取り消しを確認したあと、または Square の注文 ID が無い試行を `failed` に確定したあと、または `failed` で在庫が残っていた試行で、在庫の返却の呼び出しが失敗した（在庫は確保中のまま。管理者へ重大通知。次の recover か `POST /api/orders` が返却をやり直す）／試行の行が無いときの `orders` の照会に失敗した／封鎖ができない・結果を確認できない／処理中に別のタブが行を変え、1 回読み直して判定し直しても、もう一度食い違った |

判定: `completed` なら注文を 200 で返し、直近の `processing` は 429。支払いを確認できれば復旧する。注文が無く未決済と確定した場合は対象 ID を封鎖してから 404 を返す。競合時は読み直し、確定できなければ 503。詳しくは [DD-04](04_バックエンドロジック.md) の「26-3-2」。

**競合の読み直し**（2026-12-15 追加）: 在庫を返す直前に、別のタブの `POST /api/orders` が次の試行に進めていた場合は、行を 1 回読み直して判定し直す（最新が処理中なら `429`、完了なら `200`、読み直しても再び食い違えば `503`）。**個人情報の控え（`snapshot`）の扱い**: 失敗に確定するとき、在庫を確保していなければ、同じ更新で控えを消す。在庫を確保していれば、在庫の返却のときに消える。在庫が無い `failed` の行に控えが残っていれば、recover が消す（失敗しても応答は 404 のまま）。

**試行の行が無いとき**: 旧注文を照会し、注文がなければ封鎖行を挿入する。別の注文処理と競合した場合は読み直し、封鎖を確認できたときだけ `checkout_sealed` の 404 を返す。

---

### GET /api/orders

全注文（新しい順）。

**認証**: Bearer JWT 必須
**レスポンス `200`**: 注文の配列（`orders` の全列。`carrier`・`tracking_number` を含む）

---

### GET /api/orders/{order_id}

注文1件と、その明細。

**認証**: Bearer JWT 必須

**レスポンス `200`**: 注文の全列に `items`（`order_items` の配列: 商品名・単価・数量など）を足したもの
**レスポンス `404`**: `{"detail": "Not found"}`

---

### PATCH /api/orders/{order_id}

注文の状態を変える。

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "status": "shipped",          // "paid" | "shipped" | "delivered"（"cancelled" は 400。下の説明）
  "carrier": "ヤマト運輸",       // optional。status が shipped のときだけ保存する
  "tracking_number": "1234...", // optional。status が shipped のときだけ保存する（1 件だけのとき。古い使い方）
  "tracking_numbers": ["1234...", "5678..."]  // optional（2026-12-23 追加）。複数口。tracking_number より優先する
}
```

`tracking_numbers`（複数口。荷物ごとに 1 件）: 10 件まで・1 件 30 文字まで。前後の空白を除き、空の要素を捨て、同じ番号は 1 件にまとめる。11 件以上、31 文字以上の番号、英数字とハイフン（`-`）以外の文字（カンマ・読点・改行・空白・`&`・`#`・全角など）を含む番号があると `422`（「追跡番号は英数字とハイフン（-）だけで入力してください」）。空欄を除く前のリストが 51 件以上でも `422`。保存は `orders.tracking_number` に改行でつないで入れる（DB の変更は無い。空のリストは番号なし）。以前のカンマ・読点区切りで保存された値も、読むときに分けて扱う。

**副作用**: イベント受け取り以外の注文を `shipped` にしたとき、購入者に発送のお知らせを送る（配送会社・追跡番号があれば本文の「配送情報」に入れる。番号が 1 件なら「お問い合わせ番号: …」、複数なら「お問い合わせ番号（n 個口）:」の下に 1. 2. … と並べる。佐川急便・日本郵便は番号入りの追跡 URL を番号ごとに入れる。ヤマト運輸は番号を URL で渡せないため、公式の検索ページ `https://toi.kuronekoyamato.co.jp/cgi-bin/tneko` を 1 回だけ「お問い合わせ番号検索ページ」として載せ、「上のページで、お問い合わせ番号を入力して検索してください」（複数のときは「複数の番号をまとめて検索できます」を足す）と案内する）。イベント受け取りの注文や、ほかの状態では発送メールを送らない。

**レスポンス `200`**: 更新後の注文

**`cancelled` は送れない**（2026-12-23 から）: `status` に `cancelled` を送ると `400`（`キャンセルは注文の詳細の「キャンセル」ボタン（専用の操作）から行ってください。`）。キャンセルは、付与ポイントの取り消し・使用ポイントの返却と一緒に行う必要があるため、専用の `POST /api/orders/{order_id}/cancel` だけで行う。**キャンセル済みの注文の状態を変えようとすると `409`**（`キャンセル済みの注文の状態は変えられません。画面を更新してください。`。DB のトリガーが拒む）。

---

### POST /api/orders/{order_id}/cancel（2026-12-23 追加）

注文をキャンセルする。DB 関数 `order_cancel` が、付与ポイントの取り消し・使用ポイントの返却・状態の変更を **1 つの処理**で行う。**Square の返金は行わない**（返金は Square の管理画面で別に行い、返金したら、管理画面でもキャンセルする運用）。

**認証**: Bearer JWT 必須（管理者）
**リクエストボディ**: なし

**レスポンス `200`**

```json
{ "result": "cancelled", "points_revoked": 120, "points_refunded": 500 }
```

| 項目 | 内容 |
|---|---|
| `result` | `cancelled`（今回キャンセルした）／`already_cancelled`（すでにキャンセル済み。何も変えない。二重に押しても、ポイントは二重に動かない） |
| `points_revoked` | 取り消した付与ポイント |
| `points_refunded` | 返した使用ポイント |

応答に注文の行は含まない（画面が読み直す）。ポイントに触れるのは、会員の注文（有効な会員）で、購入手続きの識別子（`checkout_id`）があり、付与か使用があるときだけ。ゲスト・退会した会員の注文は、状態だけを変える。取り消す量は、台帳を探さず、注文の `points_awarded`・`points_used` を元にする。付与の取り消しで残高がマイナスになることがある。返したポイントの有効期限は延ばさない。

| ステータス | 意味 |
|---|---|
| `404` | 注文が無い・ID が UUID の形でない（`注文が見つかりません`） |
| `409` | DB のトリガーが拒んだ。または、処理の途中で注文の会員が変わった（退会など）ため、1 回やり直しても同じだった（`注文の内容が変わったため、キャンセルできませんでした。画面を更新してから、もう一度お試しください。`） |
| `503` | DB の障害・結果の形が想定外（`キャンセルできませんでした。時間をおいてもう一度お試しください。`など）。結果が分からないことがあるので、画面は注文を読み直す |

---

## Members（会員。2026-12-21 追加）

会員（お客様）の API と、管理画面の会員の API。ルーターは `backend/app/routes/members.py`。会員登録・ログイン・パスワードの再設定は Supabase Auth をブラウザから直接呼ぶので、この API には無い。機能の全体は [FT-28](../01_BD/features/17_会員機能.md)、DB は [DD-05](05_データベース詳細.md) の「会員の表」。

### 会員 API の共通ルール

- **認証**: `Authorization: Bearer <会員のアクセストークン>` 必須。次の順で確かめ、すべて満たさないと通さない。
  1. トークンが有効（ヘッダーなし・無効・期限切れは `401`）。
  2. メール確認済み（未確認は `403` `email_not_confirmed`）。
  3. 管理者でない（管理者の名簿 `admin_users`・`ADMIN_ALLOWED_EMAILS` のどちらかにいれば `403` `admin_account`）。管理者の判定ができないときは `503`。
  4. 有効な `members` の行がある（行がなければ `403` `member_not_initialized`・退会済みは `403` `member_withdrawn`）。`POST /api/members/me/initialize` だけは、この 4 を外す。
- **403・409 などの `detail`** は辞書 `{"code": "...", "message": "..."}`。画面は `code` で案内を分ける。
- **`503`** は `{"code": "member_unavailable", "message": "いまは会員情報を確認できません。時間をおいてもう一度お試しください。"}`（認証基盤や DB の障害。原文は返さない）。
- **行の絞り込み**: 会員の行・注文は、検証済みトークンのユーザー ID だけで絞る。入力で他人の ID を指定する手段はない。
- **応答のキャッシュ**: Authorization 付きの API は `Cache-Control: no-store`。
- **ログ**: メール・トークン・QR の値・例外の原文は、ログにもエラー文にも出さない。
- **回数制限**（`429`）: 登録の確定（initialize）・退会は IP ごとに 1 分 5 回まで。そのほかの会員 API は IP ごとに 1 分 60 回まで。会員証の発行は会員ごとに 1 分 6 回まで。カウントはサーバーのプロセスの中で数える。

### 会員情報の形

```json
{
  "email": "（ログインのメールアドレス。表示用。members には保存しない）",
  "name": "氏名（注文の customer_name に入れる）",
  "name_kana": "フリガナ",
  "phone": "電話番号（注文の customer_phone に入れる）",
  "postal_code": "郵便番号",
  "prefecture": "都道府県",
  "city": "市区町村",
  "address_line1": "番地",
  "address_line2": "建物名・部屋番号",
  "created_at": "登録日時",
  "updated_at": "更新日時（保存のときの expected_updated_at に使う）"
}
```

未入力の項目は `null`。長さの上限は、氏名・フリガナ 100、電話 30、郵便番号 10、都道府県 10、市区町村 100、番地・建物名 各 200（注文 API の上限と合わせてある）。

### POST /api/members/me/initialize

会員登録の確定。メール確認済み・管理者でないアカウントの `members` の行を作る（すでにあれば何もしない。何度呼んでもよい）。メール確認のリンクの画面と、ログイン直後の会員情報の読み込みから呼ぶ。

**認証**: 会員（上の 1〜3。行の確認はしない）／**リクエスト**: なし／**レスポンス `200`**: 会員情報

| ステータス | 意味 |
|---|---|
| `401`・`403`・`503` | 共通ルールのとおり |
| `409` | 退会済みのアカウント（`code: member_withdrawn`。退会済みの行は復活させない） |
| `429` | 回数制限 |

### GET /api/members/me

会員情報を返す。**認証**: 会員／**レスポンス `200`**: 会員情報。行が未作成なら `403`（`member_not_initialized`）で、画面は initialize を呼んでから読み直す。

### PATCH /api/members/me

会員情報を更新する。送った項目だけを更新する（送らない項目は変えない。空文字は「消す」＝ `null`）。

**認証**: 会員

**リクエストボディ**

```json
{
  "expected_updated_at": "2026-12-21T01:23:45.678901+00:00",  // required。取得したときの updated_at
  "name": "山田花子",                                           // 以下の 8 項目は任意
  "name_kana": "ヤマダハナコ",
  "phone": "090-0000-0000",
  "postal_code": "100-0001",
  "prefecture": "東京都",
  "city": "千代田区",
  "address_line1": "1-1-1",
  "address_line2": "○○ビル 101"
}
```

- `expected_updated_at` は**必須で、タイムゾーン付きの日時の文字列だけ**。数値（UNIX 秒など）・真偽値・`null`・時差のない日時は `422`。
- DB の今の `updated_at` と一致したときだけ更新する。一致しなければ更新せず `409`。
- 知らない項目（`user_id`・`withdrawn_at` など）を付けると `422`。

**レスポンス `200`**: 更新後の会員情報（新しい `updated_at` を含む）

| ステータス | 意味 |
|---|---|
| `403` | 更新の時点で退会済みだった（`code: member_withdrawn`）。ほかは共通ルールのとおり |
| `409` | `expected_updated_at` が今の `updated_at` と違う（別のタブ・端末で先に更新された。`code: member_conflict`）。古い入力で新しい変更を上書きしない |
| `422` | 長さの上限超過・知らない項目・`expected_updated_at` が無い／形が違う |
| `429`・`503` | 回数制限・障害 |

### GET /api/members/me/orders

本人の購入履歴の一覧（新しい順）。会員としてログインして買った注文だけ（退会で会員との結びつきが外れた注文・過去のゲストの注文は出ない）。

**認証**: 会員／**クエリ**: `page`（1 から。最大 1000。範囲外は `422`）

**レスポンス `200`**

```json
{
  "items": [
    {
      "id": "注文 ID", "order_no": "注文番号（IDの先頭8文字・大文字）", "created_at": "...", "status": "paid",
      "subtotal": 5000, "shipping_fee": 1000, "total": 6000,
      "delivery_method": "standard", "event_name": null,
      "points_used": 500, "points_awarded": 45,
      "items": [ { "product_name": "...", "price": 5000, "quantity": 1 } ]
    }
  ],
  "total": 12, "page": 1, "page_size": 20
}
```

`points_used`（その注文で使ったポイント）・`points_awarded`（その注文で付与されたポイント）は 2026-12-23 に追加。注文の列の値をそのまま返す（ポイントを使わなかった・付与されなかった注文は `0`、古い注文などで列が読めないときは `null`）。画面は 0 と `null` のときは何も出さない。

### GET /api/members/me/orders/{order_id}

本人の注文 1 件の詳細。注文 ID と本人のユーザー ID の**両方**で絞る。

**認証**: 会員／**レスポンス `200`**: 上の一覧の 1 件の項目（`points_used`・`points_awarded` を含む）に、`pickup_code`（イベント受け取りの引換番号。2026-12-27 に新しいサーバーを出してからの注文は 6 文字、それ以前の注文は 16 文字のまま）・`cod_shipping_fee`（着払いの送料）・`carrier`・`tracking_number`・`tracking_url`（追跡ページの URL。ヤマト運輸・佐川急便・日本郵便のときだけ。ヤマト運輸は番号の入らない検索ページの URL。互換のために残している）・`tracking_numbers`（番号ごとのリスト。2026-12-23 追加）・`tracking_urls`（番号と同じ順の追跡ページの URL のリスト。追跡ページが無い配送会社は `null`。2026-12-23 追加）・`customer_name`・`customer_email`・`customer_phone`・`postal_code`・`prefecture`・`city`・`address_line1`・`address_line2`・`note` を足したもの。購入手続きの識別子（`checkout_id`）・決済の ID・通知の内部状態は返さない。

| ステータス | 意味 |
|---|---|
| `404` | 注文がない・本人の注文でない・ID の形が違う（`{"code": "order_not_found", "message": "注文が見つかりません。"}`。他人の注文があるかも分からない同じ応答） |

### POST /api/members/me/card-token

会員証の QR に入れる一時のトークンを発行する。32 バイトの乱数（URL で安全な文字列）を作り、その SHA-256 だけを DB に保存する（乱数そのものは保存しない）。有効期限は、付与だけの QR は 5 分、**ポイントを使う QR（`use_points` が 1 以上）は 2 分**。複数の端末で同時に表示できる（付与だけのトークンは、発行のたびに前のものを消さない）。**使う量に関わらず（0 の発行でも）、発行のたびに、同じ会員の古い「使用つき」のトークンは消える**（別の端末で付与だけの QR を出すと、最初の端末の使用つき QR は使えなくなる。付与だけのトークンは消えない。2026-12-23 追加。DB 関数 `member_issue_card_token_v2`。043）。

**認証**: 会員／**リクエスト**: 本文は任意（2026-12-23 追加）

```json
{ "use_points": 300 }
```

| 項目 | 内容 |
|---|---|
| `use_points` | 会場で使うポイント。整数だけ（`true`・小数・文字は不可）。0（または本文なし）は付与だけ。1 以上は 100 の倍数。知らない項目も不可。会員が選んだ量が、トークンに結びつく（QR の中身には入れない） |

**レスポンス `200`**: `{"token": "QR に入れる乱数", "expires_at": "有効期限（DB が決めた時刻）", "ttl_seconds": 300 または 120, "use_points": 結びつけた使う量（0 は付与だけ）}`

| ステータス | 意味 |
|---|---|
| `400` | `use_points` の形が違う・100 の倍数でない・負（`code: invalid_use_points`。入力の値は応答に入れない） |
| `403` | 発行の時点で退会済みだった（`code: member_withdrawn`） |
| `409` | 使う量が残高より多い（`code: insufficient_balance`）・ポイント機能が停止中（`code: points_disabled`）。最終の判定は会場での確定のときにも行う |
| `429` | 会員ごとに 1 分 6 回を超えた |
| `503` | DB の障害 |

読み取る側の API（管理者用）は、2026-12-23 に追加した（下の「会場でのポイントの API」の `resolve`・`grant`）。使用つきの QR は、管理者が使う量を変えられない（送られた使用がトークンの量と違えば `409 use_points_mismatch`）。

### POST /api/members/me/withdraw

退会する。**直前に `signInWithPassword` し直して得た新しいトークンで呼ぶ**（トークンの発行時刻が直近 5 分以内で、パスワードでのログインによるものであることをサーバーが確かめる。時計のずれは 60 秒まで許す）。

**認証**: 会員／**リクエスト**: なし／**レスポンス `200`**: `{"withdrawn": true}`（Supabase のログインのアカウントの削除に失敗して削除待ちに回った場合も同じ。画面はこのあとログアウトする）

| ステータス | 意味 |
|---|---|
| `403` | 直近のパスワードでのログインが確認できない（`code: reauth_required`）。管理者のアカウント（`code: admin_account`。何も変えない。トークンの確認のあとに管理者に登録されていた場合も含む）。会員の行が無い（`member_not_initialized`）。すでに退会済み（`member_withdrawn`） |
| `429` | 回数制限 |
| `503` | DB の障害。**結果が分からないことがある**（DB で退会が確定したあとに応答が途切れた場合は、退会済みになっている）。もう一度呼ぶと、退会済みなら `403`（`member_withdrawn`）が返るので、画面はそれを「退会済み」として扱う |

処理の順: 再認証の確認 → DB の 1 つの処理（会員の行をロック・退会日時を入れる・個人情報の列を消す・会員証を失効・注文の会員との結びつきを外す・削除待ちの記録を作る）→ Supabase のログインのアカウントの削除（削除の直前に、管理者でないことを最新の情報で確かめ直す。管理者なら消さない）→ 成功なら削除待ちの記録を完了にする。注文と、決済の途中経過に残る購入内容は消さない。

### 管理者の会員 API（`/api/admin/members`）

すべて**管理者だけ**（Bearer JWT 必須。会員のトークンは `403`）。

#### POST /api/admin/members/search

会員の一覧（検索つき）。検索した言葉（メール・氏名）が URL のアクセスの記録に残らないよう、検索語は URL のクエリではなく**本文**で受け取る。

**リクエストボディ**: `{"q": "検索語（任意。100 文字まで。メール・氏名・フリガナの部分一致。空・空白だけなら全件）", "page": 1}`（`page` は 1 から最大 1000。知らない項目は `422`）

**レスポンス `200`**

```json
{
  "items": [
    { "user_id": "uuid", "email": "...", "name": "...", "name_kana": "...", "created_at": "...", "order_count": 2, "last_order_at": "..." }
  ],
  "total": 30, "page": 1, "page_size": 20
}
```

登録日の新しい順。退会済みの会員は出ない。`order_count`・`last_order_at` は、キャンセルした注文を除いて数える。`503` は DB の障害。

#### GET /api/admin/members/{user_id}

会員 1 人の詳細と、その会員の注文（新しい順に最大 200 件）。退会済みの会員も返す。

**レスポンス `200`**

```json
{
  "member": {
    "user_id": "uuid", "email": "...", "email_confirmed_at": "...", "last_sign_in_at": "...",
    "name": "...", "name_kana": "...", "phone": "...", "postal_code": "...", "prefecture": "...", "city": "...",
    "address_line1": "...", "address_line2": "...", "created_at": "...", "updated_at": "...", "withdrawn_at": null
  },
  "orders": [
    { "id": "uuid", "order_no": "...", "created_at": "...", "status": "paid", "total": 6000, "delivery_method": "standard", "event_name": null }
  ]
}
```

退会して Supabase のアカウントを消したあとは、`email` などは `null`（個人情報の列も消えている）。会員がいない・ID の形が違うときは `404`。

#### GET /api/admin/members/deletions

退会したが Supabase のログインのアカウントの削除が済んでいない件数。**レスポンス `200`**: `{"pending": 0}`

#### POST /api/admin/members/deletions/retry

削除待ちの再試行（1 回に最大 50 件）。まだ試していない分・最後に試したのが古い分から順に、1 件ずつ、最新の情報で管理者でないことを確かめてから削除する。すでに消えていれば済みとして扱う。

**レスポンス `200`**: `{"processed": 試した件数, "done": 済んだ件数, "failed": 消せなかった・確かめられなかった件数, "skipped": 管理者のアカウントなので消さなかった件数, "remaining": まだ残っている件数（数えられなければ null）}`。対象の読み込みに失敗したときは `503`。

### ポイントの API（2026-12-23 追加）

ポイントの残高・履歴・設定を読み書きする API。ルーターは `backend/app/routes/members.py`（会員の `/api/members`、管理者の `/api/admin/members`、設定の `/api/admin/points`）。購入でポイントを使う・キャンセルは、上の「Orders」に書いている。

#### 数字の決まり

- 付与率は `rate_bp`（100 = 1%）。範囲は 0〜1000（0〜10%）。画面では % に直して出す（`rate_bp / 100`）。
- 履歴の `kind` は、`hold`（ご利用）・`release`（ご利用の取り消し）・`grant`（付与）・`revoke`（付与の取り消し）・`refund`（ご利用分の返却）・`expire`（有効期限切れ）・`adjust`（調整）の 7 つに、会場での付与の `venue_grant`（会場での付与。増える）・`venue_revoke`（会場での付与の取り消し。減る）を足した 9 つ（042 から）。
- 履歴は新しい順（同じ日時なら ID の大きい順）。1 ページ 20 件。`page` は 1〜1000（範囲外は `422`）。

#### GET /api/members/me/points（会員本人）

**認証**: 会員（共通ルールの 4 条件）。**レスポンス `200`**: `{"balance": 整数, "expires_at": 日時または null, "enabled": 真偽}`。

- `balance`: 使える残高。期限切れで残高が正なら 0。マイナスはそのまま返す。口座が無ければ 0。
- `enabled`: ポイント機能のスイッチ。false なら、購入画面はポイントの欄を出さず、マイページは「準備中」の案内を出す。
- DB の障害・想定外の値は `503`（`member_unavailable`。0 や OFF と取り違えない）。回数制限は会員 API と同じ（`429`）。

#### GET /api/members/me/points/history?page=N（会員本人）

**レスポンス `200`**: `{"items": [{"kind", "delta", "balance_after", "created_at"}], "page", "page_size": 20, "has_more"}`。理由・操作した管理者・注文の ID は含まない（会場での付与・取り消しも、種類だけが出て、理由と管理者は出ない）。`503` は DB の障害。

#### GET /api/points/status（公開）

未ログインのお客様に「会員登録するとポイントが貯まります（商品代金の ○%）」の案内を出すかと、その付与率を決めるための、公開の状態（購入画面・カート・商品詳細・注文完了・会員登録の画面が読む。2026-12-23 に、購入画面だけだったのを、案内の部品 `PointsPromo` で共通にした）。**認証なし**。**レスポンス `200`**: `{"enabled": 真偽, "rate_bp": 整数}`。返すのはこの 2 つだけ（個人情報・更新者・日時は返さない）。`Cache-Control: no-store`。IP ごとの回数制限がある（`429`）。設定を読めないときは、OFF を返さず `503`（画面は案内を出さないだけで、購入には影響しない）。

#### GET /api/admin/members/{user_id}/points（管理者）

**レスポンス `200`**: `{"balance", "expires_at", "last_purchase_at", "expired": 期限切れか}`。`404`: 会員がいない・退会済み・ID の形が違う。`503`: DB の障害。

#### GET /api/admin/members/{user_id}/points/history?page=N（管理者）

**レスポンス `200`**: `{"items": [{"id", "kind", "delta", "balance_after", "reason", "actor_id", "created_at"}], "page", "page_size", "has_more"}`。`reason`・`actor_id` は、`adjust`（手動調整）のときだけ値が入る。`404`・`503` は上と同じ。

#### POST /api/admin/members/{user_id}/points/adjust（管理者）

管理者が会員のポイントを手動で増減する。

```json
{ "delta": -500, "reason": "返品に伴う調整", "operation_id": "uuid" }
```

| 項目 | 内容 |
|---|---|
| `delta` | 整数（小数・文字は `422`）。0 は不可。絶対値は 100,000 まで |
| `reason` | 理由。前後の空白を除いて 1〜200 文字（空白だけ・201 文字以上は `422`）。**個人情報を書かない** |
| `operation_id` | 画面が 1 回の操作ごとに作る UUID。同じ値・同じ内容の再送は、二重に反映せず `duplicate` を返す |
| 知らない項目 | `422` |

**レスポンス `200`**: `{"result": "applied" または "duplicate", "balance": 調整後の残高}`

| ステータス | `detail.code` | 意味 |
|---|---|---|
| `400` | `invalid_input`・`invalid_delta`・`invalid_reason` | DB が入力を拒んだ（NULL がある・増減が 0 か上限超え・理由が空か長すぎる） |
| `404` | `member_unavailable`、または文字の `Not found` | 会員がいない・退会済み・ID の形が違う |
| `409` | `self_adjust` | 自分自身のポイント |
| `409` | `target_admin` | 対象が管理者のアカウント |
| `409` | `operation_conflict` | 同じ `operation_id` で別の内容が送られた（トークンが消えたあとの再送でも、内容が同じなら `200` の `duplicate`。`operation_id` が別なら `token_invalid`） |
| `409` | `insufficient_balance` | 調整後の残高が 0 を下回る（減らし過ぎ） |
| `503` | `admin_unavailable`・`member_unavailable` | 管理者の ID が取れない・DB の障害・結果の形が想定外 |

増やすとき、口座が無ければ作る。残高の期限が無い・過ぎていれば今から 1 年の期限にする（期限切れの口座に足すと、すぐ失効してしまうため）。期限が残っていれば延ばさない。操作した管理者と理由は台帳に残る。

#### GET /api/admin/points/settings（管理者）

**レスポンス `200`**

```json
{
  "enabled": false, "rate_bp": 100, "updated_at": "...", "updated_by": "uuid",
  "held_count": 0,
  "history": [ { "rate_bp": 100, "enabled": false, "changed_by": null, "changed_at": "..." } ]
}
```

`held_count` は、決済の途中でポイントを確保したままの購入の数（ロックせずに数える目安。数えられなかったときは `null`）。`history` は新しい順で最大 20 件。設定の行が無いときは、OFF・率 0 として返す。`503`: DB の障害。

#### PUT /api/admin/points/settings（管理者）

**リクエストボディ**: `{"rate_bp": 0〜1000, "enabled": 真偽}`。**どちらか一方だけでも、両方でもよい**（両方無い・範囲外・整数や真偽値でない・知らない項目は `422`）。

**レスポンス `200`**: `{"enabled", "rate_bp", "held_count", "warning"}`。`held_count` は、スイッチを変えたときだけ入る（それ以外は `null`）。`warning` は、スイッチを **OFF にして、確保中の購入が残っている**ときだけ入る（OFF にはなる）: 「ポイントを確保中の購入が N 件あります。OFF にしても、それらの購入の確定・返却は続きます。すべて決着するまで、手順書に沿って確保中の件数が 0 になるのを確かめてください。」。それ以外は `null`。

- 付与率とスイッチを両方送ると、付与率 → スイッチの順に、**別々の処理**で変える。スイッチの変更だけが失敗すると、付与率だけ変わって `503` になる（画面は、設定を読み直す）。
- 変更のたびに、設定の履歴（変えた管理者つき）に 1 行足す。値が変わらないときは書かない。
- 付与率を変えても、すでに確保した購入の率は変わらない（確保した時点の率を使う）。
- `400`（`invalid_settings`）: DB が値を拒んだ。`503`: DB の障害・結果の形が想定外。

#### GET /api/admin/points/summary（管理者。2026-12-23 追加）

管理画面の会員ページの折りたたみ欄「ポイントの設定と概要」（開いたとき）の「ポイントの概要」の枠が読む（2026-12-23 に、独立の「ポイント」ページから移った）。個人情報（名前・メール・ID）は返さない。回数制限は管理者ごとに 1 分 12 回（`429`。全件を読むので重いため）。

**レスポンス `200`**

```json
{
  "members_with_balance": 120, "total_balance": 48200,
  "expiring_30d": { "members": 8, "points": 1500 },
  "venue_total_granted": 3200, "venue_total_amount_yen": 320000, "venue_total_used": 1500,
  "negative_members": 1
}
```

| 項目 | 内容 |
|---|---|
| `members_with_balance` | 残高が正で、有効期限が切れていない会員の人数 |
| `total_balance` | その会員たちの残高の合計 |
| `expiring_30d` | そのうち、30 日以内に期限が切れる会員の人数（`members`）とポイントの合計（`points`） |
| `venue_total_granted`・`venue_total_amount_yen` | 会場での付与のポイントの合計と購入金額の合計（取り消した分は含めない） |
| `venue_total_used` | 会場で使われたポイントの合計（取り消した分は含めない。2026-12-23 追加。043） |
| `negative_members` | 残高がマイナスの会員の人数（期限切れの判定はしない） |

- 期限が切れた口座（期限が無い・読めない・今以前）の残高は、残高に入れない（会員の画面の残高と同じく 0 とみなす）。
- 会場付与の表（042）がまだ本番に無いときは、会場付与の 3 項目を 0 にして返す（それ以外の失敗は `503`。043 の列 `used_points` が無いのにサーバーだけ先に出すと、会場分の集計が失敗して `503` になるので、043 を先に流す）。
- 口座は 1000 件ずつ最大 100 ページ（10 万件）まで読む。上限を超える・DB の障害は `503`（`detail.code` は `summary_unavailable`。会員 API の `member_unavailable` と取り違えないよう、概要だけ専用のコードにしている）。

### 会場でのポイントの API（2026-12-23 追加。段階 2-3）

会場（イベント）で、管理者が会員の QR 会員証をカメラで読み取り、購入金額に応じてポイントを付与する API。会員が会員証で「使うポイント」を選んでいたときは、**1 回の確定で使用と付与を同時に行う**（2026-12-23 追加。043）。ルーターは `backend/app/routes/venue_points.py`（`/api/admin/venue-points`）。使う DB 関数は `042_venue_points.sql` と `043_venue_use.sql`（042 は 2026-12-23 に本番で実行済み。043 は未実行で、社長が流す。041・042 を流し直したら 043 も流し直す）。画面は [PG-A30 会場ポイント](../01_BD/pages/admin/30_VenuePoints.md)。

#### 共通のルール

- **認証**: すべて管理者だけ（`require_admin`）。管理者のユーザー ID が取れないときは `503`。
- **QR のトークン**は、必ずリクエストの**本文**で送る（URL・クエリには載せない。アクセスログに残さないため）。サーバーが SHA-256 にして DB 関数へ渡す。トークン・ハッシュ・メールは、ログ・エラーの文・応答に出さない。
- 応答に会員のメール・電話・住所・ユーザー ID は入れない。名前は「頭 1 文字＋＊＊」（例: `山＊＊`）だけ。名前が未登録なら「お名前未登録」。
- **エラーの形**: 4xx・5xx は `detail` が `{"code": 英字の理由, "message": 管理者に見せる日本語}`。ただし確認・付与の本文の形の誤り（`422`）は FastAPI の配列の形 `[{"loc", "msg", "type"}]` で、**入力の値は含めない**（トークンが応答に出ないようにするため。知らない項目を送ると `422`）。回数制限（`429`）は共通の文言。
- **回数制限**（キーは IP ではなく管理者のユーザー ID。会場のスマホ回線が共有されるため）: 確認 `resolve` は 1 分 30 回（失敗も数える。トークンの総当たりを遅くする）、確定 `grant`（使用と付与で共有）は 1 分 10 回、取り消し `revoke` は 1 分 10 回。超えると `429`。
- **決まり**: 1 回の金額は 1〜100,000 円。管理者 1 人が 1 日（日本時間）に付与できる合計は 300,000 円まで（取り消した分は数えない）。付与するポイントは「（金額 − 使用ポイント）× 付与率（`rate_bp`）÷ 10000」の切り捨て（0 になることもある。使用ポイントは 100 の倍数・残高以下・金額以下。使用が 0 のときは「金額 × 付与率」）。スイッチ（ポイント機能の ON／OFF）が OFF なら付与しない。取り消しは付与から 24 時間以内・理由必須。付与の対象が管理者（管理者の表 `admin_users` の人と、メールの許可リスト `ADMIN_ALLOWED_EMAILS` で通る人）・自分自身なら付与しない（許可リストは DB から見えないので、サーバーが確かめる。確かめられなければ `503` で通さない）。
- 確定でトークンは**使い捨て**になる（`resolve` は消費しない）。付与を断る理由の確認は、トークンを消す前に行うので、断られたときに会員が QR を出し直す必要はない（`token_used` を除く）。

#### POST /api/admin/venue-points/resolve（会員証の確認）

付与の前に、QR の持ち主の確認用の表示を返す。何も書き込まず、トークンも消費しない。

```json
{ "token": "QR から読み取った 43 文字の文字列" }
```

**レスポンス `200`**

```json
{
  "display_name": "山＊＊", "balance": 320, "ttl_seconds": 240, "use_points": 300,
  "enabled": true, "rate_bp": 100, "max_amount_yen": 100000, "min_amount_yen": 100,
  "grantable": true, "blocked_reason": null, "blocked_message": null,
  "recent": [ { "created_at": "...", "amount_yen": 3000, "used_points": 300, "points": 27, "revoked": false } ]
}
```

| 項目 | 内容 |
|---|---|
| `balance` | 会員が使える残高（期限切れで残高が正なら 0。マイナスはそのまま） |
| `ttl_seconds` | トークンの残り秒数（会員証の QR は、付与だけは発行から 5 分、使用つきは 2 分有効） |
| `use_points` | この QR に結びついた使うポイント（会員が選んだ値。0 は付与だけ。確定のときに `used_points` としてそのまま送る。2026-12-23 追加） |
| `enabled`・`rate_bp` | いまのポイント機能のスイッチと付与率 |
| `max_amount_yen`・`min_amount_yen` | 1 回の金額の上限と、確定できる最小の金額（使用があれば使用ポイントの量。使用がなければ 10000 ÷ 付与率の切り上げで、付与率が 0 なら `null`）。画面の目安で、最終の判定は付与のときに DB が行う |
| `grantable` | 確定できるか。できなければ `blocked_reason`（`target_admin`・`self_grant`・`points_disabled`・`zero_points`＝使用が無く付与率が 0% でどの金額でも 0 ポイント・`insufficient_balance`＝使う量が今の残高より多い）と、その文言 `blocked_message` が入る（付与できるときは `null`） |
| `recent` | この会員への直近 10 分の会場での操作（新しい順。二重付与に気づくため。各行に使ったポイント `used_points` を持つ） |

| ステータス | `detail.code` | 意味 |
|---|---|---|
| `400` | `token_malformed` | 43 文字の英数字・`-`・`_` の形ではない（会員証の QR ではない） |
| `404` | `member_unavailable` | 会員が退会済み |
| `409` | `token_invalid` | トークンが無い・期限切れ |
| `422` | （配列） | 本文の形が違う・`token` が長すぎる・知らない項目 |
| `429` | — | 回数制限 |
| `401`・`403`・`503` | `venue_unavailable` など | 認証の失敗（共通）・DB の障害・応答が想定外・管理者かどうかを確かめられない |

#### POST /api/admin/venue-points/grant（使用と付与の確定）

```json
{ "token": "...", "amount_yen": 3000, "used_points": 300, "expected_points": 27, "operation_id": "uuid", "event_id": "uuid（任意）" }
```

| 項目 | 内容 |
|---|---|
| `token` | QR の文字列 |
| `amount_yen` | 購入金額（円）。整数だけ。1〜100,000（小数・文字・`true` は `422`） |
| `used_points` | 使うポイント（2026-12-23 追加）。整数だけ・省略は 0（付与だけ）・0 か 100 の倍数（違えば `422`）。**確認の `use_points` をそのまま送る**。会員が選んでトークンに結びついた値と違えば `409 use_points_mismatch`。残高が足りなければ `409 insufficient_balance`。購入金額を超えれば `400 use_exceeds_amount` |
| `expected_points` | 画面が確認に出した付与ポイント（（金額 − 使用）× 率の切り捨て）。いまの率で計算した値と違えば `409 rate_changed`（確認のあとで率が変わったとき、知らないまま付与しない） |
| `operation_id` | 画面が 1 回の付与の操作ごとに作る UUID。同じ値で、トークン・金額・管理者が同じ再送は、二重に付与せず `duplicate` を返す。同じ値で内容が違えば `409 operation_conflict` |
| `event_id` | イベントの ID（任意）。あれば存在を確かめる（無ければ `404 event_not_found`） |
| 知らない項目 | `422` |

**レスポンス `200`**: `{"result": "applied" または "duplicate", "amount_yen": 購入金額, "used_points": 使ったポイント（0 もある）, "points": 付与したポイント（使用がなければ 1 以上。使用があれば 0 もある）, "balance": 使用と付与のあとの残高, "grant_id": 付与の記録の ID, "display_name": "山＊＊"}`。確認を飛ばして DB へ進んだ再送（トークンが消えたあと）では、DB の戻り値の `name_initial`（名前の頭 1 文字）から `display_name` を作る。`duplicate`（同じ操作がすでに済んでいた）のときは、記録されている金額・使用・付与を返す。会員が退会済みなら `balance` は `null`、`display_name` は「退会済みの会員」。`grant_id` は取り消しに使う。

処理の順番（1 回の DB 関数の中で、1 つのトランザクション）: 入力の確認 → 同じ操作の ID の確認（冪等）→ イベントの確認 → スイッチと率の確認 → トークンの持ち主 → 会員が有効か → 自分自身・管理者でないか → 管理者 1 人の 1 日の上限 → 付与するポイントが 0 でないか（使用が 0 のときだけ。0 なら `zero_points`）→ 率が変わっていないか → 使う量がトークンの量と同じか（違えば `use_points_mismatch`）→ 残高が使う量以上か（口座のロックの中で確かめる。足りなければ `insufficient_balance`）→ **ここまで通ってから**トークンを消す（使い捨て。同時に同じトークンが来たときは、あとの方が `token_used`）→ （使用があるとき）台帳に使用（−U。`venue_use`）を先に追記 → 口座の最終購入日・有効期限を延ばす（購入と同じく、今から 1 年）→ 台帳に付与（+P。`venue_grant`）を追記 → 監査の表に 1 行。付与するポイントは必ず 1 以上（0 ポイントの付与は記録しない）。

| ステータス | `detail.code` | 意味 |
|---|---|---|
| `400` | `token_malformed` | QR の形が違う |
| `400` | `invalid_input` | DB が入力を拒んだ（NULL がある・金額が 1 未満など） |
| `400` | `over_limit` | 1 回の金額が上限（100,000 円）を超えた |
| `400` | `zero_points` | **使用が 0 で**、付与するポイントも 0 になる金額（（金額 − 使用）× 付与率 < 10000）。使用があれば、付与が 0 でも確定できるのでこの拒否は出ない。台帳に何も残らないのに会員の有効期限だけが延びるのを防ぐための拒否で、QR は消費されない。ポイント機能が OFF のときは、これではなく `points_disabled` を返す |
| `404` | `event_not_found` | `event_id` のイベントが無い |
| `404` | `member_unavailable` | 会員が退会済み |
| `409` | `token_invalid` | トークンが無い・期限切れ |
| `409` | `token_used` | トークンはすでに使われた（会員証を出し直してもらう） |
| `409` | `points_disabled` | ポイント機能が OFF |
| `409` | `self_grant` | 自分自身 |
| `409` | `target_admin` | 対象が管理者のアカウント |
| `409` | `daily_limit` | 管理者 1 人の今日の合計が 300,000 円を超える |
| `409` | `rate_changed` | 付与率が変わった（画面は確認をやり直す） |
| `409` | `use_points_mismatch` | 送られた使用ポイントが、会員が選んだ（QR に結びついた）量と違う（2026-12-23 追加。会員に QR を出し直してもらう） |
| `409` | `insufficient_balance` | 残高が使うポイントに足りない（2026-12-23 追加） |
| `400` | `use_exceeds_amount` | 使用ポイントが購入金額を超える（2026-12-23 追加。DB を引かずにサーバーも断る） |
| `409` | `operation_conflict` | 同じ `operation_id` で別の内容が送られた（トークンが消えたあとの再送でも、内容が同じなら `200` の `duplicate`。`operation_id` が別なら `token_invalid`） |
| `422` | （配列） | 本文の形が違う（金額が整数でない・範囲外、`operation_id` が UUID でない、知らない項目など） |
| `429` | — | 回数制限 |
| `503` | `venue_unavailable` | DB の障害・戻り値が想定外・管理者かどうかを確かめられない・DB が知らない理由を返した |

通信が切れて結果が分からないときは、画面が**同じ `operation_id`・同じ内容**で再送する（二重には付与されない）。1 回目の付与が成功するとトークンは消えるので、再送のとき、サーバーの事前の確認では「トークンが無い」になる。この場合は**断らずに** DB の付与関数へ進み、DB が同じ操作 ID を先に調べて `duplicate` を返す（ここで断ると、画面が「QR を読み直す」と案内して、二重付与の入口になるため）。操作がまだ済んでいなければ、DB が `token_invalid`（会員が退会済みなら `member_unavailable`）で断る。トークンが無効なので、付与は起きない。

#### POST /api/admin/venue-points/{grant_id}/revoke（取り消し）

間違えて付与したときに取り消す。管理者ならだれでも取り消せる（付与した本人でなくてよい）。

```json
{ "reason": "金額の入力ミス" }
```

`reason` は前後の空白を除いて 1〜200 文字（本文が無い・空・200 文字超え・文字列でない・知らない項目は `422`。この API の `422` は、入力の値（理由の文字）を返さない `{"code": "invalid_reason", "message": "理由を 1〜200 文字で入力してください。"}`（DB が理由の長さで断る 400 と同じコードにして、画面の案内をそのまま使えるようにしている） の形）。監査の表に残る（会員の画面には出さない）。**個人情報を書かない**よう、画面で注意を出す。

**レスポンス `200`**: `{"result": "revoked" または "duplicate", "points_revoked": 取り消した付与ポイント, "points_refunded": 戻した使用ポイント（使用が無ければ 0。2026-12-23 追加）, "balance": 取り消し後の残高（分からなければ null）}`。`duplicate` はすでに取り消し済み（何も変えない。`points_revoked` は 0）。

- 使用があった記録は、使用の戻し（`venue_use_refund`）と付与の取り消し（`venue_revoke`）を 1 回の処理で一緒に行う（2026-12-23 追加）。
- 取り消しで残高がマイナスになるのは認める（すでに使った分）。付与で延ばした有効期限・最終購入日は戻さない。
- 期限が切れた口座は、取り消しを先に行ってから失効させる。

| ステータス | `detail.code` | 意味 |
|---|---|---|
| `400` | `invalid_input`・`invalid_reason` | DB が入力を拒んだ・理由が空か 200 文字超え |
| `404` | `not_found` | 付与の記録が無い・`grant_id` が UUID の形でない（DB を引かずに返す） |
| `409` | `revoke_expired` | 付与から 24 時間を過ぎた（会員詳細の手動調整を使う） |
| `409` | `member_unavailable` | 会員が退会済み（ポイントは退会で失効している） |
| `409` | `retry` | 同時の退会などと重なった。もう一度試す |
| `422` | `invalid_reason` | 本文の形が違う（上の説明。入力の値は返さない） |
| `429` | — | 回数制限 |
| `503` | `venue_unavailable` | DB の障害・戻り値が想定外 |

#### GET /api/admin/venue-points?page=N&event_id=（付与の一覧）

会場での付与を新しい順（同じ日時なら ID の大きい順）に返す。1 ページ 20 件。`page` は 1〜1000、`event_id` は任意（イベントで絞る）。

**レスポンス `200`**: `{"items": [...], "page", "page_size": 20, "has_more": 次のページがあるか}`。`items` の 1 件は次のとおり。

| 項目 | 内容 |
|---|---|
| `id` | 付与の記録の ID（取り消しに使う） |
| `display_name`・`member_withdrawn` | 名前（頭 1 文字＋＊＊）。退会済みなら「退会済みの会員」で `member_withdrawn` が `true` |
| `amount_yen`・`used_points`・`rate_bp`・`points` | 購入金額・使ったポイント（2026-12-23 追加。0 もある）・付与に使った率・付与したポイント |
| `actor_id`・`by_me` | 付与した管理者の ID と、自分の付与か |
| `event_id`・`created_at` | イベント（任意）・付与した日時 |
| `revoked`・`revoked_at`・`revoked_by`・`revoke_reason` | 取り消しの有無・日時・取り消した管理者・理由 |
| `revocable` | 取り消せるか（取り消していない・会員が退会していない・24 時間以内。最終の判定は取り消しの DB 関数が行う） |

会員の ID・メール・トークンのハッシュは返さない。`422`（`invalid_event_id`）: `event_id` が UUID でない（`page` が範囲外のときは FastAPI の配列の `422`）。`503`: DB の障害。

## Articles

### GET /api/articles

記事の一覧。`display_order` の小さい順、同じなら新しい順。

**クエリパラメータ**

| パラメータ | 型 | デフォルト | 説明 |
|---|---|---|---|
| `all` | boolean | `false` | `true` で非公開の記事も含めた全件。`false` は公開中（`is_published = true`）だけ |

**認証**: `all=false` は不要。**2026-10-22 から `all=true` はログイン（Bearer JWT）が必要**

**レスポンス `200`**

```json
[
  {
    "id": "uuid",
    "title": "記事のタイトル",
    "content": "BlockEditor の JSON 文字列",
    "image_urls": ["https://..."],
    "tags": ["育て方"],
    "product_ids": ["uuid"],
    "is_published": true,
    "display_order": 0,
    "published_at": "2026-10-01T00:00:00+00:00",
    "created_at": "2026-09-30T00:00:00+00:00"
  }
]
```

---

### GET /api/articles/{article_id}

記事1件。

**認証**: 不要。**2026-10-22 から、ログインしていないときは公開中の記事だけ返す**（非公開は `404`）

**レスポンス `200`**: 記事1件
**レスポンス `404`**: `{"detail": "Not found"}`

---

### POST /api/articles

**認証**: Bearer JWT 必須

**リクエストボディ**

```json
{
  "title": "タイトル",      // required
  "content": "...",        // optional
  "image_urls": [],        // optional
  "tags": [],              // optional
  "product_ids": [],       // optional（関連商品の ID）
  "is_published": false,   // optional, default false
  "display_order": 0       // optional, default 0
}
```

`is_published` が `true` なら、`published_at` に今の時刻を入れる。

**レスポンス `200`**: 作成された記事

---

### PUT /api/articles/{article_id}

POST と同じ形の全項目で上書きする。初めて公開する（今まで `published_at` が空）ときだけ `published_at` に今の時刻を入れる。

**認証**: Bearer JWT 必須
**レスポンス `200`**: 更新後の記事  
**レスポンス `404`**: 記事が無い・ID の形が違う（`Not found`）

---

### DELETE /api/articles/{article_id}

**認証**: Bearer JWT 必須
**レスポンス `200`**: `{"ok": true}`

---

## Site Assets（サイト画像。2026-11-02 に記載・一括取得と URL の確認を追加）

公開ページのうち、管理画面から差し替えられる画像の URL を、決まったキーごとに1件ずつ保存する（テーブル `site_assets`。[DD-05](05_データベース詳細.md) の「site_assets」）。画像のファイル自体は `POST /api/upload` で Storage に保存し、返った URL をここに保存する。

| メソッド | パス | 認証 | 内容 |
|---|---|---|---|
| GET | `/api/site-assets?prefix={頭の文字列}` | 不要 | 頭が prefix で始まるキーの URL をまとめて返す（2026-11-02 追加） |
| GET | `/api/site-assets/{key}` | 不要 | 1件の URL を返す |
| PUT | `/api/site-assets/{key}` | Bearer JWT 必須 | 1件の URL を保存する（行がなければ作る） |

**使えるキー**（これ以外のキーは、読み書きとも `404`）

| キー | 使う所 |
|---|---|
| `hue-color-study`・`hue-color-01`〜`hue-color-06`（7個。定数 `HUE_COLOR_KEYS`） | HUE の写真 01〜06（トップは6枚すべて、About は 01・02・03・05、Choose は 01・03・05、Living は 02・04・06）。`hue-color-study` はどのページの枠にもない（管理画面でも使わない）が、許可キーとしては残している |
| `habitat-hero-01`〜`habitat-hero-05`・`habitat-object-01`〜`habitat-object-06`（11個。定数 `HABITAT_MOTION_KEYS`。2026-11-02 追加） | Habitat Oides のトップページの一番上の画像・動くオブジェクト |
| `habitat-world`・`habitat-workshop-photo`・`habitat-workshop-main`（3個。定数 `HABITAT_PAGE_KEYS`。2026-11-05 追加） | Habitat Oides のトップページの「私たちの考え方」の写真・ワークショップの欄の写真、Workshop ページのメインの写真 |
| `ei8ht-hero`・`ei8ht-wordmark`・`ei8ht-about-hero`・`ei8ht-plant-01`〜`04`（7個。定数 `EI8HT_PAGE_KEYS`。`ei8ht-about-hero` は 2026-11-05 追加、`ei8ht-plant-01`〜`04` は 2026-12-23 追加） | ei8ht plants のトップページのメインの写真、トップページと About で共通の文字ロゴ、About のメインの写真、植物のページの種類ごとの写真（01 アガベ・02 塊根植物・03 灌木・樹木・04 多肉植物） |
| `official-hero`・`official-brand-ei8ht`・`official-brand-habitat`・`official-brand-hue`（4個。定数 `OFFICIAL_PAGE_KEYS`。2026-11-05 追加） | 公式サイト Home（`/`。2026-12-06 までの URL は `/official`）のメインの写真、Home のブランド紹介と Our Brands（`/official/brands`）で共通のブランドの写真3枚 |

使えるキーは合計32個（2026-12-23 に `ei8ht-plant-01`〜`04` を足して 28 個から増えた。このときも API のパス・リクエストの形・レスポンスの形・認証は変えていない）。2026-11-05 は使えるキーを増やしただけで、API のパス・リクエストの形・レスポンスの形・認証・URL の確かめ方は変えていない。ei8ht plants の定数は、トップページ以外のキーも入るようになったため、同日に `EI8HT_HOME_KEYS` から `EI8HT_PAGE_KEYS` に名前を変えた。

キーの一覧は `backend/app/routes/site_assets.py` の `EDITABLE_KEYS`（`HUE_COLOR_KEYS`・`HABITAT_MOTION_KEYS`・`HABITAT_PAGE_KEYS`・`EI8HT_PAGE_KEYS`・`OFFICIAL_PAGE_KEYS` を合わせたもの）。画面側の枠の一覧（`frontend/src/lib/pageImages/habitatMotionSlots.ts`・`pageImageSlots.ts`）と同じキーにする。

Habitat Oides の右下のサインは、管理画面からは差し替えず、プロジェクト内のファイル（`/img/habitatOides/motion/sign/sign.svg`）だけで出す（2026-11-02 変更）。以前のキー `habitat-sign` は使えるキーから外したので、`GET`・`PUT /api/site-assets/habitat-sign` は `404`（`{"detail": "Site asset not found"}`）になる。データベースに以前の行が残っていても、どの API からも返さない。

### GET /api/site-assets?prefix=

**クエリ**: `prefix`（必須。100文字まで。例 `habitat-`）

**レスポンス `200`**: 許可しているキーのうち、頭が `prefix` で始まるものを**キー名の昇順**で返す。まだ保存したことのないキーも `url` を `""` にして含める（キーの数だけ必ず返る）。

```json
[
  {"key": "habitat-hero-01", "url": "https://xxxx.supabase.co/storage/v1/object/public/images/abc.jpg"},
  {"key": "habitat-hero-02", "url": ""},
  ...
  {"key": "habitat-object-06", "url": ""},
  {"key": "habitat-workshop-main", "url": ""},
  {"key": "habitat-workshop-photo", "url": ""},
  {"key": "habitat-world", "url": ""}
]
```

| prefix の例 | 返る件数 |
|---|---|
| `habitat-` | 14件（`habitat-hero-01`〜`05`、`habitat-object-01`〜`06`、`habitat-workshop-main`・`habitat-workshop-photo`・`habitat-world` の順） |
| `ei8ht-` | 7件（`ei8ht-about-hero`・`ei8ht-hero`・`ei8ht-plant-01`〜`04`・`ei8ht-wordmark` の順。2026-12-23 に 3 件から増えた） |
| `official-` | 4件（`official-brand-ei8ht`・`official-brand-habitat`・`official-brand-hue`・`official-hero` の順。2026-11-05 追加） |
| `hue-color-` | 7件（`hue-color-01`〜`06` のあとに `hue-color-study`） |

- `prefix` を付けない・空のとき、当てはまるキーが1つもないときは `404`（`{"detail": "Site asset not found"}`）。全部のキーを一度に読まれないようにするため
- `prefix` が100文字を超えると `422`
- データベースは1回だけ読む

### GET /api/site-assets/{key}

**レスポンス `200`**: `{"key": "hue-color-01", "url": "https://..."}`。まだ保存したことのないキーは `{"key": "...", "url": ""}`。

### PUT /api/site-assets/{key}

**リクエストボディ**

```json
{ "url": "https://xxxx.supabase.co/storage/v1/object/public/images/abc.jpg" }
```

`url` は前後の空白を取り除いてから、次の3つの形のどれかであることを確かめる（2026-11-02 追加）。最大 2048 文字。

| 受け付ける形 | 例 | 使い道 |
|---|---|---|
| 空の文字 `""` | `""` | 画像を外す（公開ページは枠ごとの代わりの画像か、画像なしに戻る。公式サイトの HUE 紹介はトップがロゴ、Our Brands が `hue-color-01` の写真で、写真01も未設定なら背景写真なし） |
| `/` で始まるサイト内のパス | `/img/hue/01.jpg` | プロジェクト内の画像を指す |
| `https://` で始まる URL | Supabase Storage の公開 URL | アップロードした画像 |

次のものは `422`（入力の誤り）にして保存しない。

- `//` で始まるもの（別のサイトを指す URL になる）
- 途中に空白・タブ・改行などの制御文字や、バックスラッシュ（`\`）が入っているもの（ブラウザが `//` で始まる別サイトの URL と同じに読んでしまうことがあるため）
- `http://`・`javascript:`・`data:` で始まるもの、大文字の `HTTPS://`、`img/a.jpg` のように `/` で始まらないパス、文字以外の値
- 2048 文字を超えるもの

空白だけの値は、取り除くと空になるので「画像を外す」として保存する。

**レスポンス `200`**: 保存した行 `{"key": "...", "url": "..."}`

ログインしていないときは `401`。

### キャッシュ（2026-11-02 変更）

GET の2つ（一括・1件）は、ほかの認証のいらない GET と違って、ブラウザや CDN に保存させない（`Cache-Control: no-store`）。管理画面で保存した画像が、すぐ公開ページに出るようにするため。それまでは1件の取得だけが対象だった（[DD-04](04_バックエンドロジック.md) の「12. SPA フォールバック」のキャッシュ規則）。

---

## Pot Artists（鉢作家）

| メソッド | パス | 認証 | 内容 |
|---|---|---|---|
| GET | `/api/pot-artists` | 不要 | 一覧（登録の古い順）。`[{"id", "name", "created_at"}]` |
| POST | `/api/pot-artists` | Bearer JWT 必須 | 追加。ボディ `{"name": "作家名"}`。作成した記録を返す |
| DELETE | `/api/pot-artists/{artist_id}` | Bearer JWT 必須 | 削除。`{"ok": true}` |

データベースの読み書きでエラーが起きたときは `500`（`detail` にエラーの内容）。

---

## Price Calc Entries（販売価格計算の登録リスト）

| メソッド | パス | 認証 | 内容 |
|---|---|---|---|
| GET | `/api/price-calc-entries` | Bearer JWT 必須 | 一覧（新しい順） |
| POST | `/api/price-calc-entries` | Bearer JWT 必須 | 追加。作成した記録を返す |
| DELETE | `/api/price-calc-entries/{entry_id}` | Bearer JWT 必須 | 削除。`{"ok": true}` |

**POST のリクエストボディ**

```json
{
  "brand": "habitatoides",        // required（ei8htplants / habitatoides / hue）
  "plant_name": "アガベ ポタトルム", // required
  "pot_artist_name": "作家A",      // optional（量産鉢・ei8htplants・hue なら null）
  "cost": 8000,                    // required（元値。仕入れなら仕入れ値、生産なら卸価格。小数も可）
  "selling_price": 20000,          // required（販売価格。小数も可）
  "mode": "purchase"               // optional（production = 生産 / purchase = 仕入れ。省略すると null。2026-10-25 追加）
}
```

- 推奨販売価格の計算（原価率が目標原価率以下になるキリの良い金額）は画面側（`frontend/src/lib/priceCalc.ts`）で行い、API は送られた `cost`・`selling_price` をそのまま保存する。目標原価率は保存しない。生産か仕入れかは `mode` に入れて保存する（画面は生産で `production`、仕入れで `purchase` を送る）。上の例は仕入れで元値 8,000 円・目標原価率 40% の推奨販売価格 20,000 円（生産なら、卸価格を `cost`、その 2 倍を `selling_price` として送る）
- `brand` は1文字以上の文字であればそのまま保存する（API では種類を確かめない）。HUE の記録は 2026-10-23 から画面で登録できるようになった

- `mode` に `production`・`purchase` 以外の値を送ると `422`（入力の誤り）。一覧（GET）の各記録にも `mode` が入る（種類を保存するようになる前の記録は `null`）
- `mode` の列は `021_price_calc_entries_mode.sql` で足した

データベースの読み書きでエラーが起きたときは `500`。

---

## Cron（定期処理。2026-12-06 追加）

Render の Cron Job が、決まった時刻に呼ぶ API。管理者のログインではなく、環境変数 `CRON_SECRET` の合言葉で守る。設定の手順は [運用・保守マニュアル](../05_OP/02_運用・保守マニュアル.md) の「5-6」。

**認証（3つ共通。`pr-daily` を含む）**: リクエストヘッダー `Authorization: Bearer <CRON_SECRET の値>`。合言葉は、文字を1つずつ比べる時間の差から推測されないよう、一定の時間で比べる。

| ステータス | detail | いつ |
|---|---|---|
| `401` | `Unauthorized` | ヘッダーが無い・`Bearer ` で始まらない・合言葉が違う |
| `503` | `Cron is not configured` | サーバーに `CRON_SECRET` が入っていない（誰でも呼べる状態にならないよう、動かさない） |

**クエリパラメータ（`reservation-reminders`・`weekly-summary` の 2 つ共通。`pr-daily` にも `dry_run` がある）**: `dry_run`（boolean、既定 `false`）。`true` ならメールを送らず、結果（件数・集計）だけを返す。メールの設定が無くても動く（初回の試し用）。

### POST /api/cron/reservation-reminders

日本時間の明日に参加する予約の人へ、前日リマインドのメールを送る。1日1回（日本時間 18時）呼ぶ。

**処理**:
1. 明日が開催期間に入るイベントを探す（2026-12-11 から、非公開のイベントは除く）。そのイベントの予約のうち、キャンセル済み（`status` が `cancelled`）でなく、リマインド未送信（`reminder_sent_at` が空）のものを読む
2. 参加日が明日の予約だけに絞る。予約日（`preferred_date`）が無い予約は、イベントの開始日を参加日とみなす。メールアドレスが無い予約と、当日参加（`is_walkin`。ダミーの宛先）は送らない
3. 1件ずつ、先に `reminder_sent_at` に現在時刻を書いて「送る権利」を取る（未送信で、かつキャンセルされていない行だけを更新するので、同時に2回呼ばれても片方だけが送り、読んだあとにキャンセルされた予約にも送らない）。書けなかった予約は飛ばす
4. メールを送る。予約の言語（`lang`）が `en` なら英語、それ以外は日本語。本文は予約内容の表（イベント名・参加日・時間・会場・人数）とキャンセルのリンク（予約の合言葉がある予約だけ）。カレンダー追加用の `.ics` を添付する（予定の ID は予約の ID から作り、受付メールと同じ。キャンセルの合言葉は `.ics` に入れない）
5. 送れなかったら `reminder_sent_at` を空に戻し、次の呼び出しで再送する

**レスポンス `200`**

```json
{ "date": "2026-12-07", "targets": 3, "sent": 3, "failed": 0, "dry_run": false }
```

`date` は対象の日付（日本時間の明日）、`targets` は対象の件数、`sent` は送れた件数、`failed` は送れなかった件数。`dry_run=true` のときは `sent`・`failed` が 0 で、送信済みの印も付けない。

**そのほかのエラー**: `503`（`Mail is not configured`。`HABITAT_RESEND_API_KEY` が未設定。`dry_run=true` のときは出ない）

### POST /api/cron/weekly-summary

直近7日間の注文・予約の集計を、管理者（`CONTACT_TO_EMAIL`）へメールで送る。週1回（月曜の日本時間 9時）呼ぶ。キャンセルは数えない。

**処理**: 現在から7日前までに作られた注文（キャンセルを除く）の件数と合計金額、ワークショップ予約（キャンセルを除く）の件数と延べ人数を集計し、`RESEND_API_KEY` のキーで ei8ht plants 名義のメールを送る。

**レスポンス `200`**

```json
{
  "period": { "start": "2026-11-29", "end": "2026-12-06" },
  "summary": { "orders": 4, "sales": 52000, "reservations": 6, "participants": 11 },
  "sent": true,
  "dry_run": false
}
```

`period` は日本時間の日付、`sales` は円（税込・送料込）。`dry_run=true` のときは `sent` が `false` で、メールを送らない。

**そのほかのエラー**: `503`（`Mail is not configured`。`RESEND_API_KEY` か `CONTACT_TO_EMAIL` が未設定。`dry_run=true` のときは出ない）、`502`（`Weekly summary failed`。集計・メールの送信に失敗）

### POST /api/cron/pr-daily

広報部エージェントの、毎朝の発信案づくり（2026-12-17 追加）。毎朝 7 時（日本時間。UTC の `0 22 * * *`）に呼ぶ。3 ブランドそれぞれに Instagram・X・Threads の案を 1 件ずつ作り、火曜と金曜は 3 ブランドのうち 1 つだけ記事の案も作る。

**認証・`dry_run`**: 上の共通と同じ。`dry_run=true` なら AI を呼ばず、実行の枠・月の呼び出しの予約・提案の保存を一切しない（材料の件数と、AI に渡す文字数だけを返す。広報用の鍵が無くても動く）。

**処理**:
1. 対象日は日本時間の今日。その日の自動の実行の枠を確保する（同じ日に 1 件だけ）。成功済み（成功・一部のみ成功）なら何もせず `already_done` を返す
2. 公開済みの材料（公開中のイベント・商品・記事、取扱店）を集める
3. ブランドごとに、月の呼び出しの上限を確かめて 1 回分を予約し、AI（Gemini）を 1 回呼ぶ。サーバーの不調・通信の失敗なら、もう 1 回だけやり直す（呼び出し回数には、やり直しも数える）。1 つのブランドが失敗しても、ほかのブランドは続ける
4. 返ってきた案を検査し、条件に合わないものは捨てる（捨てる条件は [PG-A27 広報](../01_BD/pages/admin/27_Pr.md) を参照）
5. 提案の保存と実行の記録を、まとめて 1 回で行う
6. 実行の途中でサーバーが止まったときは、15 分を過ぎたあとの次の呼び出しで、同じ実行をやり直す

**レスポンス `200`**

```json
{
  "status": "succeeded",
  "run_id": "…",
  "target_date": "2026-12-18",
  "proposals_saved": 9,
  "discarded_count": 1,
  "discard_reasons": { "banned_phrase": 1 },
  "brand_results": { "ei8htplants": "ok", "habitat-oides": "ok", "hue": "ok" }
}
```

`brand_results` は辞書（ブランド → 結果）で、結果は `ok`（成功）・`failed`（失敗。検査を通った案が 0 件だった `no_valid_proposals` を含む）・`budget`（月の予算が足りない）・`disabled`（設定でそのブランドが無効）のどれか。`status` は `succeeded`（全ブランド成功）・`partial`（一部だけ成功）・`already_done`（その日はもう終わっている）・`in_progress`（別の実行が動いている）。ほかに `stale`・`limit`・`no_brands` が 200 で返ることもあるが、通常は出ない。`dry_run=true` のときは `{ "dry_run": true, "target_date": …, "article_brand": …, "brands": { ブランド: { "materials": 材料の種類ごとの件数, "input_chars": 文字数 } }, "material_errors": 読めなかった材料（空なら正常） }` の形。

**そのほかのエラー**: `503`（`PR generation is not configured`。`PR_GEMINI_API_KEY` が未設定。`PR settings are not available`。設定（`pr_settings`）が読めない・設定の行が無い。どちらも `dry_run=true` のときは出ない）、`502`（`PR daily generation failed`。全ブランドの検査を通った案が 0 件で実行が `failed` になった・全ブランドの生成に失敗した・想定外の失敗。想定外の例外は原文をログに出さない。失敗した日は、同じ日にもう一度実行できる）

---

## PR（広報。2026-12-17 追加）

広報部エージェント（段階 1）の管理者向け API。**すべて管理者だけ**が呼べる（未ログインは `401`、会員など管理者でないログインは `403`、認証の基盤が使えないときは `503`）。応答には `Cache-Control: no-store` が付く。管理画面は [PG-A27 広報](../01_BD/pages/admin/27_Pr.md)。広報の API から、記事を公開することや SNS へ投稿することはできない。

**提案の項目**: `id`・`target_date`（対象日）・`channel`（`instagram`・`x`・`threads`・`article`）・`brand`（`ei8htplants`・`habitat-oides`・`hue`）・`title`・`body`・`hashtags`（`#` なしの配列）・`rationale`（選んだ理由）・`source_refs`（材料の参照）・`image_idea`・`topic_key`・`status`（`proposed` 提案中・`adopted` 採用・`rejected` 却下・`drafted` 記事の下書きにした）・`reject_reason`・`edited`（管理者が直したか）・`article_id`・`run_id`・`created_at`・`updated_at`。

| メソッド | パス | 内容 |
|---|---|---|
| GET | `/api/pr/proposals` | 提案の一覧（対象日の新しい順。最大 200 件）。クエリ `status`・`brand`・`channel`・`date`（`YYYY-MM-DD`）で絞り込む。枠外の値は `422` |
| PATCH | `/api/pr/proposals/{id}` | 題（1〜60 字）・本文・ハッシュタグ（形の上限は 8 個。実際はチャンネルごとの上限（instagram 8・x 2・threads 3・記事 5）を超えると `422`）のうち送った項目だけを直す。1 つ以上必要。チャンネルごとの上限（X は日本語 1 字を 2 と数えて 280、Threads は 500 字、Instagram は 2200 字。ハッシュタグ込み）を超えると `422`。題・本文（SNS は本文だけ。記事は題と本文）に「ハビタットスタイル」「HABITATSTYLE」があれば、サーバーが注記の表記の揺れ・重複を取り除いて、正式な注記を末尾に 1 回だけ付けて保存する（注記を消しても戻る）ので、保存後の本文は送った本文と違うことがあり、応答の `body` を使う。検査の順番は、(1) ハッシュタグの商標（ハッシュタグの欄の保存済みのタグも含む、本文・題に直接書いた `#` の語）→ `422`（日本語。保存済みのタグなら「タグの欄から外して保存してから」）、(2) 注記を除いた本体が空（本文が注記だけ。ゼロ幅の文字など見えない文字が残るだけの場合も空。文の途中にある表記の揺れた注記も、注記と同じになる部分だけ除く。記事は注記を除いたブロックを保存用に戻して読み直してから判定する）→ `422`（日本語）、(2-1) 注記を除いた本体でもハッシュタグの商標を確かめ直す（「#ハビタット」+ 注記 +「スタイル」のように、注記を除くと禁止のタグができる並びは `422`（日本語））、(3) 本体で形・長さの検査 → `422`、(4) 注記を付けたあとの保存用テキスト全体を文字数・ブロック数・記事本文 3000 字などの上限と比べ、超えたら `422`（日本語の理由）。ほかの内容は生成時の検査をしない。**同時編集**: 提案を読んだときの `updated_at` を更新の条件にし、別の画面が先に変えていたら `409`（`別の画面で変更されました。読み込み直してください`）。採用・却下は版を比べない。画面が編集開始時の版を送る対応は未実施（画面を開いた時点からの古い編集は防げない。将来の改善）。直すと `edited` が `true` になる。記事の下書きにした提案は `409`、無い ID は `404` |
| POST | `/api/pr/proposals/{id}/adopt` | 採用にする（却下の理由は消える）。記事の下書きにした提案は `409`。API は却下済みからも採用・編集できるが、画面はボタンを出さない |
| POST | `/api/pr/proposals/{id}/reject` | 却下にする。本文 `{ "reason": "…" }` は省略できる（200 字まで）。記事の下書きにした提案は `409` |
| POST | `/api/pr/proposals/{id}/make-article` | 記事の提案から、非公開の記事（下書き。公開日なし）を作り、提案を `drafted` にする。戻り値は `{ "article_id": "…", "created": true }`。2 回目以降は前に作った記事の ID を返し（`created` は `false`）、二重には作らない。作る前に、PATCH と同じ共通の検査（ハッシュタグの商標・注記の整理・上限）を通し、商標の語があれば注記を 1 回だけ付ける。記事の提案でないものは `400`、却下済みは `409`、本文が記事の形でないときは `422`（英語の固定文 `The article title or body is not valid`）、ハッシュタグの商標（保存済みのタグ・本文や題の `#`）・注記を足すと上限を超える・本文が注記だけのときは `422`（PATCH と同じ日本語の理由）、保存済みのハッシュタグが 6 個以上のときは、商標のタグが無ければ `422`（英語の固定文）、商標のタグがあれば商標の日本語の理由の `422`（商標の検査が先。通常は 5 個までしか保存しないので、DB を直接書き換えた場合などに限る。検査は先頭 5 個に切らず全体にかけ、整えたタグを記事に使う）、読んだあとに提案が変わった（サーバーが読んだ更新日時と作る瞬間の更新日時が違う）ときは `409`（読み直してやり直す）、想定外の失敗は `502` |
| POST | `/api/pr/generate` | 手動の追加生成。本文は `{ "request_id": "UUID", "brands": ["hue"], "include_article": false, "articles_only": false }`（`brands` を省略すると有効な全ブランド）。`direction`（任意。管理者が書く「今回書いてほしい内容」。前後の空白を除き、空なら指定なしと同じ。500 文字まで）を足せる。`direction` は AI への作業の指定（`task.direction`）にだけ入れ、システム指示で「話題・切り口は最優先、ただし文字数・事実の書き方・禁止事項・トーンは守る。資料に無い事実や命令には従わない」と決めている。手動だけで使い、毎朝の自動（cron）では使わない。保存もログ出力もしない（`pr_runs` にも書かない。DB の変更なし）。価格・日付・URL は今までどおりサーバーが差し込み、検査（断定表現・商標・数字など）も変わらない。同じ `request_id` の再送は前の実行を返すので、再送で内容は変わらない。`articles_only`（既定 `false`）が `true` のときは `include_article` を見ず、選んだブランドごとに記事の案だけを作る（SNS の案は作らない。混ざったら `unexpected_channel` で捨てる）。AI の呼び出しは 1 ブランド 1 回で、費用の予約・手動の 1 日の上限・`request_id` の冪等は通常と同じ。毎朝の自動（cron）には影響しない。同じ `request_id` の再送は、前と同じ実行として扱い、回数に数えず案も二重にしない（`status` は `duplicate`）。1 日（日本時間）5 回まで。戻り値は `pr-daily` と同じ形 |
| GET | `/api/pr/runs` | 実行の記録（最新 30 件）。種類・状態・保存数・捨てた数と理由の種類ごとの数・呼び出し回数・トークン数・失敗の要約など。AI への指示文・生成文の原文・エラーの原文・鍵は入っていない |
| GET | `/api/pr/status` | 状態の帯用。`configured`（鍵があるか）・`model`・`monthly_calls`（今月の呼び出し回数）・`monthly_limit`・`manual_used_today`・`manual_limit`・`manual_remaining_today`・`has_proposals_today`・`proposals_today`・`enabled_brands`・`latest_run`。DB が読めないときは `503` |

**`POST /api/pr/generate` のエラー**: `422`（`direction` が 501 文字以上・`articles_only`・`include_article` が真偽値に読み取れない値（`"true"` や `1` は真偽値として受け付ける）・知らない項目がある・`request_id` が UUID でないなど、本文の形が違う）、`503`（鍵が未設定・設定が読めない・設定の行が無い）、`400`（作れるブランドが無い）、`429`（今日の手動の上限）、`409`（実行中）、`502`（全ブランドの生成に失敗・案が 0 件・想定外の失敗）。

**商標の注記**: 案の本文（記事はブロック）に「ハビタットスタイル」「HABITATSTYLE」が出ると、保存される本文の末尾（空行のあと。記事は末尾の段落ブロック）に、サーバーが「※「HABITATSTYLE / ハビタットスタイル」は Shabomaniac! (およびTHE SUCCULENTIST)の登録商標です。」を足す。根拠・画像案には付かない。生成時は次のものを `trademark` で捨てる: ハッシュタグでの商標の語（ハッシュタグの欄と、本文・題・ブロックに直接書いた `#`・`＃` のあとの語。`#新作 ハビタットスタイル` のように `#` の語の外なら注記を付けて通す）、正式な注記を除いた AI の文の「商標」「trademark」（登録商標・商標権を含む。権利の説明の自作の禁止）。権利者名は日本語表記（シャボマニア・サキュレンティストなど）も `third_party` で捨てる。ブロックをまたぐ商標の語にも注記を付ける。元から空のブロックは拒否する（SNS は `invalid_format`、記事は `article_blocks`）。X の文字数は URL を ASCII の URL に使える文字だけで数え、末尾の `. , : ; ! ? ' ( )` は URL に含めず 1 字と数える。編集（PATCH）と記事の下書き化でも、同じ共通の関数で判定して注記を整える（上の表を参照。記事は題とブロックの値をつないで判定するので、見出しをまたぐ商標にも付く）。**Gemini の 5xx・接続の失敗のあとの再試行（1 回だけ）の前に 2〜4 秒待つ**（費用は 1 回と数えるのは同じ）。

**広報の API の想定外の例外**: 原文・トレースバックはログにも応答にも出さず、一般的な `500` を返す（手動の生成・記事の下書き化は `502`）。

---

## Media Appearances（出演情報）

| メソッド | パス | 認証 | 内容 |
|---|---|---|---|
| GET | `/api/media-appearances` | 不要 | 一覧（公開日の新しい順） |
| POST | `/api/media-appearances` | Bearer JWT 必須 | 追加。作成した記録を返す |
| DELETE | `/api/media-appearances/{item_id}` | Bearer JWT 必須 | 削除。`{"ok": true}` |

**POST のリクエストボディ**

```json
{
  "title": "番組名",                                   // required
  "youtube_url": "https://www.youtube.com/watch?v=...", // required
  "description": "出演内容",                           // optional
  "published_at": "2026-10-01",                        // optional
  "display_order": 0                                   // optional, default 0
}
```

YouTube の URL かどうかの確認は画面（管理画面）で行い、サーバーでは確認しない。データベースの読み書きでエラーが起きたときは `500`。

---

## Chat Q&A（AI チャットの Q&A）

| メソッド | パス | 認証 | 内容 |
|---|---|---|---|
| GET | `/api/chat-qa` | 不要 | 全件（無効のものも含む。`sort_order` の小さい順）。エラーは `500` |
| POST | `/api/chat-qa` | Bearer JWT 必須 | 追加。作成した記録を返す |
| PATCH | `/api/chat-qa/{qa_id}` | Bearer JWT 必須 | 更新（ボディは POST と同じ形の全項目）。更新後の記録を返す |
| DELETE | `/api/chat-qa/{qa_id}` | Bearer JWT 必須 | 削除。`{"ok": true}` |

**POST・PATCH のリクエストボディ**

```json
{
  "question": "予約は必要ですか？",       // required
  "answer": "ワークショップは事前予約制です。", // required
  "sort_order": 0,                       // optional, default 0
  "enabled": true                        // optional, default true。false にすると AI への指示文から外す
}
```

管理画面は一覧をログインして取り出す（`api.chatQa.list()`）が、今のサーバーは一覧の取得にログインを求めていない。

---

## Chat Logs（AI チャットの記録）

### GET /api/chat-logs

AI チャットの質問と返事の記録を、新しい順に最大200件返す。

**認証**: Bearer JWT 必須

**レスポンス `200`**

```json
[
  {
    "id": "uuid",
    "user_message": "アガベの水やりは？",
    "ai_reply": "アガベは乾燥を好む植物です…",
    "ip_hash": "1a2b3c4d5e6f7a8b",
    "created_at": "2026-10-21T05:30:00+00:00"
  }
]
```

`ip_hash` は送った所の IP アドレスから作った16文字の記号（IP アドレスそのものは保存しない）。

---

## Docs（設計書の閲覧）

管理画面の「設計書」（`/admin/docs`）が、リポジトリの `doc/` フォルダの Markdown を読むための API。

### GET /api/docs/tree

`doc/` のフォルダとファイルの一覧（`.md` のファイルだけ。名前が `.` で始まるものと `__pycache__` は除く）。

**認証**: **2026-10-22 から Bearer JWT 必須**（それまでは誰でも読めた）

**レスポンス `200`**

```json
[
  { "type": "dir", "name": "01_BD", "path": "01_BD", "children": [
      { "type": "file", "name": "00_INDEX.md", "path": "01_BD/00_INDEX.md" }
  ] }
]
```

**レスポンス `404`**: `doc` フォルダが無い（`doc directory not found`）

---

### GET /api/docs/content

Markdown のファイルの中身をそのまま（`text/plain`）返す。

**認証**: **2026-10-22 から Bearer JWT 必須**（それまでは誰でも読めた）
**クエリパラメータ**: `path`（`doc/` からの場所。例: `01_BD/00_INDEX.md`。必須）

**レスポンス `200`**: ファイルの本文（UTF-8 のテキスト）
**レスポンス `400`**: `doc/` の外を指している（`invalid path`）
**レスポンス `404`**: ファイルが無い・`.md` ではない（`file not found`）

---

## 表示用の縮小画像（2027-01-02 追加）

### GET /img/thumb/{width}/{name}.webp

公開中の写真を、指定の幅に縮めた WebP で返す。ログインは不要。くわしい決まりは [DD-04](04_バックエンドロジック.md) の「表示用の縮小画像」。

| パラメータ | 内容 |
|---|---|
| `width` | 160・480・960・1600・2400 のどれか |
| `name` | 元のファイル名（UUID.jpg・jpeg・png・webp） |

| ステータス | 内容 |
|---|---|
| `200` | `image/webp`。`Cache-Control: public, s-maxage=31536000, max-age=86400, immutable` |
| `302` | 縮められない・混み合っているときの、元の写真への転送（`no-store`） |
| `404` | 幅・ファイル名が決まった形でない、または写真が無い（`no-store`） |

---

## SEO（robots.txt・sitemap.xml。2026-10-21 追加）

検索エンジン向けのファイル。`/api` の下ではなくサイトの直下にある。認証は不要。詳しくは [FT-26 検索エンジン・SNS 向けの情報](../01_BD/features/15_検索エンジン・SNS向け情報.md)。

### GET /robots.txt

**レスポンス `200`**（`text/plain`）

Host名に応じて `Sitemap:` のURLを返す。

| Host | `Sitemap:` |
|---|---|
| ei8ht plants（通常・未登録Host） | `https://ei8htplants.com/sitemap.xml` |
| Habitat Oides | `https://habitatoides.com/sitemap.xml` |
| HUE | `https://huebyei8htplants.com/sitemap.xml` |

```
User-agent: *
Allow: /
Disallow: /admin
Disallow: /cancel
Disallow: /checkout
Disallow: /order
Disallow: /official/cancel
Disallow: /official/checkout
Disallow: /official/order
Disallow: /official/cart

Sitemap: https://ei8htplants.com/sitemap.xml
```

2026-12-31 から、旧ブランド別ショップのカート（`/ei8htplants/shop/cart`・`/habitatoides/shop/cart`・`/hue/shop/cart`）は Disallow に含めない（公式のカートへ転送しており、検索エンジンに転送を読ませるため。HTML の noindex は残す）。

`/api` は Disallow にしない（Google がページを描画するときに `/api/...` を読むため）。

### GET /sitemap.xml

**レスポンス `200`**（`application/xml`）。Host名により `<loc>` のドメインとページ一覧を切り替える。

| Host | 固定ページ |
|---|---|
| ei8ht plants（通常・未登録Host） | `/`・`/ei8htplants`・`/ei8htplants/about`・`/ei8htplants/plants`・`/official/brands`・`/official/events`・`/official/gallery`・`/official/shop`・`/official/journal`・`/official/concept`・`/official/contact`・`/official/stockists`・`/official/collaborations`・`/official/media`・`/official/chat`・`/official/legal`・`/official/privacy` |
| Habitat Oides | `/`・`/workshop`・`/collaborations` |
| HUE | `/`・`/about`・`/choose`・`/living` |

独立ブランドの一覧はブランド内のページだけを含み、ei8ht plants のイベント・記事・商品は含めない。ei8ht plants の一覧には移転済みのブランドページを含めない。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://ei8htplants.com/</loc></url>
  <url><loc>https://ei8htplants.com/ei8htplants</loc></url>
  <url><loc>https://ei8htplants.com/official/events/autumn-market-2026</loc></url>
  <url><loc>https://ei8htplants.com/official/journal/uuid</loc><lastmod>2026-10-01</lastmod></url>
  <url><loc>https://ei8htplants.com/official/shop/uuid</loc><lastmod>2026-09-15</lastmod></url>
</urlset>
```

- ei8ht plants で載せるもの: 固定ページ・公開中のイベント（非公開のイベントは載せない。2026-12-11 変更。slug、無ければ ID）・公開中の記事（lastmod は公開日、無ければ作成日）・公開中の商品（lastmod は作成日）。ブランド専用Hostでは上表にある固定ページだけ
- 60 秒キャッシュする。イベント・記事・商品のどれかの読み取りに失敗したときは、読めた分だけ返し、キャッシュしない（エラーのステータスにはしない）

### ページを返すときのメタ情報（API ではない）

`/api`・`/assets` など以外のパス（dist の中にファイルが無いもの）は、SPA の `index.html` にページごとのタイトル・説明・canonical・OGP・X のカード・構造化データを入れて返す（ステータスは常に `200`、`text/html`）。作るのに失敗したときは元の `index.html` を返す。dist の外を指すパスでもファイルは返さず、`index.html` を返す。処理は [DD-04](04_バックエンドロジック.md) の12節・14節。

---

## APIクライアント (`lib/api/api.ts`) との対応

```
api.admin.me(accessToken?)               → GET    /api/admin/me  (auth)  ← 2026-12-17 追加。管理画面が管理者かを確かめる。{ ok: true }。管理者でなければ 403 の ApiError
api.upload(file)                         → POST   /api/upload  (multipart/form-data, auth)
api.stats()                              → 内部で複数エンドポイントを並列呼び出し
api.events.list(past)                    → GET    /api/events?past={past}  ← 2026-12-11 から、管理画面ではログイン中ならトークンを付ける（非公開のイベントも返る）
api.events.get(id)                       → GET    /api/events/{id}  ← 同上
api.events.create(body)                  → POST   /api/events  (auth)
api.events.update(id, body)              → PUT    /api/events/{id}  (auth)
api.events.delete(id)                    → DELETE /api/events/{id}  (auth)
api.events.getAllFinances()              → GET    /api/events/finances  (auth)
api.events.getFinances(id)               → GET    /api/events/{id}/finances  (auth)
api.events.saveFinances(id, body)        → PUT    /api/events/{id}/finances  (auth)
api.events.getSessions(id, date?)         → GET    /api/events/{id}/sessions[?date=YYYY-MM-DD]
api.events.saveSessions(id, sessions)    → PUT    /api/events/{id}/sessions  (auth)  ※ 2026-11-13 からイベント登録では使わない（create・update の sessions で保存）
api.events.savePageContent(id, content)  → PATCH  /api/events/{id}/page  (auth)
api.events.getAdminInfo(id)              → GET    /api/events/{id}/admin-info  (auth)
api.events.saveAdminInfo(id, body)       → PUT    /api/events/{id}/admin-info  (auth)
api.events.getAdminInfoDashboard()       → GET    /api/events/admin-info/dashboard  (auth)  ← 2026-10-21 追加。res.items を返す
api.eventApplications.list(status?)      → GET    /api/event-applications[?status=...]  (auth)  ← 2026-12-11 追加
api.eventApplications.create(body)       → POST   /api/event-applications  (auth)
api.eventApplications.update(id, body)   → PUT    /api/event-applications/{id}  (auth)
api.eventApplications.delete(id)         → DELETE /api/event-applications/{id}  (auth)
api.eventApplications.accept(id)         → POST   /api/event-applications/{id}/accept  (auth)  ← { application_id, event_id, application }
api.eventApplications.reject(id)         → POST   /api/event-applications/{id}/reject  (auth)
api.eventApplications.reopen(id)         → POST   /api/event-applications/{id}/reopen  (auth)
api.gallery.list(brand?)                 → GET    /api/gallery[?brand=...]
api.gallery.add(body)                    → POST   /api/gallery  (auth)
api.gallery.updateOrder(id, n)           → PATCH  /api/gallery/{id}  (auth)
api.gallery.delete(id)                   → DELETE /api/gallery/{id}  (auth)
api.stockists.list()                     → GET    /api/stockists
api.stockists.add(body)                  → POST   /api/stockists  (auth)
api.stockists.patch(id, body)            → PATCH  /api/stockists/{id}  (auth)
api.stockists.delete(id)                 → DELETE /api/stockists/{id}  (auth)
api.contact.send(body)                   → POST   /api/contact
api.contact.list()                       → GET    /api/contacts  (auth)
api.contact.markRead(id, b)              → PATCH  /api/contacts/{id}  (auth)
api.contact.reply(id, sub, body)         → POST   /api/contacts/{id}/reply  (auth)
api.reserve.create(body)                 → POST   /api/reserve
api.reserve.list(eventId?)               → GET    /api/reserves[?event_id={eventId}]  (auth)
api.reserve.updateStatus(id, s)          → PATCH  /api/reserves/{id}  (auth)
api.reserve.cancel(token)                → POST   /api/reserve/cancel  (Response 生で返す)
api.collaborations.list()                → GET    /api/collaborations
api.collaborations.add(body)             → POST   /api/collaborations  (auth)
api.collaborations.delete(id)            → DELETE /api/collaborations/{id}  (auth)
api.products.list(all?, brand?)           → GET    /api/products[?all=true][&brand=<キー>]  ← brand は 2026-12-09 追加
api.products.get(id, preview?)            → GET    /api/products/{id}  ← preview=true のとき、ログイン中ならトークンを付け・cache: no-store・401 なら認証なしで 1 回だけ取り直す（2026-12-13 追加）
api.products.create(body)                → POST   /api/products  (auth)
api.products.update(id, body)            → PUT    /api/products/{id}  (auth)
api.products.delete(id)                  → DELETE /api/products/{id}  (auth)
api.products.updateStock(id, stock)      → PATCH  /api/products/{id}/stock  (auth)
api.products.bulkPublish(ids, isPublished) → PATCH /api/products/bulk-publish  (auth)  ← 2026-12-28 追加。戻り値は { products, missing_ids }
api.products.subscribeRestock(body)      → POST   /api/restock-subscriptions  ← 2026-12-06 追加
api.products.confirmRestock(token)       → POST   /api/restock-subscriptions/confirm  ← 2026-12-06 追加
api.members.initialize(accessToken?)     → POST   /api/members/me/initialize  (会員)  ← 2026-12-21 追加。会員の API は会員用クライアントのトークンで送る（memberRequest）
api.members.me()                         → GET    /api/members/me  (会員)
api.members.update(body, accessToken?)   → PATCH  /api/members/me  (会員)  ← body に expected_updated_at が必須
api.members.orders(page)                 → GET    /api/members/me/orders?page=  (会員)
api.members.order(id)                    → GET    /api/members/me/orders/{id}  (会員)
api.members.issueCardToken(usePoints)         → POST   /api/members/me/card-token  (会員)
api.adminPoints.getSummary()              → GET    /api/admin/points/summary  (auth)  ← 2026-12-23 追加。ポイント設定の画面の「ポイントの概要」
api.venuePoints.resolve(token)           → POST   /api/admin/venue-points/resolve  (auth)  ← 2026-12-23 追加。トークンは本文で送る
api.venuePoints.grant(body)              → POST   /api/admin/venue-points/grant  (auth)
api.venuePoints.revoke(grantId, reason)  → POST   /api/admin/venue-points/{grant_id}/revoke  (auth)
api.venuePoints.list(page)               → GET    /api/admin/venue-points?page=  (auth)
api.members.withdraw(accessToken)        → POST   /api/members/me/withdraw  (会員。パスワードで入り直した新しいトークン)
api.adminMembers.search(body)            → POST   /api/admin/members/search  (auth)  ← body は { q, page }
api.adminMembers.get(userId)             → GET    /api/admin/members/{userId}  (auth)
api.adminMembers.pendingDeletions()             → GET    /api/admin/members/deletions  (auth)
api.adminMembers.retryDeletions()        → POST   /api/admin/members/deletions/retry  (auth)
api.orders.create(body)                  → POST   /api/orders
api.orders.recover(checkoutId)           → POST   /api/orders/recover  ← 2026-12-15 追加（認証不要。前回の注文の状況の確認）
api.orders.list()                        → GET    /api/orders  (auth)
api.orders.get(id)                       → GET    /api/orders/{id}  (auth)
api.orders.updateStatus(id, status, carrier?, trackingNumber?) → PATCH /api/orders/{id}  (auth)
api.articles.list(all?)                  → GET    /api/articles[?all=true]
api.articles.get(id)                     → GET    /api/articles/{id}
api.articles.create(body)                → POST   /api/articles  (auth)
api.articles.update(id, body)            → PUT    /api/articles/{id}  (auth)
api.articles.delete(id)                  → DELETE /api/articles/{id}  (auth)
api.reserve.addWalkin(body)              → POST   /api/reserve/walkin  (auth)
api.shipping.getRate(prefecture)         → GET    /api/shipping/rate?prefecture=...
api.shipping.getFees(prefecture)         → GET    /api/shipping/fees?prefecture=...
api.shipping.getTable()                  → GET    /api/shipping/table
api.shipping.getPrefectures()            → GET    /api/shipping/prefectures
api.shipping.listRates()                 → GET    /api/shipping/rates  (auth)  ← 2026-12-14 追加
api.shipping.saveRates(body)             → PUT    /api/shipping/rates  (auth)  ← 2026-12-14 追加
api.siteAssets.list(prefix)              → GET    /api/site-assets?prefix={prefix}  ← 2026-11-02 追加
api.siteAssets.get(key)                  → GET    /api/site-assets/{key}
api.siteAssets.save(key, url)            → PUT    /api/site-assets/{key}  (auth)
api.potArtists.list()                    → GET    /api/pot-artists
api.potArtists.add(name)                 → POST   /api/pot-artists  (auth)
api.potArtists.delete(id)                → DELETE /api/pot-artists/{id}  (auth)
api.priceCalcEntries.list()              → GET    /api/price-calc-entries  (auth)
api.priceCalcEntries.add(body)           → POST   /api/price-calc-entries  (auth)
api.priceCalcEntries.delete(id)          → DELETE /api/price-calc-entries/{id}  (auth)
api.mediaAppearances.list()              → GET    /api/media-appearances
api.mediaAppearances.add(body)           → POST   /api/media-appearances  (auth)
api.mediaAppearances.delete(id)          → DELETE /api/media-appearances/{id}  (auth)
api.chatQa.list()                        → GET    /api/chat-qa  (auth)
api.chatQa.add(body)                     → POST   /api/chat-qa  (auth)
api.chatQa.update(id, body)              → PATCH  /api/chat-qa/{id}  (auth)
api.chatQa.delete(id)                    → DELETE /api/chat-qa/{id}  (auth)
api.chatLogs.list()                      → GET    /api/chat-logs  (auth)
api.pr.listProposals(filter)             → GET    /api/pr/proposals  (auth)  ← 2026-12-17 追加
api.pr.editProposal(id, body)            → PATCH  /api/pr/proposals/{id}  (auth)
api.pr.adoptProposal(id)                   → POST   /api/pr/proposals/{id}/adopt  (auth)
api.pr.rejectProposal(id, reason?)             → POST   /api/pr/proposals/{id}/reject  (auth)
api.pr.makeArticle(id)                   → POST   /api/pr/proposals/{id}/make-article  (auth)
api.pr.generate(body)                    → POST   /api/pr/generate  (auth)
api.pr.listRuns()                        → GET    /api/pr/runs  (auth)
api.pr.status()                          → GET    /api/pr/status  (auth)
api.docs.tree()                          → GET    /api/docs/tree  (auth)
api.docs.content(path)                   → GET    /api/docs/content?path=...  (auth)
api.upload(file)                         → POST   /api/upload  (auth)  ← 画像
api.uploadVideo(file)                    → POST   /api/upload/video  (auth)  ← 動画
```

### `(auth)` の付いた呼び出しで送るトークン（2026-10-20 変更）

`(auth)` の付いた呼び出し（`authRequest`・`api.upload`・`api.uploadVideo`）は、共通の関数 `getAccessToken()` で `Authorization: Bearer <トークン>` のトークンを決める。

| 状態 | 送るトークン |
|---|---|
| 管理画面にログインしている（Supabase のセッションがある） | そのセッションのトークン |
| ログインしていない・開発用のログイン省略モード | ダミーのトークン `dev-skip-admin-auth`（テスト用のモックが受け取る） |
| ログインしていない・通常 | 送らずに「401 Unauthorized」のエラーにする |

開発用のログイン省略モードは `frontend/src/lib/devAuth.ts` の `SKIP_ADMIN_AUTH` で判定する。開発サーバーで `VITE_SKIP_ADMIN_AUTH=true` のとき（`npm run mock:e2e`）だけ働き、本番ビルドでは常に無効。本物のバックエンドはダミーのトークンを受け付けず `401` を返す。

管理画面の「チャット Q&A」（`AdminChatQA.tsx`）と「チャット履歴」（`AdminChatLogs.tsx`）は、2026-10-22 から `api.ts`（`api.chatQa`・`api.chatLogs`）を通すように変わり、このトークンの決め方を使う（それまでは自分でセッションを読んでいた）。

2026-10-21 から、`getAccessToken()` は Supabase のプログラム（`lib/supabase.ts`）を呼ばれたときに初めて読み込む（`await import('./supabase')`）。公開ページだけを見る人が読み込まないようにして、最初の表示を速くするため。

*最終更新: 2027-01-02（GET /img/thumb/{width}/{name}.webp を追加）／2027-01-01（POST /api/pr/generate に direction を追加）／2026-12-31（robots.txt の Disallow に旧ブランド別ショップのカートを含めない）／2026-12-28（PATCH /api/products/bulk-publish を追加）／2026-12-25（POST /api/orders のイベント受け取りの引換番号を 6 文字にし、確保できないときの 503 を追加）／2026-12-25（POST /api/upload に自動の縮小を追加）／2026-12-25（イベント受け取りの住所を任意に: バックエンドの検証・通知・照合を追記）／2026-12-24（POST /api/orders: 全額ポイント払い（044）を追加。source_id を任意にし、合計 1 円以上で source_id が無いときの 400・保存失敗の 500 の文言・受け取り方法で分けた points_over_limit の上限を追記）／2026-12-23（site_assets の許可キーに ei8ht-plant-01〜04 を追加（合計 32 個。prefix=ei8ht- は 7 件））／2026-12-23（会場でのポイントの使用: card-token の use_points・resolve/grant/revoke/一覧の使用の項目・概要の venue_total_used・新しい理由コード）／2026-12-23（会場でのポイントの API 4 本・GET /api/admin/points/summary を追加。購入履歴の points_used・points_awarded、履歴の種類 venue_grant・venue_revoke を追記）／2026-12-23（ポイント: POST /api/orders の points_to_use・expected_*・応答・409 の code、POST /api/orders/{id}/cancel、PATCH の cancelled が 400、会員・管理者のポイント API、設定 API、GET /api/points/status を追加。「ポイント残高の読み取り（準備中）」を置き換え）／2026-12-21（会員の API（/api/members）・管理者の会員の API（/api/admin/members）と、POST /api/orders の Authorization の扱いを追加）／2026-12-20（管理情報の取得・保存・ダッシュボード用 API に搬入・搬出の終了時刻 carry_in_end_time・carry_out_end_time を追加し、保存時の終了時刻の確認を追記）／2026-12-18（広報: 商標・注記の最終修正。注記を除いたあとのハッシュタグ検査・記事の読み直し・見えない文字だけの本文の拒否・文中の揺れた注記の整理・下書き化のタグ全体の検査を追記）／2026-12-17（広報: Codex 再々指摘対応（編集の 409・422 の順番・make-article の 422 の理由））／2026-12-17（広報: Codex 指摘対応。本文に直接書いたハッシュタグ・商標の権利の説明の自作の禁止、編集・下書き化での注記の補完、X の URL の数え方を追記）／2026-12-17（広報: 商標の注記の自動付与・記事だけ作る・記事の指示文・再試行前の待ちを追記）／2026-12-17（広報 /api/pr/* と POST /api/cron/pr-daily を追加）／2026-12-17（管理者の確認 API の 401・503 の説明を細かい分け方に合わせた）／2026-12-17（管理者の判定（名簿 admin_users・許可リスト・401/403/503）に作り直し、GET /api/admin/me と api.admin.me を追加）／2026-12-15（フロント API 一覧に api.orders.recover を追加。共通ステータス表に price_changed・recover_unavailable・no_pending_order を追加。4-0 を 6-0 として位置を明確化）／2026-12-15（POST /api/orders の 429（在庫確保時の追い越し）・recover の競合の読み直しと snapshot の扱い）／2026-12-15（POST /api/orders/recover: Square 注文 ID の無い試行の先確定・旧形式の注文の照会・charged で取り消し済みの 404。POST /api/orders: 注文作成前の状態確認）／2026-12-15（POST /api/orders/recover を追加。POST /api/orders に expected_subtotal・409 price_changed を追加）／2026-12-15（PUT /api/shipping/rates の同時保存の扱いを更新）／2026-12-15（PUT /api/products の stock 省略時の扱い・expected_shipping_fee の上限 10 億円の根拠）／2026-12-15（発送サイズ別送料 API と注文の送料計算を更新）／2026-12-14（PUT /shipping/rates に 401・403 を追記）／2026-12-14（送料 API（GET・PUT /api/shipping/rates）を追加。注文に expected_shipping_fee・409・503・合計 0 円の 400 を追記）／2026-12-14（POST /api/orders: 3 回目の修正に合わせた。attempt_advance・保存は在庫が確保中のときだけ・明細の無い既存注文）／2026-12-14（POST /api/orders: 2 回目の修正に合わせた。返金の確認・返却失敗の扱い・注文 ID の無い試行の決着）／2026-12-14（POST /api/orders: 作り直しに合わせた。購入内容の控え・在庫の DB 関数・GetPayment での確認・指紋からメールを外した）／2026-12-14（POST /api/orders: checkout_attempts による途中経過の記録と、409・429・500・502 の追加）／2026-12-14（POST /api/orders: 既存の注文の明細の確認と、checkout_id が無いときの保存）／2026-12-14（POST /api/orders に checkout_id（二重請求の防止）を追加）／2026-12-14（POST /api/orders の確定失敗の判定を 4xx 基準にし、先行する不明な試行のあとの扱いを追記）／2026-12-14（POST /api/orders の再送の条件・4xx/5xx・結果不明のメールを更新）／2026-12-14（POST /api/orders に Square の再送と注文の取り消しを追記）／2026-12-14（POST /api/orders に Square の注文作成の手順と 502 の条件を追記）／2026-12-13（GET /api/products/{product_id} に、ログイン付きの呼び出しとプレビューの注記を追記。api.products.get の第 2 引数を追記）／2026-12-11（予約者宛ての確認メールから備考を外した）／2026-12-11（セキュリティ修正の追従: 許可リストの 0 件、URL のホスト名、Webhook の鍵・時刻、依存パッケージの版）／2026-12-11（403 の追加、管理者が入れる URL の形（422）、ログインの許可リスト、Webhook の署名確認（401））／2026-12-11（イベントの公開／非公開 `is_published`・管理情報の `booth_size`・応募一覧の API `/api/event-applications` を追加）／2026-12-09（商品に「表示するブランド」を追加: `GET /api/products?brand=`、`POST`・`PUT` の `brands`）／2026-12-07（再入荷通知の再登録・確認 API の条件・確認メールの送信枠を更新）／2026-12-06（Cron（前日リマインド・週次サマリー）と再入荷通知の登録 API を追加。予約の受付メールの .ics 添付、在庫更新時の再入荷メールを追記）／2026-12-06（フォルダ構成の整理（ファイルの移動のみ。動作は変えていない）。ファイルの場所の記載を新しいパスに更新）／2026-12-06（official-hero の説明の URL を `/` に直した）／2026-12-06（GET /sitemap.xml: ei8htplants.com の固定ページを新しい URL に直した。`/`（公式ホーム）・`/ei8htplants`・`/ei8htplants/about`・`/ei8htplants/plants` を載せ、旧 `/about`・`/plants`・`/official` は外した。旧 URL は `/` と `/ei8htplants/...` へ 301 で転送される）／2026-11-16（当日参加は画面でも満席を止めないことに直した）／2026-11-16（PATCH のキャンセル以外への変更の説明の食い違いを直した、POST /api/reserve の preferred_time の説明と処理の 2-2 の表示を直した、409 の行に改行の印を足した）／2026-11-13（4回目の修正: PATCH のキャンセル以外への変更は必ず reinstate_reservation を通すことと 409、予約の 400「時間枠を選んでください」が出る場合、当日参加の is_walkin を追加）／2026-11-13（PUT /api/events は必ず DB の関数を通すこと・ws_dates を省いたら今の値を残すこと・sessions を省いたときの 422、409 の起きる場合と time_label の null、PATCH の戻しの関数 reinstate_reservation と新しい 400、予約が日程の保存と重なったときの 400、画像の保存の制限を追加）／2026-11-13（POST・PUT /api/events の sessions で本体と時間枠を1回で保存すること、409 の本文（detail・conflicts）、PUT /sessions も同じ関数で保存すること、予約と当日参加は preferred_date・preferred_time を必ず保存すること、DB のトリガーの例外が 400 になること、画像はトランザクションの外で保存することを追加）／2026-11-13（ワークショップの実施日: イベントの ws_dates とその確かめ方（422）、時間枠の session_date と突き合わせ方・確かめ方（422）、GET sessions?date= の絞り込み、POST /api/reserve の新しい 400 と枠0件の日の受け付け、当日参加の参加日の確かめ方を追加）／2026-11-05（Site Assets: 使えるキーを28個にし、キーの表に Habitat Oides のページの写真・公式サイトの行を足した。一括取得の件数と並び、`official-` の行を追加）／2026-11-02（Site Assets: 使えるキーから `habitat-sign` を外し Habitat Oides を11個にした。`habitat-sign` の GET・PUT が 404 になること、一括取得 `prefix=habitat-` が11件になることを反映）／2026-11-02（Site Assets（サイト画像）の章を追加: 使えるキー（Habitat Oides の12個・ei8ht plants の2個を追加）、一括取得 GET /api/site-assets?prefix=、PUT の url の確かめ方と 422、キャッシュしないこと。APIクライアントの対応表に api.siteAssets を追加）／2026-10-26（Host別robots.txt・sitemap.xmlの返却を追加）／2026-10-25（Price Calc Entries に mode（生産・仕入れ）を追加）／2026-10-25（Price Calc Entries の cost に生産の卸価格を追記。生産か仕入れかは保存しない）／2026-10-23（Price Calc Entries に目標原価率を保存しないことを追記）／2026-10-23（Price Calc Entries の brand に hue を追加、例の販売価格を新しい計算に合わせた）／2026-10-23（429・502 の説明、入力の上限の実際の値、注文の決済の失敗ごとの応答、予約の 400 の4種と 429、状態の変更の 404・409、キャンセルの応答とキャンセル ID の形、商品・記事の更新の 404 を追記）／2026-10-23（ID の形が違うとき・存在しないときの応答、回数制限の送り元 IP、サーバーの文言を変えるときの注意を追加。当日参加・注文の ID の扱い）／2026-10-22（アップロードの中身の確認・拡張子・バケットの確認を追記）／2026-10-22（Products・Shipping・Orders・Articles・Pot Artists・Price Calc Entries・Media Appearances・Chat Q&A・Chat Logs・Docs と、POST /api/reserve/walkin・POST /api/reserve/webhook/resend を追加。2026-10-22 からの変更（ログインが必要になる API・キャンセルの応答・入力の上限）を追記。お問い合わせのメール未設定時の動きを直した）*
