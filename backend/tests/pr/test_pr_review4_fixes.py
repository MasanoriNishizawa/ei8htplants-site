"""広報部エージェントの商標の注記・ハッシュタグ・同時編集（2026-12-17 の Codex レビュー 4 回目の指摘）の回帰テスト。

生成（validate_proposal）・管理者の編集（PATCH /api/pr/proposals/{id}）・記事の下書き化（POST .../make-article）の
3 経路で、商標の判定と注記の付け方を同じ共通関数（needs_trademark_notice・strip_notice_blocks・
normalize_trademark_notice・trademark_hashtag_error・check_edit_with_notice）に寄せたことを確かめる。

- 1: 記事は見出し記号「## 」を含む保存用の文字列ではなく、ブロックの値で判定する（段落の末尾と次の見出し、題の末尾と最初の見出しを
     またぐ商標の語にも注記を付ける）
- 2: 編集・下書き化で、本文・題に直接書いた商標のハッシュタグと、保存済みのハッシュタグの商標を 422（日本語の理由）にする
- 3: 編集の保存は読んだときの版（updated_at）を更新の条件にし、版が変わっていたら 409（日本語の理由）。採用・却下は版を比べない
- 4: 編集・下書き化でも、表記の揺れた注記・2 回貼った注記を取り除き、正式な注記を末尾に 1 回だけ付ける
- 6: 下書き化でも、注記を足したあとの保存用テキスト全体の長さを、編集と同じ上限（EDIT_BODY_MAX_CHARS）で確かめる
- 7: 注記を除いた記事の本体で最低ブロック数・段落の存在を確かめる（注記で見出しだけの記事を通さない）
- 8: 区切り文字を除いたあとにもう一度 NFKC をかけ、「ﾋ + ゼロ幅空白 + ﾞ」のような分かれた濁点も商標の語として見つける
- 9: 「#新作：ハビタットスタイル」のように区切りの記号でハッシュタグの語が終わる文は、タグの外の本文の商標として通す
- 11: 正式な注記の固定文が、許可を得た文と 1 文字も違わないこと

本番・外部には接続しない（Supabase は FakeDB）。
"""
import json

import pytest
from fastapi.testclient import TestClient

from app.auth import require_admin
from app.main import app
from app.routes import pr as routes_pr
from app.services.pr import constants as C
from app.services.pr import runner as R
from app.services.pr import validate as V
from tests.pr._fakes import FakeDB, use_db
from tests.pr.test_pr_edit_notice import PID, _article_body, _make_article, _patch, _proposal
from tests.pr.test_pr_trademark_hardening import BRAND, _article, _base_blocks
from tests.pr.test_pr_validate import _check, _reason, _with_body

# 変数の内容: client: テスト用の API クライアント。
client = TestClient(app)
# 権利者から掲載の許可を得ている注記の固定文（定数 C.TRADEMARK_NOTICE から作らず、テストの中で独立して持つ。
# 実装側の固定文を誤って 1 文字でも変えたら、下の TestNoticeConstant が失敗する）
APPROVED_NOTICE = '※「HABITATSTYLE / ハビタットスタイル」は Shabomaniac! (およびTHE SUCCULENTIST)の登録商標です。'
# 正式な注記の表記の揺れ（! を全角の ！ に、かっこを全角に、空白を全角に、空白を除いたもの）
NOTICE_VARIANTS: tuple[str, ...] = (
    APPROVED_NOTICE.replace('!', '！'),
    APPROVED_NOTICE.replace('(', '（').replace(')', '）'),
    APPROVED_NOTICE.replace(' ', '　'),
    APPROVED_NOTICE.replace(' ', ''),
)
# 版（updated_at）の例: V_OLD は読んだときの版、V_NEW は別の画面が保存したあとの版
V_OLD = '2026-12-17T01:00:00.123456+00:00'
V_NEW = '2026-12-17T01:05:00.654321+00:00'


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


