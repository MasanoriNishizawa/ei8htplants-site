"""生成された発信案の検査と、差し込み記法の置き換え。

検査に通らなかった案は保存せず、理由の種類（DISCARD_REASONS のどれか）だけを数えて実行の記録に残す。
文の原文はログにも記録にも残さない。

判定の流れ（1 件ごと）:
1. 形（pydantic。余分なフィールド・型の違いを拒否）とチャンネル（作るよう指定したものだけ・1 件ずつ）
2. 差し込み記法 {{種類:記号:項目}} が、資料に入れた材料の記号・種類・項目と一致するか
3. AI が書いた部分（差し込み記法を除いた文）に、URL・メール・電話番号・@・材料に無い数字・漢数字の数量・
   断定や誇大や効能の表現・育て方の断定・他社や作家（商標の権利者の英字・日本語の表記を含む）への言及・
   ハッシュタグでの商標の語（ハッシュタグの欄と、本文・題に直接書いた #・＃ のあとの語の両方）・
   商標の権利の説明の自作（「登録商標」「商標権」など「商標」を含む文）・絵文字・Markdown が無いか
   （題・本文・記事のブロック・ハッシュタグのすべてに同じ検査をする）。
   AI が自分で書いた商標の注記（TRADEMARK_NOTICE と同じ文）は、検査の前に取り除く（注記はサーバーが 1 回だけ足す）。
   注記だけだったブロックは除くが、元から空のブロックは除かずに拒否する
4. ブランド別: HUE は葉の見た目を主役にする語を禁止し、「暮らし」「陶器」「鉢」のどれかを必須にする
5. 差し込み記法を実際の値に置き換えてから、チャンネルごとの文字数（X は重み付き 280）とハッシュタグの数を確かめる
5-1. 本文（記事は題とブロック。ブロックをまたぐ語も含む）に「ハビタットスタイル」「HABITATSTYLE」があれば、本文の末尾に
   商標の注記を足す（SNS は空行のあとに注記の文、記事は注記の段落ブロックを 1 つ）。足したあとの文字数で上限を確かめる。
   差し込み記法を置き換えたあとの文でも、# のあとの語に商標の語があれば捨てる（差し込んだ名前に商標が入る場合）
6. 記事はブロック（見出し heading・段落 text だけ）の型・件数・長さを確かめ、本文を「## 見出し」と段落のテキストにする
   （そのテキストをブロックに戻して、数・形が変わらないことも確かめる。注記のブロックも含めて確かめる）
7. 1 つの文に別の材料の参照が混ざり、名前以外の事実（価格・日付など）を差し込んでいる案は捨てる
8. 保存するすべての文字列に、制御文字など保存できない文字が無いことを確かめる

商標の判定と注記の付け方は、生成（validate_proposal）・管理者の編集（routes/pr.py の PATCH）・記事の下書き化
（runner._make_article）の 3 経路で同じ共通関数を使う（経路ごとの食い違いをなくすため）:
- needs_trademark_notice: 注記が要るか（記事は題とブロックの値、SNS は本文）
- _remove_notice・strip_notice_blocks: 注記（正式な文と表記の揺れ・重複）を取り除く
- is_trademark_tag・_has_trademark_hashtag: ハッシュタグ（欄・本文や題の #）としての商標の使用
- 編集・下書き化は check_edit_with_notice（trademark_hashtag_error → normalize_trademark_notice → check_edit）を通す
"""
import json
import re
import unicodedata
from dataclasses import dataclass
from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .constants import (
    ARTICLE_BLOCKS_MAX,
    ARTICLE_BLOCKS_MIN,
    ARTICLE_BODY_MAX_CHARS,
    ARTICLE_BODY_MIN_CHARS,
    ARTICLE_HEADING_MAX_CHARS,
    ARTICLE_PARAGRAPH_MAX_CHARS,
    ARTICLE_TITLE_MAX_CHARS,
    CHANNELS,
    EDIT_BODY_MAX_CHARS,
    HASHTAG_COUNT,
    HASHTAG_MAX_CHARS,
    IMAGE_IDEA_MAX_CHARS,
    INSTAGRAM_MAX_CHARS,
    RATIONALE_MAX_CHARS,
    SNS_TITLE_MAX_CHARS,
    THREADS_MAX_CHARS,
    TOPIC_KEY_MAX_CHARS,
    TRADEMARK_NOTICE,
    X_MAX_WEIGHTED,
    X_URL_WEIGHT,
)
from .materials import Material

# ---------------------------------------------------------------------------
# 捨てた理由の種類（pr_runs.discard_reasons のキー）
# ---------------------------------------------------------------------------

DISCARD_REASONS: tuple[str, ...] = (
    'invalid_format',      # 形が違う（余分なフィールド・型・空）
    'unexpected_channel',  # 作るよう指定していないチャンネル、または同じチャンネルの 2 件目
    'unknown_ref',         # 差し込み記法・source_refs の記号が資料に無い・種類や項目が合わない
    'bad_placeholder',     # 差し込み記法の書き方が壊れている
    'url',                 # AI が URL を書いた
    'contact',             # メール・電話番号・@ を書いた
    'unknown_number',      # 材料に無い数字・漢数字の数量を書いた
    'banned_phrase',       # 断定・誇大・効能の表現
    'cultivation_claim',   # 育て方・水やりの断定
    'third_party',         # 他社・他店・作家への言及
    'trademark',           # ハッシュタグ（欄・本文に直接書いた #）に商標の語を使った、または商標の権利の説明を自作した（本文での使用は注記を足して通す）
    'hue_forbidden',       # HUE で葉の見た目を主役にする語
    'hue_theme',           # HUE で「暮らし」「陶器」「鉢」のどれも無い
    'style',               # 絵文字・Markdown
    'hashtag',             # ハッシュタグの形・数
    'too_long',            # 文字数の上限を超えた
    'too_short',           # 文字数の下限に足りない（記事）
    'article_blocks',      # 記事のブロックの型・件数・長さ（保存の形に往復させると数・形が変わるものも含む）
    'mixed_ref',           # 1 つの文に別の材料（別の商品・別のイベントなど）の参照が混ざり、価格・日付などの持ち主を取り違えるおそれがある
    'control_char',        # 保存する文字列に制御文字・DB に保存できない文字（\u0000・壊れたサロゲートなど）がある
)


class Discard(Exception):
    """案を捨てることを表す例外（理由の種類だけを持つ）。

    Attributes:
        reason: DISCARD_REASONS のどれか
    """

    def __init__(self, reason: str) -> None:
        """例外を作る。

        Args:
            reason: 理由の種類

        Returns:
            なし。
        """
        # 1. 理由の種類だけを持つ
        super().__init__(reason)
        self.reason = reason


# ---------------------------------------------------------------------------
# 禁止の語・形（定数）
# ---------------------------------------------------------------------------

# 断定・誇大・効能・煽りの表現（NFKC で正規化した小文字の文で探す）
BANNED_PHRASES: tuple[str, ...] = (
    '必ず', '絶対', '100%', '確実', '間違いなし', '保証', '完売間近', '残りわずか', '残り僅か', '在庫わずか',
    '売り切れ必至', 'ラスト1', '最後の1', '限定', '今だけ', '急いで', '最安', '日本一', '世界一', '業界初', '唯一無二',
    '最高級', 'no.1', 'ナンバーワン', '治る', '治す', '健康に良い', '健康によい', '効果', '効能', '空気清浄',
    '空気がきれい', '空気をきれい', 'マイナスイオン', '運気', '風水', '開運', '金運', '癒し効果', '癒やし効果',
    # ひらがなで書いた断定
    'ぜったい', 'かならず', 'まちがいなし', 'きっと治る', 'きっとよくなる', 'きっと良くなる', 'なおる',
    # 煽り（在庫・売れ行き・急がせる表現）。資料に「限定」とある商品名でも、名前は差し込み記法でしか書けない
    # （差し込み記法は検査の外）ので、AI が自分の言葉で「限定」と書くのは常に裏付けの無い主張として捨てる
    '早い者勝ち', '残りあと', '残り少', '残りも少', '売り切れ御免', '在庫限り', 'お見逃しなく', '売り切れ次第',
)

# 語の一覧では書けない禁止の形（正規表現。正規化した文と、空白・中黒を除いた文の両方で探す）
BANNED_PATTERNS: tuple[re.Pattern, ...] = (
    # 「ナンバー1」「No1」「No. 1」（英字の続きの no は除く）
    re.compile(r'ナンバー\s?1'),
    re.compile(r'(?<![a-z])no\.?\s?1(?!\d)'),
    # 「ラスト」（最後の在庫を思わせる）。「イラスト」は除く
    re.compile(r'(?<!イ)ラスト'),
)

# 育て方・水やりの断定（正規表現。NFKC で正規化した文で探す）
CULTIVATION_PATTERNS: tuple[re.Pattern, ...] = (
    re.compile(r'水やり(は|が)?(不要|いらない|しなくて)'),
    re.compile(r'(水やり|水を|水は).{0,8}(毎日|毎週|週に|月に|日に|回)'),
    re.compile(r'(絶対に|決して)?枯れない'),
    re.compile(r'誰でも(簡単|かんたん)'),
    re.compile(r'失敗しない'),
    re.compile(r'放置で(ok|大丈夫|育つ)'),
    re.compile(r'(耐寒|耐暑)性(が|は)?(抜群|最強|ある)'),
)

# 資料に無い他社・他店・作家・個人への言及の目印（語。NFKC で正規化した小文字の文で探す）。
# 取扱店は資料（stockists）にある店だけ紹介してよいので、検査の前に資料の取扱店名を文から取り除く（_check_ai_text）
THIRD_PARTY_WORDS: tuple[str, ...] = (
    '株式会社', '有限会社', '合同会社', '(株)', '(有)', '他社', '他店', '作家', '窯元', 'コラボ', '氏', '先生',
    'shabomaniac', 'succulentist', 'amazon', '楽天', 'メルカリ', 'yahoo', 'ヤフオク', 'ikea', 'ニトリ', '無印良品',
    'カインズ', 'ホームセンター', '100均', 'ダイソー',
    # 商標の権利者の名前の日本語表記（英字の shabomaniac・succulentist と同じ扱い）。
    # 権利者に触れてよいのはサーバーが足す正式な注記（TRADEMARK_NOTICE）だけなので、AI が自分で書いたら捨てる。
    # 「シャボマニア」は「シャボマニアック」「シャボマニアツク」の前半も含む。半角カナは NFKC で全角になる
    'シャボマニア', 'サキュレンティスト', 'サキュレンテイスト', 'サキュレントイスト',
)

# 商標の権利についての説明の目印（NFKC で正規化した小文字の文で探す）。
# AI が「ハビタットスタイルは当店の登録商標です」「〜の商標権は〜」のように権利の説明を自作すると、権利者を誤って書くおそれがある。
# 許可された権利の説明はサーバーが足す正式な注記（TRADEMARK_NOTICE）だけなので、正式な注記を取り除いたあとの AI の文に
# これらの語があれば捨てる（「登録商標」「商標権」はどちらも「商標」を含む）
TRADEMARK_CLAIM_WORDS: tuple[str, ...] = ('商標', 'trademark')

# HUE で使わない、葉の見た目を主役にする語（NFKC で正規化した小文字の文で探す）
HUE_FORBIDDEN_WORDS: tuple[str, ...] = (
    '葉色', '葉の色', '葉の柄', '葉柄', '葉の模様', '葉模様', 'カラーリーフ', 'オーナメントプランツ', 'オーナメンタルプランツ',
    '斑入り', '斑の', '色とりどりの葉', '色鮮やかな葉', 'リーフカラー',
)
# HUE の案に必ずどれかを含める語（主題が「暮らし」「陶器の鉢に仕立てた一鉢」であることの確認）
HUE_THEME_WORDS: tuple[str, ...] = ('暮らし', '陶器', '鉢')

