"""広報部エージェントの商標の注記・ハッシュタグ（2026-12-17 の Codex レビュー 5 回目の指摘）の回帰テスト。

生成（validate_proposal）・管理者の編集（PATCH /api/pr/proposals/{id}）・記事の下書き化（POST .../make-article）の
3 経路で、同じ入力が同じ結果になることを確かめる。

- 1: 「#ハビタット」+ 注記 +「スタイル」は、注記を取り除くと禁止のタグ「#ハビタットスタイル」になるので、3 経路とも拒否する
- 2: 記事の「作品はハビタット」「## スタイル + 改行 1 つ + 注記」は、注記を取り除いたあとに保存用テキストへ戻して解析し直し、
     見出しをまたぐ商標の語として注記を付ける（もう一度検査しても同じ結果）
- 3: 「注記 + ゼロ幅空白」だけの本文・ブロックは、注記を取り除くと見た目に何も残らないので空とみなす
- 4: 文中の表記の揺れた注記（! を全角の ！ にしたものなど）も、注記と同等の範囲だけ取り除き、正式な注記 1 回にする
- 5: 下書き化は、保存済みのタグを先頭 5 個に切らずに全体を検査し、検査で整えたタグを記事に使う

本番・外部には接続しない（Supabase は FakeDB）。
"""
import json

import pytest
from fastapi.testclient import TestClient

from app.auth import require_admin
from app.main import app
from app.services.pr import constants as C
from app.services.pr import validate as V
from tests.pr.test_pr_edit_notice import _article_body, _make_article, _patch, _proposal
from tests.pr.test_pr_trademark_hardening import BRAND, _article, _base_blocks
from tests.pr.test_pr_validate import _check, _reason, _with_body

# 変数の内容: client: テスト用の API クライアント、NOTICE: 商標の注記（サーバーが足す固定文）、ZWSP: ゼロ幅空白（U+200B）。
client = TestClient(app)
NOTICE = C.TRADEMARK_NOTICE
ZWSP = chr(0x200B)
# 正式な注記の表記の揺れ（! を全角の ！ に、かっこを全角に、カタカナを半角に（濁点は「ﾋ」+「ﾞ」の 2 文字）したもの）
NOTICE_VARIANTS: tuple[str, ...] = (
    NOTICE.replace('!', '！'),
    NOTICE.replace('(', '（').replace(')', '）'),
    NOTICE.replace('ハビタットスタイル', 'ﾊﾋﾞﾀｯﾄｽﾀｲﾙ'),
)
# 注記を取り除くと禁止のタグ「#ハビタットスタイル」ができあがる文（正式な注記と、揺れた注記を挟んだもの）
JOINED_HASHTAG_TEXTS: tuple[str, ...] = (
    f'作品です。#ハビタット{NOTICE}スタイル',
    f'作品です。#ハビタット{NOTICE.replace("!", "！")}スタイル',
)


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


def _content(args: dict) -> list[dict]:
    """pr_make_article に渡した記事の本文（JSON）を、ブロックの一覧に戻す。

    Args:
        args: pr_make_article の引数

    Returns:
        [{'type', 'value'}]
    """
    # 1. JSON を読む
    return json.loads(args['p_content'])


# ---------------------------------------------------------------------------
# 1. 注記を取り除くとつながる商標のハッシュタグ
# ---------------------------------------------------------------------------