def _content_values(args: dict) -> list[str]:
    """pr_make_article に渡した記事の本文（JSON）から、ブロックの値の一覧を取り出す。

    Args:
        args: pr_make_article の引数

    Returns:
        ブロックの値の一覧
    """
    # 1. JSON を読み、値だけを並べる
    return [b['value'] for b in json.loads(args['p_content'])]


# ---------------------------------------------------------------------------
# 11. 正式な注記の固定文
# ---------------------------------------------------------------------------

class TestNoticeConstant:
    """注記の固定文が、許可を得た文と完全に一致する。"""

    def test_定数が許可済みの固定文と完全一致する(self):
        """C.TRADEMARK_NOTICE は、権利者の許可を得た文と 1 文字も違わない（空白・記号・権利者名を含めて）。"""
        assert C.TRADEMARK_NOTICE == APPROVED_NOTICE


# ---------------------------------------------------------------------------
# 1. 見出しをまたぐ商標の語（3 経路で同じ判定）
# ---------------------------------------------------------------------------

# 見出しをまたぐ記事の例（題, 本文）。どちらも保存用の文字列では「## 」が語を分断する
_CROSS_HEADING_CASES: list[tuple[str, str]] = [
    # 段落の末尾「ハビタット」と、次の見出し「スタイル…」
    ('景色の記事', '## 景色の話\n\n作品のテーマはハビタット\n\n## スタイルの楽しみ方\n\n植物を眺める時間について。'),
    # 題の末尾「ハビタット」と、最初の見出し「スタイル…」
    ('作品のテーマはハビタット', '## スタイルの話\n\n植物を眺める時間について。'),
]


class TestCrossHeadingTrademark:
    """記事の見出しをまたぐ商標の語にも、編集・下書き化・生成で注記を付ける。"""

    @pytest.mark.parametrize('title,body', _CROSS_HEADING_CASES)
    def test_編集で注記を付ける(self, title, body):
        """編集の保存で、見出しをまたぐ商標の語があれば、本文の末尾に注記の段落を 1 つ足して保存する。"""
        resp, saved = _patch(_proposal(channel='article', title=title, body='## 前の見出し\n\n前の本文。'), {'body': body})
        assert resp.status_code == 200
        assert saved['body'] == f'{body}\n\n{APPROVED_NOTICE}'

    @pytest.mark.parametrize('title,body', _CROSS_HEADING_CASES)
    def test_下書き化で注記を付ける(self, title, body):
        """下書き化で、見出しをまたぐ商標の語があれば、注記の段落を末尾に 1 つ足した記事を作る。"""
        resp, args = _make_article(_proposal(channel='article', title=title, body=body))
        assert resp.status_code == 200
        assert _content_values(args)[-1] == APPROVED_NOTICE
        assert _content_values(args).count(APPROVED_NOTICE) == 1

    def test_生成でも段落の末尾と次の見出しをまたぐ語に注記を付ける(self):
        """生成（validate_proposal）でも、段落の末尾「ハビタット」と次の見出し「スタイル」をまたぐ語に注記を付ける。"""
        blocks = _base_blocks()
        blocks[1] = {'type': 'text', 'value': blocks[1]['value'][:-5] + 'ハビタット'}
        blocks[2] = {'type': 'heading', 'value': 'スタイルの話'}
        v = _check(_article(blocks), BRAND)
        assert v.body.endswith(f'\n\n{APPROVED_NOTICE}')

    @pytest.mark.parametrize('title,body', _CROSS_HEADING_CASES)
    def test_共通関数はブロックの値で判定する(self, title, body):
        """needs_trademark_notice は、保存用の文字列ではなくブロックの値で判定する（見出し記号に分断されない）。"""
        assert V.needs_trademark_notice('article', title, [b['value'] for b in V.body_to_blocks(body)])
        assert V.ensure_trademark_notice('article', title, body).endswith(APPROVED_NOTICE)


# ---------------------------------------------------------------------------
# 2. 編集・下書き化での商標のハッシュタグ
# ---------------------------------------------------------------------------