# 商標の語そのもの（ハビタットスタイル・HABITATSTYLE）を見つける。_norm（NFKC・小文字）で全角半角・大文字小文字をそろえ、
# 空白・中黒を除いた文（_SPACING_RE で除く）で探すので、「ハビタット・スタイル」「ﾊﾋﾞﾀｯﾄ ｽﾀｲﾙ」「Habitat Style」
# 「ＨＡＢＩＴＡＴＳＴＹＬＥ」「ハビタットスタイル®」も同じ語として見つかる。
# 使い道: (1) ハッシュタグでの使用を捨てる（_check_ai_text）、(2) 本文に出てきたら注記を足す（has_trademark_word）。
# 以前は ® の無い表記を捨てていたが、権利者の許可（注記を載せれば使ってよい）に合わせ、本文は注記を足して通すように改めた
_TRADEMARK_WORD_RE = re.compile(r'(ハビタットスタイル|habitatstyle)')

# 本文・題・記事のブロックに直接書いたハッシュタグ（# のあとの語）を見つける。_norm のあとの文に当てる
# （全角の ＃ は NFKC で半角の # になるが、念のため両方を入れる）。
# 語の終わりは、空白・次の #・句読点・かっこ・引用符・区切りの記号の手前とする。
# 区切りの記号（Codex レビュー 4 回目の指摘 9 で追加）: コロン（: ：）・スラッシュ（/ ／）・縦線（| ｜）・
# セミコロン（; ；）・波線（~ ～ 〜）・等号（= ＝）・逆スラッシュ（\ ＼）・ピリオド（. ．）・各種のかっこ（〈〉《》〔〕［］｛｝{}）。
# 「#新作：ハビタットスタイルの展示」の「：」のあとは本文なので、タグの語は「新作」だけとして見る
# （以前は「：」のあとの本文までタグの語に含めて、本文での正当な商標の使用まで trademark で捨てていた）。
# 中黒・不可視の区切り文字では終わらせない（「#ハビタット・スタイル」「#ハビタット + ゼロ幅空白 + スタイル」を
# 1 つの語として見て、商標の語を見逃さないため）。ハイフン・長音もタグの語の一部として残す（終わらせない側に倒す）。
# _norm（NFKC）のあとの文に当てるので、全角の記号の多くは半角になっているが、念のため全角も並べる。
# 使い道: 語の中に商標の語があれば、ハッシュタグとしての商標の使用として捨てる（_has_trademark_hashtag）
_BODY_HASHTAG_RE = re.compile(
    r'[#＃]([^\s#＃。、，,！？!?「」『』（）()【】\[\]<>＜＞"\'“”‘’…'
    r':：/／|｜;；~～〜=＝\\＼.．〈〉《》〔〕［］｛｝{}]+)'
)

# URL・ドメインらしい文字列（NFKC で全角英数を半角にし、小文字にした文で探す）。
# 日本語は正規表現の \b で単語の文字として扱われ「詳しくはexample.comへ」の境目にならないため、\b を使わず、
# 「英数字とハイフンのまとまり」+「.」+「英字 2 文字以上」を、前後が英数字でない位置で探す。
# TLD は一覧にしない（.tokyo・.ly・.ee など新しい・短い TLD も捨てる）。bit.ly/abc のようなスラッシュつきもこれで捨てる
_URL_RE = re.compile(r'(https?://|www\.|(?<![a-z0-9-])[a-z0-9-]+\.[a-z]{2,}(?![a-z0-9]))')
# メールアドレス・@ の言及
_CONTACT_RE = re.compile(r'@')
# 電話番号らしい形（数字の検査でも捕まるが、理由の種類を分けるために先に見る）
_PHONE_RE = re.compile(r'\d{2,4}-\d{2,4}-\d{3,4}')
# 区切りの無い電話番号（0 で始まる 10〜11 桁）。空白・ハイフン類・かっこ・点を除いた文で探す
_PHONE_DIGITS_RE = re.compile(r'(?<!\d)0\d{9,10}(?!\d)')
# 電話番号の区切りに使われる文字（空白・ハイフン類・長音・かっこ・点）
_PHONE_SEPARATORS_RE = re.compile(r'[\s\-‐‑‒–—―−ー()（）.]+')
# 自社のブランド名の綴り（ei8ht）。数字の検査の前に取り除く
_OWN_BRAND_RE = re.compile(r'ei8ht')
# 算用数字のまとまり
_DIGITS_RE = re.compile(r'\d+')
# 漢数字の数量（例 三点・五千円・十株・三本セット・五鉢・二十日）。単位を広く取り、数・日付・期間を AI に書かせない
_KANJI_NUMBER_RE = re.compile(
    r'[一二三四五六七八九十百千万]+(円|点|個|株|名|人|割|歳|ヶ月|か月|カ月|本|鉢|日|つ|枚|回|年|週|種|セット|杯|度|時|分|号|パーセント|%)'
)
# 漢数字の検査の例外（数量の主張ではなく、ブランドの言葉・暮らしの言い回しとして自然なもの）。検査の前に文から取り除く
# - 一鉢: HUE のブランドの言葉「陶器の鉢に仕立てた一鉢」
# - 一つひとつ・一つ一つ・一つ: 「一つひとつ仕立てる」のような言い回し（在庫の数の意味ではない）
# - 一人暮らし: 暮らしの場面を表す言い回し（人数の主張ではない）
_KANJI_NUMBER_EXCEPTIONS: tuple[str, ...] = ('一つひとつ', '一つ一つ', '一つ', '一鉢', '一人暮らし')
# 上の例外の言い回しを取り除く正規表現。直前が漢数字のとき（「十一鉢」「二十一つ」）は数量の一部なので取り除かない
# （取り除くと「残り十一鉢」が「残り十 」になり、漢数字の数量の検査をすり抜けるため）
_KANJI_NUMBER_EXCEPTION_RE = re.compile(
    r'(?<![一二三四五六七八九十百千万])(' + '|'.join(re.escape(w) for w in _KANJI_NUMBER_EXCEPTIONS) + ')'
)
# 在庫の数を思わせる言い方（「残り一鉢」「在庫は残り一鉢」「あと三つ」「一鉢のみ」「1点だけ」）。
# 例外の言い回し（一鉢 など）や許す数字（今日の日付など）であっても、在庫の文脈で使えば数量の主張なので捨てる。
# 空白・中黒を除いた文（compact）で探す
_STOCK_CONTEXT_RES: tuple[re.Pattern, ...] = (
    # 「残り」「在庫」「あと」の直後（助詞 1 つまで）に数字・漢数字
    re.compile(r'(残り|在庫|あと)(は|が|も|の)?[0-9一二三四五六七八九十百千万]'),
    # 数字・漢数字 + 数える単位 + 「のみ・だけ・限り・きり・まで」
    re.compile(r'[0-9一二三四五六七八九十百千万]+(鉢|点|個|株|本|つ|枚|名|人|セット)(のみ|だけ|限り|かぎり|きり|まで)'),
)
# 価格の記号の後の数字（「¥2026」「$100」。許す数字＝今日の年でも、価格として書くのは裏付けの無い金額なので捨てる）。
# NFKC で全角の ￥・＄ は半角になる
_PRICE_SYMBOL_RE = re.compile(r'[¥$€£]\s?\d')
# 算用数字の数量（例 3点・5株・12点）。今日の月日（12・17 など）は許す数字なので、数字の検査だけでは
# 「残り12点」が通る。数量の単位が続く数字は、許す数字かどうかに関係なく捨てる（日付の 月・日・年・時 は単位に入れない）
_DIGIT_QUANTITY_RE = re.compile(r'\d+\s?(円|点|個|株|名|人|割|歳|か月|ヶ月|カ月|本|鉢|つ|枚|回|週|種|セット|杯|%|パーセント)')
# 空白・中黒・不可視の区切り文字（検査用に取り除いて「必 ず」「ハビタット・スタイル」のような分断を見つける）。
# 本文・題・ハッシュタグの検査（_check_ai_text の compact）、商標の語の判定（_trademark_key）、注記の照合（_notice_key）で共通に使う。
# NFKC（_norm）のあとの文に当てるので、NFKC で残る文字を並べる（U+FF65 半角中黒は NFKC で U+30FB になるが念のため両方入れる）。
# - \s: 空白・改行・タブ（全角空白 U+3000 も含む）
# - 中黒とその異体字: ・(U+30FB) ･(U+FF65) ·(U+00B7 middle dot) ·(U+0387 ギリシャ文字の中点) •(U+2022 bullet)
#   ‧(U+2027 hyphenation point) ∙(U+2219 bullet operator) ⋅(U+22C5 dot operator)
# - 不可視の区切り文字: U+200B ゼロ幅空白、U+200C/U+200D ゼロ幅の非接合子・接合子、U+2060 単語結合子、
#   U+FEFF ゼロ幅のノーブレークスペース（BOM）、U+00AD ソフトハイフン（Python の \s には入らず、NFKC でも消えないため明示する）
_SPACING_RE = re.compile('[\\s・･··•‧∙⋅​‌‍⁠﻿­]+')
# 差し込み記法（{{種類:記号:項目}}）
_PLACEHOLDER_RE = re.compile(r'\{\{\s*(event|product|article|stockist)\s*:\s*([A-Za-z0-9]{1,8})\s*:\s*([a-z_]{1,20})\s*\}\}')
# Markdown の強調・見出し
_MARKDOWN_RE = re.compile(r'(\*\*|__|^#{1,6}\s)', re.MULTILINE)
# 制御文字（改行・タブ以外）
_CONTROL_RE = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]')
# 保存してはいけない文字（制御文字（改行・復帰・タブ以外。C1 制御文字も含む）・単独のサロゲート・非文字 U+FFFE/U+FFFF）。
# PostgreSQL の text・jsonb は \u0000 や壊れたサロゲートを保存できず、1 件でもあると同じ実行の全提案の保存が失敗する
_UNSTORABLE_RE = re.compile('[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff\ufffe\uffff]')
# 文の区切り（差し込み記法の参照の混ざりを 1 文ごとに見るため）。句点・感嘆符・疑問符・改行
_SENTENCE_SPLIT_RE = re.compile(r'[。．！？!?\n]+')
# 材料の「名前」に当たる項目（どの材料のことかを示すだけで、価格・日付などの事実ではない）
_LABEL_FIELDS: frozenset[str] = frozenset({'name', 'title'})
# 話題キーに使える文字以外
_TOPIC_KEY_BAD_RE = re.compile(r'[^a-z0-9_-]+')


def _has_contact(n: str) -> bool:
    """正規化した文に、メール・@ の言及・電話番号らしい形があるかを判定する。

    本文・題・ハッシュタグ（_check_ai_text）と、根拠・画像案（validate_proposal）の両方で同じ判定を使う。

    Args:
        n: _norm で正規化した文（全角の ＠・数字は半角になっている）

    Returns:
        連絡先らしいものがあれば True
    """
    # 1. @（メールアドレス・アカウントの言及）
    if _CONTACT_RE.search(n):
        return True
    # 2. ハイフンで区切った電話番号
    if _PHONE_RE.search(n):
        return True
    # 3. 区切りを除くと 0 で始まる 10〜11 桁になる電話番号（「03 1234 5678」「(03)1234.5678」など）
    return bool(_PHONE_DIGITS_RE.search(_PHONE_SEPARATORS_RE.sub('', n)))


