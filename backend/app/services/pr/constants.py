"""広報部エージェントの定数と、ブランドの表記の変換表。

ブランドの内部キーは商品の brands（migrations/027_product_brands.sql）と同じ 'ei8htplants' / 'habitat-oides' / 'hue'。
DB の他の表は別の表記で保存しているので、材料を集めるときにここの変換表でキーにそろえる
（frontend/src/lib/brand/brands.ts の注意書きと同じ）。
- イベント（events.brands）: 正式名 'ei8ht plants' / 'Habitat Oides' / 'HUE by ei8ht plants'
- 取扱店（stockists.brands）・ギャラリー: 短い表記 'ei8ht plants' / 'Habitat Oides' / 'HUE'
"""
from typing import Literal

# ---------------------------------------------------------------------------
# ブランド
# ---------------------------------------------------------------------------

# ブランドの内部キー（標準の並び順）
BRAND_KEYS: tuple[str, ...] = ('ei8htplants', 'habitat-oides', 'hue')

# ブランドのキーの型（pydantic の入力の検証に使う）
BrandKey = Literal['ei8htplants', 'habitat-oides', 'hue']

# キー → 正式名（プロンプトでブランドを名指しするときに使う）
BRAND_DISPLAY_NAMES: dict[str, str] = {
    'ei8htplants': 'ei8ht plants',
    'habitat-oides': 'Habitat Oides',
    'hue': 'HUE by ei8ht plants',
}

# DB に保存されているブランドの表記 → キー（小文字にしてから引く）。
# イベントの正式名・取扱店の短い表記・商品のキーのどれでも同じキーになる
_BRAND_ALIASES: dict[str, str] = {
    'ei8htplants': 'ei8htplants',
    'ei8ht plants': 'ei8htplants',
    'habitat-oides': 'habitat-oides',
    'habitat oides': 'habitat-oides',
    'hue': 'hue',
    'hue by ei8ht plants': 'hue',
}


def brand_key(value: object) -> str | None:
    """DB に保存されたブランドの表記を内部キーに変える。

    Args:
        value: events.brands・stockists.brands・products.brands の 1 要素（文字列以外は無視する）

    Returns:
        'ei8htplants' / 'habitat-oides' / 'hue' のどれか。知らない表記・文字列でない値は None
    """
    # 1. 文字列だけを扱い、前後の空白を除いて小文字で変換表を引く
    if not isinstance(value, str):
        return None
    return _BRAND_ALIASES.get(value.strip().lower())


def brand_keys(values: object) -> list[str]:
    """ブランドの表記の配列を、重複の無い内部キーの配列に変える（知らない表記は捨てる）。

    Args:
        values: ブランドの表記の配列（配列でなければ空とみなす）

    Returns:
        内部キーの配列（BRAND_KEYS の並び順）
    """
    # 1. 配列でなければ空
    if not isinstance(values, list):
        return []
    # 2. 変換できたキーを集め、標準の並び順にそろえる
    # 変数の内容: found: 変換できたキーの集合。
    found = {k for k in (brand_key(v) for v in values) if k}
    return [k for k in BRAND_KEYS if k in found]


# ---------------------------------------------------------------------------
# チャンネル
# ---------------------------------------------------------------------------

# チャンネル（pr_proposals.channel の値。後で増やせる）
CHANNELS: tuple[str, ...] = ('instagram', 'x', 'threads', 'article')
# チャンネルの型
ChannelKey = Literal['instagram', 'x', 'threads', 'article']
# 毎回 1 件ずつ作る SNS のチャンネル
SNS_CHANNELS: tuple[str, ...] = ('instagram', 'x', 'threads')

# 提案の状態
STATUSES: tuple[str, ...] = ('proposed', 'adopted', 'rejected', 'drafted')
# 状態の型
StatusKey = Literal['proposed', 'adopted', 'rejected', 'drafted']

# ---------------------------------------------------------------------------
# 文字数・件数の上限
# ---------------------------------------------------------------------------

# X の上限（重み付きの数え方。日本語などは 1 字 2、英数字は 1 字 1、URL は 23。全角 140 字相当）
X_MAX_WEIGHTED = 280
# X の URL 1 つ分の重み（X は URL を短縮して数える）
X_URL_WEIGHT = 23
# Threads の上限（文字数。ハッシュタグを含む）
THREADS_MAX_CHARS = 500
# Instagram の上限（文字数。ハッシュタグを含む）
INSTAGRAM_MAX_CHARS = 2200