class TestEditTrademarkHashtag:
    """編集・下書き化で、ハッシュタグとしての商標の使用を 422 にする。"""

    @pytest.mark.parametrize('text', ['新作を展示します。#ハビタットスタイル', '新作を展示します。＃ＨＡＢＩＴＡＴＳＴＹＬＥ',
                                      '新作を展示します。#新作HabitatStyle'])
    def test_本文に直接書いた商標のハッシュタグは422(self, text):
        """SNS の本文に直接書いた商標のハッシュタグは、日本語の理由で 422 にし、保存しない。"""
        resp, saved = _patch(_proposal(), {'body': text})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_TEXT_HASHTAG_ERROR and saved is None

    def test_題に直接書いた商標のハッシュタグは422(self):
        """題に直接書いた商標のハッシュタグも 422。"""
        resp, saved = _patch(_proposal(), {'title': '#ハビタットスタイル の話'})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_TEXT_HASHTAG_ERROR and saved is None

    def test_記事の段落に直接書いた商標のハッシュタグは422(self):
        """記事の段落に直接書いた商標のハッシュタグも 422。"""
        body = '## 景色の話\n\n作品を展示します。#ハビタットスタイル'
        resp, saved = _patch(_proposal(channel='article', title='景色の記事'), {'body': body})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_TEXT_HASHTAG_ERROR and saved is None

    def test_タグを変えない編集でも保存済みのタグの商標は422(self):
        """タグを送らない編集でも、保存済みのハッシュタグに商標の語があれば、直し方を書いた日本語の理由で 422。"""
        resp, saved = _patch(_proposal(hashtags=['ハビタットスタイル']), {'body': '新しい本文です。'})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_EXISTING_HASHTAG_ERROR and saved is None
        assert 'ハッシュタグの欄からそのタグを外して' in V.EDIT_TRADEMARK_EXISTING_HASHTAG_ERROR

    def test_保存済みの商標のタグを外す編集は通る(self):
        """保存済みの商標のタグを外したタグを送る編集は通り、外したタグで保存する（既存データで詰まらない）。"""
        resp, saved = _patch(_proposal(hashtags=['ハビタットスタイル', '冬']), {'hashtags': ['冬']})
        assert resp.status_code == 200 and saved['hashtags'] == ['冬']

    def test_下書き化で保存済みのタグの商標は422で作らない(self):
        """下書き化でも、保存済みのハッシュタグに商標の語があれば日本語の理由で 422 にし、DB 関数を呼ばない。"""
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=_article_body(),
                                             hashtags=['ハビタット・スタイル']))
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_EXISTING_HASHTAG_ERROR and args is None

    def test_下書き化で本文の商標のハッシュタグは422で作らない(self):
        """下書き化でも、本文に直接書いた商標のハッシュタグは 422 にし、DB 関数を呼ばない。"""
        body = '## 景色の話\n\n作品を展示します。#ハビタットスタイル'
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=body))
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_TEXT_HASHTAG_ERROR and args is None

    def test_商標を含まないタグと本文は今までどおり通る(self):
        """商標の語を含まないタグ・# の語の外の商標（本文での使用）は通し、注記を付ける。"""
        resp, saved = _patch(_proposal(hashtags=['冬']), {'body': '#新作 ハビタットスタイルの作品です。'})
        assert resp.status_code == 200 and saved['body'].endswith(f'\n\n{APPROVED_NOTICE}')


# ---------------------------------------------------------------------------
# 3. 編集の同時更新（版の比較）
# ---------------------------------------------------------------------------

