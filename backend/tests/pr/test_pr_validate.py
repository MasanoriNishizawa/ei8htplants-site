"""広報部エージェントの検査（validate.py）のテスト。

断定語・数字・URL・メール・禁止語・差し込み記法・文字数・ブランド別（HUE）・商標・記事のブロックを確かめる。
DB・Gemini には接続しない（材料は FakeDB から集める）。
"""
import copy
import json
from datetime import date

import pytest

from app.services.pr import materials as M
from app.services.pr import validate as V
from app.services.pr.runner import build_article_content
from tests.pr._fakes import FakeDB, article_item, material_tables, sns_items, use_db

# 変数の内容: TODAY: テストの「今日」（木曜。記事の日ではない）。
TODAY = date(2026, 12, 17)
# 変数の内容: ALL_CHANNELS: 4 チャンネルすべてを作るよう指定したときの一覧。
ALL_CHANNELS = ['instagram', 'x', 'threads', 'article']


def _ctx(brand: str = 'ei8htplants'):
    """そのブランドの、資料に入れた材料と書いてよい数字を作る。

    Args:
        brand: ブランドのキー

    Returns:
        (refs, numbers)
    """
    # 1. FakeDB から材料を集め、資料を作る
    with use_db(FakeDB(material_tables())):
        ms = M.collect_materials(TODAY)
    mats = M.materials_for_brand(ms, brand)
    payload = M.build_brand_payload(ms, brand, mats)
    return M.visible_refs(payload, mats), V.allowed_numbers(payload)


def _check(item: dict, brand: str = 'ei8htplants'):
    """1 件を検査する。

    Args:
        item: 案
        brand: ブランドのキー

    Returns:
        ValidatedProposal（通らなければ Discard を投げる）
    """
    # 1. 材料を作って検査する
    refs, numbers = _ctx(brand)
    return V.validate_proposal(item, brand, refs, numbers)


def _reason(item: dict, brand: str = 'ei8htplants') -> str:
    """捨てた理由の種類を返す（通ったらテストを失敗にする）。

    Args:
        item: 案
        brand: ブランドのキー

    Returns:
        理由の種類
    """
    # 1. Discard の理由を取り出す
    with pytest.raises(V.Discard) as exc:
        _check(item, brand)
    return exc.value.reason


def _with_body(text: str, channel_index: int = 2) -> dict:
    """本文だけ差し替えた案を作る（既定は Threads）。

    Args:
        text: 本文
        channel_index: sns_items の何番目を使うか

    Returns:
        案
    """
    # 1. 写しを作って本文を差し替える
    item = copy.deepcopy(sns_items()[channel_index])
    item['body'] = text
    return item


class TestPass:
    """検査に通る案。"""

    def test_SNSの3件が通り差し込み記法が実際の値になる(self):
        """差し込み記法がイベントの名前・日付・会場に置き換わり、source_refs に材料の type と id が入る。"""
        v = _check(sns_items()[0])
        assert '{{' not in v.body
        assert '冬のマーケット' in v.body and '12月20日(日)〜12月21日(月)' in v.body and '代々木公園' in v.body
        assert v.source_refs == [{'type': 'event', 'id': 'ev-1'}]
        assert v.topic_key == 'winter-market'

    def test_記事が通り本文が見出しと段落のテキストになる(self):
        """記事はブロックを「## 見出し」と段落を空行で区切ったテキストにする。"""
        v = _check(article_item())
        assert v.body.startswith('## 冬の植物を眺める\n\n')
        assert V.body_to_blocks(v.body)[0] == {'type': 'heading', 'value': '冬の植物を眺める'}

    def test_ブランド名のei8htの8は数字として数えない(self):
        """自社のブランド名の綴りに含まれる 8 で捨てない。"""
        v = _check(_with_body('ei8ht plants の植物を、冬の窓辺でどうぞ。'))
        assert 'ei8ht' in v.body

    def test_暦の数字は書いてよい(self):
        """資料の calendar の値（12 月）は AI が書いてもよい。"""
        assert _check(_with_body('12月の植物の楽しみ方をご紹介します。'))


