# FT-26 — 検索エンジン・SNS 向けの情報（2026-12-11 更新）

## 概要

公開サイトのページを LINE・X・Facebook などで共有したときのプレビュー（タイトル・説明・画像のカード）と、Google などの検索結果に出る内容を、ページごとに正しく出すための仕組み。

公開サイトは、ブラウザで JavaScript が動いてから画面を作る仕組み（SPA）になっている。各ページのタイトル・説明は画面ができてから JavaScript（`frontend/src/components/PageMeta.tsx`）で入れているが、SNS がプレビューを作るときは JavaScript を動かさないため、これまではどのページを共有してもサイト共通の情報しか出なかった。

2026-10-21 から、サーバーがページの入口（`index.html`）を返す時点で、開かれた URL に合わせた情報を入れて返す。あわせて、検索エンジン向けの `robots.txt` と `sitemap.xml` を返す。

2026-12-06 から、検索結果の説明文は Habitat Oides が「ハビタットスタイルの作品と、自分で仕立てるワークショップをご提案するライン」、HUE が「植物を陶器の鉢に仕立てて、暮らしに植物を添えるお手伝いをするライン」、コンセプトのページが「植物の提供・仕立てる楽しさの提案・暮らしに添える一鉢の3ライン」になった（HUE の About・Choose の説明文も同じ位置づけに書き換えた）。

2026-10-26 から、Habitat Oides と HUE の独立ドメインでは、許可されたホスト名に応じてブランド名・正式URL・OGP画像を切り替える。無関係なHostヘッダーを正式URLに使わない。ei8ht plants は `/` を公式サイトトップ、`/ei8htplants` を ei8ht plants のブランドページに分け（2026-12-06 に入れ替えた。それまでは `/` がブランドトップ、`/official` が公式サイトトップだった）、旧 `/official` は `/` へ、旧 `/about`・`/plants` は `/ei8htplants/about`・`/ei8htplants/plants` へ、従来の公式サイトURL（`/events` など）は対応する `/official/...` へ正規化する。各ブランドの未知のパスは noindex にし、ei8ht plants のサイト情報を混ぜない。

## 言葉の説明

| 言葉 | 意味 |
|---|---|
| SEO | 検索エンジン最適化。Google などの検索結果にページを正しく載せてもらうための工夫 |
| OGP | SNS でリンクを共有したときに出るカード（タイトル・説明・画像）の情報。`og:` で始まる |
| X のカード | X（旧 Twitter）用の同じ情報。`twitter:` で始まる |
| canonical | ページの正式な URL。同じページに複数の URL があるとき、どれを使うかを検索エンジンに伝える |
| noindex | 「このページは検索結果に出さないで」という印 |
| 構造化データ | ページの中身（イベントの日時・会場など）を、機械が読める決まった形で Google に伝える情報。検索結果にイベントの日付などが出ることがある |
| robots.txt | 検索エンジンに「読んでよい範囲」を伝えるファイル |
| sitemap.xml | 検索エンジンに「このサイトにはこのページがある」と知らせる一覧 |
| クローラー | 検索エンジンや SNS が、ページを自動で読みに来るプログラム |

## 実装ファイル

- `backend/app/routes/seo/__init__.py`（ページごとの情報を決めて `index.html` に入れる・`robots.txt`・`sitemap.xml`）
- `backend/app/main.py`（`serve_spa` から `seo.render_spa_index` を呼ぶ。`seo.router` を登録）
- `frontend/src/components/PageMeta.tsx`（画面ができてから JavaScript で入れる側。値はサーバーと同じにしている。2026-12-06 から、サーバーが入れた `<head>` のタグを新しく足さず、既存のタグの値を書き換える（`og:locale` などが二重にならない）。ページを離れると元の値に戻す）

## ページごとに入れる情報

どのページでも次のタグを入れる。値はすべて HTML の決まりに沿って安全な形に直してから入れる（記号を含むイベント名などで表示が崩れたり、悪いプログラムを入れられたりしないため）。

| 入れる情報 | 内容 |
|---|---|
| タイトル | ei8ht plants は「ページ名 \| ei8ht plants」。独立ブランドは各ブランド名をタイトル末尾に付け、各ブランドのトップはブランド名だけ |
| 説明文 | ページの説明。無ければサイト共通の説明 |
| 正式な URL（canonical） | 許可された現在のホスト名の正式ドメイン＋正規パス。存在しないページには入れない。旧 URL（`/official`・`/about`・`/plants`）を開いても、新しい URL（`/`・`/ei8htplants/about`・`/ei8htplants/plants`）を指す（2026-12-06 から） |
| noindex | 検索結果に出さないページだけ（下の表） |
| OGP | `og:type`（website）・`og:title`・`og:description`・`og:image`・`og:url`・ブランドに応じた `og:site_name`・`og:locale`（ja_JP） |
| X のカード | `twitter:card`・`twitter:title`・`twitter:description`・`twitter:image`。ページ固有の画像があるときは大きい画像のカード（`summary_large_image`）、無いときはロゴの小さいカード（`summary`） |
| 構造化データ | イベントのページとトップページだけ（下の「構造化データ」） |