def _patch_with_db(current: dict, payload: dict, *, updated: bool, after: dict | None = None) -> tuple:
    """更新が当たる・当たらないを決めた模擬の DB で PATCH を送る。

    Args:
        current: 読み取りで最初に返す提案の行
        payload: PATCH の本文
        updated: update で行を返すか（False なら条件に合わず更新されなかったことにする）
        after: 更新されなかったあとの読み直しで返す行（None なら current）

    Returns:
        (応答, update をした問い合わせ（無ければ None）)
    """
    # 1. 読み取りの回数で返す行を変え、update は updated で決めた結果を返す
    # 変数の内容: reads: 読み取りの回数。
    reads = {'n': 0}

    def rows(q):
        """pr_proposals への問い合わせの応答を作る。

        Args:
            q: 問い合わせ（FakeQuery）

        Returns:
            行の配列
        """
        # 1. update なら決めた結果、読み取りなら 1 回目は current、2 回目以降は after
        # 変数の内容: upd: update の引数（無ければ None）。
        upd = q.arg_of('update')
        if upd:
            return [{**current, **upd[0]}] if updated else []
        reads['n'] += 1
        return [current if reads['n'] == 1 or after is None else after]

    # 2. 送って、update の問い合わせを取り出す
    # 変数の内容: db: 模擬の DB、resp: 応答、updates: update をした問い合わせ。
    db = FakeDB({'pr_proposals': rows})
    with use_db(db):
        resp = client.patch(f'/api/pr/proposals/{PID}', json=payload)
    updates = [q for q in db.writes() if 'update' in q.op_names()]
    return resp, (updates[0] if updates else None)


class TestEditConcurrency:
    """編集の保存は、読んだときの版のときだけ更新する。"""

    def test_更新の条件に読んだときの版を付ける(self):
        """update の条件に eq('updated_at', 読んだときの版) が入る。"""
        resp, q = _patch_with_db(_proposal(updated_at=V_OLD), {'title': '新しい題'}, updated=True)
        assert resp.status_code == 200
        assert ('updated_at', V_OLD) in [o[1] for o in q.ops if o[0] == 'eq']

    def test_版が変わっていたら409で日本語の理由(self):
        """読んだあとに別の画面が保存して版が変わっていれば、更新されず 409（日本語の理由）。"""
        resp, _ = _patch_with_db(_proposal(updated_at=V_OLD, channel='article', title='景色の記事', body=_article_body()),
                                 {'title': 'ハビタットスタイルの記事'}, updated=False,
                                 after=_proposal(updated_at=V_NEW, channel='article', body=_article_body(3)))
        assert resp.status_code == 409 and resp.json()['detail'] == routes_pr.EDIT_CONFLICT_ERROR
        assert routes_pr.EDIT_CONFLICT_ERROR == '別の画面で変更されました。読み込み直してください'

    def test_記事にした提案は今までどおりの409(self):
        """版ではなく状態のせいで更新できないとき（記事にした提案）は、今までどおりの説明の 409。"""
        resp, _ = _patch_with_db(_proposal(updated_at=V_OLD), {'title': '新しい題'}, updated=False,
                                 after=_proposal(updated_at=V_NEW, status='drafted'))
        assert resp.status_code == 409 and resp.json()['detail'] == 'The proposal cannot be changed in its current status'

    def test_版が読めなければ保存しない(self):
        """読んだ行に updated_at が無ければ、比べて更新できないので 409 にし、update しない。"""
        resp, q = _patch_with_db(_proposal(updated_at=None), {'title': '新しい題'}, updated=True)
        assert resp.status_code == 409 and resp.json()['detail'] == routes_pr.EDIT_CONFLICT_ERROR and q is None

    @pytest.mark.parametrize('path', ['adopt', 'reject'])
    def test_採用と却下は版を比べない(self, path):
        """採用・却下は状態と理由だけを書く（読んだ本文をもとに書かない）ので、版を更新の条件にしない。"""
        # 変数の内容: db: 模擬の DB（update は行を返す）、q: update の問い合わせ。
        db = FakeDB({'pr_proposals': lambda q: [{**_proposal(), **(q.arg_of('update') or [{}])[0]}]})
        with use_db(db):
            resp = client.post(f'/api/pr/proposals/{PID}/{path}')
        q = [q for q in db.writes() if 'update' in q.op_names()][0]
        assert resp.status_code == 200
        assert all(o[1][0] != 'updated_at' for o in q.ops if o[0] == 'eq')