class TestHashtagJoinedByNoticeRemoval:
    """「#ハビタット」+ 注記 +「スタイル」を、生成・編集・下書き化のどれでも拒否する。"""

    @pytest.mark.parametrize('text', JOINED_HASHTAG_TEXTS)
    def test_生成のSNSは捨てる(self, text):
        """生成では、注記を取り除いた文を検査するので trademark で捨てる。"""
        assert _reason(_with_body(text), BRAND) == 'trademark'

    @pytest.mark.parametrize('text', JOINED_HASHTAG_TEXTS)
    def test_生成の記事も捨てる(self, text):
        """記事の段落に書いた場合も trademark で捨てる。"""
        blocks = [*_base_blocks(), {'type': 'text', 'value': text}]
        assert _reason(_article(blocks), BRAND) == 'trademark'

    @pytest.mark.parametrize('text', JOINED_HASHTAG_TEXTS)
    def test_SNSの編集は422(self, text):
        """編集でも、注記を取り除いた本体を検査し直して、本文の商標のハッシュタグとして 422 にする（保存しない）。"""
        resp, saved = _patch(_proposal(), {'body': text})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_TEXT_HASHTAG_ERROR and saved is None

    @pytest.mark.parametrize('text', JOINED_HASHTAG_TEXTS)
    def test_記事の編集は422(self, text):
        """記事の段落に書いた場合も 422。"""
        resp, saved = _patch(_proposal(channel='article', body=_article_body()), {'body': f'{_article_body()}\n\n{text}'})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_TEXT_HASHTAG_ERROR and saved is None

    @pytest.mark.parametrize('text', JOINED_HASHTAG_TEXTS)
    def test_下書き化は422で作らない(self, text):
        """下書き化でも 422 にし、DB 関数を呼ばない。"""
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=f'{_article_body()}\n\n{text}'))
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_TEXT_HASHTAG_ERROR and args is None

    def test_共通関数でも拒否する(self):
        """共通の検査（check_edit_with_notice）が、注記を取り除いた本体で判定し直す。"""
        _, body, error = V.check_edit_with_notice('x', '題', JOINED_HASHTAG_TEXTS[0], [], hashtags_changed=False)
        assert error == V.EDIT_TRADEMARK_TEXT_HASHTAG_ERROR and body == JOINED_HASHTAG_TEXTS[0]


# ---------------------------------------------------------------------------
# 2. 注記を取り除くと見出しになる段落
# ---------------------------------------------------------------------------

# 注記の直前が改行 1 つの段落（「## スタイル」+ 改行 + 注記）。注記を取り除くと「## スタイル」が見出しになる
HEADING_AFTER_REMOVAL_BODY = f'{_article_body()}\n\n作品はハビタット\n\n## スタイル\n{NOTICE}'
# 保存する本文として期待するもの（「## スタイル」を見出しにし、正式な注記の段落を末尾に 1 つ付ける）
HEADING_AFTER_REMOVAL_SAVED = f'{_article_body()}\n\n作品はハビタット\n\n## スタイル\n\n{NOTICE}'


class TestReparseAfterNoticeRemoval:
    """注記を取り除いた記事を保存用テキストに戻して解析し直してから、商標の語を判定する。"""

    def test_共通関数は見出しとして読み直して注記を付ける(self):
        """「作品はハビタット」と見出し「スタイル」をまたぐ語として注記を付け、本体も見出しとして読み直した形にする。"""
        core, saved = V.normalize_trademark_notice('article', '景色の記事', HEADING_AFTER_REMOVAL_BODY)
        assert saved == HEADING_AFTER_REMOVAL_SAVED
        assert V.body_to_blocks(core)[-1] == {'type': 'heading', 'value': 'スタイル'}

    def test_もう一度検査しても同じ結果(self):
        """保存した本文をもう一度検査しても、注記は 1 回のまま変わらない（1 回目と 2 回目の判定が食い違わない）。"""
        _, saved, error = V.check_edit_with_notice('article', '景色の記事', HEADING_AFTER_REMOVAL_BODY, [], hashtags_changed=False)
        assert error is None and saved == HEADING_AFTER_REMOVAL_SAVED
        _, saved2, error2 = V.check_edit_with_notice('article', '景色の記事', saved, [], hashtags_changed=False)
        assert error2 is None and saved2 == saved and saved2.count(NOTICE) == 1

    def test_編集は注記を付けて保存する(self):
        """編集の保存でも、見出しにしてから注記の段落を付けて保存する。"""
        resp, saved = _patch(_proposal(channel='article', title='景色の記事', body=_article_body()),
                             {'body': HEADING_AFTER_REMOVAL_BODY})
        assert resp.status_code == 200 and saved['body'] == HEADING_AFTER_REMOVAL_SAVED

    def test_下書き化も注記を付けて作る(self):
        """下書き化でも、見出し「スタイル」のあとに注記の段落を 1 つ付けて記事を作る。"""
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=HEADING_AFTER_REMOVAL_BODY))
        assert resp.status_code == 200
        content = _content(args)
        assert content[-2:] == [{'type': 'heading', 'value': 'スタイル'}, {'type': 'text', 'value': NOTICE}]
        assert [b['value'] for b in content].count(NOTICE) == 1