画像が無いページは、サイトのロゴ（`https://ei8htplants.com/img/logo-ei8htplants.png`）を使う。

### 英語表示のときのページ情報（2026-12-06 追加）

サイトは日本語と英語の切り替え（画面の言語ボタン）に対応している。日本語と英語は**同じ URL**で、ブラウザの中で言語を切り替える。

| 項目 | 英語表示のときの動き |
|---|---|
| ブランドページ（ei8ht plants・Habitat Oides・HUE） | もともと日英対応済み |
| ページの既定の説明文（説明を指定しないページ） | 英語の説明文（`A specialist in habitat-style plants, …`）に切り替わる |
| `og:locale` | 日本語は `ja_JP`、英語は `en_US`（ブラウザが読み込んだあとの値） |
| Concept ページの説明文 | 英語に切り替わる |
| 公式ホームの最初の大きい写真の説明（alt） | 英語に切り替わる（「A small plant resting in the palm of a hand」） |
| ei8ht plants ブランドのヘッダーの読み上げ用の名前（aria-label） | 英語に切り替わる |

**できていないこと・注意**:

- 日本語と英語は同じ URL なので、検索エンジンに「この URL の英語版はこちら」と伝える `hreflang` は付けていない
- 検索エンジンやシェアの確認用にサーバーが返す静的な説明（`<head>` のタグ。上の表の内容）は、**日本語固定**。英語の切り替えはブラウザで読み込んだあとに効くので、クローラーや SNS のカードには日本語の説明・`og:locale=ja_JP` が出る
- 英語での検索流入を狙うなら、`/en/` のような英語専用の URL を作り、`hreflang` と英語の静的な説明を付ける構成が必要（今回は行っていない）

### ページの種類ごとの値

| パス | タイトル | 説明文 | 画像 |
|---|---|---|---|
| `/official/events/{slug または ID}` | イベント名 | イベントページのキャッチコピー・サブタイトル・コンセプトをつないだもの（最大 120 文字）。どれも無ければ「開催日 / 会場」 | イベントの1枚目の写真 |
| `/official/journal/{ID}` | 「記事名 \| Journal」 | 記事の本文の先頭（最大 120 文字）。本文が空なら記事名 | 本文の最初の画像、無ければ記事の1枚目の画像 |
| `/official/shop/{ID}` | 「商品名 \| Shop」 | 商品説明の先頭（最大 120 文字）。商品説明が空なら商品名 | 商品の1枚目の画像 |
| 固定ページ（`/`・`/ei8htplants`・`/ei8htplants/about`・`/ei8htplants/plants`・`/official/events` など） | 各ページで決めた値（`PageMeta` と同じ。言語の切り替えがあるページは日本語） | 同じ | ページによる（ブランドページは各ブランドの画像） |
| ↳ ei8htplants.com の `/`（公式ホーム） | タイトルは決めず、サイト共通のもの | サイト共通の説明 | ― |
| ↳ `/ei8htplants`（ブランドページ） | タイトルなし（ブランド名だけ） | 「アガベ・塊根植物・灌木などビザールプランツを専門に扱うラインです。」 | ― |
| ↳ `/ei8htplants/about` | 「Our Story」 | 「個性的な植物を育て、一株ごとの魅力を届けるei8ht plantsの考え方をご紹介します。」 | ― |
| ↳ `/ei8htplants/plants` | 「Plants」 | 「アガベ、塊根植物、灌木、多肉植物。ei8ht plantsが扱うビザールプランツをご紹介します。」 | ― |

- `/official/events?page=past` のときはタイトルを「Past Events」にする
- イベントは、URL がイベントの ID（UUID）でも、イベントに slug（URL 用の短い名前）があれば、正式な URL（canonical・`og:url`）は slug の URL にする（`sitemap.xml` と同じ URL にそろえる）
- 記事・商品は公開中のものだけ。非公開の記事・商品は「存在しないページ」と同じ扱いにする
- イベント名が空のイベント、タイトルが空の記事、商品名が空の商品も「存在しないページ」と同じ扱いにする（noindex・canonical なし）