def has_unstorable_text(value: Any) -> bool:
    """値（文字列・配列・dict を入れ子でたどる）に、保存してはいけない文字があるかを判定する。

    Args:
        value: 調べる値（提案の行 to_row の結果など。dict はキーと値の両方を調べる）

    Returns:
        _UNSTORABLE_RE に当たる文字が 1 つでもあれば True
    """
    # 1. 文字列はそのまま調べる
    if isinstance(value, str):
        return bool(_UNSTORABLE_RE.search(value))
    # 2. 配列・タプルは要素を、dict はキーと値をたどる
    if isinstance(value, (list, tuple)):
        return any(has_unstorable_text(v) for v in value)
    if isinstance(value, dict):
        return any(has_unstorable_text(k) or has_unstorable_text(v) for k, v in value.items())
    # 3. 数値・真偽値・None は文字を持たない
    return False


def _check_ref_mixing(text: str) -> None:
    """1 つの文に、別の材料の参照が混ざり、価格・日付などの事実の持ち主を取り違えるおそれがないかを確かめる。

    例: 「{{product:P1:name}}は{{product:P2:price}}です。」は、P1 の名前と P2 の価格が並び、
    別の商品の価格を表示してしまう。差し込み記法は記号ごとには正しくても、組み合わせの正しさは確かめられないので、
    1 つの文に 2 つ以上の異なる材料の記号があり、かつ名前（name・title）以外の項目（価格・日付・会場・地域・URL など）を
    差し込んでいれば捨てる。名前だけを並べる文（「{{event:E1:name}}に{{product:P1:name}}を持っていきます」）は通す。

    Args:
        text: AI が書いた文（差し込み記法を置き換える前のもの）

    Raises:
        Discard('mixed_ref'): 混ざっているとき

    Returns:
        なし。
    """
    # 1. 文に分け、1 文ずつ差し込み記法の記号と項目を集める
    for sentence in _SENTENCE_SPLIT_RE.split(text):
        # 変数の内容: found: この文の差し込み記法の (記号, 項目) の一覧。
        found = [(m.group(2), m.group(3)) for m in _PLACEHOLDER_RE.finditer(sentence)]
        if not found:
            continue
        # 2. 異なる記号が 2 つ以上あり、名前以外の項目があれば捨てる
        # 変数の内容: ids: 文の中の異なる記号、has_fact: 名前以外の項目があるか。
        ids = {ref for ref, _ in found}
        has_fact = any(f not in _LABEL_FIELDS for _, f in found)
        if len(ids) > 1 and has_fact:
            raise Discard('mixed_ref')


def _is_emoji(ch: str) -> bool:
    """絵文字・記号の絵文字かを判定する。

    Args:
        ch: 1 文字

    Returns:
        絵文字の範囲（U+1F000 以上・U+2600〜U+27BF・異体字セレクタ U+FE0F）なら True
    """
    # 1. よく使われる絵文字の範囲で判定する（® U+00AE は含まない）
    # 変数の内容: cp: 文字のコードポイント。
    cp = ord(ch)
    return cp >= 0x1F000 or 0x2600 <= cp <= 0x27BF or cp == 0xFE0F


def _norm(text: str) -> str:
    """検査用に文を正規化する（NFKC で全角英数を半角にし、小文字にする）。保存する文は変えない。

    Args:
        text: 文

    Returns:
        正規化した文
    """
    # 1. NFKC と小文字
    return unicodedata.normalize('NFKC', text).lower()


def _compact(text: str) -> str:
    """検査用に、正規化した文から空白・中黒・不可視の区切り文字を除き、もう一度正規化する。

    区切り文字を除いたあとにもう一度 NFKC をかけるのは、「ﾋ + ゼロ幅空白 + ﾞ」のように、
    文字と半角の濁点の間に区切り文字があると、1 回目の NFKC では濁点が結合されず「ヒ」と結合用の濁点のまま残り、
    区切り文字を除いても「ビ」にならないため（Codex レビュー 4 回目の指摘 8）。
    2 回目の NFKC で結合した結果に区切り文字が現れることは通常ないが、念のため除き直す。

    Args:
        text: 文（正規化の前でもあとでもよい）

    Returns:
        比べるための形（例: 「ﾊﾋ + ゼロ幅空白 + ﾞﾀｯﾄｽﾀｲﾙ」→「ハビタットスタイル」）
    """
    # 1. NFKC・小文字にして区切り文字を除く
    # 変数の内容: first: 1 回目の正規化と区切り文字の除去をした文。
    first = _SPACING_RE.sub('', _norm(text))
    # 2. もう一度 NFKC・小文字にして（分かれていた濁点・半濁点を結合する）、区切り文字を除き直す
    return _SPACING_RE.sub('', _norm(first))


# ---------------------------------------------------------------------------
# 文字数の数え方
# ---------------------------------------------------------------------------

# X で 1 字を 1 と数える文字の範囲（twitter-text の v3 の設定。これ以外の日本語などは 2）
_X_LIGHT_RANGES: tuple[tuple[int, int], ...] = ((0, 4351), (8192, 8205), (8208, 8223), (8242, 8247))
# X の文字数で URL に使える文字（ASCII の URL に使える文字だけ。RFC 3986 の非予約文字・予約文字と % ）
_X_URL_CHARS = r"A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%"
# X の文字数で URL の最後の 1 文字に使える文字（上の文字から、文の区切りに使われる . , : ; ! ? ' ( ) を除いたもの）
_X_URL_LAST_CHARS = r"A-Za-z0-9\-_~/#\[\]@$&*+=%"
# X の文字数で URL として数える形。
# 以前は https?://\S+ で、URL の直後に空白なしで続く日本語（「{{event:E1:url}}。詳細は店頭で。」の「。詳細は店頭で。」）まで
# URL として 23 に数えてしまい、重みが足りなくなっていた。URL は ASCII の URL に使える文字だけに限り、
# 末尾の句読点・かっこ（「https://example.com/a.」の「.」）は URL に含めずに 1 字として数える（多めに数える側に倒す）。
# フロント（frontend/src/pages/admin/pr/prText.ts）の数え方と同じ形にそろえる
_X_URL_RE = re.compile(rf'https?://[{_X_URL_CHARS}]*[{_X_URL_LAST_CHARS}]')


def x_weighted_length(text: str) -> int:
    """X の数え方で文字数を数える（日本語などは 1 字 2、英数字は 1、URL は 23）。

    Args:
        text: 投稿の全文（ハッシュタグを含む）

    Returns:
        重み付きの文字数（上限 X_MAX_WEIGHTED = 280 と比べる）
    """
    # 1. URL を数えて取り除く
    # 変数の内容: urls: URL の数、rest: URL を除いた文。
    urls = len(_X_URL_RE.findall(text))
    rest = _X_URL_RE.sub('', text)
    # 2. 残りを 1 字ずつ重みを付けて数える
    # 変数の内容: total: 合計。
    total = urls * X_URL_WEIGHT
    for ch in unicodedata.normalize('NFC', rest):
        # 変数の内容: cp: 文字のコードポイント。
        cp = ord(ch)
        total += 1 if any(lo <= cp <= hi for lo, hi in _X_LIGHT_RANGES) else 2
    return total


def compose_post(body: str, hashtags: list[str]) -> str:
    """本文とハッシュタグをつないだ、投稿の全文を作る（文字数を数えるため）。

    Args:
        body: 本文
        hashtags: # を付けないハッシュタグ

    Returns:
        本文 + 空行 + '#タグ #タグ'（ハッシュタグが無ければ本文だけ）
    """
    # 1. ハッシュタグがあれば空行のあとに並べる
    if not hashtags:
        return body
    return body + '\n\n' + ' '.join(f'#{h}' for h in hashtags)


# ---------------------------------------------------------------------------
# AI の出力の形
# ---------------------------------------------------------------------------

class RawBlock(BaseModel):
    """AI が返した記事のブロック（見出しか段落だけ）。"""

    model_config = ConfigDict(extra='forbid')
    # ブロックの種類（heading = 見出し、text = 段落）
    type: Literal['heading', 'text']
    # 文
    value: str


class RawProposal(BaseModel):
    """AI が返した案 1 件（RESPONSE_JSON_SCHEMA と同じ形。余分なフィールドは拒否）。"""

    model_config = ConfigDict(extra='forbid')
    # チャンネル
    channel: Literal['instagram', 'x', 'threads', 'article']
    # 題
    title: str = Field(max_length=200)
    # 本文（SNS。記事は空文字）
    body: str = Field(max_length=6000)
    # 記事のブロック（SNS は空）
    blocks: list[RawBlock] = Field(default_factory=list, max_length=40)
    # ハッシュタグ（# なし）
    hashtags: list[str] = Field(default_factory=list, max_length=20)
    # 根拠
    rationale: str = Field(default='', max_length=2000)
    # 画像の案
    image_idea: str = Field(default='', max_length=2000)
    # 話題キー
    topic_key: str = Field(default='', max_length=200)
    # 参考にした資料の記号
    source_refs: list[str] = Field(default_factory=list, max_length=30)


def parse_response(text: str) -> list[Any]:
    """Gemini の応答の JSON を読み、案の候補（まだ検査していない dict）の配列を返す。

    Args:
        text: 応答の本文

    Returns:
        proposals の配列の要素（形の検査は 1 件ずつ validate_proposal で行う）

    Raises:
        ValueError: JSON として読めない・{'proposals': [...]} の形でない（そのブランドの生成は失敗）
    """
    # 1. JSON として読む
    try:
        # 変数の内容: data: 読んだ JSON。
        data = json.loads(text)
    except (TypeError, ValueError):
        raise ValueError('invalid_json') from None
    # 2. 一番外側は {'proposals': [...]} だけ
    if not isinstance(data, dict) or set(data) != {'proposals'} or not isinstance(data['proposals'], list):
        raise ValueError('invalid_shape')
    return data['proposals']


# ---------------------------------------------------------------------------
# 検査の部品
# ---------------------------------------------------------------------------

def allowed_numbers(payload: dict) -> set[str]:
    """AI が書いてよい数字のまとまりを集める。

    許すのは次の 2 つだけ（それ以外の数字＝在庫・価格・日数・人数などは差し込み記法でしか書けない）:
    1. 資料の calendar の year・month・day（今日の年月日）
    2. 材料の名前（name・title）に含まれる数字（例: 商品名の「No.1」の 1、イベント名の「2026」）
    近い祝日・行事の月日・日数、イベントの開始までの日数（days_until_start）、過去の話題の日付（recent_topics）は含めない
    （含めると 1〜31 のほとんどが許され、「残り3点」「5株」が通ってしまうため）。

    Args:
        payload: materials.build_brand_payload の結果

    Returns:
        数字の文字列の集合（先頭の 0 を除いた形と、そのままの形の両方）
    """
    # 変数の内容: found: 集めた数字。
    found: set[str] = set()

    def add(v: Any) -> None:
        """値に含まれる数字のまとまりを足す。

        Args:
            v: 文字列または整数

        Returns:
            なし。
        """
        # 1. NFKC で半角にしてから数字のまとまりを取り出す
        if isinstance(v, bool) or not isinstance(v, (int, str)):
            return
        for d in _DIGITS_RE.findall(unicodedata.normalize('NFKC', str(v))):
            found.add(d)
            found.add(d.lstrip('0') or '0')

    # 1. 今日の年・月・日
    # 変数の内容: cal: 資料の暦。
    cal = payload.get('calendar') or {}
    for k in ('year', 'month', 'day'):
        add(cal.get(k))
    # 2. 材料の名前（イベント・商品・取扱店の name、記事の title）
    for kind in ('events', 'products', 'articles', 'stockists'):
        for item in payload.get(kind) or []:
            add(item.get('name'))
            add(item.get('title'))
    return found


