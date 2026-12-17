"""広報部エージェントの、管理者の編集と記事の下書き化での商標の注記（Codex レビュー 3 回目の指摘 4）の回帰テスト。

- 編集（PATCH /api/pr/proposals/{id}）: 編集後の本文（記事は題と本文）に商標の語があって正式な注記が無ければ、
  サーバーが本文の末尾に注記を足してから保存する。注記を消して保存しても戻る。商標の語が無ければ何も足さない。二重に足さない
- 足すと文字数・ブロック数の上限を超えるなら 422（日本語の理由）。ハッシュタグに商標の語を足す編集も 422
- それ以外の編集の検査（文字数・形の英語のエラーの説明）は今までどおり
- 記事の下書き化（POST /api/pr/proposals/{id}/make-article）: 保存された題・本文に商標の語があって注記が無ければ、
  注記の段落を足した本文で記事を作る

本番・外部には接続しない（Supabase は FakeDB）。
"""
import json

import pytest
from fastapi.testclient import TestClient

from app.auth import require_admin
from app.main import app
from app.services.pr import constants as C
from app.services.pr import validate as V
from tests.pr._fakes import FakeDB, use_db

# 変数の内容: client: テスト用の API クライアント、PID: 提案の ID の例、NOTICE: 商標の注記（サーバーが足す固定文）。
client = TestClient(app)
PID = '6f1c2f0e-1111-4a5b-9c3d-000000000003'
NOTICE = C.TRADEMARK_NOTICE


@pytest.fixture(autouse=True)
def admin():
    """管理者としてログインしている扱いにする（require_admin を差し替える）。

    Yields:
        なし
    """
    # 1. 差し替えて、終わったら戻す
    app.dependency_overrides[require_admin] = lambda: {'id': 'admin-1', 'email': 'a@example.com', 'email_confirmed': True}
    yield
    app.dependency_overrides.pop(require_admin, None)


def _proposal(**kw) -> dict:
    """提案の行を作る（既定は Habitat Oides の X の提案）。

    Args:
        **kw: 上書きする列

    Returns:
        提案の行
    """
    # 1. 既定の行と上書き
    return {'id': PID, 'target_date': '2026-12-17', 'channel': 'x', 'brand': 'habitat-oides', 'title': '題',
            'body': '本文です。', 'hashtags': [], 'status': 'proposed', 'article_id': None,
            'updated_at': '2026-12-17T01:00:00+00:00', **kw}


def _article_body(paragraphs: int = 2, para: str = '自生地の景色を鉢の中に表現しています。') -> str:
    """記事の本文（見出し 1 つと段落）のテキストを作る。

    Args:
        paragraphs: 段落の数
        para: 段落の文

    Returns:
        「## 見出し」と段落を空行で区切ったテキスト
    """
    # 1. 見出しのあとに段落を並べる
    return '\n\n'.join(['## 景色の話'] + [para] * paragraphs)


def _patch(current: dict, payload: dict) -> tuple:
    """今の提案 current に対して PATCH を送り、応答と、DB に保存しようとした値を返す。

    Args:
        current: 今の提案の行（読み取りで返す行）
        payload: PATCH の本文

    Returns:
        (応答, update に渡した値（update しなければ None）)
    """
    # 1. 読み取りでは current を、update では current に更新の値を重ねた行を返す模擬の DB を作る
    def rows(q):
        """pr_proposals への問い合わせの応答を作る。

        Args:
            q: 問い合わせ（FakeQuery）

        Returns:
            行の配列
        """
        # 1. update なら更新後の行、それ以外は今の行
        # 変数の内容: upd: update の引数（無ければ None）。
        upd = q.arg_of('update')
        return [{**current, **upd[0]}] if upd else [current]

    # 変数の内容: db: 模擬の DB、resp: 応答、updates: update をした問い合わせ。
    db = FakeDB({'pr_proposals': rows})
    with use_db(db):
        resp = client.patch(f'/api/pr/proposals/{PID}', json=payload)
    updates = [q for q in db.writes() if 'update' in q.op_names()]
    return resp, (updates[0].arg_of('update')[0] if updates else None)


# ---------------------------------------------------------------------------
# 編集の保存で注記を足す
# ---------------------------------------------------------------------------