# チャンネルごとのハッシュタグの数（最小, 最大）
HASHTAG_COUNT: dict[str, tuple[int, int]] = {
    'instagram': (3, 8),
    'x': (0, 2),
    'threads': (0, 3),
    'article': (0, 5),
}
# ハッシュタグ 1 つの最大文字数（# を除く）
HASHTAG_MAX_CHARS = 30

# 題の最大文字数（SNS は管理画面の見分け用の短い題）
SNS_TITLE_MAX_CHARS = 40
# 記事のタイトルの最大文字数
ARTICLE_TITLE_MAX_CHARS = 60
# 記事の本文（見出し＋段落の文字の合計）の文字数の範囲
ARTICLE_BODY_MIN_CHARS = 600
ARTICLE_BODY_MAX_CHARS = 1800
# 記事の本文の「目安」（プロンプトで AI に伝える値。検査の範囲 ARTICLE_BODY_MIN_CHARS〜ARTICLE_BODY_MAX_CHARS の内側に、
# 下限・上限それぞれから余裕を取って置く。軽量モデルは指示より短く書きがちなので、下限 600 より十分上を目安にする）
ARTICLE_BODY_TARGET_MIN_CHARS = 900
ARTICLE_BODY_TARGET_MAX_CHARS = 1400
# 記事の見出しの数の目安（プロンプトで伝える値。検査では見出しの数は数えない）
ARTICLE_HEADINGS_TARGET = (3, 4)
# 記事の段落 1 つの文字数の目安（プロンプトで伝える値。検査の上限は ARTICLE_PARAGRAPH_MAX_CHARS）
ARTICLE_PARAGRAPH_TARGET_CHARS = (150, 350)
# 記事のブロックの数の範囲
ARTICLE_BLOCKS_MIN = 2
ARTICLE_BLOCKS_MAX = 20
# 見出し 1 つの最大文字数
ARTICLE_HEADING_MAX_CHARS = 60
# 段落 1 つの最大文字数
ARTICLE_PARAGRAPH_MAX_CHARS = 800
# 根拠（rationale）・画像案（image_idea）の最大文字数
RATIONALE_MAX_CHARS = 300
IMAGE_IDEA_MAX_CHARS = 200
# 話題キーの最大文字数
TOPIC_KEY_MAX_CHARS = 48
# 却下理由の最大文字数
REJECT_REASON_MAX_CHARS = 200
# 管理者の編集で受け付ける本文の最大文字数（DB の制約 4000 より小さくする）
EDIT_BODY_MAX_CHARS = 3000

# ---------------------------------------------------------------------------
# 実行・費用
# ---------------------------------------------------------------------------

# 1 回の試行の期限（秒）。これを過ぎても running のままなら、落ちたとみなして再開できる
RUN_LEASE_SECONDS = 15 * 60
# Gemini の 1 回の呼び出しの待ち時間の上限（ミリ秒。SDK の HttpOptions.timeout に渡す）
GEMINI_TIMEOUT_MS = 60_000
# Gemini の出力トークンの上限
GEMINI_MAX_OUTPUT_TOKENS = 6000
# Gemini に渡す資料（JSON）の最大文字数。超えたら材料を後ろから減らす
MAX_MATERIALS_CHARS = 12_000
# 重複避けに渡す過去の提案の日数
RECENT_TOPIC_DAYS = 14
# Gemini の 5xx・接続の失敗のあと、再試行（1 回だけ）の前に待つ秒数の範囲（最小, 最大）。
# この範囲から一様な乱数（ジッター）で選ぶ。混み合い（503）の直後にすぐ再試行すると同じ失敗になりやすいため
GEMINI_RETRY_WAIT_SECONDS: tuple[float, float] = (2.0, 4.0)

# ---------------------------------------------------------------------------
# 商標の注記
# ---------------------------------------------------------------------------

# 「ハビタットスタイル」「HABITATSTYLE」が本文に出てくる案の末尾に、サーバーが足す注記（固定文）。
# 権利者から「この注記を載せれば使ってよい」と許可を得ている文そのもの。1 文字でも変えない
TRADEMARK_NOTICE = '※「HABITATSTYLE / ハビタットスタイル」は Shabomaniac! (およびTHE SUCCULENTIST)の登録商標です。'

# 記事を作る曜日（0 = 月曜 … 6 = 日曜）。火曜と金曜の 2 回で、その日は 1 ブランドだけが記事を作る（週 2 本まで）
ARTICLE_WEEKDAYS: tuple[int, ...] = (1, 4)

# 手動の生成で管理者が書ける「今回書いてほしい内容」（direction）の最大文字数
DIRECTION_MAX_CHARS = 500