# ---------------------------------------------------------------------------
# 3. 注記 + ゼロ幅空白だけの本文・ブロック
# ---------------------------------------------------------------------------

class TestInvisibleOnlyBody:
    """注記を取り除いたあとに見た目に何も出ない文字だけが残るものを、空とみなす。"""

    @pytest.mark.parametrize('text', [f'{NOTICE}{ZWSP}', f'{ZWSP}{NOTICE}', f'{NOTICE}\n{ZWSP}\n'])
    def test_SNSの生成は捨てる(self, text):
        """生成の SNS の本文が注記とゼロ幅空白だけなら invalid_format で捨てる。"""
        assert _reason(_with_body(text), BRAND) == 'invalid_format'

    def test_SNSの生成で元からゼロ幅空白だけの本文も捨てる(self):
        """注記が無くても、ゼロ幅空白だけの本文は空として捨てる。"""
        assert _reason(_with_body(ZWSP * 3), BRAND) == 'invalid_format'

    @pytest.mark.parametrize('text', [f'{NOTICE}{ZWSP}', f'{ZWSP}{NOTICE}'])
    def test_SNSの編集は422(self, text):
        """編集の SNS の本文が注記とゼロ幅空白だけなら、注記だけの本文として 422（保存しない）。"""
        resp, saved = _patch(_proposal(), {'body': text})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_NOTICE_ONLY_ERROR and saved is None

    def test_記事の編集で注記とゼロ幅空白だけなら422(self):
        """記事の本文が注記とゼロ幅空白だけの段落なら、注記だけの本文として 422。"""
        resp, saved = _patch(_proposal(channel='article', body=_article_body()), {'body': f'{NOTICE}{ZWSP}'})
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_NOTICE_ONLY_ERROR and saved is None

    def test_記事の生成で注記とゼロ幅空白のブロックは除く(self):
        """生成の記事のブロックが注記とゼロ幅空白だけなら、注記だけのブロックとして除き、ゼロ幅空白だけのブロックを残さない。"""
        v = _check(_article([*_base_blocks(), {'type': 'text', 'value': f'{NOTICE}{ZWSP}'}]), BRAND)
        assert all(not V._is_blank(b['value']) for b in V.body_to_blocks(v.body))
        assert len(V.body_to_blocks(v.body)) == len(_base_blocks()) and NOTICE not in v.body

    def test_記事の生成で元からゼロ幅空白だけのブロックは捨てる(self):
        """元からゼロ幅空白だけのブロック（注記を含まない）は、空のブロックとして article_blocks で捨てる。"""
        assert _reason(_article([*_base_blocks(), {'type': 'text', 'value': ZWSP}]), BRAND) == 'article_blocks'

    def test_下書き化で注記とゼロ幅空白だけなら422で作らない(self):
        """下書き化でも、本文が注記とゼロ幅空白だけなら 422 にし、DB 関数を呼ばない。"""
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=f'{NOTICE}{ZWSP}'))
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_NOTICE_ONLY_ERROR and args is None

    @pytest.mark.parametrize('text,expected', [
        ('', True), (' \n　', True), (ZWSP, True), (chr(0xFEFF) + chr(0x2060), True), ('a', False), (f'{ZWSP}あ', False),
    ])
    def test_空の判定(self, text, expected):
        """空白・改行・全角空白・ゼロ幅の文字だけなら空、見える文字が 1 つでもあれば空ではない。"""
        assert V._is_blank(text) is expected


# ---------------------------------------------------------------------------
# 4. 文中の表記の揺れた注記
# ---------------------------------------------------------------------------