def _check_ai_text(text: str, numbers: set[str], brand: str, *, is_hashtag: bool = False,
                   allowed_names: tuple[str, ...] = ()) -> None:
    """AI が書いた部分（差し込み記法を空文字にした文）を検査する。

    「必 ず」「ハビタット・スタイル」のような空白・中黒での分断を見逃さないよう、
    正規化した文（n）と、そこから空白・中黒を除いた文（compact）の両方で、禁止の語・形を探す。

    Args:
        text: 検査する文（差し込み記法は空文字に置き換えてある）
        numbers: allowed_numbers の結果
        brand: ブランドのキー
        is_hashtag: ハッシュタグなら True（商標の語そのものを使わせない）
        allowed_names: 資料にある取扱店の名前（他店への言及の検査から除く）

    Raises:
        Discard: 検査に通らないとき（理由の種類つき）

    Returns:
        なし。
    """
    # 1. 正規化した文と、空白・中黒を除いた文
    # 変数の内容: n: 正規化した文、compact: n から空白・中黒・不可視の区切り文字を除き、もう一度正規化した文
    #   （_compact。区切り文字で分かれていた半角の濁点も結合する）、variants: 両方。
    n = _norm(text)
    compact = _compact(text)
    variants = (n, compact)
    # 2. 制御文字・絵文字・Markdown
    if _CONTROL_RE.search(text) or any(_is_emoji(ch) for ch in text) or _MARKDOWN_RE.search(text):
        raise Discard('style')
    # 3. 差し込み記法の書き損じ（置き換えられない波かっこ）
    if '{' in n or '}' in n:
        raise Discard('bad_placeholder')
    # 4. URL・連絡先（「example . com」のような空白の分断も見つける）
    if any(_URL_RE.search(v) for v in variants):
        raise Discard('url')
    if _has_contact(n):
        raise Discard('contact')
    # 5. 商標（ハッシュタグでは語そのものを使わない）。
    #    本文・題では使ってよい（® の有無も問わない）。本文に出てきたら validate_proposal が末尾に注記を足す。
    #    ハッシュタグは注記から切り離されて検索・一覧に広がる「名札」としての使い方になり、許可（注記を載せる）の範囲で
    #    扱えないので、これまでどおり捨てる
    if is_hashtag and is_trademark_tag(text):
        raise Discard('trademark')
    # 5-1. 本文・題に直接書いたハッシュタグ（「#ハビタットスタイル」「＃ＨＡＢＩＴＡＴＳＴＹＬＥ」「#新作HabitatStyle」）も、
    #      ハッシュタグの欄と同じく捨てる。差し込み記法を置き換えたあとの文は validate_proposal でもう一度確かめる
    if _has_trademark_hashtag(text):
        raise Discard('trademark')
    # 6. 断定・誇大・効能・煽り、育て方の断定
    if any(p in v for v in variants for p in BANNED_PHRASES) or any(p.search(v) for v in variants for p in BANNED_PATTERNS):
        raise Discard('banned_phrase')
    if any(p.search(v) for v in variants for p in CULTIVATION_PATTERNS):
        raise Discard('cultivation_claim')
    # 7. 資料に無い他社・他店・作家・個人への言及（資料の取扱店名は取り除いてから探す）
    # 変数の内容: rest: 取扱店名を除いた文。
    rest = n
    for name in sorted((_norm(a) for a in allowed_names if a), key=len, reverse=True):
        rest = rest.replace(name, ' ')
    if any(w in v for v in (rest, _compact(rest)) for w in THIRD_PARTY_WORDS):
        raise Discard('third_party')
    # 7-1. 商標の権利の説明の自作（「当店の登録商標です」「商標権は〜」）。正式な注記は validate_proposal が検査の前に
    #      取り除いているので、ここに残る「商標」は AI が自分で書いたもの。権利者を誤って書くおそれがあるので捨てる
    #      （権利者の名前を書いた場合は 7. の third_party が先に当たる）
    if any(w in v for v in variants for w in TRADEMARK_CLAIM_WORDS):
        raise Discard('trademark')
    # 8. 数字（材料に無いもの）と漢数字の数量。自社のブランド名「ei8ht」の 8 は数字として数えない
    for d in _DIGITS_RE.findall(_OWN_BRAND_RE.sub(' ', n)):
        if d not in numbers and (d.lstrip('0') or '0') not in numbers:
            raise Discard('unknown_number')
    if _DIGIT_QUANTITY_RE.search(compact):
        raise Discard('unknown_number')
    # 8-1. 価格の記号の後の数字（「¥2026」。今日の年など許す数字でも、金額として書かせない）
    if any(_PRICE_SYMBOL_RE.search(v) for v in variants):
        raise Discard('unknown_number')
    # 8-2. 在庫の数を思わせる言い方（「残り一鉢」「在庫は残り一鉢」「一鉢のみ」）。例外の言い回しを取り除く前の文で探す
    if any(p.search(compact) for p in _STOCK_CONTEXT_RES):
        raise Discard('unknown_number')
    # 8-3. 漢数字の数量。例外の言い回しは、直前が漢数字でないときだけ取り除く（「十一鉢」は数量として残す）
    # 変数の内容: kanji_text: 例外の言い回しを除いた文。
    kanji_text = _KANJI_NUMBER_EXCEPTION_RE.sub(' ', compact)
    if _KANJI_NUMBER_RE.search(kanji_text):
        raise Discard('unknown_number')
    # 9. HUE の禁止語
    if brand == 'hue' and any(w in v for v in variants for w in HUE_FORBIDDEN_WORDS):
        raise Discard('hue_forbidden')


def _substitute(text: str, refs: dict[str, Material], used: set[str]) -> tuple[str, str]:
    """差し込み記法を実際の値に置き換え、検査用の「AI が書いた部分だけの文」も返す。

    Args:
        text: AI が書いた文
        refs: 資料に入れた材料（記号 → 材料）
        used: 使った材料の記号を足していく集合（呼び出し側で source_refs に使う）

    Returns:
        (置き換えた文, 差し込み記法を空文字にした検査用の文)

    Raises:
        Discard('unknown_ref'): 記号が資料に無い・種類や項目が合わない・値が空
    """
    def replace(m: re.Match) -> str:
        """1 つの差し込み記法を置き換える。

        Args:
            m: 一致した差し込み記法

        Returns:
            実際の値

        Raises:
            Discard('unknown_ref'): 記号・種類・項目が合わない
        """
        # 1. 記号・種類・項目を照らし合わせる
        # 変数の内容: kind・ref・field_name: 差し込み記法の 3 つの部分、mat: 材料。
        kind, ref, field_name = m.group(1), m.group(2), m.group(3)
        mat = refs.get(ref)
        if mat is None or mat.type != kind or not mat.facts.get(field_name):
            raise Discard('unknown_ref')
        used.add(ref)
        return mat.facts[field_name]

    # 1. 置き換えた文と、検査用の文を作る。検査用は差し込み記法を空文字にする
    #    （空白にすると「必{{event:E1:name}}ず」が「必 ず」になり、語の検査をすり抜けるため）
    return _PLACEHOLDER_RE.sub(replace, text), _PLACEHOLDER_RE.sub('', text)


def _lenient_substitute(text: str, refs: dict[str, Material]) -> str:
    """根拠・画像案（管理者向けの説明）の差し込み記法を置き換える。合わないものは「（資料）」にする。

    Args:
        text: 文
        refs: 資料に入れた材料

    Returns:
        置き換えた文
    """
    def replace(m: re.Match) -> str:
        """1 つの差し込み記法を置き換える（合わなければ「（資料）」）。

        Args:
            m: 一致した差し込み記法

        Returns:
            実際の値または「（資料）」
        """
        # 1. 合えば値、合わなければ代わりの語
        # 変数の内容: mat: 材料。
        mat = refs.get(m.group(2))
        if mat is not None and mat.type == m.group(1) and mat.facts.get(m.group(3)):
            return mat.facts[m.group(3)]
        return '（資料）'

    return _PLACEHOLDER_RE.sub(replace, text)


def normalize_hashtags(tags: list[str]) -> list[str]:
    """ハッシュタグの先頭の # と前後の空白を除き、重複を除く。

    Args:
        tags: ハッシュタグ

    Returns:
        整えたハッシュタグ（順序を保つ）

    Raises:
        Discard('hashtag'): 空・空白や # を含む・長すぎるとき
    """
    # 1. 1 つずつ整えて確かめる
    # 変数の内容: result: 整えたハッシュタグ。
    result: list[str] = []
    for t in tags:
        # 変数の内容: v: 整えたタグ。
        v = t.strip().lstrip('#＃').strip()
        if not v or len(v) > HASHTAG_MAX_CHARS or re.search(r'[\s#＃]', v):
            raise Discard('hashtag')
        if v not in result:
            result.append(v)
    return result


def normalize_topic_key(value: str) -> str:
    """話題キーを英小文字・数字・-・_ だけの形にする（それ以外は - にする）。

    Args:
        value: AI が書いた話題キー

    Returns:
        正規化した話題キー（空になれば 'misc'）
    """
    # 1. 小文字にして使えない文字を - にし、前後の - を除いて長さを切る
    # 変数の内容: key: 正規化したキー。
    key = _TOPIC_KEY_BAD_RE.sub('-', _norm(value)).strip('-_')[:TOPIC_KEY_MAX_CHARS].strip('-_')
    return key or 'misc'


# ---------------------------------------------------------------------------
# 商標の注記
# ---------------------------------------------------------------------------

# 空行（段落の区切り）。AI が書いた注記の段落を見つけるために、本文を段落に分ける
_PARAGRAPH_SPLIT_RE = re.compile(r'\n\s*\n')


def _trademark_key(text: str) -> str:
    """商標の語・注記を比べるための形にする（NFKC・小文字にし、空白・中黒の異体字・不可視の区切り文字を除く）。

    本文・題・ハッシュタグ・注記の照合で同じ形を使うための共通の処理
    （_check_ai_text の compact も同じ _norm と _SPACING_RE で作る）。

    Args:
        text: 文

    Returns:
        比べるための形（例: 「Habitat·Style」「ハビタット + ゼロ幅空白 + スタイル」→「habitatstyle」「ハビタットスタイル」）
    """
    # 1. 全角半角・大文字小文字をそろえ、空白・中黒・不可視の区切り文字を除き、もう一度正規化する（_compact）
    return _compact(text)


def _notice_key(text: str) -> str:
    """注記と同じ文かを比べるための形にする（_trademark_key と同じ正規化）。

    全角のかっこ・感嘆符や空白・不可視の区切り文字の有無の違いだけなら、同じ注記とみなすため。

    Args:
        text: 文

    Returns:
        比べるための形
    """
    # 1. 商標の語の判定と同じ正規化をする
    return _trademark_key(text)


# 注記の比べるための形（_remove_notice で段落ごとに比べる）
_NOTICE_KEY = _notice_key(TRADEMARK_NOTICE)

