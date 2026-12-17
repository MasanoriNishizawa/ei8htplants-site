"""広報部エージェントの手直し（2026-12-17）の回帰テスト。

1. 商標の注記: 本文に「ハビタットスタイル」「HABITATSTYLE」がある案は捨てず、サーバーが末尾に注記を足す。
   二重に足さない・足したあとの文字数で上限を確かめる（X は超えて捨てる）・記事は注記の段落ブロックを足す
2. 記事だけ（articles_only）: 選んだブランドごとに記事の案だけを作る。呼び出しは 1 ブランド 1 回、予算・冪等は同じ
3. 記事の指示文: 記事の長さの目安（字数・見出しの数）をプロンプトに書き、検査の下限（600 字）は変えない
4. 再試行の前の待ち: 5xx のあと 2〜4 秒（ジッター付き）待ってから 1 回だけ再試行。費用は呼び出し 1 回ごとに 1 回と数える

本番・外部には接続しない（Supabase は FakeDB・模擬の DB 関数、Gemini は差し替え、待ちは conftest で差し替え）。
"""
import copy
import json
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.auth import require_admin
from app.main import app
from app.services.pr import constants as C
from app.services.pr import gemini_client as G
from app.services.pr import prompts as P
from app.services.pr import runner as R
from app.services.pr import validate as V
from tests.pr._fakes import article_item, gemini_text, sns_items
from tests.pr.test_pr_runner import TODAY, FakeRpc, _brand_of, _ok_response, _run
from tests.pr.test_pr_validate import _check, _reason, _with_body

# 変数の内容: NOTICE: 商標の注記（サーバーが足す固定文）、client: テスト用の API クライアント。
NOTICE = C.TRADEMARK_NOTICE
client = TestClient(app)


def _article(blocks: list[dict], title: str = '自生地の景色を鉢の中に') -> dict:
    """記事の案を、ブロックを差し替えて作る。

    Args:
        blocks: [{'type', 'value'}]
        title: 記事のタイトル

    Returns:
        案
    """
    # 1. 既定の記事の案を写して差し替える
    item = copy.deepcopy(article_item('habitat-oides'))
    item['blocks'] = blocks
    item['title'] = title
    return item