# ---------------------------------------------------------------------------
# 4. 表記の揺れた注記・2 回貼った注記
# ---------------------------------------------------------------------------

class TestNoticeVariantsOnEdit:
    """編集・下書き化でも、揺れた注記を取り除いて正式な注記を末尾に 1 回だけ付ける。"""

    @pytest.mark.parametrize('variant', NOTICE_VARIANTS)
    def test_編集で揺れた注記を正式な注記1回にする(self, variant):
        """揺れた注記を残さず、正式な注記を末尾に 1 回だけ付けて保存する。"""
        resp, saved = _patch(_proposal(), {'body': f'ハビタットスタイルの作品です。\n\n{variant}'})
        assert resp.status_code == 200
        assert saved['body'] == f'ハビタットスタイルの作品です。\n\n{APPROVED_NOTICE}'

    @pytest.mark.parametrize('sep', ['\n\n', '\n'])
    def test_編集で2回貼った注記を1回にする(self, sep):
        """正式な注記を 2 回（空行で区切っても、続けて改行だけでも）貼っても、1 回にする。"""
        resp, saved = _patch(_proposal(), {'body': f'ハビタットスタイルの作品です。\n\n{APPROVED_NOTICE}{sep}{APPROVED_NOTICE}'})
        assert resp.status_code == 200
        assert saved['body'] == f'ハビタットスタイルの作品です。\n\n{APPROVED_NOTICE}'

    def test_編集で揺れた注記を2回続けても1回にする(self):
        """揺れた注記を改行だけで 2 回続けても、両方取り除いて正式な注記を 1 回だけ付ける。"""
        variant = NOTICE_VARIANTS[0]
        resp, saved = _patch(_proposal(), {'body': f'ハビタットスタイルの作品です。\n\n{variant}\n{variant}'})
        assert resp.status_code == 200
        assert saved['body'] == f'ハビタットスタイルの作品です。\n\n{APPROVED_NOTICE}'

    def test_記事の編集で揺れた注記の段落を正式な注記1つにする(self):
        """記事の揺れた注記の段落も取り除き、正式な注記の段落を 1 つだけ付ける。"""
        body = f'{_article_body(2, "ハビタットスタイルの景色。")}\n\n{NOTICE_VARIANTS[0]}\n\n{APPROVED_NOTICE}'
        resp, saved = _patch(_proposal(channel='article', title='景色の記事'), {'body': body})
        assert resp.status_code == 200
        assert saved['body'] == f'{_article_body(2, "ハビタットスタイルの景色。")}\n\n{APPROVED_NOTICE}'

    def test_下書き化で揺れた注記を正式な注記1つにする(self):
        """下書き化でも、揺れた注記の段落を取り除き、正式な注記の段落を 1 つだけ付けて作る。"""
        body = f'{_article_body(2, "ハビタットスタイルの景色。")}\n\n{NOTICE_VARIANTS[0]}'
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=body))
        assert resp.status_code == 200
        # 変数の内容: values: 作った記事のブロックの値。
        values = _content_values(args)
        assert values[-1] == APPROVED_NOTICE and values.count(APPROVED_NOTICE) == 1
        assert NOTICE_VARIANTS[0] not in values

    def test_注記を書き換えずに保存しても本文は変わらない(self):
        """正式な注記が末尾に 1 回だけある本文は、そのまま保存する（書き換えない）。"""
        body = f'ハビタットスタイルの作品です。\n\n{APPROVED_NOTICE}'
        resp, saved = _patch(_proposal(), {'body': body})
        assert resp.status_code == 200 and saved['body'] == body


# ---------------------------------------------------------------------------
# 6. 下書き化の長さの上限（編集と同じ保存用テキスト全体）
# ---------------------------------------------------------------------------