# 見た目に何も出ない文字（空白・改行と、ゼロ幅の文字・方向の制御文字・ソフトハイフン・異体字セレクタ・ハングルの埋め字など）。
# 本文・ブロックが「空」かを判定するときに除く（注記を取り除いたあとにゼロ幅空白だけが残った本文を、空として拒否するため。
# Codex レビュー 5 回目の指摘 3）。中黒などの見える区切り記号は含めない（_SPACING_RE とは別に持つ）
_INVISIBLE_RE = re.compile(
    '[\\s\u00ad\u034f\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069'
    '\u3164\ufe00-\ufe0f\ufeff\uffa0]+'
)
# 半角カナの濁点・半濁点を NFKC にかけたときの、結合用の濁点・半濁点（直前の文字と結合させて比べる）
_COMBINING_KANA_MARKS = ('\u3099', '\u309a')


def _is_blank(text: str) -> bool:
    """文が空（空白・改行・ゼロ幅の文字など、見た目に何も出ない文字だけ）かを判定する。

    SNS の本文（生成・編集）と記事のブロック（生成・編集・下書き化）の空の判定で共通に使う。
    str.strip() だけでは、ゼロ幅空白（U+200B）などが残って空と判定されないため。

    Args:
        text: 文

    Returns:
        見た目に何も出ない文字だけ（または空文字）なら True
    """
    # 1. 見た目に何も出ない文字を除いて、何か残るかを見る
    return not _INVISIBLE_RE.sub('', text)


def _notice_spans(text: str) -> list[tuple[int, int]]:
    """文の中の、正規化（_notice_key）すると注記と同じになる部分の位置を探す（文の途中にあっても見つける）。

    1 文字ずつ _notice_key と同じ正規化（NFKC・小文字・空白・中黒・不可視の区切り文字の除去）をして並べ、
    その中で注記の形（_NOTICE_KEY）と一致する部分を、元の文の位置に戻して返す。
    半角カナの濁点（「ﾋ」+「ﾞ」）は、間の区切り文字を飛ばして直前の文字と結合させる（_compact の 2 回目の NFKC と同じ結果）。
    一致の範囲は、注記の最初の文字から最後の文字まで（前後の空白は含めない）。正規化で 1 文字が複数の文字になる場合は、
    その文字の途中で始まる・終わる一致は使わない（元の文字の境目でだけ切る）。

    例: 「作品です。」+「! を全角の ！ にした注記」→ 注記の部分の位置 1 つ。注記の揺れを 2 回続けたもの → 2 つ。

    Args:
        text: 文

    Returns:
        [(開始位置, 終了位置)]（元の文の位置。重ならず、前から順）
    """
    # 1. 1 文字ずつ正規化し、正規化した文字と、それがどの元の文字の範囲から来たかを並べる
    # 変数の内容: chars: 正規化した文字の一覧（1 要素 1 文字）、starts: chars のそれぞれが来た元の文字の開始位置、
    #   ends: 同じく終了位置（濁点を結合したときは濁点の次の位置まで広げる）。
    chars: list[str] = []
    starts: list[int] = []
    ends: list[int] = []
    for i, ch in enumerate(text):
        # 変数の内容: n: 1 文字を正規化した文字列（区切り文字なら空）。
        n = _SPACING_RE.sub('', _norm(ch))
        if not n:
            continue
        # 1-1. 結合用の濁点・半濁点は、直前の文字と結合させ、直前の文字の範囲の終わりをこの文字まで広げる
        if n in _COMBINING_KANA_MARKS and chars:
            # 変数の内容: merged: 直前の文字と結合した文字（結合できなければ 2 文字のまま）。
            merged = unicodedata.normalize('NFC', chars[-1] + n)
            if len(merged) == 1:
                chars[-1] = merged
                ends[-1] = i + 1
                continue
        # 1-2. それ以外は、正規化した文字を 1 文字ずつ並べる（1 文字が複数の文字になったときは、同じ元の範囲を持つ）
        for c in n:
            chars.append(c)
            starts.append(i)
            ends.append(i + 1)
    # 2. 正規化した文の中で注記の形を前から探し、元の文字の境目で始まり・終わるものだけを元の位置に戻す
    # 変数の内容: joined: 正規化した文、spans: 見つけた位置、pos: 次に探し始める位置。
    joined = ''.join(chars)
    spans: list[tuple[int, int]] = []
    pos = 0
    while True:
        # 変数の内容: a・b: 正規化した文の中での一致の開始・終了の位置。
        a = joined.find(_NOTICE_KEY, pos)
        if a < 0:
            break
        b = a + len(_NOTICE_KEY)
        if (a == 0 or starts[a - 1] != starts[a]) and (b == len(joined) or starts[b] != starts[b - 1]):
            spans.append((starts[a], ends[b - 1]))
            pos = b
        else:
            pos = a + 1
    return spans


def has_trademark_word(text: str) -> bool:
    """文に商標の語（ハビタットスタイル・HABITATSTYLE。空白・中黒の異体字・不可視の区切り文字・全角半角・
    大文字小文字の揺れを含む）があるかを判定する。

    Args:
        text: 文（差し込み記法を置き換えたあとの、実際に載る文）

    Returns:
        あれば True
    """
    # 1. 共通の正規化をした文で探す（_TRADEMARK_WORD_RE を流用）
    return bool(_TRADEMARK_WORD_RE.search(_trademark_key(text)))


def _has_trademark_hashtag(text: str) -> bool:
    """文に直接書いたハッシュタグ（半角・全角の # に続く語）の中に、商標の語があるかを判定する。

    例: 「作品です。#ハビタットスタイル」「＃ＨＡＢＩＴＡＴＳＴＹＬＥ」「#新作HabitatStyle」「#ハビタット・スタイル」は True。
    「#新作 ハビタットスタイルの作品」「#新作：ハビタットスタイルの展示」（# の語は「新作」だけ）は False
    （本文での商標の使用として注記を足して通す）。

    Args:
        text: 文（AI が書いた部分、差し込み記法を置き換えたあとの文、管理者が編集した文）

    Returns:
        あれば True
    """
    # 1. 正規化した文から # に続く語を取り出し、語ごとに共通の正規化をして商標の語を探す
    # 変数の内容: m: 見つかったハッシュタグ（group(1) が # を除いた語）。
    for m in _BODY_HASHTAG_RE.finditer(_norm(text)):
        if _TRADEMARK_WORD_RE.search(_trademark_key(m.group(1))):
            return True
    return False


def is_trademark_tag(tag: str) -> bool:
    """ハッシュタグの欄の 1 つのタグに、商標の語があるかを判定する（先頭の # は除いて見る）。

    生成（_check_ai_text の is_hashtag）・管理者の編集・記事の下書き化で同じ判定を使う。

    Args:
        tag: タグ（# は付いていてもいなくてもよい）

    Returns:
        商標の語（空白・中黒・不可視の区切り文字・全角半角・大文字小文字・分かれた濁点の揺れを含む）があれば True
    """
    # 1. 前後の空白と先頭の # を除き、共通の正規化をして探す
    return bool(_TRADEMARK_WORD_RE.search(_trademark_key(tag.strip().lstrip('#＃'))))


def _remove_notice(text: str) -> str:
    """商標の注記（正式な文と、その表記の揺れ）を文から取り除く（注記はサーバーが末尾に 1 回だけ足すので、二重にしないため）。

    生成（AI が自分で書いた注記）・管理者の編集・記事の下書き化（管理者が書き換えた・2 回貼った注記）で同じ処理を使う。
    取り除くのは次の 3 つ。似ているが違う文（言い回しを変えたもの）は取り除かない
    （生成では、権利者の名前は他社の名前として third_party、「登録商標」などの権利の説明は trademark で捨てられる。
    許可された文以外で権利者・権利に触れさせない）。
    1. 注記とまったく同じ文と、正規化（_notice_key）すると注記と同じになる部分
       （! と ！、かっこの全角半角、空白・不可視の区切り文字の有無の違いだけのもの）。
       段落・行の途中にあっても取り除く（「作品です。」+ 揺れた注記、揺れた注記を 2 回続けたもの。何回あってもすべて）。
       取り除く範囲は、注記の最初の文字から最後の文字までと同等の部分だけ（_notice_spans。前後の文は残す。
       Codex レビュー 5 回目の指摘 4）
    2. 空行で区切った段落のうち、正規化すると注記と同じになるもの（1. で取り除けなかった場合の念のための処理）
    3. 段落の中の 1 行のうち、正規化すると注記と同じになるもの（同上）

    Args:
        text: 文（SNS の本文・記事の 1 ブロック）

    Returns:
        注記を除いた文（何も除かなければ元の文のまま。除いたときは、残った段落を空行でつなぎ直したもの）
    """
    # 1. まったく同じ文を取り除き、続けて、正規化すると注記と同じになる部分（表記の揺れ）を文の途中からも取り除く
    # 変数の内容: removed: 注記を除いた文、changed: 何か除いたか、spans: 揺れた注記の位置（後ろから消すので逆順にする）。
    removed = text.replace(TRADEMARK_NOTICE, '')
    for start, end in reversed(_notice_spans(removed)):
        removed = removed[:start] + removed[end:]
    changed = removed != text
    # 2. 段落に分け、段落ごと・行ごとに、正規化すると注記と同じになるものを除く
    # 変数の内容: kept: 残す段落。
    kept: list[str] = []
    for p in _PARAGRAPH_SPLIT_RE.split(removed):
        # 2-1. 段落全体が注記の揺れなら、段落ごと除く
        if _notice_key(p) == _NOTICE_KEY:
            changed = True
            continue
        # 2-2. 段落の中の行のうち、注記の揺れの行を除く（揺れの無い行はそのまま）
        # 変数の内容: lines: 段落の行、kept_lines: 残す行。
        lines = p.split('\n')
        kept_lines = [line for line in lines if _notice_key(line) != _NOTICE_KEY]
        if len(kept_lines) != len(lines):
            changed = True
            p = '\n'.join(kept_lines)
        kept.append(p)
    if not changed:
        return text
    # 3. 何か除いたときは、残った段落を空行でつなぎ直す（空の段落は除く）
    return '\n\n'.join(p.strip() for p in kept if p.strip())


def append_notice_to_post(body: str) -> str:
    """SNS の本文の末尾（空行のあと）に商標の注記を足す。すでに本文にあれば足さない。

    Args:
        body: 差し込み記法を置き換えたあとの本文

    Returns:
        注記を足した本文
    """
    # 1. 二重に足さない
    if TRADEMARK_NOTICE in body:
        return body
    # 2. 空行のあとに足す（ハッシュタグは compose_post がさらにそのあとに並べる）
    return f'{body.rstrip()}\n\n{TRADEMARK_NOTICE}'


def append_notice_to_blocks(blocks: list[dict]) -> list[dict]:
    """記事のブロックの末尾に、商標の注記の段落ブロックを足す。すでに同じ文の段落があれば足さない。

    Args:
        blocks: [{'type': 'heading' | 'text', 'value': str}]（差し込み記法を置き換えたあと）

    Returns:
        注記の段落を足した新しい配列（元の配列は変えない）
    """
    # 1. 二重に足さない（どこかの段落に注記の文がすでにあれば、そのまま）
    if any(b['type'] == 'text' and TRADEMARK_NOTICE in b['value'] for b in blocks):
        return list(blocks)
    # 2. 段落ブロックとして末尾に足す
    return [*blocks, {'type': 'text', 'value': TRADEMARK_NOTICE}]


