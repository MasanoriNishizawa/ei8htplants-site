"""広報部エージェントの商標・文字数の検査の強化（2026-12-17 の Codex レビュー 3 回目の指摘）の回帰テスト。

1. 本文・題・記事のブロックに直接書いた商標のハッシュタグ（#・＃ のあとの語に商標の語）を捨てる（trademark）。
   差し込み記法で # のあとに入れた名前（イベント名など）に商標の語がある場合も、置き換えたあとの文で捨てる
2. AI が自作した商標の権利の説明（「当店の登録商標です」など）と、権利者の名前の日本語表記を捨てる
   （権利者の名前は third_party、権利の説明は trademark。許可された表現は正式な注記だけ）
3. 商標の判定の正規化に、中黒の異体字と不可視の区切り文字（ゼロ幅空白など）を足す（本文・タグ・注記で共通）
5. X の文字数の URL は ASCII の URL に使える文字だけ。URL の直後の句読点・日本語は 1 字ずつ数える
6. 注記を取り除いて空になったブロックだけを除き、元から空のブロックは拒否する。ブロックをまたぐ商標の語にも注記を付ける

本番・外部には接続しない（材料は FakeDB から集める）。
"""
import copy

import pytest

from app.services.pr import constants as C
from app.services.pr import materials as M
from app.services.pr import validate as V
from tests.pr._fakes import EVENT_PUBLIC, FakeDB, article_item, material_tables, sns_items, use_db
from tests.pr.test_pr_runner import TODAY
from tests.pr.test_pr_validate import _check, _reason, _with_body

# 変数の内容: NOTICE: 商標の注記（サーバーが足す固定文）、BRAND: テストで使うブランド（商標を扱う Habitat Oides）。
NOTICE = C.TRADEMARK_NOTICE
BRAND = 'habitat-oides'