class TestEditAddsNotice:
    """編集の保存で、商標の語があれば注記を足す。"""

    @pytest.mark.parametrize('word', ['ハビタットスタイル', 'ＨＡＢＩＴＡＴＳＴＹＬＥ', 'Habitat·Style', 'ハビタット​スタイル'])
    def test_SNSの本文に商標の語があれば注記を足して保存する(self, word):
        """注記の無い本文に商標の語（揺れを含む）を書いて保存すると、末尾（空行のあと）に注記を足して保存する。"""
        resp, saved = _patch(_proposal(), {'body': f'{word}の作品です。'})
        assert resp.status_code == 200
        assert saved['body'] == f'{word}の作品です。\n\n{NOTICE}' and saved['edited'] is True
        assert resp.json()['body'].endswith(NOTICE)

    def test_注記を消して保存しても戻る(self):
        """生成時に付いた注記を消して保存しても、商標の語が残っていれば注記を足し直す。"""
        current = _proposal(body=f'ハビタットスタイルの作品です。\n\n{NOTICE}')
        _, saved = _patch(current, {'body': 'ハビタットスタイルの作品です。'})
        assert saved['body'] == f'ハビタットスタイルの作品です。\n\n{NOTICE}'

    def test_注記があれば二重に足さない(self):
        """本文にすでに正式な注記があれば、足さずにそのまま保存する。"""
        body = f'ハビタットスタイルの作品です。\n\n{NOTICE}'
        _, saved = _patch(_proposal(), {'body': body})
        assert saved['body'] == body and saved['body'].count(NOTICE) == 1

    def test_商標の語が無ければ何も足さない(self):
        """商標の語が無い本文は、そのまま保存する。"""
        _, saved = _patch(_proposal(), {'body': '自生地の景色を鉢の中に。'})
        assert saved['body'] == '自生地の景色を鉢の中に。'

    def test_SNSの題だけ変えても本文は保存しない(self):
        """SNS の題は投稿しないので、題に商標の語を足しても注記は足さず、本文も保存しない（生成時と同じ）。"""
        _, saved = _patch(_proposal(), {'title': 'ハビタットスタイルの話'})
        assert saved['title'] == 'ハビタットスタイルの話' and 'body' not in saved

    def test_SNSで本文の商標の語に注記が無い提案は題の編集でも本文に注記を足す(self):
        """題だけの編集でも、今の本文に商標の語があって注記が無ければ、注記を足した本文も保存する。"""
        _, saved = _patch(_proposal(body='ハビタットスタイルの作品です。'), {'title': '新しい題'})
        assert saved['body'] == f'ハビタットスタイルの作品です。\n\n{NOTICE}'

    def test_記事の題に商標を足したら本文に注記の段落を足す(self):
        """記事のタイトルは公開されるので、題だけを編集して商標の語を足しても、本文の末尾に注記の段落を足して保存する。"""
        body = _article_body()
        _, saved = _patch(_proposal(channel='article', title='景色の記事', body=body), {'title': 'ハビタットスタイルの記事'})
        assert saved['title'] == 'ハビタットスタイルの記事'
        assert saved['body'] == f'{body}\n\n{NOTICE}'
        assert V.body_to_blocks(saved['body'])[-1] == {'type': 'text', 'value': NOTICE}

    def test_記事の段落をまたぐ商標の語にも注記を足す(self):
        """段落の末尾「ハビタット」と次の段落の冒頭「スタイル」でも、注記の段落を足す。"""
        body = '## 景色の話\n\n自生地の景色とハビタット\n\nスタイルの作品づくり。'
        _, saved = _patch(_proposal(channel='article', title='景色の記事', body=body), {'body': body})
        assert saved['body'].endswith(f'\n\n{NOTICE}')


# ---------------------------------------------------------------------------
# 編集の拒否（422）
# ---------------------------------------------------------------------------