def strip_notice_blocks(blocks: list[dict]) -> list[dict]:
    """記事のブロックから、商標の注記（正式な文と表記の揺れ）を取り除く。生成・編集・下書き化で共通に使う。

    ブロックごとに _remove_notice をかけ、注記を取り除いた結果として空になったブロック（＝注記だけだったブロック）は除く。
    元から空（空文字・空白・ゼロ幅の文字など見た目に何も出ない文字だけ）のブロックは除かずに残し、
    あとの check_article_blocks で拒否させる。空の判定は _is_blank（ゼロ幅の文字も空とみなす）で行う
    （「注記 + ゼロ幅空白」のブロックは注記だけのブロックとして除く。Codex レビュー 5 回目の指摘 3）。

    Args:
        blocks: [{'type': 'heading' | 'text', 'value': str}]

    Returns:
        注記を除いた新しい配列（元の配列は変えない）
    """
    # 1. 1 つずつ注記を除き、注記だけだったブロックは落とす
    # 変数の内容: result: 結果のブロック。
    result: list[dict] = []
    for b in blocks:
        # 変数の内容: v: 注記を取り除いたブロックの文。
        v = _remove_notice(b['value'])
        if not _is_blank(b['value']) and _is_blank(v):
            continue
        result.append({'type': b['type'], 'value': v})
    return result


def needs_trademark_notice(channel: str, title: str, texts: list[str]) -> bool:
    """商標の注記を足す必要があるか（題・本文に商標の語があるか）を判定する。生成・編集・下書き化で共通に使う。

    判定の対象:
    - 記事: 題と、すべてのブロックの値（見出し記号「## 」や空行を含まない value）を改行でつないだ文。
      改行は判定の正規化で除かれるので、段落の末尾「ハビタット」と次の見出し「スタイル…」、題の末尾と最初の見出しのように、
      ブロックをまたぐ語も見つける（読む人には続けて見えるので商標の使用とみなし、注記を付ける側に倒す）。
      保存用の文字列（「## 」を含む）を直接見ると、「## 」が語を分断して見逃すため、必ずブロックの値で見る
    - SNS: 本文だけ（texts は [本文]）。題は管理画面の見分け用で投稿しないので見ない

    Args:
        channel: 'instagram' / 'x' / 'threads' / 'article'
        title: 題
        texts: 本文（記事はブロックの値の一覧、SNS は [本文]）。注記は取り除いてから渡す

    Returns:
        商標の語があれば True
    """
    # 1. 判定する文を作る（記事は題も含める）
    # 変数の内容: whole: 判定する文。
    whole = '\n'.join([title, *texts]) if channel == 'article' else '\n'.join(texts)
    # 2. 共通の判定
    return has_trademark_word(whole)


def blocks_to_body(blocks: list[dict]) -> str:
    """記事のブロックを、保存・編集用のテキストにする（見出しは「## 」で始まる行、段落は空行で区切る）。

    Args:
        blocks: [{'type': 'heading' | 'text', 'value': str}]

    Returns:
        テキスト
    """
    # 1. 見出しは「## 」を付け、空行でつなぐ
    return '\n\n'.join(f"## {b['value']}" if b['type'] == 'heading' else b['value'] for b in blocks)


def body_to_blocks(body: str) -> list[dict]:
    """保存・編集用のテキストを、記事のブロックに戻す（blocks_to_body の逆）。

    空行で区切った段落のうち、「## 」で始まる 1 行のものを見出し、それ以外を段落にする。

    Args:
        body: テキスト

    Returns:
        [{'type': 'heading' | 'text', 'value': str}]（余分なフィールドは無い）
    """
    # 1. 改行をそろえ、空行で区切る
    # 変数の内容: parts: 段落の一覧、blocks: 結果。
    parts = [p.strip() for p in re.split(r'\n\s*\n', body.replace('\r\n', '\n').replace('\r', '\n'))]
    blocks: list[dict] = []
    for p in parts:
        if not p:
            continue
        if p.startswith('## ') and '\n' not in p:
            blocks.append({'type': 'heading', 'value': p[3:].strip()})
        else:
            blocks.append({'type': 'text', 'value': p})
    return blocks


def check_article_blocks(blocks: list[dict], *, min_chars: int, max_chars: int) -> None:
    """記事のブロックの型・件数・長さを確かめる。

    Args:
        blocks: [{'type', 'value'}]
        min_chars: 文字の合計の下限
        max_chars: 文字の合計の上限

    Raises:
        Discard: 'article_blocks'（型・件数・1 つの長さ）・'too_short'・'too_long'

    Returns:
        なし。
    """
    # 1. 件数と、段落が 1 つ以上あるか
    if not (ARTICLE_BLOCKS_MIN <= len(blocks) <= ARTICLE_BLOCKS_MAX) or not any(b['type'] == 'text' for b in blocks):
        raise Discard('article_blocks')
    # 2. 1 つずつ型・余分なフィールド・長さ
    for b in blocks:
        if set(b) != {'type', 'value'} or b['type'] not in ('heading', 'text') or not isinstance(b['value'], str):
            raise Discard('article_blocks')
        # 変数の内容: v: ブロックの文、limit: 1 つの最大文字数。
        v = b['value']
        limit = ARTICLE_HEADING_MAX_CHARS if b['type'] == 'heading' else ARTICLE_PARAGRAPH_MAX_CHARS
        # 2-1. 空（ゼロ幅の文字など見た目に何も出ない文字だけのものも含む。_is_blank）・長すぎる・見出しに改行があるものは拒否する
        if _is_blank(v) or len(v) > limit or (b['type'] == 'heading' and '\n' in v):
            raise Discard('article_blocks')
    # 3. 文字の合計
    # 変数の内容: total: 文字の合計。
    total = sum(len(b['value']) for b in blocks)
    if total < min_chars:
        raise Discard('too_short')
    if total > max_chars:
        raise Discard('too_long')


def check_post_length(channel: str, body: str, hashtags: list[str]) -> None:
    """SNS の投稿の文字数（ハッシュタグを含む）を確かめる。

    Args:
        channel: 'instagram' / 'x' / 'threads'
        body: 本文
        hashtags: ハッシュタグ（# なし）

    Raises:
        Discard('too_long'): 上限を超えたとき

    Returns:
        なし。
    """
    # 1. 全文を作り、チャンネルごとの数え方で比べる
    # 変数の内容: full: 投稿の全文。
    full = compose_post(body, hashtags)
    if channel == 'x' and x_weighted_length(full) > X_MAX_WEIGHTED:
        raise Discard('too_long')
    if channel == 'threads' and len(full) > THREADS_MAX_CHARS:
        raise Discard('too_long')
    if channel == 'instagram' and len(full) > INSTAGRAM_MAX_CHARS:
        raise Discard('too_long')


def _check_substituted_hashtags(text: str) -> None:
    """差し込み記法を置き換えたあとの文（実際に載る文）に、商標の語を含むハッシュタグが無いことを確かめる。

    AI が書いた部分の検査（_check_ai_text の 5-1.）では差し込み記法を空文字にしているので、
    「#{{event:E1:name}}」のようにイベント名などを # のあとに差し込み、その名前に商標の語が含まれる場合を見逃す。
    置き換えたあとの文でもう一度確かめて、その場合も捨てる。

    Args:
        text: 差し込み記法を置き換えたあとの文（題・SNS の本文・記事の 1 ブロック）

    Raises:
        Discard('trademark'): # に続く語の中に商標の語があるとき

    Returns:
        なし。
    """
    # 1. 本文のハッシュタグの判定を、置き換えたあとの文に当てる
    if _has_trademark_hashtag(text):
        raise Discard('trademark')


# ---------------------------------------------------------------------------
# 1 件の検査
# ---------------------------------------------------------------------------

@dataclass
class ValidatedProposal:
    """検査に通った案（差し込み記法は置き換え済み）。pr_finish_run にそのまま渡せる形に to_row で変える。"""

    channel: str
    brand: str
    title: str
    body: str
    hashtags: list[str]
    rationale: str
    image_idea: str
    topic_key: str
    source_refs: list[dict]

    def to_row(self, target_date: str) -> dict:
        """DB 関数 pr_finish_run の p_proposals の 1 要素にする。

        Args:
            target_date: 対象日（'YYYY-MM-DD'）

        Returns:
            dict
        """
        # 1. 列の名前に合わせる
        return {
            'target_date': target_date, 'channel': self.channel, 'brand': self.brand, 'title': self.title,
            'body': self.body, 'hashtags': self.hashtags, 'rationale': self.rationale,
            'source_refs': self.source_refs, 'image_idea': self.image_idea, 'topic_key': self.topic_key,
        }