class TestDiscard:
    """検査で捨てる案。"""

    @pytest.mark.parametrize('phrase', ['必ず', '絶対', '100%', '１００％', '完売間近', '治る', '健康に良い', '残りわずか', '日本一'])
    def test_断定や誇大や効能の表現(self, phrase):
        """断定・誇大・効能の語（全角の 100％ も）を含む案は捨てる。"""
        assert _reason(_with_body(f'冬の植物は{phrase}おすすめです。')) in ('banned_phrase', 'unknown_number')

    @pytest.mark.parametrize('text', ['水やりは不要です。', '水やりは毎週がおすすめ。', '絶対に枯れない植物です。', '誰でも簡単に育ちます。'])
    def test_育て方や水やりの断定(self, text):
        """水やりの頻度・不要・枯れない・誰でも簡単は捨てる。"""
        assert _reason(_with_body(text)) in ('cultivation_claim', 'banned_phrase')

    def test_材料に無い数字(self):
        """材料に無い数字（価格を AI が書いた）は捨てる。"""
        assert _reason(_with_body('今なら9999円でお届けします。')) == 'unknown_number'

    def test_漢数字の数量(self):
        """漢数字の数量（三点）は捨てる。"""
        assert _reason(_with_body('入荷は三点だけです。')) == 'unknown_number'

    @pytest.mark.parametrize('text', ['詳しくは https://example.com へ', 'www.example.jp をご覧ください', 'example.com で販売中'])
    def test_URL(self, text):
        """AI が書いた URL・ドメインは捨てる（URL は差し込み記法だけ）。"""
        assert _reason(_with_body(text)) == 'url'

    @pytest.mark.parametrize('text', ['お問い合わせは info@example.org まで', '@someone さんの投稿', '電話は03-1234-5678'])
    def test_メールや電話番号や言及(self, text):
        """メール・@ の言及・電話番号は捨てる。"""
        assert _reason(_with_body(text)) in ('contact', 'url', 'unknown_number')

    def test_資料に無い記号の差し込み記法(self):
        """資料に無い記号（E9）を使った案は捨てる。"""
        assert _reason(_with_body('{{event:E9:name}}に出店します。')) == 'unknown_ref'

    def test_種類と記号が合わない差し込み記法(self):
        """商品の記号（P1）を event として使った案は捨てる。"""
        assert _reason(_with_body('{{event:P1:name}}に出店します。')) == 'unknown_ref'

    def test_項目が無い差し込み記法(self):
        """イベントに無い項目（price）は捨てる。"""
        assert _reason(_with_body('{{event:E1:price}}です。')) == 'unknown_ref'

    def test_壊れた差し込み記法(self):
        """閉じていない差し込み記法は捨てる。"""
        assert _reason(_with_body('{{event:E1:name に出店します。')) == 'bad_placeholder'

    def test_source_refsに資料に無い記号(self):
        """source_refs に資料に無い記号があれば捨てる。"""
        item = _with_body('冬の窓辺の植物です。')
        item['source_refs'] = ['Z1']
        assert _reason(item) == 'unknown_ref'

    @pytest.mark.parametrize('text', ['株式会社〇〇さんとの企画です。', '作家の器に植えました。', 'Amazonでも人気です。'])
    def test_他社や作家への言及(self, text):
        """他社・作家・他の販売先への言及は捨てる。"""
        assert _reason(_with_body(text)) == 'third_party'

    def test_商標の表記(self):
        """「ハビタットスタイル」は ® の有無にかかわらず通し、本文の末尾に商標の注記を足す（権利者の許可に合わせた仕様）。"""
        for text in ('ハビタットスタイルの作品です。', 'ハビタットスタイル®の作品です。'):
            body = _check(_with_body(text), 'habitat-oides').body
            assert body == f'{text}\n\n{V.TRADEMARK_NOTICE}'

    def test_商標の語をハッシュタグに使わない(self):
        """ハッシュタグに「ハビタットスタイル」を使った案は捨てる。"""
        item = _with_body('自生地の景色を鉢の中に。')
        item['hashtags'] = ['ハビタットスタイル']
        assert _reason(item, 'habitat-oides') == 'trademark'

    def test_題とハッシュタグにも同じ検査をする(self):
        """題・ハッシュタグの断定語も捨てる。"""
        item = _with_body('冬の窓辺の植物です。')
        item['title'] = '必ず育つ植物'
        assert _reason(item) == 'banned_phrase'
        item = _with_body('冬の窓辺の植物です。')
        item['hashtags'] = ['日本一']
        assert _reason(item) == 'banned_phrase'

    def test_絵文字とMarkdown(self):
        """絵文字・Markdown の強調は捨てる。"""
        assert _reason(_with_body('冬の植物です\U0001F331')) == 'style'
        assert _reason(_with_body('**冬**の植物です。')) == 'style'

    def test_余分なフィールド(self):
        """AI の出力に余分なフィールドがあれば捨てる。"""
        item = _with_body('冬の植物です。')
        item['publish'] = True
        assert _reason(item) == 'invalid_format'

    def test_SNSにブロックがある(self):
        """SNS の案にブロックがあれば捨てる。"""
        item = _with_body('冬の植物です。')
        item['blocks'] = [{'type': 'text', 'value': 'x'}]
        assert _reason(item) == 'invalid_format'