class TestMakeArticleLength:
    """下書き化でも、注記を足したあとの保存用テキスト全体の長さを編集と同じ上限で確かめる。"""

    @staticmethod
    def _near_limit_body() -> str:
        """注記を足すと保存用テキスト全体が EDIT_BODY_MAX_CHARS を超えるが、ブロックの値の合計では超えない本文を作る。

        Returns:
            記事の本文（見出し 1 つと段落 4 つ）
        """
        # 1. 段落 1 つ 729 字 × 4 と見出し（test_pr_edit_notice の上限のテストと同じ入力）
        # 変数の内容: body: 本文。
        body = _article_body(4, 'ハビタットスタイル' + 'あ' * 720)
        with_notice = f'{body}\n\n{APPROVED_NOTICE}'
        assert len(with_notice) > C.EDIT_BODY_MAX_CHARS
        assert sum(len(b['value']) for b in V.body_to_blocks(with_notice)) <= C.EDIT_BODY_MAX_CHARS
        return body

    def test_下書き化も注記を足して上限を超えるなら422で作らない(self):
        """編集で 422 になる本文は、下書き化でも 422（日本語の理由）にし、DB 関数を呼ばない。"""
        body = self._near_limit_body()
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=body))
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_NOTICE_TOO_LONG_ERROR and args is None

    def test_編集も同じ本文で422(self):
        """同じ本文の編集も 422（経路で食い違わない）。"""
        resp, _ = _patch(_proposal(channel='article', title='景色の記事'), {'body': self._near_limit_body()})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_NOTICE_TOO_LONG_ERROR

    def test_記事の本文の組み立ても保存用テキスト全体の長さを見る(self):
        """build_article_content は、ブロックの値の合計ではなく保存用テキスト全体の長さで上限を確かめる。"""
        body = f'{self._near_limit_body()}\n\n{APPROVED_NOTICE}'
        with pytest.raises(R.PrInvalidArticle):
            R.build_article_content('景色の記事', body)


# ---------------------------------------------------------------------------
# 7. 注記を本文の代わりにさせない
# ---------------------------------------------------------------------------

class TestNoticeIsNotBody:
    """注記を除いた本体で、最低ブロック数・段落の存在を確かめる。"""

    def test_編集で見出しと注記だけの記事は422(self):
        """見出しと注記の段落だけの記事の本文は、注記を除くと段落が無いので 422 にし、保存しない。"""
        body = f'## ハビタットスタイル\n\n{APPROVED_NOTICE}'
        resp, saved = _patch(_proposal(channel='article', title='景色の記事'), {'body': body})
        assert resp.status_code == 422 and saved is None

    @pytest.mark.parametrize('body', ['## ハビタットスタイル', f'## ハビタットスタイル\n\n{APPROVED_NOTICE}',
                                      f'## 景色の話\n\n{NOTICE_VARIANTS[0]}'])
    def test_下書き化で見出しだけの記事は422で作らない(self, body):
        """見出しだけの記事（注記を足すと段落ができるもの・注記の段落だけのもの）は 422 にし、DB 関数を呼ばない。"""
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=body))
        assert resp.status_code == 422 and args is None

    def test_SNSで注記だけの本文は422(self):
        """SNS の本文が注記だけなら、本文が無いので 422（日本語の理由）。"""
        resp, saved = _patch(_proposal(), {'body': APPROVED_NOTICE})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_NOTICE_ONLY_ERROR and saved is None


# ---------------------------------------------------------------------------
# 8. 区切り文字で分かれた半角の濁点
# ---------------------------------------------------------------------------

# 半角の「ﾋ」と濁点「ﾞ」の間にゼロ幅空白（U+200B）を入れた商標の語
SPLIT_DAKUTEN_WORD = 'ﾊﾋ\u200bﾞﾀｯﾄｽﾀｲﾙ'