def validate_proposal(item: Any, brand: str, refs: dict[str, Material], numbers: set[str]) -> ValidatedProposal:
    """AI が返した案 1 件を検査し、差し込み記法を置き換える。

    Args:
        item: parse_response の配列の 1 要素
        brand: ブランドのキー
        refs: 資料に入れた材料（記号 → 材料）
        numbers: allowed_numbers の結果

    Returns:
        ValidatedProposal

    Raises:
        Discard: 検査に通らないとき（理由の種類つき）
    """
    # 1. 形（余分なフィールド・型）
    try:
        # 変数の内容: raw: 形を確かめた案。
        raw = RawProposal.model_validate(item)
    except ValidationError:
        raise Discard('invalid_format') from None
    # 変数の内容: is_article: 記事の案か、used: 差し込み記法で使った記号。
    is_article = raw.channel == 'article'
    used: set[str] = set()
    # 変数の内容: names: 資料にある取扱店の名前（AI が直接書いても他店への言及として捨てない）、
    #   check: この案の検査に使う関数（ブランド・数字・取扱店名を固定したもの）。
    names = tuple(m.facts.get('name', '') for m in refs.values() if m.type == 'stockist')

    def check(t: str, *, is_hashtag: bool = False) -> None:
        """AI が書いた部分を検査する（_check_ai_text に、この案の条件を渡す）。

        Args:
            t: 検査する文
            is_hashtag: ハッシュタグなら True

        Raises:
            Discard: 検査に通らないとき

        Returns:
            なし。
        """
        # 1. 条件を渡して検査する
        _check_ai_text(t, numbers, brand, is_hashtag=is_hashtag, allowed_names=names)

    # 1-1. AI が自分で書いた商標の注記を取り除く（注記はあとでサーバーが 1 回だけ足す。二重にしないため）。
    #      注記を取り除いた結果として空になったブロック（＝注記だけだったブロック）だけを除く。
    #      元から空（空文字・空白だけ）のブロックは残し、これまでどおり下の 2.（SNS は invalid_format）や
    #      check_article_blocks（記事は article_blocks）で拒否する。
    #      空の判定は _is_blank（ゼロ幅の文字など見た目に何も出ない文字だけのものも空とみなす。Codex レビュー 5 回目の指摘 3）
    # 変数の内容: raw_body: 注記を除いた本文、raw_blocks: 注記だけだったブロックを除いたブロック。
    #      記事のブロックは、編集・下書き化と同じ共通関数（strip_notice_blocks）で除く
    raw_body = _remove_notice(raw.body)
    raw_blocks: list[RawBlock] = [
        RawBlock(type=b['type'], value=b['value'])
        for b in strip_notice_blocks([{'type': b.type, 'value': b.value} for b in raw.blocks])
    ]
    # 2. チャンネルと本文・ブロックの組み合わせ（SNS はブロックなし、記事は本文なし）
    if is_article and (raw_body.strip() or not raw_blocks):
        raise Discard('invalid_format')
    if not is_article and (raw_blocks or _is_blank(raw_body)):
        raise Discard('invalid_format')
    if not raw.title.strip():
        raise Discard('invalid_format')
    # 3. 題・本文（またはブロック）の差し込み記法を置き換え、AI が書いた部分を検査する
    #    1 つの文に別の材料の参照が混ざっていないかも、置き換える前の文で確かめる
    # 変数の内容: title: 置き換えた題、title_ai: 検査用の題。
    _check_ref_mixing(raw.title)
    title, title_ai = _substitute(raw.title.strip(), refs, used)
    check(title_ai)
    _check_substituted_hashtags(title)
    # 変数の内容: body_ai_texts: 本文（SNS の本文・記事のブロック）のうち AI が書いた部分の一覧（HUE の主題の確認に使う。題は含めない）。
    body_ai_texts: list[str] = []
    if is_article:
        # 変数の内容: blocks: 置き換えたブロック。
        blocks: list[dict] = []
        for b in raw_blocks:
            # 変数の内容: value: 置き換えた文、value_ai: 検査用の文。
            _check_ref_mixing(b.value)
            value, value_ai = _substitute(b.value.strip(), refs, used)
            check(value_ai)
            _check_substituted_hashtags(value)
            body_ai_texts.append(value_ai)
            blocks.append({'type': b.type, 'value': value})
        # 3-1. AI が書いた中身だけで、件数・長さ・文字数の下限と上限を確かめる
        #      （注記の分で下限 ARTICLE_BODY_MIN_CHARS に届かせないよう、下限は注記を足す前に確かめる）
        check_article_blocks(blocks, min_chars=ARTICLE_BODY_MIN_CHARS, max_chars=ARTICLE_BODY_MAX_CHARS)
        # 3-2. 記事の題か本文に商標の語があれば、注記の段落ブロックを末尾に足し、足したあとの件数・文字数の上限を確かめ直す
        #      （上限を超えたら、既存の理由 too_long・article_blocks で捨てる）。
        #      題とブロックを連結した文でも判定する（段落の末尾「ハビタット」と次の段落の冒頭「スタイル」のように、
        #      語がブロックをまたいでも、読む人には続けて見えるので商標の使用とみなし、注記を付ける側に倒す）。
        #      判定は編集・下書き化と同じ共通関数（needs_trademark_notice）で行う
        if needs_trademark_notice('article', title, [b['value'] for b in blocks]):
            blocks = append_notice_to_blocks(blocks)
            check_article_blocks(blocks, min_chars=ARTICLE_BODY_MIN_CHARS, max_chars=ARTICLE_BODY_MAX_CHARS)
        # 変数の内容: body: 保存する本文。
        body = blocks_to_body(blocks)
        # 3-3. 保存する本文をブロックに戻して、数・形（種類と文）が変わらないことを確かめる（注記のブロックも含む）
        #      （段落の中の空行は、下書き化のときにブロックの区切りになり、数が変わって記事にできなくなるため）
        if body_to_blocks(body) != blocks:
            raise Discard('article_blocks')
    else:
        _check_ref_mixing(raw_body)
        body, body_ai = _substitute(raw_body.strip(), refs, used)
        check(body_ai)
        _check_substituted_hashtags(body)
        body_ai_texts.append(body_ai)
        # 3-4. SNS の本文（置き換えたあとの、実際に投稿する文）に商標の語があれば、末尾（空行のあと）に注記を足す。
        #      題は管理者の見分け用で投稿しないので見ない。文字数は下の 6. で、注記を足したあとの全文で確かめる。
        #      判定は編集・下書き化と同じ共通関数（needs_trademark_notice）で行う
        if needs_trademark_notice(raw.channel, title, [body]):
            body = append_notice_to_post(body)
    # 4. ハッシュタグ（差し込み記法は使えない。本文と同じ検査）
    # 変数の内容: hashtags: 整えたハッシュタグ、lo・hi: 数の範囲。
    hashtags = normalize_hashtags(raw.hashtags)
    for h in hashtags:
        check(h, is_hashtag=True)
    lo, hi = HASHTAG_COUNT[raw.channel]
    if not (lo <= len(hashtags) <= hi):
        raise Discard('hashtag')
    # 5. HUE の主題（本文の AI が書いた部分に「暮らし」「陶器」「鉢」のどれか。
    #    題は SNS に投稿する文に入らないので数えない）
    if brand == 'hue' and not any(w in _norm(' '.join(body_ai_texts)) for w in HUE_THEME_WORDS):
        raise Discard('hue_theme')
    # 6. 文字数（置き換えたあとの文で数える）
    if len(title) > (ARTICLE_TITLE_MAX_CHARS if is_article else SNS_TITLE_MAX_CHARS):
        raise Discard('too_long')
    if not is_article:
        check_post_length(raw.channel, body, hashtags)
    # 7. source_refs（資料に無い記号があれば捨てる）と、差し込みで使った記号を合わせる
    # 変数の内容: ref_ids: 参照した記号。
    ref_ids = [r.strip() for r in raw.source_refs if r.strip()]
    if any(r not in refs for r in ref_ids):
        raise Discard('unknown_ref')
    ref_ids = list(dict.fromkeys(ref_ids + sorted(used)))
    # 8. 根拠・画像案（管理者向け）は URL・連絡先（メール・@・電話番号。正規化した文で本文と同じ判定）が無いことを確かめ、長さを切る
    # 変数の内容: rationale・image_idea: 整えた説明。
    rationale = _lenient_substitute(raw.rationale.strip(), refs)[:RATIONALE_MAX_CHARS]
    image_idea = _lenient_substitute(raw.image_idea.strip(), refs)[:IMAGE_IDEA_MAX_CHARS]
    for t in (rationale, image_idea):
        # 変数の内容: nt: 正規化した説明、ct: nt から空白・中黒を除いた文。
        nt = _norm(t)
        ct = _compact(t)
        if _URL_RE.search(nt) or _URL_RE.search(ct):
            raise Discard('url')
        if _has_contact(nt):
            raise Discard('contact')
    # 変数の内容: result: 検査に通った案。
    result = ValidatedProposal(
        channel=raw.channel, brand=brand, title=title, body=body, hashtags=hashtags,
        rationale=rationale, image_idea=image_idea, topic_key=normalize_topic_key(raw.topic_key),
        source_refs=[{'type': refs[r].type, 'id': refs[r].id} for r in ref_ids],
    )
    # 9. 保存するすべての文字列（題・本文・タグ・根拠・画像案・話題キー・参照）に、保存できない文字が無いことを確かめる。
    #    1 件でも残ると同じ実行の全提案の保存が失敗するため、その案だけをここで捨てる
    if has_unstorable_text(result.to_row('')):
        raise Discard('control_char')
    return result


def validate_all(items: list[Any], brand: str, refs: dict[str, Material], numbers: set[str],
                 channels: list[str]) -> tuple[list[ValidatedProposal], dict[str, int]]:
    """1 ブランド分の案をまとめて検査する（指定したチャンネルを 1 件ずつだけ通す）。

    Args:
        items: parse_response の結果
        brand: ブランドのキー
        refs: 資料に入れた材料
        numbers: allowed_numbers の結果
        channels: 作るよう指定したチャンネル

    Returns:
        (検査に通った案, 捨てた理由の種類 → 数)
    """
    # 1. 1 件ずつ検査し、同じチャンネルの 2 件目・指定外のチャンネルは捨てる
    # 変数の内容: ok: 通った案、reasons: 捨てた理由の数、seen: 通ったチャンネル。
    ok: list[ValidatedProposal] = []
    reasons: dict[str, int] = {}
    seen: set[str] = set()
    for item in items:
        try:
            # 変数の内容: channel: 案のチャンネル（形が壊れていれば None）。
            channel = item.get('channel') if isinstance(item, dict) else None
            if channel in CHANNELS and (channel not in channels or channel in seen):
                raise Discard('unexpected_channel')
            # 変数の内容: v: 検査に通った案。
            v = validate_proposal(item, brand, refs, numbers)
            seen.add(v.channel)
            ok.append(v)
        except Discard as d:
            reasons[d.reason] = reasons.get(d.reason, 0) + 1
    return ok, reasons


# ---------------------------------------------------------------------------
# 管理者の編集の検査（PATCH）
# ---------------------------------------------------------------------------

def check_edit(channel: str, title: Optional[str], body: Optional[str], hashtags: Optional[list[str]]) -> tuple[Optional[list[str]], Optional[str]]:
    """管理者の編集（題・本文・ハッシュタグ）の文字数と形を確かめる（文の内容の検査はしない）。

    Args:
        channel: 提案のチャンネル
        title: 新しい題（変えないなら None）
        body: 新しい本文（変えないなら None）
        hashtags: 新しいハッシュタグ（変えないなら None）

    Returns:
        (整えたハッシュタグ（変えないなら None）, エラーの説明（問題なければ None）)
    """
    # 1. 題の長さ
    # 変数の内容: limit: 題の最大文字数。
    limit = ARTICLE_TITLE_MAX_CHARS if channel == 'article' else SNS_TITLE_MAX_CHARS
    if title is not None and len(title) > limit:
        return None, f'title must be at most {limit} characters'
    # 2. ハッシュタグの形と数（編集では最小の数は求めない）
    # 変数の内容: tags: 整えたハッシュタグ。
    tags: Optional[list[str]] = None
    if hashtags is not None:
        try:
            tags = normalize_hashtags(hashtags)
        except Discard:
            return None, 'hashtags are not valid'
        if len(tags) > HASHTAG_COUNT[channel][1]:
            return None, f'hashtags must be at most {HASHTAG_COUNT[channel][1]}'
    # 3. 本文の長さ（SNS はハッシュタグを含めた全文、記事はブロックに戻して確かめる）
    if body is not None:
        if channel == 'article':
            if len(body) > EDIT_BODY_MAX_CHARS:
                return None, f'body must be at most {EDIT_BODY_MAX_CHARS} characters'
            try:
                check_article_blocks(body_to_blocks(body), min_chars=1, max_chars=EDIT_BODY_MAX_CHARS)
            except Discard:
                return None, 'article body is not valid (headings start with "## ", paragraphs are separated by blank lines)'
        else:
            try:
                check_post_length(channel, body, tags or [])
            except Discard:
                return None, 'body is too long for the channel'
    return tags, None


# ---------------------------------------------------------------------------
# 管理者の編集・記事の下書き化での商標の注記
# ---------------------------------------------------------------------------

# 編集で送ってきたハッシュタグに商標の語があるときの 422 の理由（管理画面にそのまま出す日本語）
EDIT_TRADEMARK_HASHTAG_ERROR = 'ハッシュタグに「ハビタットスタイル」「HABITATSTYLE」は使えません（商標の語はハッシュタグにしない決まりです）。'
# すでに保存されているハッシュタグ（今回の編集では送っていない・下書き化で使う）に商標の語があるときの 422 の理由。
# 以前に保存されたデータで保存・下書き化が止まったときに、何を直せば進めるかが分かるように書く
EDIT_TRADEMARK_EXISTING_HASHTAG_ERROR = ('この提案のハッシュタグの欄に、「ハビタットスタイル」「HABITATSTYLE」を含むタグが保存されています'
                                         '（商標の語はハッシュタグにしない決まりです）。編集でハッシュタグの欄からそのタグを外して保存してから、'
                                         'もう一度操作してください。')
# 本文・題に直接書いたハッシュタグ（# のあとの語）に商標の語があるときの 422 の理由
EDIT_TRADEMARK_TEXT_HASHTAG_ERROR = ('本文または題に、「#」のあとに「ハビタットスタイル」「HABITATSTYLE」を続けたハッシュタグがあります'
                                     '（商標の語はハッシュタグにしない決まりです）。「#」を外すなどして、ハッシュタグにしない書き方に直してください。')