class TestLength:
    """チャンネルごとの文字数とハッシュタグの数。"""

    def test_Xの重み付きの数え方(self):
        """日本語は 1 字 2、英数字は 1、URL は 23 と数える。"""
        assert V.x_weighted_length('あいう') == 6
        assert V.x_weighted_length('abc') == 3
        assert V.x_weighted_length('https://example.com/very/long/path') == 23

    def test_Xは280を超えたら捨てる(self):
        """全角 141 字相当（282）は捨て、140 字相当（280）は通す。"""
        item = copy.deepcopy(sns_items()[1])
        item['hashtags'] = []
        item['body'] = 'あ' * 141
        assert _reason(item) == 'too_long'
        item['body'] = 'あ' * 140
        assert _check(item)

    def test_Threadsは500文字まで(self):
        """Threads は 501 文字で捨てる。"""
        assert _reason(_with_body('あ' * 501)) == 'too_long'

    def test_Instagramは2200文字まで(self):
        """Instagram は 2201 文字で捨てる（本文だけで超える）。"""
        item = copy.deepcopy(sns_items()[0])
        item['body'] = 'あ' * 2201
        assert _reason(item) == 'too_long'

    def test_Instagramのハッシュタグは3から8個(self):
        """Instagram のハッシュタグが 2 個・9 個なら捨てる。"""
        item = copy.deepcopy(sns_items()[0])
        item['hashtags'] = ['植物', '冬']
        assert _reason(item) == 'hashtag'
        item['hashtags'] = [f'植物{c}' for c in 'あいうえおかきくけ']
        assert _reason(item) == 'hashtag'

    def test_ハッシュタグの先頭の井桁は取り除く(self):
        """#付きのハッシュタグは # を除いて保存する。"""
        item = copy.deepcopy(sns_items()[0])
        item['hashtags'] = ['#植物', '＃冬', '観葉植物']
        assert _check(item).hashtags == ['植物', '冬', '観葉植物']

    def test_記事が短すぎる(self):
        """本文が 600 文字に足りない記事は捨てる。"""
        item = article_item()
        item['blocks'] = [{'type': 'heading', 'value': '見出し'}, {'type': 'text', 'value': '短い段落です。'}]
        assert _reason(item) == 'too_short'

    def test_記事のブロックに画像は使えない(self):
        """画像のブロックは形の検査で捨てる。"""
        item = article_item()
        item['blocks'].append({'type': 'image', 'value': 'x'})
        assert _reason(item) == 'invalid_format'


class TestHue:
    """HUE の書き方。"""

    def test_葉の見た目を主役にする語は捨てる(self):
        """HUE で「葉色」「カラーリーフ」を使った案は捨てる。"""
        assert _reason(_with_body('陶器の鉢に、葉色の美しい植物を。'), 'hue') == 'hue_forbidden'
        assert _reason(_with_body('暮らしにカラーリーフを。'), 'hue') == 'hue_forbidden'

    def test_暮らしや陶器や鉢が無ければ捨てる(self):
        """HUE の主題の語が無い案は捨てる。"""
        assert _reason(_with_body('冬の窓辺で植物を眺める時間。'), 'hue') == 'hue_theme'

    def test_他のブランドでは葉色を禁止しない(self):
        """ei8ht plants では葉色の語で捨てない。"""
        assert _check(_with_body('葉色の変化を楽しむ冬です。'), 'ei8htplants')