class TestInlineNoticeVariants:
    """文中・続けて書いた表記の揺れた注記を、注記と同等の範囲だけ取り除く。"""

    @pytest.mark.parametrize('variant', NOTICE_VARIANTS)
    def test_文の途中の揺れた注記を取り除く(self, variant):
        """「作品です。」+ 揺れた注記は、注記の部分だけを取り除き、前の文は残す。"""
        assert V._remove_notice(f'ハビタットスタイルの作品です。{variant}') == 'ハビタットスタイルの作品です。'

    @pytest.mark.parametrize('variant', NOTICE_VARIANTS)
    def test_揺れた注記を続けて2回書いたものも取り除く(self, variant):
        """揺れた注記を 2 回続けた段落は、2 つとも取り除く。"""
        assert V._remove_notice(f'ハビタットスタイルの作品です。\n\n{variant}{variant}') == 'ハビタットスタイルの作品です。'

    def test_前後の文は残す(self):
        """注記の前後に続く文は取り除かない（注記と同等の範囲だけ）。"""
        variant = NOTICE_VARIANTS[0]
        assert V._remove_notice(f'前の文。{variant}後ろの文。') == '前の文。後ろの文。'

    def test_言い回しを変えた文は取り除かない(self):
        """注記と同じにならない文（言い回しを変えたもの）は取り除かない。"""
        text = 'ハビタットスタイルの作品です。※「HABITATSTYLE」は登録商標です。'
        assert V._remove_notice(text) == text

    @pytest.mark.parametrize('variant', NOTICE_VARIANTS)
    def test_生成は正式な注記1回にする(self, variant):
        """生成でも、文中の揺れた注記を取り除いて、正式な注記を末尾に 1 回だけ付ける。"""
        v = _check(_with_body(f'ハビタットスタイルの作品です。{variant}'), BRAND)
        assert v.body == f'ハビタットスタイルの作品です。\n\n{NOTICE}'

    @pytest.mark.parametrize('variant', NOTICE_VARIANTS)
    def test_編集は正式な注記1回にする(self, variant):
        """編集でも、文中の揺れた注記・続けて 2 回書いた注記を、正式な注記 1 回にして保存する。"""
        for body in (f'ハビタットスタイルの作品です。{variant}', f'ハビタットスタイルの作品です。{variant}{variant}'):
            resp, saved = _patch(_proposal(), {'body': body})
            assert resp.status_code == 200 and saved['body'] == f'ハビタットスタイルの作品です。\n\n{NOTICE}'

    def test_下書き化は正式な注記1つにする(self):
        """下書き化でも、段落の途中の揺れた注記を取り除き、正式な注記の段落を 1 つだけ付ける。"""
        variant = NOTICE_VARIANTS[0]
        body = f'{_article_body()}\n\nハビタットスタイルの作品です。{variant}'
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=body))
        assert resp.status_code == 200
        values = [b['value'] for b in _content(args)]
        assert values[-2:] == ['ハビタットスタイルの作品です。', NOTICE] and variant not in args['p_content']


# ---------------------------------------------------------------------------
# 5. 下書き化で保存済みのタグ全体を検査する
# ---------------------------------------------------------------------------

class TestMakeArticleAllTags:
    """下書き化で、保存済みのタグを切らずに全体を検査し、検査で整えたタグを記事に使う。"""

    def test_6個目の商標のタグも422で作らない(self):
        """先頭 5 個に商標のタグが無くても、6 個目にあれば 422 にし、DB 関数を呼ばない。"""
        tags = ['冬', '苔', '鉢', '景色', '自生地', 'ハビタットスタイル']
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=_article_body(), hashtags=tags))
        assert resp.status_code == 422 and resp.json()['detail'] == V.EDIT_TRADEMARK_EXISTING_HASHTAG_ERROR and args is None

    def test_検査で整えたタグを記事に使う(self):
        """先頭の # を除き、重複を除いたタグを記事に渡す（文字列でない値・空のタグは今までどおり除く）。"""
        tags = ['#冬', '冬', '＃苔', '', None, '  ']
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=_article_body(), hashtags=tags))
        assert resp.status_code == 200 and args['p_tags'] == ['冬', '苔']

    def test_上限を超えるタグは形の誤りとして422(self):
        """記事のタグの上限（5 個）を超えて保存されていれば、切らずに形の誤りとして 422 にする（日本語の商標の理由ではない）。"""
        tags = ['冬', '苔', '鉢', '景色', '自生地', '展示']
        resp, args = _make_article(_proposal(channel='article', title='景色の記事', body=_article_body(), hashtags=tags))
        assert resp.status_code == 422 and args is None
        assert resp.json()['detail'] not in V.ADMIN_TRADEMARK_ERRORS