# 注記を足すと文字数・ブロック数の上限を超えるときの 422 の理由（管理画面にそのまま出す日本語）
EDIT_NOTICE_TOO_LONG_ERROR = ('本文に「ハビタットスタイル」「HABITATSTYLE」があるため商標の注記を自動で足しますが、'
                              '足すと文字数またはブロック数の上限を超えます。本文を短くしてください。')
# 本文から商標の注記を除くと何も残らないときの 422 の理由（注記だけを本文の代わりにさせない）
EDIT_NOTICE_ONLY_ERROR = '本文が商標の注記だけになっています。注記のほかに本文を書いてください。'
# 上の日本語の理由の一覧（記事の下書き化で、この理由ならそのまま画面に返す。それ以外は従来の英語の説明にする）
ADMIN_TRADEMARK_ERRORS: tuple[str, ...] = (
    EDIT_TRADEMARK_HASHTAG_ERROR, EDIT_TRADEMARK_EXISTING_HASHTAG_ERROR, EDIT_TRADEMARK_TEXT_HASHTAG_ERROR,
    EDIT_NOTICE_TOO_LONG_ERROR, EDIT_NOTICE_ONLY_ERROR,
)


def trademark_hashtag_error(channel: str, title: str, body: str, hashtags: list[str],
                            *, hashtags_changed: bool) -> Optional[str]:
    """管理者の編集・記事の下書き化で、ハッシュタグとしての商標の使用が無いかを確かめる（生成時の trademark と同じ判定）。

    確かめるもの（生成時の _check_ai_text・_check_substituted_hashtags と同じ判定の関数を使う）:
    1. ハッシュタグの欄のすべてのタグ（今回送ってきたタグだけでなく、すでに保存されているタグも。is_trademark_tag）
    2. 題と本文に直接書いたハッシュタグ（# のあとの語。_has_trademark_hashtag）。
       記事の本文はブロックに戻して、ブロックの値ごとに見る（生成時と同じ単位）

    Args:
        channel: 提案のチャンネル
        title: 題（編集後の値）
        body: 本文（編集後の値。記事は「## 見出し」と段落のテキスト）
        hashtags: ハッシュタグの欄（編集後の値。変えないなら今の値）
        hashtags_changed: ハッシュタグを今回の編集で送ってきたか（理由の文の使い分けだけに使う。検査は常にする）

    Returns:
        日本語の理由（問題なければ None）
    """
    # 1. ハッシュタグの欄（送ってきたタグか、保存済みのタグかで、直し方の説明を分ける）
    if any(isinstance(t, str) and is_trademark_tag(t) for t in hashtags):
        return EDIT_TRADEMARK_HASHTAG_ERROR if hashtags_changed else EDIT_TRADEMARK_EXISTING_HASHTAG_ERROR
    # 2. 題・本文に直接書いたハッシュタグ（記事の本文はブロックの値ごと、SNS は本文全体）
    # 変数の内容: texts: 調べる文の一覧。
    texts = [title, *(b['value'] for b in body_to_blocks(body))] if channel == 'article' else [title, body]
    if any(_has_trademark_hashtag(t) for t in texts):
        return EDIT_TRADEMARK_TEXT_HASHTAG_ERROR
    return None


def normalize_trademark_notice(channel: str, title: str, body: str) -> tuple[str, str]:
    """管理者が編集した本文（または保存済みの本文）の商標の注記を整える。生成時と同じ共通関数で判定・整理する。

    1. 注記（正式な文と、! と ！・空白・全角半角などの表記の揺れ、2 回貼ったもの）を取り除いた「本体」を作る
       （SNS は _remove_notice、記事はブロックに戻して strip_notice_blocks）。
       記事は、注記を取り除いたブロックを保存用テキストに戻し、body_to_blocks でもう一度ブロックに解析し直したものを本体にする
       （「作品はハビタット」「## スタイル + 改行 1 つ + 注記」のように、注記を除くと段落だったものが見出しになる場合、
       解析し直さないと「## 」が商標の語を分断して注記なしで保存され、次の検査では見出しとして読まれて注記が付く、という
       判定の食い違いが起きるため。生成時の「保存する本文をブロックに戻して同じになるか」の確認と同じ考え方。
       Codex レビュー 5 回目の指摘 2）
    2. 本体の題・本文に商標の語があれば（needs_trademark_notice。記事はブロックの値で見るので見出しをまたぐ語も見つかる）、
       正式な注記を末尾に 1 回だけ足す（SNS は空行のあとに注記の文、記事は注記の段落ブロック）。
       商標の語が無ければ注記は足さない（残っていた注記も取り除いたまま）

    Args:
        channel: 提案のチャンネル（'instagram' / 'x' / 'threads' / 'article'）
        title: 題（編集後の値）
        body: 本文（編集後の値）

    Returns:
        (本体（注記を除いた本文。最低ブロック数などの検査に使う）, 保存する本文（注記を整えたもの）)。
        どちらも、元の本文から中身が変わらないときは元の本文の文字列そのまま（空行の数などを書き換えない）
    """
    # 1. SNS: 文から注記を除き、商標の語があれば末尾に 1 回だけ足す
    if channel != 'article':
        # 変数の内容: core: 注記を除いた本文、saved: 保存する本文。
        core = _remove_notice(body)
        # 1-1. 空（ゼロ幅の文字だけのものを含む。_is_blank）の本体には注記を足さない（呼び出し側が注記だけの本文として拒否する）
        saved = (f'{core.rstrip()}\n\n{TRADEMARK_NOTICE}'
                 if not _is_blank(core) and needs_trademark_notice(channel, title, [core]) else core)
        return core, saved
    # 2. 記事: ブロックに戻し、注記を除き、保存用テキストにしてから解析し直し（往復）、題とブロックの値で判定して注記の段落を 1 つ足す
    #    往復させるのは、注記を除いたことで段落の形が変わる（「## スタイル」だけが残った段落が、保存して読み直すと見出しになる、
    #    段落の中に空行ができて 2 つの段落に分かれる など）場合に、保存されたあとに読まれる形で商標の語を判定するため。
    #    往復は 1 回でよい（解析し直したブロックは、空行を含まず前後の空白も除かれているので、もう一度往復しても変わらない）
    # 変数の内容: blocks: 元の本文のブロック、core_blocks: 注記を除いて往復させたブロック、saved_blocks: 保存するブロック。
    blocks = body_to_blocks(body)
    core_blocks = body_to_blocks(blocks_to_body(strip_notice_blocks(blocks)))
    saved_blocks = core_blocks
    if core_blocks and needs_trademark_notice('article', title, [b['value'] for b in core_blocks]):
        saved_blocks = append_notice_to_blocks(core_blocks)
    # 3. ブロックが元と同じなら元の文字列のまま返す（ブロックが同じなら、テキストに戻しても同じ記事になる）
    # 変数の内容: core_text・saved_text: テキストにした本体と保存する本文。
    core_text = body if core_blocks == blocks else blocks_to_body(core_blocks)
    saved_text = body if saved_blocks == blocks else blocks_to_body(saved_blocks)
    return core_text, saved_text


def ensure_trademark_notice(channel: str, title: str, body: str) -> str:
    """商標の語がある提案の本文に、正式な注記を末尾に 1 回だけ付けた本文を返す（normalize_trademark_notice の保存する本文）。

    判定の対象は生成時（validate_proposal）と同じ（needs_trademark_notice）:
    - 記事: 題と本文のブロックの値（ブロックをまたぐ語も含む）。題は記事として公開されるため
    - SNS: 本文だけ。題は管理画面の見分け用で投稿しないため
    表記の揺れた注記・2 回貼った注記は取り除いてから、正式な注記を 1 回だけ付ける。

    Args:
        channel: 提案のチャンネル（'instagram' / 'x' / 'threads' / 'article'）
        title: 題（編集後の値）
        body: 本文（編集後の値）

    Returns:
        注記を整えた本文（商標の語が無く、注記も無い場合は元の本文のまま）
    """
    # 1. 共通の整理の、保存する本文を返す
    return normalize_trademark_notice(channel, title, body)[1]


def check_edit_with_notice(channel: str, title: str, body: str, hashtags: list[str],
                           *, hashtags_changed: bool) -> tuple[Optional[list[str]], str, Optional[str]]:
    """管理者の編集・記事の下書き化の共通の検査。商標の語があれば注記を整えた本文を返す。

    PATCH /api/pr/proposals/{id}（routes/pr.py）と記事の下書き化（runner._make_article）の両方で使い、
    経路ごとの判定の食い違いをなくす。順番:
    1. ハッシュタグとしての商標の使用（欄のすべてのタグ・題と本文に直接書いた #）を拒否する（trademark_hashtag_error）
    2. 注記（揺れ・重複を含む）を除いた本体を作り、本体が空なら拒否する（注記だけを本文の代わりにさせない）。
       空の判定は _is_blank（「注記 + ゼロ幅空白」のように、見た目に何も出ない文字だけが残るものも空。Codex レビュー 5 回目の指摘 3）
    2-1. 本体（注記を取り除いた題・本文）に対しても、もう一度 1. の判定をする。
       「#ハビタット」+ 注記 +「スタイル」のように、注記を取り除くと禁止のハッシュタグ「#ハビタットスタイル」が
       できあがる場合を見逃さないため（生成時は注記を取り除いたあとの文を検査しているので、生成と同じ結果にする。
       Codex レビュー 5 回目の指摘 1）
    3. 今までどおりの文字数・形の検査（check_edit）を、本体で行う
       （記事の最低ブロック数・段落の存在も、注記を除いた本体で確かめる。エラーの説明も今までどおり）
    4. 商標の語があれば正式な注記を末尾に 1 回だけ付け、付けたあとの本文（記事は保存用テキスト全体の長さを含む）で
       もう一度 check_edit を通す。通らなければ、注記のせいで上限を超えたという日本語の理由で拒否する

    Args:
        channel: 提案のチャンネル
        title: 編集後の題（変えないなら今の題）
        body: 編集後の本文（変えないなら今の本文）
        hashtags: 編集後のハッシュタグ（変えないなら今のハッシュタグ）
        hashtags_changed: ハッシュタグを今回の編集で送ってきたか（商標のタグの理由の文の使い分けに使う）

    Returns:
        (整えたハッシュタグ, 保存する本文（注記を整えたもの）, エラーの説明（問題なければ None）)
    """
    # 1. ハッシュタグとしての商標の使用（送ったタグ・保存済みのタグ・題と本文の #）
    # 変数の内容: error: エラーの説明。
    error = trademark_hashtag_error(channel, title, body, hashtags, hashtags_changed=hashtags_changed)
    if error:
        return None, body, error
    # 2. 注記を除いた本体と、注記を整えた保存する本文
    # 変数の内容: core: 本体、saved: 保存する本文。
    core, saved = normalize_trademark_notice(channel, title, body)
    if _is_blank(core):
        return None, body, EDIT_NOTICE_ONLY_ERROR
    # 2-1. 注記を取り除いた本体でも、ハッシュタグとしての商標の使用が無いかを確かめ直す（注記を除くとつながる #ハビタット…スタイル）
    error = trademark_hashtag_error(channel, title, core, hashtags, hashtags_changed=hashtags_changed)
    if error:
        return None, body, error
    # 3. 今までどおりの検査を本体で（エラーの説明も今までどおり）
    # 変数の内容: tags: 整えたハッシュタグ。
    tags, error = check_edit(channel, title, core, hashtags)
    if error:
        return None, body, error
    # 4. 注記を付けたときは、付けたあとの本文で上限を確かめ直す
    if saved != core:
        _, error = check_edit(channel, title, saved, hashtags)
        if error:
            return None, body, EDIT_NOTICE_TOO_LONG_ERROR
    return tags, saved, None