### 検索結果に出さないページ（noindex）

| 対象 | 理由 |
|---|---|
| `/admin` 以下 | 管理画面 |
| `/official/cancel` 以下（旧 `/cancel` を含む） | 予約キャンセル（お客さんごとの画面） |
| `/official/checkout` 以下（旧 `/checkout` を含む） | 購入手続き |
| `/official/order` 以下（旧 `/order` を含む） | 注文完了 |
| `/official/cart`・`/ei8htplants/shop/cart`・`/habitatoides/shop/cart`・`/hue/shop/cart` | カート（中身はお客さんごとに違う）。旧ブランド別ショップのカート 3 つは、2026-12-31 から公式のカートへ転送している。検索結果に出さない指定（noindex）は残すが、robots.txt の「読まないで」には入れない（下の注） |
| 存在しないイベント・記事・商品、非公開の記事・商品、名前（タイトル）が空のイベント・記事・商品、どの画面にも当たらないパス | 中身の無いページが検索結果に載らないようにする。サイト共通の情報に noindex を付け、正式な URL（canonical）は入れない。画面は SPA なので、ステータスは 200（「見つかりません」の 404 ではない） |

- **制限（将来の改善候補。2026-12-06 時点では直していない）**: 末尾のスラッシュや大文字小文字の違う URL（例: `/ei8htplants/about/`、`/EI8HTPLANTS/ABOUT`）は、サーバーが返す設定（canonical・`og:url`・noindex の判定）と、画面側の判定（ヘッダーの選び方・メタ情報）が食い違うことがある。ふつうのリンクでは起きない。ほかのページにも前からある動き。ページ内の指定位置（`#` 付きの URL）への自動の移動が働かない制限は [画面遷移図](../02_画面遷移図.md) の「URL の入れ替え」を参照

### 構造化データ

| ページ | 種類 | 内容 |
|---|---|---|
| 公式サイトトップ（`/`。旧 `/official` もここに寄せる） | Organization（お店・団体） | 名前（ei8ht plants）・URL・ロゴ（2026-12-06 から。ブランドページ `/ei8htplants` には入れない） |
| イベントのページ | Event（イベント） | イベント名・開始・終了・会場（名前と住所）・画像（最大5枚）・説明・URL・主催（ei8ht plants） |

イベントの構造化データのきまり:

- 住所はイベントの「住所」、無ければイベントページの会場の住所を使う。**どちらも無いときは構造化データを入れない**（Google が必須としている項目がそろわないため。タイトルや OGP は入れる）
- 開始・終了は、開始の時刻と終了の時刻の**両方が分かるときだけ**日時（日本時間）にする。どちらかが分からなければ、両方とも日付だけにする（片方だけ日時だと、終了が開始より前と読まれることがあるため）
  - 開始の時刻: 開始日の「日別の時間」、無ければ「時間」（例「10:00〜17:00」）の1つ目の時刻
  - 終了の時刻: 終了日の「日別の時間」、無ければ「時間」の2つ目の時刻
- 開始日が読めないときは入れない

## キャッシュと失敗したとき

- イベント・記事・商品・sitemap の読み取り結果は、サーバーのメモリに **60 秒** 覚えておく（クローラーが続けて来てもデータベースに負担をかけないため）。そのため、管理画面でイベント名などを変えても、SNS 向けの情報に反映されるまで最大 60 秒かかる
- データベースの読み取りに失敗したときは、サイト共通の情報で返す（一時的な失敗なので noindex は付けない）
- 情報を入れる処理そのものが失敗したときは、元の `index.html` をそのまま返す（画面は今までどおり表示される）

## robots.txt（`GET /robots.txt`）

返す内容:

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

- **旧ブランド別ショップのカート（2026-12-31 変更）**: `/ei8htplants/shop/cart`・`/habitatoides/shop/cart`・`/hue/shop/cart` は、以前は上の一覧に入っていたが外した。公式のカートへ転送するようにしたので、robots.txt で読めなくすると検索エンジンが転送に気づけないため。HTML の noindex は残している。コードでは `ROBOTS_DISALLOW`（読まないで）と `NOINDEX_PREFIXES`（noindex）を別の定数に分けた（`backend/app/routes/seo/__init__.py`）。転送の詳細は [FT-27](16_ブランド別ドメインとサイト表示.md)
- `/api` は読まないようにはしない。Google はページを表示するときに JavaScript を動かして `/api/...` からイベントや記事の中身を読むため、ここを止めるとページの中身が読めず、検索結果に載らなくなる
- `Sitemap:` のURLはアクセスしたドメインに合わせる。ei8ht plants は `https://ei8htplants.com/sitemap.xml`、Habitat Oides は `https://habitatoides.com/sitemap.xml`、HUE は `https://huebyei8htplants.com/sitemap.xml`