class TestValidateAll:
    """1 ブランド分の検査。"""

    def test_指定外のチャンネルと2件目は捨てる(self):
        """記事を指定していない日に記事の案、同じチャンネルの 2 件目は捨てて数える。"""
        refs, numbers = _ctx()
        items = sns_items() + [article_item(), sns_items()[0]]
        ok, reasons = V.validate_all(items, 'ei8htplants', refs, numbers, ['instagram', 'x', 'threads'])
        assert [p.channel for p in ok] == ['instagram', 'x', 'threads']
        assert reasons == {'unexpected_channel': 2}

    def test_応答の外側の形(self):
        """{'proposals': [...]} 以外の応答は ValueError（そのブランドは失敗）。"""
        with pytest.raises(ValueError):
            V.parse_response('not json')
        with pytest.raises(ValueError):
            V.parse_response(json.dumps({'proposals': [], 'extra': 1}))
        assert V.parse_response(json.dumps({'proposals': []})) == []


class TestArticleContent:
    """記事の本文（BlockEditor の JSON）。"""

    def test_見出しと段落だけのJSON文字列を1度だけ作る(self):
        """本文のテキストを [{'type','value'}] の JSON 文字列にする（二重の JSON にしない・余分なフィールドなし）。"""
        content = build_article_content('冬の記事', '## 見出し\n\n段落の文です。\n2 行目です。\n\n## 次の見出し\n\n次の段落。')
        blocks = json.loads(content)
        assert isinstance(blocks, list)
        assert blocks == [
            {'type': 'heading', 'value': '見出し'},
            {'type': 'text', 'value': '段落の文です。\n2 行目です。'},
            {'type': 'heading', 'value': '次の見出し'},
            {'type': 'text', 'value': '次の段落。'},
        ]

    def test_段落の無い本文は記事にしない(self):
        """見出しだけの本文は PrInvalidArticle。"""
        from app.services.pr.runner import PrInvalidArticle
        with pytest.raises(PrInvalidArticle):
            build_article_content('冬の記事', '## 見出しだけ\n\n## もう 1 つ')

    def test_編集の検査(self):
        """X の編集で 280 を超える本文・多すぎるハッシュタグはエラーの説明を返す。"""
        assert V.check_edit('x', '題', 'あ' * 141, [])[1]
        assert V.check_edit('x', '題', 'あ', ['a', 'b', 'c'])[1]
        assert V.check_edit('x', '題', 'あ', ['#a'])[0] == ['a']
        assert V.check_edit('article', '題', '段落だけ', [])[1]
        assert V.check_edit('article', '題', '## 見出し\n\n段落', [])[1] is None