class TestSplitDakuten:
    """区切り文字を除いたあとにもう一度 NFKC をかけ、分かれた濁点も商標の語として見つける。"""

    @pytest.mark.parametrize('sep', ['\u200b', '\u200d', '\u2060', '\ufeff', '\u00ad', '・'])
    def test_濁点の直前の区切り文字でもすり抜けない(self, sep):
        """「ﾋ」と「ﾞ」の間に不可視の区切り文字・中黒があっても、本文の判定・タグ・本文のハッシュタグのすべてで見つける。"""
        # 変数の内容: word: 濁点の直前に区切り文字を入れた商標の語。
        word = f'ﾊﾋ{sep}ﾞﾀｯﾄｽﾀｲﾙ'
        assert V.has_trademark_word(word)
        assert V.is_trademark_tag(word)
        assert V._has_trademark_hashtag(f'作品です。#{word}')

    def test_濁点の直前の空白でも本文の判定とタグで見つける(self):
        """空白はハッシュタグの語の終わりなので本文の # の判定には当たらないが、本文の判定とタグの欄では見つける。"""
        # 変数の内容: word: 濁点の直前に空白を入れた商標の語。
        word = 'ﾊﾋ ﾞﾀｯﾄｽﾀｲﾙ'
        assert V.has_trademark_word(word) and V.is_trademark_tag(word)

    def test_生成でタグは捨て本文には注記を付ける(self):
        """生成でも、タグの欄にあれば trademark で捨て、本文にあれば注記を付ける。"""
        item = _with_body('自生地の景色を鉢の中に表現しています。')
        item['hashtags'] = [SPLIT_DAKUTEN_WORD]
        assert _reason(item, BRAND) == 'trademark'
        assert _check(_with_body(f'{SPLIT_DAKUTEN_WORD}の作品です。'), BRAND).body.endswith(f'\n\n{APPROVED_NOTICE}')

    def test_編集でも注記を付ける(self):
        """編集の保存でも、分かれた濁点の商標の語に注記を付ける。"""
        resp, saved = _patch(_proposal(), {'body': f'{SPLIT_DAKUTEN_WORD}の作品です。'})
        assert resp.status_code == 200 and saved['body'].endswith(f'\n\n{APPROVED_NOTICE}')


# ---------------------------------------------------------------------------
# 9. ハッシュタグの語の終わり
# ---------------------------------------------------------------------------

class TestHashtagBoundary:
    """区切りの記号でハッシュタグの語を終わらせ、タグの外の本文の商標を捨てない。"""

    @pytest.mark.parametrize('sep', ['：', '／', '｜', ':', '/', '|', '；', '〜', '＝', '．', '〈'])
    def test_区切りの記号のあとの商標は本文として注記を付けて通す(self, sep):
        """「#新作：ハビタットスタイルの展示」は、タグの語は「新作」だけなので、生成でも捨てずに注記を付けて通す。"""
        # 変数の内容: text: 区切りの記号でタグの語が終わる本文。
        text = f'#新作{sep}ハビタットスタイルの展示です。'
        assert not V._has_trademark_hashtag(text)
        assert _check(_with_body(text), BRAND).body.endswith(f'\n\n{APPROVED_NOTICE}')

    @pytest.mark.parametrize('text', ['#新作ハビタットスタイル', '#新作・ハビタットスタイル', '#新作\u200bハビタットスタイル',
                                      '#ハビタットスタイル：展示'])
    def test_商標を含むタグそのものは今までどおり捨てる(self, text):
        """区切りの記号の前のタグの語に商標の語があれば（中黒・ゼロ幅文字ではタグを終わらせない）、今までどおり捨てる。"""
        assert V._has_trademark_hashtag(text)
        assert _reason(_with_body(f'作品です。{text}'), BRAND) == 'trademark'

    def test_編集でも区切りの記号のあとの商標は注記を付けて通す(self):
        """編集でも、区切りの記号のあとの商標の語は本文での使用として注記を付けて保存する。"""
        resp, saved = _patch(_proposal(), {'body': '#新作：ハビタットスタイルの展示です。'})
        assert resp.status_code == 200 and saved['body'].endswith(f'\n\n{APPROVED_NOTICE}')