def _long_text(n: int) -> str:
    """検査に引っかからない語だけで、ちょうど n 文字の段落を作る。

    Args:
        n: 文字数

    Returns:
        段落の文
    """
    # 1. 禁止語・数字・商標の語を含まない文を繰り返して切る
    # 変数の内容: unit: 繰り返す文。
    unit = '植物が自生地で育つ景色を思い浮かべながら、鉢の中に小さな風景を作っていく時間を楽しんでいます。'
    return (unit * (n // len(unit) + 1))[:n]


def _article(blocks: list[dict], title: str = '自生地の景色を鉢の中に') -> dict:
    """記事の案を、ブロックとタイトルを差し替えて作る。

    Args:
        blocks: [{'type', 'value'}]
        title: 記事のタイトル

    Returns:
        案（dict）
    """
    # 1. 既定の記事の案を写して差し替える
    # 変数の内容: item: 写した案。
    item = copy.deepcopy(article_item(BRAND))
    item['blocks'] = blocks
    item['title'] = title
    return item


def _base_blocks() -> list[dict]:
    """下限（600 字）を満たし、商標の語を含まない記事のブロック（見出し 2 つと段落 2 つ）を作る。

    Returns:
        ブロックの配列
    """
    # 1. 段落は 350 字ずつ（合計 700 字台）
    return [
        {'type': 'heading', 'value': '自生地の景色'}, {'type': 'text', 'value': _long_text(350)},
        {'type': 'heading', 'value': '作品づくり'}, {'type': 'text', 'value': _long_text(350)},
    ]


def _ctx_with_event_name(name: str) -> tuple[dict, set[str], str]:
    """イベント名を差し替えた材料で、Habitat Oides の資料の材料・書いてよい数字・イベントの記号を作る。

    Args:
        name: イベント名

    Returns:
        (refs: 記号 → 材料, numbers: 書いてよい数字, ref: イベントの記号)
    """
    # 1. Habitat Oides が出店するイベントの名前を差し替えて、FakeDB から材料を集める
    # 変数の内容: ev: 差し替えたイベントの行。
    ev = {**EVENT_PUBLIC, 'name': name, 'brands': ['Habitat Oides']}
    with use_db(FakeDB(material_tables(events=[ev]))):
        ms = M.collect_materials(TODAY)
    # 2. 資料を作り、イベントの記号を探す
    # 変数の内容: mats: ブランドの材料、payload: 資料、refs: 記号 → 材料、ref: イベントの記号。
    mats = M.materials_for_brand(ms, BRAND)
    payload = M.build_brand_payload(ms, BRAND, mats)
    refs = M.visible_refs(payload, mats)
    ref = next(k for k, m in refs.items() if m.type == 'event')
    return refs, V.allowed_numbers(payload), ref


# ---------------------------------------------------------------------------
# 1. 本文に直接書いた商標のハッシュタグ
# ---------------------------------------------------------------------------

class TestBodyHashtagTrademark:
    """本文・題・記事のブロックに直接書いた商標のハッシュタグ。"""

    @pytest.mark.parametrize('text', [
        '作品です。#ハビタットスタイル',
        '＃ＨＡＢＩＴＡＴＳＴＹＬＥの作品を展示します。',
        '作品です。 #新作HabitatStyle',
        '#ハビタット・スタイル の作品です。',
        '作品です。#ﾊﾋﾞﾀｯﾄｽﾀｲﾙ',
        '作品です。#habitat​style',
    ])
    def test_SNSの本文のハッシュタグは捨てる(self, text):
        """半角・全角の # に続く語の中に商標の語（揺れを含む）があれば trademark で捨てる。"""
        assert _reason(_with_body(text), BRAND) == 'trademark'

    def test_ハッシュタグの語の外の商標は注記を付けて通す(self):
        """「#新作 ハビタットスタイル」の # の語は「新作」だけなので、本文での使用として注記を付けて通す。"""
        v = _check(_with_body('#新作 ハビタットスタイルの作品です。'), BRAND)
        assert v.body.endswith(f'\n\n{NOTICE}')

    def test_句点のあとの商標は別の語とみなす(self):
        """「#新作。ハビタットスタイル」は句点で # の語が終わるので、本文での使用として通す。"""
        v = _check(_with_body('#新作。ハビタットスタイルの作品です。'), BRAND)
        assert v.body.endswith(NOTICE)

    def test_記事のブロックのハッシュタグは捨てる(self):
        """記事の段落に直接書いた商標のハッシュタグも捨てる。"""
        blocks = _base_blocks()
        blocks[1] = {'type': 'text', 'value': _long_text(340) + '#ハビタットスタイル'}
        assert _reason(_article(blocks), BRAND) == 'trademark'

    def test_題のハッシュタグは捨てる(self):
        """題に直接書いた商標のハッシュタグも捨てる。"""
        item = _with_body('自生地の景色を鉢の中に表現しています。')
        item['title'] = '#ハビタットスタイル の話'
        assert _reason(item, BRAND) == 'trademark'

    def test_差し込んだイベント名の商標のハッシュタグは捨てる(self):
        """「#{{event:..:name}}」で入るイベント名に商標の語があれば、置き換えたあとの文で見つけて捨てる。"""
        refs, numbers, ref = _ctx_with_event_name('ハビタットスタイル展')
        with pytest.raises(V.Discard) as e:
            V.validate_proposal(_with_body(f'#{{{{event:{ref}:name}}}}に出展します。'), BRAND, refs, numbers)
        assert e.value.reason == 'trademark'

    def test_差し込んだイベント名がハッシュタグでなければ注記を付けて通す(self):
        """同じイベント名でも # のあとでなければ本文での使用なので、注記を付けて通す。"""
        refs, numbers, ref = _ctx_with_event_name('ハビタットスタイル展')
        v = V.validate_proposal(_with_body(f'{{{{event:{ref}:name}}}}に出展します。'), BRAND, refs, numbers)
        assert v.body.endswith(f'\n\n{NOTICE}')

    def test_商標でないイベント名のハッシュタグは通す(self):
        """# のあとに差し込んだイベント名に商標の語が無ければ、これまでどおり通す。"""
        refs, numbers, ref = _ctx_with_event_name('冬のマーケット')
        v = V.validate_proposal(_with_body(f'#{{{{event:{ref}:name}}}}に出展します。'), BRAND, refs, numbers)
        assert v.body.startswith('#冬のマーケット') and NOTICE not in v.body


# ---------------------------------------------------------------------------
# 2. 商標の権利の説明の自作・権利者の名前の日本語表記
# ---------------------------------------------------------------------------

class TestSelfMadeTrademarkClaim:
    """AI が自作した権利の説明と、権利者の名前の日本語表記。"""

    @pytest.mark.parametrize('text', [
        'ハビタットスタイルはシャボマニアック！の登録商標です。',
        'ﾊﾋﾞﾀｯﾄｽﾀｲﾙはｼｬﾎﾞﾏﾆｱｯｸの作品の名前です。',
        'サキュレンティストの作品に学んでいます。',
        'ハビタットスタイルはシャボ・マニアックさんの言葉です。',
    ])
    def test_権利者の日本語の名前は捨てる(self, text):
        """権利者の名前の日本語表記（半角カナ・中黒の分断を含む）は third_party で捨てる。"""
        assert _reason(_with_body(text), BRAND) == 'third_party'

    @pytest.mark.parametrize('text', [
        'ハビタットスタイルは当店の登録商標です。',
        'ハビタットスタイルの商標権は当店にあります。',
        'ハビタットスタイル（商標）の作品です。',
        'HabitatStyle is a trademark.',
    ])
    def test_権利の説明の自作は捨てる(self, text):
        """正式な注記以外の「登録商標」「商標権」「商標」「trademark」の説明は trademark で捨てる。"""
        assert _reason(_with_body(text), BRAND) == 'trademark'

    def test_記事のブロックの権利の説明も捨てる(self):
        """記事の段落に自作した権利の説明も捨てる。"""
        blocks = _base_blocks()
        blocks[3] = {'type': 'text', 'value': _long_text(330) + 'ハビタットスタイルは当店の登録商標です。'}
        assert _reason(_article(blocks), BRAND) == 'trademark'

    def test_正式な注記だけなら通る(self):
        """正式な注記（段落の途中に書いたものも）は取り除いてから検査するので、権利の説明として捨てない。"""
        v = _check(_with_body(f'ハビタットスタイルの作品です。{NOTICE}'), BRAND)
        assert v.body == f'ハビタットスタイルの作品です。\n\n{NOTICE}'


# ---------------------------------------------------------------------------
# 3. 中黒の異体字・不可視の区切り文字
# ---------------------------------------------------------------------------

# 変数の内容: SEPARATORS: 商標の語の間に入れても同じ語とみなす区切り文字（中黒の異体字・不可視の文字）。
SEPARATORS = ['·', '•', '・', '･', '·', '‧', '∙', '⋅',
              '​', '‌', '‍', '⁠', '﻿', '­']


class TestTrademarkNormalization:
    """商標の判定の正規化（本文・タグ・注記で共通）。"""

    @pytest.mark.parametrize('sep', SEPARATORS)
    def test_本文は区切り文字があっても注記が付く(self, sep):
        """「Habitat?Style」「ハビタット?スタイル」の ? が中黒の異体字・不可視の文字でも、本文の末尾に注記を付ける。"""
        for word in (f'Habitat{sep}Style', f'ハビタット{sep}スタイル'):
            assert V.has_trademark_word(word)
            v = _check(_with_body(f'{word}の作品です。'), BRAND)
            assert v.body.endswith(f'\n\n{NOTICE}')

    @pytest.mark.parametrize('sep', SEPARATORS)
    def test_ハッシュタグの欄は区切り文字があっても捨てる(self, sep):
        """ハッシュタグの欄の商標の語も、区切り文字の揺れで見逃さない。"""
        item = _with_body('自生地の景色を鉢の中に表現しています。')
        item['hashtags'] = [f'ハビタット{sep}スタイル']
        assert _reason(item, BRAND) == 'trademark'

    @pytest.mark.parametrize('sep', ['​', '·', '﻿'])
    def test_区切り文字が入った注記も同じ注記とみなす(self, sep):
        """AI が書いた注記の段落に不可視の文字・中黒の異体字が入っていても、同じ注記として取り除き、1 回だけ付け直す。"""
        variant = NOTICE.replace('ハビタットスタイル', f'ハビタット{sep}スタイル')
        v = _check(_with_body(f'ハビタットスタイルの作品です。\n\n{variant}'), BRAND)
        assert v.body == f'ハビタットスタイルの作品です。\n\n{NOTICE}'

    def test_区切り文字が無い普通の文は商標にしない(self):
        """区切り文字を除いても商標の語にならない文は、商標とみなさない。"""
        assert not V.has_trademark_word('ハビタット​の景色とスタイル')


# ---------------------------------------------------------------------------
# 5. X の文字数の URL の範囲
# ---------------------------------------------------------------------------

class TestXUrlBoundary:
    """X の重み付きの文字数で、URL の直後に続く文字を URL に含めない。"""

    @pytest.mark.parametrize('text,expected', [
        # URL（23）+「。詳細は店頭で。」8 字 × 2
        ('https://example.com/a。詳細は店頭で。', 23 + 16),
        # URL の直後の英字の句点は URL に含めず 1 と数える
        ('https://example.com/a.', 23 + 1),
        # URL の直後の閉じかっこ・感嘆符も 1 と数える
        ('(https://example.com/a)!', 1 + 23 + 1 + 1),
        # 空白で区切ったときは今までどおり
        ('https://example.com/a 詳細', 23 + 1 + 4),
        # URL のクエリ・断片は URL に含める
        ('https://example.com/a?x=1&y=2#top', 23),
    ])
    def test_URLの範囲(self, text, expected):
        """URL は ASCII の URL に使える文字だけで、末尾の句読点・かっこと、直後の日本語は別に数える。"""
        assert V.x_weighted_length(text) == expected

    @staticmethod
    def _x_item(k: int) -> dict:
        """X の案を、本文「{{event:E1:url}}。」+「あ」× k、ハッシュタグ 1 つ（植物）で作る。

        投稿の全文の重みは、URL 23 +「。」2 + 2k + 空行 2 +「#植物」5 = 32 + 2k。

        Args:
            k: 「あ」の数

        Returns:
            案（dict）
        """
        # 1. 既定の X の案を写して、本文を差し替える（ハッシュタグは既定の ['植物']）
        # 変数の内容: item: X の案。
        item = copy.deepcopy(sns_items()[1])
        item['body'] = '{{event:E1:url}}。' + 'あ' * k
        return item

    def test_差し込んだURLの直後の句読点と日本語も数えて280で切る(self):
        """差し込んだ URL の直後に句読点・日本語が続いても、それらを数える。ちょうど 280 は通り、282 は捨てる。"""
        # 1. 280 ちょうど（k = 124）は通り、全文の重みも 280
        v = _check(self._x_item(124))
        assert v.body.startswith('https://') and V.x_weighted_length(V.compose_post(v.body, v.hashtags)) == 280
        # 2. 「あ」を 1 つ増やすと 282 になり、上限を超えて捨てる
        #    （以前の https?://\S+ では URL の直後の「。あ…」まで URL に数え、30 で通っていた）
        assert _reason(self._x_item(125)) == 'too_long'


# ---------------------------------------------------------------------------
# 6. 空のブロックと、ブロックをまたぐ商標の語
# ---------------------------------------------------------------------------

class TestEmptyBlocksAndCrossBlock:
    """注記の取り除きで空になったブロックと、元から空のブロックの区別。"""

    @pytest.mark.parametrize('empty', ['', '   ', '\n'])
    def test_記事の元から空の見出しは拒否する(self, empty):
        """元から空（空文字・空白だけ）の見出しは、注記の取り除きで黙って消さず、article_blocks で捨てる。"""
        blocks = _base_blocks()
        blocks.insert(2, {'type': 'heading', 'value': empty})
        assert _reason(_article(blocks), BRAND) == 'article_blocks'

    def test_記事の元から空の段落は拒否する(self):
        """元から空白だけの段落も article_blocks で捨てる。"""
        blocks = _base_blocks()
        blocks.insert(2, {'type': 'text', 'value': '  '})
        assert _reason(_article(blocks), BRAND) == 'article_blocks'

    @pytest.mark.parametrize('empty', ['', '   '])
    def test_SNSの空のブロックは拒否する(self, empty):
        """SNS の案に空（空文字・空白だけ）のブロックがあれば、これまでどおり invalid_format で捨てる。"""
        item = _with_body('自生地の景色を鉢の中に表現しています。')
        item['blocks'] = [{'type': 'text', 'value': empty}]
        assert _reason(item, BRAND) == 'invalid_format'

    def test_注記だけのブロックは除いて1つだけ付け直す(self):
        """注記だけだったブロックは取り除いた結果として空になるので除き、注記は末尾に 1 つだけ付ける。"""
        blocks = _base_blocks()
        blocks.insert(2, {'type': 'text', 'value': NOTICE})
        blocks[0] = {'type': 'heading', 'value': 'ハビタットスタイルの景色'}
        v = _check(_article(blocks), BRAND)
        values = [b['value'] for b in V.body_to_blocks(v.body)]
        assert values.count(NOTICE) == 1 and values[-1] == NOTICE and len(values) == 5

    def test_段落をまたぐ商標の語にも注記を付ける(self):
        """段落の末尾「ハビタット」と次の段落の冒頭「スタイル」は、続けて読むと商標の語なので注記を付ける。"""
        blocks = [
            {'type': 'heading', 'value': '自生地の景色'},
            {'type': 'text', 'value': _long_text(340) + 'ハビタット'},
            {'type': 'text', 'value': 'スタイルの作品づくり。' + _long_text(340)},
        ]
        v = _check(_article(blocks), BRAND)
        assert V.body_to_blocks(v.body)[-1] == {'type': 'text', 'value': NOTICE}

    def test_見出しと段落をまたぐ商標の語にも注記を付ける(self):
        """見出しの末尾「ハビタット」と次の段落の冒頭「スタイル」でも注記を付ける。"""
        blocks = [
            {'type': 'heading', 'value': '景色とハビタット'},
            {'type': 'text', 'value': 'スタイルの作品づくり。' + _long_text(340)},
            {'type': 'heading', 'value': '作品づくり'},
            {'type': 'text', 'value': _long_text(340)},
        ]
        v = _check(_article(blocks), BRAND)
        assert v.body.endswith(f'\n\n{NOTICE}')

    def test_SNSの段落をまたぐ商標の語にも注記を付ける(self):
        """SNS の本文で空行をまたいでも、商標の語として注記を付ける。"""
        v = _check(_with_body('景色とハビタット\n\nスタイルの作品です。'), BRAND)
        assert v.body.endswith(f'\n\n{NOTICE}')