class TestReviewHoles:
    """レビューで見つかった抜け穴（日本語に挟まれたドメイン・短縮 URL・数量・ひらがなの断定・分断・商標の中黒・取扱店名）。"""

    @pytest.mark.parametrize('text', ['詳しくはexample.comへ', 'shop.example.jpで販売中', 'bit.ly/abc から', 'lin.ee/xyz で登録',
                                      'example.tokyo をご覧ください', 'ｅｘａｍｐｌｅ．ｃｏｍ へ', 'example . com へ'])
    def test_日本語に挟まれたドメインと短縮URL(self, text):
        """TLD を一覧にせず、英数字.英字 2 文字以上を URL として捨てる（全角・空白の分断も）。"""
        assert _reason(_with_body(text)) == 'url'

    def test_ブランド名やNoは誤ってURLにしない(self):
        """「ei8ht plants」は URL として捨てない。"""
        assert _check(_with_body('ei8ht plants の冬の植物です。'))

    @pytest.mark.parametrize('text', ['残り3点です。', '5株のみの入荷です。', '残り12点です。', '三本セットでどうぞ。', '五鉢だけの入荷です。',
                                      '二十日に開催します。', '入荷は七つです。'])
    def test_数量と日付の数字(self, text):
        """算用数字・漢数字の数量、漢数字の日付は捨てる（今日の月の 12 でも、点が続けば捨てる）。"""
        assert _reason(_with_body(text)) == 'unknown_number'

    def test_日数や祝日の月日は書いてよい数字にしない(self):
        """近い祝日・行事の月日、開始までの日数、過去の話題の日付は許す数字に入らない（今日の年月日と名前だけ）。"""
        refs, numbers = _ctx()
        assert {'2026', '12', '17'} <= numbers
        assert '3' not in numbers and '25' not in numbers and '24' not in numbers

    def test_例外の言い回しは数量にしない(self):
        """「一鉢」「一つひとつ」「一人暮らし」は漢数字の数量として捨てない。"""
        assert _check(_with_body('陶器の鉢に仕立てた一鉢を、一人暮らしの部屋に。一つひとつ仕立てています。'), 'hue')

    @pytest.mark.parametrize('text', ['ぜったいおすすめです。', 'かならず気に入ります。', '必 ず気に入ります。', '早い者勝ちです。',
                                      '残りあと少しです。', '売り切れ御免です。', 'ナンバー1の人気です。', 'No1の人気です。', 'ラストの入荷です。'])
    def test_ひらがなの断定と煽りと分断(self, text):
        """ひらがなの断定・煽り・空白での分断・ナンバー1 は捨てる。"""
        assert _reason(_with_body(text)) == 'banned_phrase'

    def test_イラストはラストとして捨てない(self):
        """「イラスト」は煽りの「ラスト」として捨てない。"""
        assert _check(_with_body('イラストのような姿の植物です。'))

    def test_差し込み記法で禁止語を分断しても捨てる(self):
        """「必{{event:E1:name}}ず」は差し込み記法を空文字にした「必ず」で捨てる。"""
        assert _reason(_with_body('必{{event:E1:name}}ず来てください。')) == 'banned_phrase'

    @pytest.mark.parametrize('text', ['ハビタット・スタイルの作品です。', 'ハビタット スタイルの作品です。', 'ハビタット･スタイルの作品です。'])
    def test_商標の中黒や空白(self, text):
        """中黒・空白をはさんだ「ハビタット・スタイル」も商標の語として見つけ、捨てずに末尾へ注記を足す。"""
        assert _check(_with_body(text), 'habitat-oides').body.endswith(f'\n\n{V.TRADEMARK_NOTICE}')

    def test_商標の中黒でもRがあれば通す(self):
        """「ハビタット・スタイル®」も通し、注記を足す。"""
        assert _check(_with_body('ハビタット・スタイル®の作品です。'), 'habitat-oides').body.endswith(V.TRADEMARK_NOTICE)

    def test_資料の取扱店名は直接書いても他店として捨てない(self):
        """資料にある取扱店の名前に「株式会社」が入っていても捨てず、資料に無い会社名は捨てる。"""
        from app.services.pr import materials as Mm
        from tests.pr._fakes import STOCKIST
        tables = material_tables(stockists=[{**STOCKIST, 'name': '株式会社グリーン'}])
        with use_db(FakeDB(tables)):
            ms = Mm.collect_materials(TODAY)
        mats = Mm.materials_for_brand(ms, 'ei8htplants')
        payload = Mm.build_brand_payload(ms, 'ei8htplants', mats)
        refs, numbers = Mm.visible_refs(payload, mats), V.allowed_numbers(payload)
        assert V.validate_proposal(_with_body('株式会社グリーンでもお取り扱いがあります。'), 'ei8htplants', refs, numbers)
        assert V.validate_proposal(_with_body('{{stockist:S1:name}}でお取り扱いがあります。'), 'ei8htplants', refs, numbers)
        with pytest.raises(V.Discard) as e:
            V.validate_proposal(_with_body('株式会社ブルーでもお取り扱いがあります。'), 'ei8htplants', refs, numbers)
        assert e.value.reason == 'third_party'

    def test_固定文は資料の取扱店だけ紹介してよいと書く(self):
        """システム指示は「資料に無い他店」を禁止し、資料の取扱店は紹介してよいと書く（矛盾しない）。"""
        from app.services.pr.prompts import SYSTEM_INSTRUCTION
        assert '資料に無い他社・他店' in SYSTEM_INSTRUCTION
        assert '{{stockist:記号:name}}' in SYSTEM_INSTRUCTION