## sitemap.xml（`GET /sitemap.xml`）

検索エンジンに知らせるページの一覧。Hostヘッダーが登録済みの独立ブランドドメインなら、そのブランド専用の一覧を返す。

| 載せるもの | URL | 更新日 |
|---|---|---|
| 公式サイトのホーム（ei8htplants.com） | `/` | 入れない |
| ei8ht plants のブランドページ（ei8htplants.com） | `/ei8htplants`・`/ei8htplants/about`・`/ei8htplants/plants` | 入れない |
| 公式サイトの固定ページ（ei8htplants.com） | `/official/brands`・`/official/events`・`/official/gallery`・`/official/shop`・`/official/journal`・`/official/concept`・`/official/contact`・`/official/stockists`・`/official/collaborations`・`/official/media`・`/official/chat`・`/official/legal`・`/official/privacy` | 入れない |
| Habitat Oides の固定ページ | `/`・`/workshop`・`/collaborations`（`habitatoides.com` 上） | 入れない |
| HUE by ei8ht plants の固定ページ | `/`・`/about`・`/choose`・`/living`（`huebyei8htplants.com` 上） | 入れない |
| イベント（全件） | slug があれば `/official/events/{slug}`、無ければ `/official/events/{ID}` | 入れない |
| 公開中の記事 | `/official/journal/{ID}` | 公開日（無ければ作成日） |
| 公開中の商品 | `/official/shop/{ID}` | 作成日 |

- `/official/reserve`（予約フォーム）はイベントの指定が必要なので載せない。noindex のページも載せない
- ei8ht plants のサイトマップには、ブランド専用ドメインへ移した Habitat Oides・HUE の旧パスを載せない
- 作った一覧は 60 秒覚えておく。イベント・記事・商品のどれかの読み取りに失敗したときは、読めた分だけで返し、覚えておかない（次に来たときに作り直す）

## 関係するページ

- [BD-01 システム構成](../01_システム構成.md) の「検索エンジン・SNS 向けの情報」
- [BD-02 画面遷移図](../02_画面遷移図.md) の「画面ではない URL」
- [DD-04 バックエンドロジック](../../02_DD/04_バックエンドロジック.md) の「SPA フォールバック」「検索エンジン・SNS 向けの情報」
- [DD-06 API仕様](../../02_DD/06_API仕様.md) の「SEO（robots.txt・sitemap.xml）」
- [FT-27 ブランド別ドメインとサイト表示](16_ブランド別ドメインとサイト表示.md)
- 公開後の確かめ方は [OP-02 運用・保守マニュアル](../../05_OP/02_運用・保守マニュアル.md) の「SNS のプレビューと検索エンジン向けの確認」

## ブランド別ショップは対象外（2026-12-09）

> 2026-12-31 に、ブランド別ショップは公式ショップへ転送するようになった（[FT-27](16_ブランド別ドメインとサイト表示.md)）。下は転送する前の記録で、公式ショップ（`/official/shop`）が対象という点は変わらない。

2026-12-09 に追加したブランド別ショップ（`ei8htplants.com/ei8htplants/shop`・`ei8htplants.com/habitatoides/shop`・`ei8htplants.com/hue/shop` とその下のページ（habitatoides.com・huebyei8htplants.com の `/shop` は、ここへの転送のみ））には、ここに書いたページごとの情報の個別設定を入れていない。公式ショップ（`/official/shop`）だけが対象。将来の改善候補。

*最終更新: 2026-12-31（旧ブランド別ショップのカートを robots.txt の「読まないで」から外した）／2026-12-09（ブランド別ショップの URL を ei8htplants.com 配下に修正）／2026-12-09（ブランド別ショップが対象外であることを追記）／2026-12-06（英語表示のときのページ情報の節を追加）／2026-12-06（フォルダ構成の整理（ファイルの移動のみ。動作は変えていない）。ファイルの場所の記載を新しいパスに更新）／2026-12-06（HUE・Habitat Oides の紹介文を新しい位置づけに書き換え）／2026-12-06（末尾のスラッシュ・大文字小文字の違う URL の制限を追記）／2026-12-06（ei8htplants.com の URL の入れ替え: canonical・ページのタイトルと説明・構造化データ・サイトマップの URL を新しい構成に直した。旧 `/official`・`/about`・`/plants` はサイトマップから外した）*