def _long_text(n: int) -> str:
    """検査に引っかからない語だけで、ちょうど n 文字の段落を作る。

    Args:
        n: 文字数

    Returns:
        段落の文
    """
    # 1. 禁止語・数字を含まない文を繰り返して切る
    # 変数の内容: unit: 繰り返す文（禁止語・数字・商標の語を含まない）。
    unit = '植物が自生地で育つ景色を思い浮かべながら、鉢の中に小さな風景を作っていく時間を楽しんでいます。'
    return (unit * (n // len(unit) + 1))[:n]


# ---------------------------------------------------------------------------
# 1. 商標の注記
# ---------------------------------------------------------------------------

class TestTrademarkNoticeSns:
    """SNS の本文への注記。"""

    @pytest.mark.parametrize('word', ['ハビタットスタイル', 'ハビタット・スタイル', 'HABITATSTYLE', 'Habitat Style',
                                      'ＨＡＢＩＴＡＴＳＴＹＬＥ', 'ﾊﾋﾞﾀｯﾄｽﾀｲﾙ', 'ハビタットスタイル®'])
    def test_商標の語の揺れでも注記が付く(self, word):
        """空白・中黒・全角半角・大文字小文字・® の揺れがあっても、本文の末尾（空行のあと）に注記が 1 回付く。"""
        body = f'{word}の作品を展示しています。'
        v = _check(_with_body(body), 'habitat-oides')
        assert v.body == f'{body}\n\n{NOTICE}'

    def test_商標の語が無ければ注記は付かない(self):
        """商標の語が無い本文には注記を付けない。"""
        v = _check(_with_body('自生地の景色を鉢の中に表現しています。'), 'habitat-oides')
        assert NOTICE not in v.body

    def test_AIが書いた注記は二重にならない(self):
        """AI が注記と同じ文を書いていても、注記は 1 回だけ（権利者の名前で third_party として捨てない）。"""
        body = f'ハビタットスタイルの作品です。\n\n{NOTICE}'
        v = _check(_with_body(body), 'habitat-oides')
        assert v.body.count(NOTICE) == 1 and v.body == f'ハビタットスタイルの作品です。\n\n{NOTICE}'

    def test_全角かっこの注記も二重にならない(self):
        """全角のかっこ・感嘆符で書いた注記の段落も同じ注記とみなして除き、正しい注記を 1 回だけ付ける。"""
        variant = '※「HABITATSTYLE / ハビタットスタイル」は Shabomaniac！（およびTHE SUCCULENTIST）の登録商標です。'
        v = _check(_with_body(f'ハビタットスタイルの作品です。\n\n{variant}'), 'habitat-oides')
        assert v.body == f'ハビタットスタイルの作品です。\n\n{NOTICE}'

    def test_権利者の名前を自分の言葉で書いたら捨てる(self):
        """注記以外の文で権利者の名前に触れる案は、これまでどおり third_party で捨てる（許可は注記の文だけ）。"""
        assert _reason(_with_body('ハビタットスタイルはShabomaniac!の登録商標です。'), 'habitat-oides') == 'third_party'

    def test_ハッシュタグの商標は今までどおり捨てる(self):
        """ハッシュタグでの商標の語は注記を付けても通さない（trademark）。"""
        item = _with_body('ハビタットスタイルの作品です。')
        item['hashtags'] = ['HabitatStyle']
        assert _reason(item, 'habitat-oides') == 'trademark'

    def test_SNSの題だけに商標があっても注記は付けない(self):
        """SNS の題は管理者の見分け用で投稿しないので、題だけに商標の語があっても本文に注記は付けない。"""
        item = _with_body('自生地の景色を鉢の中に表現しています。')
        item['title'] = 'ハビタットスタイルの話'
        assert NOTICE not in _check(item, 'habitat-oides').body

    def test_差し込んだ名前に商標があっても注記が付く(self):
        """差し込み記法で入った材料の名前（例: イベント名）に商標の語があっても、実際に載る本文なので注記を付ける。"""
        from tests.pr._fakes import EVENT_PUBLIC, FakeDB, material_tables, use_db
        from app.services.pr import materials as M
        ev = {**EVENT_PUBLIC, 'name': 'ハビタットスタイル展', 'brands': ['Habitat Oides']}
        with use_db(FakeDB(material_tables(events=[ev]))):
            ms = M.collect_materials(TODAY)
        mats = M.materials_for_brand(ms, 'habitat-oides')
        payload = M.build_brand_payload(ms, 'habitat-oides', mats)
        refs, numbers = M.visible_refs(payload, mats), V.allowed_numbers(payload)
        ref = next(k for k, m in refs.items() if m.type == 'event')
        v = V.validate_proposal(_with_body(f'{{{{event:{ref}:name}}}}に出展します。'), 'habitat-oides', refs, numbers)
        assert v.body.endswith(f'\n\n{NOTICE}')

    def test_根拠と画像案には注記を付けない(self):
        """根拠・画像案（管理者向け）には注記を付けない。"""
        item = _with_body('ハビタットスタイルの作品です。')
        item['rationale'] = 'ハビタットスタイルの話題が少ないため。'
        item['image_idea'] = 'ハビタットスタイルの作品の写真。'
        v = _check(item, 'habitat-oides')
        assert NOTICE not in v.rationale and NOTICE not in v.image_idea

    def test_Xは注記を足して上限を超えたら捨てる(self):
        """X は注記を足したあとの重み付きの文字数（280）で確かめる。超えたら too_long。同じ長さで商標が無ければ通る。"""
        filler = '鉢の中の小さな景色を眺める時間をお楽しみください。' * 4
        with_word = _with_body(f'ハビタットスタイル。{filler}', channel_index=1)
        without_word = _with_body(f'ハビタットの景色。{filler}', channel_index=1)
        # 前提: 注記が無ければ上限に収まる長さ
        assert V.x_weighted_length(V.compose_post(without_word['body'], ['植物'])) <= C.X_MAX_WEIGHTED
        assert _check(without_word, 'habitat-oides')
        assert _reason(with_word, 'habitat-oides') == 'too_long'

    def test_Xでも短ければ注記つきで通る(self):
        """X でも本文が短ければ、注記を足しても 280 に収まり、通る。"""
        v = _check(_with_body('ハビタットスタイルの作品です。', channel_index=1), 'habitat-oides')
        assert v.body.endswith(NOTICE)
        assert V.x_weighted_length(V.compose_post(v.body, v.hashtags)) <= C.X_MAX_WEIGHTED

    def test_Threadsも注記を足して500字を超えたら捨てる(self):
        """Threads は注記を足したあとの文字数で 500 を確かめる。"""
        body = 'ハビタットスタイル。' + _long_text(C.THREADS_MAX_CHARS - 10 - 20)
        assert len(body) <= C.THREADS_MAX_CHARS
        assert _reason(_with_body(body), 'habitat-oides') == 'too_long'

    def test_Instagramは注記がハッシュタグの前に入る(self):
        """Instagram の投稿の全文では、注記が本文の末尾（ハッシュタグの前）に入る。"""
        item = _with_body('ハビタットスタイルの作品です。', channel_index=0)
        item['source_refs'] = []
        v = _check(item, 'habitat-oides')
        full = V.compose_post(v.body, v.hashtags)
        assert full.index(NOTICE) < full.index('#')


class TestTrademarkNoticeArticle:
    """記事への注記の段落ブロック。"""

    def _blocks(self, first: str = 'ハビタットスタイルの楽しみ') -> list[dict]:
        """下限を満たす記事のブロック（見出し 2 つと段落 2 つ）を作る。

        Args:
            first: 1 つ目の見出し

        Returns:
            ブロック
        """
        # 1. 段落は 350 字ずつ（合計 700 字台）
        return [
            {'type': 'heading', 'value': first}, {'type': 'text', 'value': _long_text(350)},
            {'type': 'heading', 'value': '作品づくり'}, {'type': 'text', 'value': _long_text(350)},
        ]

    def test_注記の段落ブロックが末尾に1つ付きブロック往復も通る(self):
        """本文に商標の語があれば、注記の段落ブロックを末尾に 1 つ足す。保存の本文をブロックに戻しても同じ形。"""
        v = _check(_article(self._blocks()), 'habitat-oides')
        blocks = V.body_to_blocks(v.body)
        assert blocks[-1] == {'type': 'text', 'value': NOTICE}
        assert [b['value'] for b in blocks].count(NOTICE) == 1
        assert v.body.endswith(f'\n\n{NOTICE}')
        # 下書き化（記事の本文の JSON）でも、注記が最後の段落ブロックとして残る
        content = json.loads(R.build_article_content(v.title, v.body))
        assert content[-1] == {'type': 'text', 'value': NOTICE}

    def test_題だけに商標があっても注記が付く(self):
        """記事のタイトルは公開されるので、タイトルだけに商標の語があっても注記を足す。"""
        v = _check(_article(self._blocks('自生地の景色'), title='ハビタットスタイルの楽しみ方'), 'habitat-oides')
        assert V.body_to_blocks(v.body)[-1] == {'type': 'text', 'value': NOTICE}

    def test_商標が無ければ注記ブロックは付かない(self):
        """題にも本文にも商標の語が無ければ、注記は足さない。"""
        v = _check(_article(self._blocks('自生地の景色')), 'habitat-oides')
        assert NOTICE not in v.body

    def test_AIが書いた注記ブロックは二重にならない(self):
        """AI が注記のブロックを書いていても、取り除いてから 1 つだけ足す。"""
        v = _check(_article(self._blocks() + [{'type': 'text', 'value': NOTICE}]), 'habitat-oides')
        assert [b['value'] for b in V.body_to_blocks(v.body)].count(NOTICE) == 1

    def test_注記で上限を超えたら捨てる(self):
        """注記を足す前は 1800 字に収まっても、足したあと超えれば too_long で捨てる。"""
        blocks = [{'type': 'heading', 'value': 'ハビタットスタイル'}] + \
            [{'type': 'text', 'value': _long_text(596)} for _ in range(3)]
        assert sum(len(b['value']) for b in blocks) <= C.ARTICLE_BODY_MAX_CHARS
        assert _reason(_article(blocks), 'habitat-oides') == 'too_long'

    def test_注記の分で下限に届かせない(self):
        """下限（600 字）は注記を足す前の中身で確かめる（注記を足すと届く長さでも too_short）。"""
        blocks = [{'type': 'heading', 'value': 'ハビタットスタイル'}, {'type': 'text', 'value': _long_text(560)}]
        assert sum(len(b['value']) for b in blocks) + len(NOTICE) >= C.ARTICLE_BODY_MIN_CHARS
        assert _reason(_article(blocks), 'habitat-oides') == 'too_short'

    def test_ブロックの数が上限なら注記を足すと捨てる(self):
        """ブロックが 20 個ちょうどの記事に注記を足すと 21 個になり、article_blocks で捨てる。"""
        blocks = [{'type': 'heading', 'value': 'ハビタットスタイル'}] + \
            [{'type': 'text', 'value': _long_text(40)} for _ in range(C.ARTICLE_BLOCKS_MAX - 1)]
        assert _reason(_article(blocks), 'habitat-oides') == 'article_blocks'


# ---------------------------------------------------------------------------
# 2. 記事だけ（articles_only）
# ---------------------------------------------------------------------------

class TestArticlesOnlyRunner:
    """runner の記事だけの生成。"""

    def test_記事の案だけを保存し呼び出しは1ブランド1回(self):
        """記事だけのときは task.channels が ['article'] で、SNS の案は返ってきても捨て、記事だけを保存する。"""
        # 変数の内容: rpc: 模擬の DB 関数（予約・記録・保存を覚える）、users: Gemini に渡した資料（呼ばれた順）。
        rpc = FakeRpc()
        users: list[str] = []

        def gen(key, model, system, user):
            """模擬の Gemini。SNS の 3 件と記事の 1 件を返す（記事だけのときは、指定外の SNS は捨てられるはず）。

            Args:
                key: Gemini の API キー（テストでは使わない）
                model: モデル名（テストでは使わない）
                system: システム指示（テストでは使わない）
                user: 資料と作業の指定（JSON の文字列。ブランドとチャンネルを読み取る）

            Returns:
                GeminiResult（そのブランドの SNS 3 件 + 記事 1 件の JSON、トークン数は固定の 10 と 5）
            """
            # 1. 渡された資料を記録し、資料からブランドを読み取る
            # 変数の内容: b: 資料のブランドのキー。
            users.append(user)
            b = _brand_of(user)
            # 2. そのブランドの SNS 3 件と記事 1 件を返す
            return G.GeminiResult(text=gemini_text(sns_items(b) + [article_item(b)]), input_tokens=10, output_tokens=5)

        result, _ = _run(rpc, gen, kind='manual', request_id='44444444-4444-4444-4444-444444444444',
                         brands=['hue', 'ei8htplants'], articles_only=True)
        assert result['status'] == 'succeeded'
        assert len(users) == 2 and len(rpc.usage) == 2
        assert rpc.finish_calls[0]['p_stats']['gemini_calls'] == 2
        assert all('"channels": ["article"]' in u for u in users)
        assert {p['channel'] for p in rpc.saved} == {'article'} and len(rpc.saved) == 2
        assert result['discard_reasons'] == {'unexpected_channel': 6}

    def test_include_articleがfalseでも記事を作る(self):
        """articles_only のときは include_article を見ない（false でも記事を作る）。"""
        # 変数の内容: rpc: 模擬の DB 関数、users: Gemini に渡した資料（呼ばれた順）。
        rpc = FakeRpc()
        users: list[str] = []

        def gen(key, model, system, user):
            """模擬の Gemini。そのブランドの記事の案 1 件だけを返す。

            Args:
                key: Gemini の API キー（テストでは使わない）
                model: モデル名（テストでは使わない）
                system: システム指示（テストでは使わない）
                user: 資料と作業の指定（JSON の文字列。ブランドとチャンネルを読み取る）

            Returns:
                GeminiResult（記事 1 件の JSON、トークン数は 1 と 1）
            """
            # 1. 渡された資料を記録し、資料のブランドの記事を 1 件返す
            users.append(user)
            return G.GeminiResult(text=gemini_text([article_item(_brand_of(user))]), input_tokens=1, output_tokens=1)

        result, _ = _run(rpc, gen, kind='manual', request_id='55555555-5555-5555-5555-555555555555',
                         brands=['hue'], include_article=False, articles_only=True)
        assert result['status'] == 'succeeded' and [p['channel'] for p in rpc.saved] == ['article']
        assert '"channels": ["article"]' in users[0]

    def test_記事が捨てられたらそのブランドは失敗(self):
        """記事だけのとき記事が検査に通らなければ、通った案が 0 件なのでそのブランドは失敗（too_short を数える）。"""
        # 変数の内容: rpc: 模擬の DB 関数、short: 下限（600 字）に届かない HUE の記事の案（too_short で捨てられるはず）。
        #   _run に渡す lambda は、引数（API キー・モデル・システム指示・資料）を見ずに short だけを返す模擬の Gemini。
        rpc = FakeRpc()
        short = {**article_item('hue'), 'blocks': [{'type': 'heading', 'value': '暮らしと鉢'}, {'type': 'text', 'value': '陶器の鉢の話です。'}]}
        result, _ = _run(rpc, lambda k, m, s, u: G.GeminiResult(gemini_text([short]), 1, 1), kind='manual',
                         request_id='66666666-6666-6666-6666-666666666666', brands=['hue'], articles_only=True)
        assert result['status'] == 'failed' and result['discard_reasons'] == {'too_short': 1}

    def test_同じrequest_idの再送は数えない(self):
        """記事だけでも、同じ request_id の 2 回目は duplicate で Gemini を呼ばない。"""
        # 変数の内容: rpc: 模擬の DB 関数（1 回目の実行を覚えていて、2 回目は duplicate を返す）、rid: 2 回とも同じ request_id、
        #   ok: 資料（u）のブランドの記事を 1 件返す模擬の Gemini（引数は API キー・モデル・システム指示・資料）。
        rpc = FakeRpc()
        rid = '77777777-7777-7777-7777-777777777777'
        ok = lambda k, m, s, u: G.GeminiResult(gemini_text([article_item(_brand_of(u))]), 1, 1)  # noqa: E731
        _run(rpc, ok, kind='manual', request_id=rid, brands=['hue'], articles_only=True)
        # 2 回目: Gemini が呼ばれたら calls に 1 を足す（duplicate なら呼ばれず空のまま）
        # 変数の内容: calls: 2 回目の実行で Gemini が呼ばれた回数の記録。
        calls: list[int] = []
        result, _ = _run(rpc, lambda k, m, s, u: calls.append(1), kind='manual', request_id=rid,
                         brands=['hue'], articles_only=True)
        assert result['status'] == 'duplicate' and not calls

    def test_cronでは記事だけの指定は効かない(self):
        """kind が cron なら articles_only を渡しても SNS を作る（cron の経路は今までどおり）。"""
        # 変数の内容: rpc: 模擬の DB 関数、users: Gemini に渡した資料（呼ばれた順）。
        rpc = FakeRpc()
        users: list[str] = []

        def gen(key, model, system, user):
            """模擬の Gemini。そのブランドの検査に通る SNS の 3 件を返す。

            Args:
                key: Gemini の API キー（テストでは使わない）
                model: モデル名（テストでは使わない）
                system: システム指示（テストでは使わない）
                user: 資料と作業の指定（JSON の文字列。ブランドとチャンネルを読み取る）

            Returns:
                GeminiResult（_ok_response の SNS 3 件）
            """
            # 1. 渡された資料を記録し、資料のブランドの SNS を返す
            users.append(user)
            return _ok_response(_brand_of(user))

        result, _ = _run(rpc, gen, articles_only=True)
        assert result['status'] == 'succeeded'
        assert all('"channels": ["instagram", "x", "threads"]' in u for u in users)


class TestArticlesOnlyApi:
    """POST /api/pr/generate の articles_only。"""

    _RID = '88888888-8888-8888-8888-888888888888'

    @pytest.fixture(autouse=True)
    def _admin(self):
        """管理者としてログインしている扱いにする。

        Yields:
            なし
        """
        # 1. require_admin を差し替え、終わったら戻す
        app.dependency_overrides[require_admin] = lambda: {'id': 'admin-1', 'email': 'a@example.com', 'email_confirmed': True}
        yield
        app.dependency_overrides.pop(require_admin, None)

    @pytest.mark.parametrize('extra,expected', [({}, False), ({'articles_only': True}, True), ({'articles_only': False}, False)])
    def test_articles_onlyをrunnerに渡す(self, extra, expected):
        """articles_only は既定 false で、指定した値が run_generation に渡る。"""
        with patch('app.routes.pr.PR_GEMINI_API_KEY', 'k'), \
                patch('app.routes.pr.runner.run_generation', return_value={'status': 'succeeded', 'run_id': 'r1'}) as run:
            resp = client.post('/api/pr/generate', json={'request_id': self._RID, 'brands': ['hue'], **extra})
        assert resp.status_code == 200
        assert run.call_args.kwargs['articles_only'] is expected

    @pytest.mark.parametrize('value', [None, 'maybe', [], {'a': 1}])
    def test_真偽値でなければ422(self, value):
        """articles_only が真偽値として読めない値なら 422 で、生成しない。"""
        with patch('app.routes.pr.PR_GEMINI_API_KEY', 'k'), \
                patch('app.routes.pr.runner.run_generation') as run:
            resp = client.post('/api/pr/generate', json={'request_id': self._RID, 'articles_only': value})
        assert resp.status_code == 422 and not run.called


# ---------------------------------------------------------------------------
# 3. 記事の指示文
# ---------------------------------------------------------------------------

class TestArticlePrompt:
    """記事の長さの目安と、記事だけの作業の指定。"""

    def test_システム指示に記事の長さの目安がある(self):
        """目安の字数・見出しの数・下限が書かれ、目安は検査の範囲の内側にある。X で商標の言葉を使わないとも書く。"""
        s = P.SYSTEM_INSTRUCTION
        assert f'{C.ARTICLE_BODY_TARGET_MIN_CHARS}〜{C.ARTICLE_BODY_TARGET_MAX_CHARS} 文字を目安' in s
        assert f'{C.ARTICLE_HEADINGS_TARGET[0]}〜{C.ARTICLE_HEADINGS_TARGET[1]} 個' in s
        assert f'{C.ARTICLE_BODY_MIN_CHARS} 文字に満たない記事' in s
        assert C.ARTICLE_BODY_MIN_CHARS < C.ARTICLE_BODY_TARGET_MIN_CHARS < C.ARTICLE_BODY_TARGET_MAX_CHARS < C.ARTICLE_BODY_MAX_CHARS
        assert 'x の案では「ハビタットスタイル」「HABITATSTYLE」という商標の言葉を使わないでください' in s

    def test_検査の下限は600字のまま(self):
        """検査の下限は変えていない（599 字は too_short、600 字は通る）。"""
        assert C.ARTICLE_BODY_MIN_CHARS == 600
        with pytest.raises(V.Discard) as e:
            V.check_article_blocks([{'type': 'heading', 'value': 'あ'}, {'type': 'text', 'value': 'い' * 598}],
                                   min_chars=C.ARTICLE_BODY_MIN_CHARS, max_chars=C.ARTICLE_BODY_MAX_CHARS)
        assert e.value.reason == 'too_short'
        V.check_article_blocks([{'type': 'heading', 'value': 'あ'}, {'type': 'text', 'value': 'い' * 599}],
                               min_chars=C.ARTICLE_BODY_MIN_CHARS, max_chars=C.ARTICLE_BODY_MAX_CHARS)

    def test_記事だけの作業の指定(self):
        """articles_only なら channels は article だけで、記事だけを作る固定文を添える（include_article は見ない）。"""
        task = P.build_task('hue', '2026-12-17', False, articles_only=True)
        assert task['channels'] == ['article'] and task['notes'] == list(P.ARTICLES_ONLY_NOTES)
        assert any('instagram・x・threads の案は作らないでください' in n for n in task['notes'])

    def test_記事を含むときだけ長さの目安を添える(self):
        """SNS と記事を作るときは記事の目安を添え、SNS だけのときは notes を付けない（今までの形のまま）。"""
        assert P.build_task('hue', '2026-12-15', True)['notes'] == list(P.ARTICLE_NOTES)
        assert 'notes' not in P.build_task('hue', '2026-12-17', False)


# ---------------------------------------------------------------------------
# 4. 再試行の前の待ち
# ---------------------------------------------------------------------------

class TestRetryWait:
    """5xx のあとの待ちと、ブランドごとの独立した失敗。"""

    def test_503のブランドだけ待って再試行し他のブランドは続く(self, retry_sleeps):
        """HUE だけ 503 が続く: HUE は 1 回待って 1 回だけ再試行して失敗、他の 2 ブランドは成功（partial）。
        予算の予約と gemini_calls は呼び出しの回数（HUE 2 回 + 他 1 回ずつ = 4）。"""
        # 変数の内容: rpc: 模擬の DB 関数（予算の予約と呼び出しの記録を覚える）。
        rpc = FakeRpc()

        def gen(key, model, system, user):
            """模擬の Gemini。HUE のときだけ常に 503（再試行してよい失敗）を投げ、他のブランドは SNS 3 件を返す。

            Args:
                key: Gemini の API キー（テストでは使わない）
                model: モデル名（テストでは使わない）
                system: システム指示（テストでは使わない）
                user: 資料と作業の指定（JSON の文字列。ブランドとチャンネルを読み取る）

            Returns:
                GeminiResult（HUE 以外。_ok_response の SNS 3 件）

            Raises:
                GeminiCallError: HUE のとき（retryable=True の 503）
            """
            # 1. 資料からブランドを読み取る
            # 変数の内容: b: 資料のブランドのキー。
            b = _brand_of(user)
            # 2. HUE だけ 503 を投げ、他は成功の応答を返す
            if b == 'hue':
                raise G.GeminiCallError(True, 'failed', 'ServerError(code=503)')
            return _ok_response(b)

        with patch.object(R, '_retry_wait_seconds', return_value=3.25):
            result, _ = _run(rpc, gen)
        assert result['status'] == 'partial'
        assert result['brand_results'] == {'ei8htplants': 'ok', 'habitat-oides': 'ok', 'hue': 'failed'}
        assert retry_sleeps == [3.25]
        assert len(rpc.usage) == 4 and rpc.finish_calls[0]['p_stats']['gemini_calls'] == 4
        assert [u['status'] for u in rpc.usage if u['brand'] == 'hue'] == ['failed', 'failed']

    def test_再試行で成功しても費用は2回(self, retry_sleeps):
        """1 回目 503・2 回目成功: 待ちは 1 回、予算の予約は 2 回（failed と succeeded）。"""
        # 変数の内容: rpc: 模擬の DB 関数、seen: Gemini が呼ばれた回数の記録（1 回目だけ失敗させるために数える）。
        rpc = FakeRpc()
        seen: list[int] = []

        def gen(key, model, system, user):
            """模擬の Gemini。1 回目の呼び出しだけ 503（再試行してよい失敗）を投げ、2 回目は SNS 3 件を返す。

            Args:
                key: Gemini の API キー（テストでは使わない）
                model: モデル名（テストでは使わない）
                system: システム指示（テストでは使わない）
                user: 資料と作業の指定（JSON の文字列。ブランドとチャンネルを読み取る）

            Returns:
                GeminiResult（2 回目。_ok_response の SNS 3 件）

            Raises:
                GeminiCallError: 1 回目（retryable=True の 503）
            """
            # 1. 呼ばれた回数を記録し、1 回目だけ 503 を投げる
            seen.append(1)
            if len(seen) == 1:
                raise G.GeminiCallError(True, 'failed', 'ServerError(code=503)')
            return _ok_response(_brand_of(user))

        result, _ = _run(rpc, gen, kind='manual', request_id='99999999-9999-9999-9999-999999999999', brands=['hue'])
        assert result['status'] == 'succeeded' and len(retry_sleeps) == 1
        assert [u['status'] for u in rpc.usage] == ['failed', 'succeeded']

    def test_429と再試行しない失敗では待たない(self, retry_sleeps):
        """再試行しない失敗（429 など）では待たない。"""
        # 変数の内容: rpc: 模擬の DB 関数。
        rpc = FakeRpc()

        def gen(key, model, system, user):
            """模擬の Gemini。常に 429（再試行しない失敗）を投げる。

            Args:
                key: Gemini の API キー（テストでは使わない）
                model: モデル名（テストでは使わない）
                system: システム指示（テストでは使わない）
                user: 資料と作業の指定（JSON の文字列。ブランドとチャンネルを読み取る）

            Raises:
                GeminiCallError: 常に（retryable=False の 429）
            """
            # 1. 再試行しない失敗を投げる
            raise G.GeminiCallError(False, 'failed', 'ClientError(code=429)')

        result, _ = _run(rpc, gen)
        assert result['status'] == 'failed' and retry_sleeps == [] and len(rpc.usage) == 3

    def test_待つ秒数は2から4秒のジッター(self):
        """待つ秒数は GEMINI_RETRY_WAIT_SECONDS（2〜4 秒）の範囲から乱数で選ぶ。"""
        assert C.GEMINI_RETRY_WAIT_SECONDS == (2.0, 4.0)
        with patch.object(R.random, 'uniform', side_effect=lambda lo, hi: (lo, hi)) as u:
            assert R._retry_wait_seconds() == (2.0, 4.0)
        assert u.called
        assert all(2.0 <= R._retry_wait_seconds() <= 4.0 for _ in range(50))

    def test_本番の待ちはtime_sleep(self):
        """差し替えていないときの _sleep は time.sleep（テストでは conftest が差し替えているので、ソースの定義で確かめる）。"""
        import inspect
        assert '_sleep = time.sleep' in inspect.getsource(R)