class TestEditRejects:
    """注記で上限を超える編集・ハッシュタグの商標は 422。"""

    def test_Xで注記を足すと280を超えるなら422(self):
        """注記（重み 95）を足すと 280 を超える X の本文は、日本語の理由で 422。商標の語が無い同じ長さは通る。"""
        # 変数の内容: filler: 重み 180 の文（「あ」× 90）。
        filler = 'あ' * 90
        resp, saved = _patch(_proposal(), {'body': f'ハビタットスタイル{filler}'})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_NOTICE_TOO_LONG_ERROR and saved is None
        ok, _ = _patch(_proposal(), {'body': f'ハビタットの景色{filler}'})
        assert ok.status_code == 200

    def test_記事のブロックが20個なら注記を足すと422(self):
        """記事のブロックが上限の 20 個のとき、注記の段落を足すと 21 個になるので 422。"""
        body = _article_body(C.ARTICLE_BLOCKS_MAX - 1, 'ハビタットスタイルの景色。')
        assert len(V.body_to_blocks(body)) == C.ARTICLE_BLOCKS_MAX
        resp, saved = _patch(_proposal(channel='article', title='景色の記事'), {'body': body})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_NOTICE_TOO_LONG_ERROR and saved is None

    def test_記事の文字数の上限を注記で超えるなら422(self):
        """注記を足すと編集の上限（EDIT_BODY_MAX_CHARS）を超える記事の本文は 422。"""
        # 変数の内容: para: 1 段落の文（段落 1 つの上限 800 字以内）、body: 上限の少し手前の長さの本文。
        para = 'ハビタットスタイル' + 'あ' * 720
        body = _article_body(4, para)
        assert len(body) <= C.EDIT_BODY_MAX_CHARS < len(body) + 2 + len(NOTICE)
        resp, _ = _patch(_proposal(channel='article', title='景色の記事'), {'body': body})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_NOTICE_TOO_LONG_ERROR

    @pytest.mark.parametrize('tag', ['ハビタットスタイル', '#HabitatStyle', '＃ＨＡＢＩＴＡＴＳＴＹＬＥ', 'ハビタット・スタイル',
                                     'habitat​style', '新作ハビタットスタイル'])
    def test_ハッシュタグに商標の語を足すと422(self, tag):
        """ハッシュタグに商標の語（揺れを含む）を足す編集は、日本語の理由で 422 にし、保存しない。"""
        resp, saved = _patch(_proposal(), {'hashtags': [tag]})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_HASHTAG_ERROR and saved is None

    def test_それ以外の検査のエラーは今までどおり(self):
        """注記と関係しない文字数の超過は、今までどおりの英語の説明で 422。"""
        resp, _ = _patch(_proposal(), {'body': 'あ' * 141})
        assert resp.status_code == 422 and resp.json()['detail'] == 'body is too long for the channel'


# ---------------------------------------------------------------------------
# 記事の下書き化
# ---------------------------------------------------------------------------

def _make_article(row: dict) -> tuple:
    """記事の提案 row から下書きを作る API を呼び、応答と pr_make_article に渡した引数を返す。

    Args:
        row: 提案の行

    Returns:
        (応答, pr_make_article の引数（呼ばれなければ None）)
    """
    # 1. 提案を返し、DB 関数は記事を作ったことにする模擬の DB で呼ぶ
    # 変数の内容: db: 模擬の DB、resp: 応答、calls: pr_make_article の呼び出しの引数。
    db = FakeDB({'pr_proposals': [row]}, rpc=lambda n, p: {'article_id': 'art-1', 'created': True})
    with use_db(db):
        resp = client.post(f'/api/pr/proposals/{PID}/make-article')
    calls = [p for n, p in db.rpcs if n == 'pr_make_article']
    return resp, (calls[0] if calls else None)


class TestMakeArticleNotice:
    """下書き化で記事に渡す本文の注記。"""

    def test_題に商標があり注記が無ければ注記の段落を足して作る(self):
        """題に商標の語があり本文に注記が無い提案（この機能より前に保存されたものなど）でも、記事は注記つきで作る。"""
        resp, args = _make_article(_proposal(channel='article', title='ハビタットスタイルの記事', body=_article_body()))
        assert resp.status_code == 200
        content = json.loads(args['p_content'])
        assert content[-1] == {'type': 'text', 'value': NOTICE}
        assert [b['value'] for b in content].count(NOTICE) == 1
        assert args['p_title'] == 'ハビタットスタイルの記事'

    def test_注記がある本文は二重にしない(self):
        """本文にすでに注記の段落があれば、そのまま作る。"""
        body = f'{_article_body()}\n\n{NOTICE}'
        _, args = _make_article(_proposal(channel='article', title='ハビタットスタイルの記事', body=body))
        assert [b['value'] for b in json.loads(args['p_content'])].count(NOTICE) == 1

    def test_商標の語が無ければ注記を足さない(self):
        """題にも本文にも商標の語が無ければ、注記の段落は足さない。"""
        _, args = _make_article(_proposal(channel='article', title='景色の記事', body=_article_body()))
        assert NOTICE not in args['p_content']

    def test_注記を足すと上限を超えるなら422で作らない(self):
        """注記の段落を足すとブロック数の上限を超える提案は 422 にし、DB 関数を呼ばない。"""
        body = _article_body(C.ARTICLE_BLOCKS_MAX - 1, 'ハビタットスタイルの景色。')
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=body))
        assert resp.status_code == 422 and args is None


class TestEnsureNotice:
    """ensure_trademark_notice の判定（生成時と同じ対象）。"""

    def test_SNSは題を見ない(self):
        """SNS は題に商標の語があっても本文に足さない。"""
        assert V.ensure_trademark_notice('x', 'ハビタットスタイル', '本文です。') == '本文です。'

    def test_記事は題も見る(self):
        """記事は題に商標の語があれば本文に足す。"""
        assert V.ensure_trademark_notice('article', 'ハビタットスタイル', '本文です。') == f'本文です。\n\n{NOTICE}'
