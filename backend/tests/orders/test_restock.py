"""
再入荷通知のテスト。
対象: backend/app/routes/restock.py・backend/app/services/restock_notify.py・
      backend/app/routes/products.py（在庫 0→1 以上で通知予約）・backend/app/rate_limit.py（restock_limiter）
テスト概要: 二重オプトインの登録 API・確認 API、通知予約の条件、確認済みだけへのメール送信を確認する。
DB（admin_supabase）は下の FakeSb（メモリ上の簡易 DB）、メール送信（send_mail）はモックで、外部には接続しない。
"""
import hashlib
import logging
import re
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

import pytest

from fastapi.testclient import TestClient

from app import rate_limit
from app.main import app
from app.rate_limit import restock_limiter
from app.services import restock_notify
from app.services.restock_notify import build_confirm_mail, build_restock_mail, notify_restock
from tests._helpers import as_admin

# 登録 API のパス
URL = '/api/restock-subscriptions'
# 売り切れ商品の ID
PID = 'p1'


# 確認 API のパス
CONFIRM_URL = URL + '/confirm'
# 売り切れ商品の行
SOLD_OUT = {'id': PID, 'name': 'アガベ チタノタ', 'stock': 0, 'is_published': True}


class FakeQuery:
    """supabase のメソッドチェーンを、メモリ上の表に対して実行する簡易版。

    対応する操作: select・eq・is_・not_.is_・order・limit・update・upsert。
    """

    def __init__(self, db, table):
        """問い合わせを作る。

        Args:
            db: 親の FakeSb
            table: テーブル名
        """
        # 変数の内容: filters: (種類, 列, 値) の条件。op: 操作。payload: 更新・追加の値。opts: upsert の引数。
        self.db, self.table, self.filters = db, table, []
        self.op, self.payload, self.opts, self.max = 'select', None, {}, None

    @property
    def not_(self):
        """次の is_ を否定にするための部品を返す。"""
        outer = self

        class _Not:
            def is_(self, col, val):
                outer.filters.append(('notnull', col, val))
                return outer
        return _Not()

    def select(self, *_a):
        """列の指定は無視する（全列を返す）。"""
        return self

    def eq(self, col, val):
        """列が値と等しい条件を足す。"""
        self.filters.append(('eq', col, val))
        return self

    def is_(self, col, val):
        """列が NULL の条件を足す。"""
        self.filters.append(('null', col, val))
        return self

    def order(self, *_a, **_k):
        """並び順は無視する（追加順のまま）。"""
        return self

    def limit(self, n):
        """返す件数の上限。"""
        self.max = n
        return self

    def update(self, values):
        """更新の操作にする。"""
        self.op, self.payload = 'update', values
        return self

    def upsert(self, values, **opts):
        """追加の操作にする（on_conflict・ignore_duplicates を記録）。"""
        self.op, self.payload, self.opts = 'upsert', values, opts
        return self

    def _match(self, row):
        """行が条件に合うか。"""
        for kind, col, val in self.filters:
            if kind == 'eq' and row.get(col) != val:
                return False
            if kind == 'null' and row.get(col) is not None:
                return False
            if kind == 'notnull' and row.get(col) is None:
                return False
        return True

    def execute(self):
        """実行して data を持つ結果を返す。"""
        db = self.db
        rows = db.tables.setdefault(self.table, [])
        if db.fail_on and db.fail_on(self):
            raise db.fail_exc
        if self.op == 'select':
            out = [dict(r) for r in rows if self._match(r)]
            out = out[: self.max] if self.max is not None else out
            if db.on_select:
                db.on_select(self.table, out)
            return MagicMock(data=out)
        if self.op == 'update':
            # 他のリクエストが先に割り込んだ状況を再現する（一度だけ）
            for r in rows:
                rid = next((v for k, c, v in self.filters if k == 'eq' and c == 'id'), None)
                key = (self.table, r.get('id'))
                if r.get('id') == rid and key in db.race:
                    r.update(db.race.pop(key))
            hit = [r for r in rows if self._match(r)]
            for r in hit:
                r.update(self.payload)
            db.update_log.append((self.table, dict(self.payload), [r.get('id') for r in hit]))
            return MagicMock(data=[dict(r) for r in hit])
        # upsert: 一意キーが同じ行があれば無視（ignore_duplicates）
        cols = self.opts['on_conflict'].split(',')
        if any(all(r.get(c) == self.payload.get(c) for c in cols) for r in rows):
            return MagicMock(data=[])
        db.seq += 1
        row = {'id': f'sub-{db.seq}', 'confirmed_at': None, 'confirm_sent_at': None, 'notified_at': None,
               'confirm_token_hash': None, **self.payload}
        rows.append(row)
        db.upsert_log.append((dict(self.payload), dict(self.opts)))
        return MagicMock(data=[dict(row)])


class FakeSb:
    """admin_supabase の代わり。テーブル名 → 行のリストをメモリに持つ。"""

    def __init__(self, products=None, subs=None):
        """用意する。

        Args:
            products: products の行のリスト。
            subs: restock_subscriptions の行のリスト（足りない列は補う）。
        """
        # 変数の内容: tables: 表。race: 更新の直前に割り込ませる変更。fail_on: 例外にする条件。
        self.tables = {'products': [dict(p) for p in (products or [])], 'restock_subscriptions': []}
        self.seq = 0
        for s in subs or []:
            self.add_sub(**s)
        self.race, self.on_select, self.fail_on, self.fail_exc = {}, None, None, Exception('db down')
        self.update_log, self.upsert_log = [], []

    def add_sub(self, **kw):
        """登録の行を足して返す。"""
        self.seq += 1
        row = {'id': f'sub-{self.seq}', 'product_id': PID, 'email': 'a@example.com', 'lang': 'ja',
               'confirm_token_hash': None, 'confirm_sent_at': None, 'confirmed_at': None, 'notified_at': None, **kw}
        self.tables['restock_subscriptions'].append(row)
        return row

    @property
    def subs(self):
        """登録の行のリスト。"""
        return self.tables['restock_subscriptions']

    def table(self, name):
        """問い合わせを作る。"""
        return FakeQuery(self, name)


def _ago(minutes):
    """今から minutes 分前の ISO 日時。"""
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes)).isoformat()


def _sb(rows=None, subs=None):
    """売り切れ商品（既定）と登録行を持つ FakeSb を作る。

    Args:
        rows: products の行（省略時は売り切れの公開商品 1 件）。
        subs: 最初から入れておく登録行。

    Returns:
        FakeSb。
    """
    return FakeSb([SOLD_OUT] if rows is None else rows, subs)


def _post(sb, body=None, client=None, mail=None, url=URL):
    """登録（または確認）を送る。確認メールの送信（send_mail）はモックする。

    Args:
        sb: FakeSb。
        body: 送る JSON（省略時は正しい登録入力）。
        client: テストクライアント（省略時は新規）。
        mail: send_mail の代わり（省略時は成功する MagicMock。呼び出し記録に使える）。
        url: 送り先。

    Returns:
        (レスポンス, send_mail のモック)。
    """
    # 1. restock ルートと送信部品の DB・メール送信を差し替えて送る。
    payload = body if body is not None else {'product_id': PID, 'email': 'a@example.com', 'lang': 'ja'}
    send = mail if mail is not None else MagicMock(return_value='id')
    with patch('app.routes.restock.admin_supabase', sb), patch.object(restock_notify, 'admin_supabase', sb), \
         patch.object(restock_notify, 'RESEND_API_KEY', 're_test'), patch.object(restock_notify, 'send_mail', send):
        resp = (client or TestClient(app)).post(url, json=payload)
    return resp, send


def _token_of(send, n=-1):
    """送られた確認メール本文のリンクから token を取り出す。"""
    text = send.call_args_list[n].args[1]['text']
    return re.search(r'/official/restock-confirm\?token=([A-Za-z0-9_-]+)', text).group(1)


def _sha(token):
    """token の SHA-256 16 進。"""
    return hashlib.sha256(token.encode()).hexdigest()


class TestSubscribeRestock:
    """POST /api/restock-subscriptions（登録。確認メールを送る）。"""

    def test_売り切れ商品に新規登録すると200でokが返り確認メールが1通送られる(self):
        """未確認の行が一意キー指定で作られ、確認メールが 1 通。この時点では確認済みにならない。"""
        sb = _sb()
        resp, send = _post(sb)
        assert resp.status_code == 200
        assert resp.json() == {'ok': True}
        assert send.call_count == 1
        assert send.call_args.args[1]['to'] == ['a@example.com']
        values, opts = sb.upsert_log[0]
        assert values['product_id'] == PID and values['email'] == 'a@example.com' and values['lang'] == 'ja'
        assert opts['on_conflict'] == 'product_id,email' and opts['ignore_duplicates'] is True
        assert sb.subs[0]['confirmed_at'] is None and sb.subs[0]['confirm_sent_at']

    def test_確認メールの日本語版は件名に商品名が入りリンクが確認画面を指す(self):
        """ja: 件名に商品名・本文に /official/restock-confirm?token= のリンク。"""
        _, send = _post(_sb())
        payload = send.call_args.args[1]
        assert 'アガベ チタノタ' in payload['subject'] and '確認' in payload['subject']
        assert 'アガベ チタノタ' in payload['text']
        assert '/official/restock-confirm?token=' in payload['text']

    def test_確認メールの英語版は英語の件名と本文になる(self):
        """en: 件名に商品名（英語の文面）・リンクは同じ確認画面。"""
        _, send = _post(_sb(), {'product_id': PID, 'email': 'a@example.com', 'lang': 'en'})
        payload = send.call_args.args[1]
        assert 'confirm' in payload['subject'].lower() and 'アガベ チタノタ' in payload['subject']
        assert 'send-only' in payload['text']
        assert '/official/restock-confirm?token=' in payload['text']

    def test_未知の言語の確認メールは日本語として作られる(self):
        """build_confirm_mail は ja・en 以外を ja の文面にする。"""
        subject, text = build_confirm_mail('鉢', 'tkn', 'fr')
        assert '確認してください' in subject and 'token=tkn' in text

    def test_DBにはトークンそのものではなくハッシュだけが保存される(self):
        """メールのリンクの token の SHA-256 が confirm_token_hash に入り、token 自体はどの列にも無い。"""
        sb = _sb()
        _, send = _post(sb)
        token = _token_of(send)
        row = sb.subs[0]
        assert row['confirm_token_hash'] == _sha(token)
        assert token not in [str(v) for v in row.values()]
        assert token not in str(sb.upsert_log) and token not in str(sb.update_log)

    def test_メールは小文字にそろえて保存される(self):
        """大文字混じりのメールは小文字で保存され、確認メールの宛先も小文字。"""
        sb = _sb()
        _, send = _post(sb, {'product_id': PID, 'email': 'Foo.Bar@Example.COM'})
        assert sb.subs[0]['email'] == 'foo.bar@example.com'
        assert send.call_args.args[1]['to'] == ['foo.bar@example.com']

    def test_langを省略するとjaで保存される(self):
        """lang 省略は ja。"""
        sb = _sb()
        _post(sb, {'product_id': PID, 'email': 'a@example.com'})
        assert sb.subs[0]['lang'] == 'ja'

    def test_langにenを指定するとenで保存される(self):
        """lang=en はそのまま保存される。"""
        sb = _sb()
        _post(sb, {'product_id': PID, 'email': 'a@example.com', 'lang': 'en'})
        assert sb.subs[0]['lang'] == 'en'

    def test_在庫がnullの商品は売り切れ扱いで登録できる(self):
        """stock が None のときは 0 扱いで受け付ける。"""
        assert _post(_sb([{**SOLD_OUT, 'stock': None}]))[0].status_code == 200

    def test_新規_重複_確認済み_未確認のどれでも応答は同じになる(self):
        """メールの登録状況を推測させないため、本文もステータスも全部 {ok:true}・200。"""
        sb = _sb()
        responses = [_post(sb)[0]]  # 新規
        responses.append(_post(sb)[0])  # 未確認の重複（10 分以内）
        sb.subs[0]['confirmed_at'] = _ago(1)
        responses.append(_post(sb)[0])  # 確認済み
        for r in responses:
            assert r.status_code == 200 and r.json() == {'ok': True}

    def test_メール形式が不正だと422になり保存されない(self):
        """メール形式不正は 422 で DB に触れず、メールも送らない。"""
        sb = _sb()
        resp, send = _post(sb, {'product_id': PID, 'email': 'not-an-email'})
        assert resp.status_code == 422
        assert sb.subs == [] and send.call_count == 0

    def test_langが不正だと422になる(self):
        """ja・en 以外の lang は 422。"""
        assert _post(_sb(), {'product_id': PID, 'email': 'a@example.com', 'lang': 'fr'})[0].status_code == 422

    def test_商品が無いと404になる(self):
        """該当行が 0 件なら 404 で保存もメール送信もしない。"""
        sb = _sb([])
        resp, send = _post(sb)
        assert resp.status_code == 404
        assert sb.subs == [] and send.call_count == 0

    def test_非公開商品は404になる(self):
        """is_published=True で絞るので、非公開は行が返らず 404。"""
        sb = _sb([{**SOLD_OUT, 'is_published': False}])
        resp, send = _post(sb)
        assert resp.status_code == 404
        assert sb.subs == [] and send.call_count == 0

    def test_商品IDの形が不正でDBが失敗しても404になる(self):
        """UUID でない ID で DB が例外を出しても 404。"""
        sb = _sb()
        sb.fail_on = lambda q: q.table == 'products'
        assert _post(sb)[0].status_code == 404

    def test_在庫があると409になり保存されずメールも送られない(self):
        """在庫 1 以上の商品は 409。"""
        sb = _sb([{**SOLD_OUT, 'stock': 1}])
        resp, send = _post(sb)
        assert resp.status_code == 409
        assert sb.subs == [] and send.call_count == 0

    def test_同じIPから6回目は429になる(self):
        """1 分 5 回まで通り、6 回目は 429。"""
        sb = _sb()
        client = TestClient(app)
        codes = [_post(sb, client=client)[0].status_code for _ in range(6)]
        assert codes == [200] * 5 + [429]

    def test_restock_limiterはreset_allで消える(self):
        """上限まで使っても reset_all() 後はまた通る。"""
        ip = 'unit-ip'
        for _ in range(5):
            restock_limiter.check(ip)
        rate_limit.reset_all()
        restock_limiter.check(ip)  # 例外が出ないこと


class TestConfirmMailResend:
    """未確認の行への再登録・確認済みの行への再登録・送信失敗の動き。"""

    def test_10分以内の再登録では確認メールを再送しない(self):
        """前回送信が 5 分前なら送らず、トークンも変わらない。応答は同じ ok。"""
        old_hash = _sha('old')
        sb = _sb(subs=[{'confirm_token_hash': old_hash, 'confirm_sent_at': _ago(5)}])
        resp, send = _post(sb)
        assert resp.status_code == 200 and resp.json() == {'ok': True}
        assert send.call_count == 0
        assert sb.subs[0]['confirm_token_hash'] == old_hash

    def test_10分を過ぎた再登録では新しいトークンで再送し旧リンクは無効になる(self):
        """11 分前なら新トークンのハッシュに差し替えて再送し、旧トークンでの確認は 404。"""
        sb = _sb(subs=[{'confirm_token_hash': _sha('old'), 'confirm_sent_at': _ago(11)}])
        _, send = _post(sb)
        assert send.call_count == 1
        new = _token_of(send)
        assert new != 'old' and sb.subs[0]['confirm_token_hash'] == _sha(new)
        assert _post(sb, {'token': 'old'}, url=CONFIRM_URL)[0].status_code == 404
        assert _post(sb, {'token': new}, url=CONFIRM_URL)[0].status_code == 200

    def test_送信日時が無い未確認の行は再登録で送られる(self):
        """confirm_sent_at が NULL（前回送信失敗など）なら、すぐ再送する。"""
        sb = _sb(subs=[{'confirm_token_hash': _sha('old'), 'confirm_sent_at': None}])
        _, send = _post(sb)
        assert send.call_count == 1 and sb.subs[0]['confirm_sent_at']

    def test_再送時に言語も更新される(self):
        """未確認の行の再送で lang が新しい値になる。"""
        sb = _sb(subs=[{'lang': 'ja', 'confirm_sent_at': _ago(30)}])
        _post(sb, {'product_id': PID, 'email': 'a@example.com', 'lang': 'en'})
        assert sb.subs[0]['lang'] == 'en'

    def test_同時の再登録でも確認メールは1通だけ送られる(self):
        """選択のあとに別のリクエストが送信日時を更新した場合、権利が取れず送らない。"""
        sb = _sb(subs=[{'confirm_sent_at': _ago(30)}])
        sb.race[('restock_subscriptions', 'sub-1')] = {'confirm_sent_at': _ago(0)}
        resp, send = _post(sb)
        assert resp.status_code == 200 and send.call_count == 0

    def test_確認済みで未通知の行への再登録は何も変えず確認メールも送らない(self):
        """確認済み・未通知の行は、lang も含めて一切変わらない（第三者が状態を変えられない）。"""
        sb = _sb(subs=[{'confirmed_at': _ago(100), 'confirm_token_hash': _sha('keep'), 'confirm_sent_at': _ago(200), 'lang': 'ja'}])
        before = dict(sb.subs[0])
        resp, send = _post(sb, {'product_id': PID, 'email': 'a@example.com', 'lang': 'en'})
        assert resp.status_code == 200 and resp.json() == {'ok': True}
        assert send.call_count == 0
        assert sb.subs[0] == before
        assert sb.update_log == []

    def test_確認済みで通知済みの行への再登録はconfirmed_atがNULLになり確認メールが送られる(self):
        """通知済みの行は新たな確認が必須。confirmed_at を NULL に戻し、新トークンのハッシュ・言語に差し替えて 1 通送る。"""
        sb = _sb(subs=[{'confirmed_at': _ago(100), 'notified_at': _ago(50), 'confirm_token_hash': _sha('old'),
                        'confirm_sent_at': _ago(200), 'lang': 'ja'}])
        resp, send = _post(sb, {'product_id': PID, 'email': 'a@example.com', 'lang': 'en'})
        assert resp.status_code == 200 and resp.json() == {'ok': True}
        assert send.call_count == 1
        new = _token_of(send)
        row = sb.subs[0]
        assert row['confirmed_at'] is None and row['confirm_token_hash'] == _sha(new) != _sha('old')
        assert row['lang'] == 'en'
        assert 'Please confirm' in send.call_args.args[1]['subject']
        # 通知済みの印は、確認が済むまで残る（確認前に再入荷メールの対象にならない）
        assert row['notified_at']

    def test_再確認が済むまでは再入荷メールの対象にならない(self):
        """通知済みから再登録した直後（未確認）は、在庫が戻っても notify_restock は送らない。"""
        sb = _sb(subs=[{'confirmed_at': _ago(100), 'notified_at': _ago(50), 'confirm_sent_at': _ago(200)}])
        _post(sb)
        mail = MagicMock(return_value='id')
        with patch.object(restock_notify, 'admin_supabase', sb), patch.object(restock_notify, 'RESEND_API_KEY', 're_test'), \
             patch.object(restock_notify, 'send_mail', mail):
            assert notify_restock(PID) == 0
        assert mail.call_count == 0

    def test_通知済みの行を再確認したあとの次の入荷で再び通知される(self):
        """通知済み → 再登録 → 確認 → 次の再入荷で 1 通届く（ユーザーが再登録した目的）。"""
        sb = _sb(subs=[{'confirmed_at': _ago(100), 'notified_at': _ago(50), 'confirm_sent_at': _ago(200)}])
        _, send = _post(sb)
        assert _post(sb, {'token': _token_of(send)}, url=CONFIRM_URL)[0].status_code == 200
        mail = MagicMock(return_value='id')
        with patch.object(restock_notify, 'admin_supabase', sb), patch.object(restock_notify, 'RESEND_API_KEY', 're_test'), \
             patch.object(restock_notify, 'send_mail', mail):
            sent = notify_restock(PID)
        assert sent == 1
        assert mail.call_count == 1

    def test_通知済みの行も前回送信から10分以内なら何もしない(self):
        """通知済み・確認済みでも confirm_sent_at が 5 分前なら、変更も送信もしない。"""
        sb = _sb(subs=[{'confirmed_at': _ago(100), 'notified_at': _ago(50), 'confirm_sent_at': _ago(5)}])
        before = dict(sb.subs[0])
        resp, send = _post(sb)
        assert resp.status_code == 200 and send.call_count == 0
        assert sb.subs[0] == before

    def test_通知済みの行も10分を過ぎれば再送される(self):
        """11 分前なら再送される。"""
        sb = _sb(subs=[{'confirmed_at': _ago(100), 'notified_at': _ago(50), 'confirm_sent_at': _ago(11)}])
        _, send = _post(sb)
        assert send.call_count == 1 and sb.subs[0]['confirmed_at'] is None

    def test_通知済みの行の再登録で権利取得の更新は通知済みかつ送信日時が同じ行だけが対象になる(self):
        """選択のあとに別のリクエストが送信日時を更新していたら、権利が取れず送らず、行も変えない。"""
        sb = _sb(subs=[{'confirmed_at': _ago(100), 'notified_at': _ago(50), 'confirm_sent_at': _ago(30)}])
        sb.race[('restock_subscriptions', 'sub-1')] = {'confirm_sent_at': _ago(0)}
        _, send = _post(sb)
        assert send.call_count == 0 and sb.subs[0]['confirmed_at']

    def test_通知済みの行で選択のあとに通知待ちへ戻されていたら再確認に切り替えない(self):
        """選択のあとで notified_at が NULL に戻っていた（条件 notified_at IS NOT NULL に合わない）なら更新も送信もしない。"""
        sb = _sb(subs=[{'confirmed_at': _ago(100), 'notified_at': _ago(50), 'confirm_sent_at': _ago(30)}])
        sb.race[('restock_subscriptions', 'sub-1')] = {'notified_at': None}
        _, send = _post(sb)
        assert send.call_count == 0 and sb.subs[0]['confirmed_at']

    def test_未確認の行で選択のあとに確認済みになっていたら再送しない(self):
        """未確認の行の権利取得は confirmed_at IS NULL を含む。選択後に確認済みになったら送らず、ハッシュも変えない。"""
        sb = _sb(subs=[{'confirm_token_hash': _sha('old'), 'confirm_sent_at': _ago(30)}])
        sb.race[('restock_subscriptions', 'sub-1')] = {'confirmed_at': _ago(0)}
        _, send = _post(sb)
        assert send.call_count == 0 and sb.subs[0]['confirm_token_hash'] == _sha('old')

    def test_再送後は旧トークンで確認が成立しない(self):
        """再送でハッシュが差し替わったあと、旧トークンは 404、新トークンは 200。確認済みにもならない。"""
        sb = _sb(subs=[{'confirm_token_hash': _sha('old'), 'confirm_sent_at': _ago(30)}])
        _, send = _post(sb)
        new = _token_of(send)
        assert _post(sb, {'token': 'old'}, url=CONFIRM_URL)[0].status_code == 404
        assert sb.subs[0]['confirmed_at'] is None
        assert _post(sb, {'token': new}, url=CONFIRM_URL)[0].status_code == 200

    def test_通知済みの再確認後は旧トークンも新トークンも1度確認した行には使い回せない(self):
        """通知済み → 再登録 → 新トークンで確認 → 旧トークンは 404。"""
        sb = _sb(subs=[{'confirmed_at': _ago(100), 'notified_at': _ago(50), 'confirm_token_hash': _sha('old'), 'confirm_sent_at': _ago(30)}])
        _, send = _post(sb)
        new = _token_of(send)
        assert _post(sb, {'token': new}, url=CONFIRM_URL)[0].status_code == 200
        assert sb.subs[0]['confirmed_at']
        assert _post(sb, {'token': 'old'}, url=CONFIRM_URL)[0].status_code == 404

    def test_確認メールの送信に失敗しても200でokを返しconfirm_sent_atをNULLに戻す(self):
        """送信例外は 500 にせず、次の再登録で送れるよう送信日時を NULL に戻す。"""
        sb = _sb()
        resp, send = _post(sb, mail=MagicMock(side_effect=Exception('resend down')))
        assert resp.status_code == 200 and resp.json() == {'ok': True}
        assert sb.subs[0]['confirm_sent_at'] is None
        # すぐ再登録すれば再送される
        _, send2 = _post(sb)
        assert send2.call_count == 1

    def test_送信失敗の応答は成功時と同じ本文になる(self):
        """失敗と成功で差が出ない（メールの存在を推測させない）。"""
        ok = _post(_sb())[0]
        ng = _post(_sb(), mail=MagicMock(side_effect=Exception('x')))[0]
        assert (ok.status_code, ok.json()) == (ng.status_code, ng.json())

    def test_RESEND_API_KEY未設定なら送らず200で返る(self):
        """キーが空なら send_mail は呼ばれず、応答は同じ ok。"""
        sb = _sb()
        send = MagicMock()
        with patch('app.routes.restock.admin_supabase', sb), patch.object(restock_notify, 'RESEND_API_KEY', ''), \
             patch.object(restock_notify, 'send_mail', send):
            resp = TestClient(app).post(URL, json={'product_id': PID, 'email': 'a@example.com'})
        assert resp.status_code == 200 and send.call_count == 0

    def test_ログにメールアドレスもトークンも出ない(self, caplog):
        """送信失敗の例外本文にメール・トークンが含まれていても、ログには出ない。"""
        sb = _sb()
        send = MagicMock(side_effect=lambda *a: (_ for _ in ()).throw(
            Exception(f'failed for a@example.com {a[1]["text"]}')))
        with caplog.at_level(logging.DEBUG):
            _post(sb, mail=send)
        token = re.search(r'token=([A-Za-z0-9_-]+)', send.call_args.args[1]['text']).group(1)
        assert 'a@example.com' not in caplog.text and token not in caplog.text

    def test_保存で例外が出ると固定本文の500になりログに詳細を出さない(self, caplog):
        """DB 例外にメールが含まれていても、応答は固定本文・ログは型とコードだけ。"""
        sb = _sb()

        class Boom(Exception):
            code = '23505'
        sb.fail_on = lambda q: q.table == 'restock_subscriptions'
        sb.fail_exc = Boom('duplicate key a@example.com')
        with caplog.at_level(logging.DEBUG):
            resp, _ = _post(sb)
        assert resp.status_code == 500
        assert resp.json() == {'detail': 'Internal error'}
        assert 'a@example.com' not in resp.text and 'a@example.com' not in caplog.text
        assert 'Boom(code=23505)' in caplog.text


class TestMailLimit:
    """宛先（小文字メール）ごとの確認メールの送信枠（10 分に 3 通）。"""

    @staticmethod
    def _multi(n):
        """売り切れ商品 n 件を持つ FakeSb。"""
        return FakeSb([{'id': f'p{i}', 'name': f'鉢{i}', 'stock': 0, 'is_published': True} for i in range(1, n + 1)])

    def test_同じ宛先へ複数商品に続けて登録しても4通目以降は送らず保存もしない(self):
        """3 通まで送られ、4・5 件目は応答は ok のまま送らず行も作らない。"""
        sb = self._multi(5)
        client = TestClient(app)
        results = []
        for i in range(1, 6):
            rate_limit.restock_limiter.reset()
            resp, send = _post(sb, {'product_id': f'p{i}', 'email': 'a@example.com'}, client=client)
            assert resp.status_code == 200 and resp.json() == {'ok': True}
            results.append(send.call_count)
        assert results == [1, 1, 1, 0, 0]
        assert len(sb.subs) == 3

    def test_大文字小文字違いの同じ宛先は同じ枠を使う(self):
        """A@Example.com と a@example.com は小文字にそろえて同じ枠。"""
        sb = self._multi(4)
        client = TestClient(app)
        counts = []
        for i, mail in enumerate(['A@Example.com', 'a@example.com', 'A@EXAMPLE.COM', 'a@Example.com'], start=1):
            rate_limit.restock_limiter.reset()
            counts.append(_post(sb, {'product_id': f'p{i}', 'email': mail}, client=client)[1].call_count)
        assert counts == [1, 1, 1, 0]

    def test_宛先が違えば別の枠になる(self):
        """別のメールアドレスは枠を共有しない。"""
        sb = self._multi(4)
        client = TestClient(app)
        for i in range(1, 5):
            rate_limit.restock_limiter.reset()
            assert _post(sb, {'product_id': f'p{i}', 'email': f'u{i}@example.com'}, client=client)[1].call_count == 1

    def test_枠を超えた再送も送られず行も変わらない(self):
        """枠を使い切った宛先の未確認の行（10 分経過）への再登録は、送らず更新もしない。"""
        sb = self._multi(4)
        client = TestClient(app)
        for i in range(1, 4):
            rate_limit.restock_limiter.reset()
            _post(sb, {'product_id': f'p{i}', 'email': 'a@example.com'}, client=client)
        sb.add_sub(product_id='p4', email='a@example.com', confirm_token_hash=_sha('old'), confirm_sent_at=_ago(30))
        rate_limit.restock_limiter.reset()
        _, send = _post(sb, {'product_id': 'p4', 'email': 'a@example.com'}, client=client)
        assert send.call_count == 0 and sb.subs[-1]['confirm_token_hash'] == _sha('old')

    def test_reset_allで宛先の枠も消える(self):
        """restock_mail_limiter は reset_all() に含まれる。"""
        for _ in range(3):
            rate_limit.restock_mail_limiter.check('x@example.com')
        rate_limit.reset_all()
        rate_limit.restock_mail_limiter.check('x@example.com')  # 例外が出ないこと

    def test_枠が尽きても応答は成功時と同じ本文になる(self):
        """4 通目でも 200・{ok:true}（枠の状態を推測させない）。"""
        sb = self._multi(4)
        client = TestClient(app)
        resps = []
        for i in range(1, 5):
            rate_limit.restock_limiter.reset()
            resps.append(_post(sb, {'product_id': f'p{i}', 'email': 'a@example.com'}, client=client)[0])
        assert {(r.status_code, r.text) for r in resps} == {(200, resps[0].text)}


class TestConfirmRestock:
    """POST /api/restock-subscriptions/confirm（確認）。"""

    def _registered(self):
        """登録を 1 件済ませ、(sb, token) を返す。"""
        sb = _sb()
        _, send = _post(sb)
        return sb, _token_of(send)

    def test_正しいトークンで確認すると確認済みになり商品名が返る(self):
        """confirmed_at が入り、{ok:true, product_name}。"""
        sb, token = self._registered()
        resp, _ = _post(sb, {'token': token}, url=CONFIRM_URL)
        assert resp.status_code == 200
        assert resp.json() == {'ok': True, 'product_name': 'アガベ チタノタ'}
        assert sb.subs[0]['confirmed_at']

    def test_再度送っても同じ応答で確認日時は上書きされない(self):
        """2 回目も同じ 200。confirmed_at は最初の値のまま。"""
        sb, token = self._registered()
        r1, _ = _post(sb, {'token': token}, url=CONFIRM_URL)
        first = sb.subs[0]['confirmed_at']
        r2, _ = _post(sb, {'token': token}, url=CONFIRM_URL)
        assert r1.json() == r2.json() and r2.status_code == 200
        assert sb.subs[0]['confirmed_at'] == first

    def test_通知済みの行を新しいリンクで確認すると通知済みの印が外れる(self):
        """未確認→確認済みに変える更新で notified_at が NULL に戻る。"""
        sb = _sb(subs=[{'confirmed_at': _ago(100), 'notified_at': _ago(50), 'confirm_sent_at': _ago(200)}])
        _, send = _post(sb)
        assert sb.subs[0]['confirmed_at'] is None and sb.subs[0]['notified_at']
        resp, _ = _post(sb, {'token': _token_of(send)}, url=CONFIRM_URL)
        assert resp.status_code == 200
        assert sb.subs[0]['confirmed_at'] and sb.subs[0]['notified_at'] is None

    def test_同じリンクを2回送っても確認日時と通知済みの印は変わらない(self):
        """確認後に通知済みになった行へ同じ token をもう一度送っても、通知状態・確認日時は変わらず再び通知待ちにならない。"""
        sb, token = self._registered()
        _post(sb, {'token': token}, url=CONFIRM_URL)
        sb.subs[0]['notified_at'] = _ago(1)
        first, notified = sb.subs[0]['confirmed_at'], sb.subs[0]['notified_at']
        resp, _ = _post(sb, {'token': token}, url=CONFIRM_URL)
        assert resp.status_code == 200
        assert sb.subs[0]['confirmed_at'] == first and sb.subs[0]['notified_at'] == notified

    def test_不明なトークンは404になる(self):
        """どの行のハッシュにも合わない token は 404 で何も変わらない。"""
        sb, _ = self._registered()
        resp, _ = _post(sb, {'token': 'unknown'}, url=CONFIRM_URL)
        assert resp.status_code == 404
        assert sb.subs[0]['confirmed_at'] is None

    def test_ハッシュ値そのものをトークンとして送っても404になる(self):
        """DB に保存されているハッシュを token にしても確認できない。"""
        sb, _ = self._registered()
        resp, _ = _post(sb, {'token': sb.subs[0]['confirm_token_hash']}, url=CONFIRM_URL)
        assert resp.status_code == 404

    def test_更新の直前に別のリクエストが先に確認していたら成功扱いになる(self):
        """ハッシュ一致かつ未確認の行だけ更新する。更新が空でも同じハッシュで確認済みの行があれば 200。"""
        sb, token = self._registered()
        sb.race[('restock_subscriptions', 'sub-1')] = {'confirmed_at': _ago(0)}
        resp, _ = _post(sb, {'token': token}, url=CONFIRM_URL)
        assert resp.status_code == 200 and resp.json()['ok'] is True

    def test_更新の直前にトークンが差し替わっていたら404になり確認済みにならない(self):
        """照合のあとで再送のハッシュ差し替えが入ったら、旧トークンでは確認が成立しない。"""
        sb, token = self._registered()
        sb.race[('restock_subscriptions', 'sub-1')] = {'confirm_token_hash': _sha('new-token')}
        resp, _ = _post(sb, {'token': token}, url=CONFIRM_URL)
        assert resp.status_code == 404
        assert sb.subs[0]['confirmed_at'] is None

    def test_確認の更新条件はハッシュ一致かつ未確認の行だけになる(self):
        """update の対象は未確認の行 1 件で、確認済みの行の確認日時は上書きされない。"""
        sb, token = self._registered()
        _post(sb, {'token': token}, url=CONFIRM_URL)
        first = sb.subs[0]['confirmed_at']
        sb.update_log.clear()
        _post(sb, {'token': token}, url=CONFIRM_URL)
        assert sb.update_log == [] and sb.subs[0]['confirmed_at'] == first

    def test_商品が消えていても確認はでき商品名は空になる(self):
        """商品の行が無くても 200、product_name は空文字。"""
        sb, token = self._registered()
        sb.tables['products'].clear()
        resp, _ = _post(sb, {'token': token}, url=CONFIRM_URL)
        assert resp.status_code == 200 and resp.json() == {'ok': True, 'product_name': ''}

    def test_tokenが空_欠落_長すぎるときは422になる(self):
        """空文字・token なし・201 文字は 422（DB に触れない）。"""
        sb = _sb()
        for body in ({'token': ''}, {}, {'token': 'x' * 201}):
            assert _post(sb, body, url=CONFIRM_URL)[0].status_code == 422

    def test_同じIPから6回目は429になる(self):
        """確認 API も 1 分 5 回まで。"""
        sb = _sb()
        client = TestClient(app)
        codes = [_post(sb, {'token': 'x'}, client=client, url=CONFIRM_URL)[0].status_code for _ in range(6)]
        assert codes == [404] * 5 + [429]

    def test_登録と確認は同じ回数制限を共有する(self):
        """restock_limiter を共有するため、登録 3 回+確認 3 回の 6 回目で 429。"""
        sb = _sb()
        client = TestClient(app)
        codes = [_post(sb, client=client)[0].status_code for _ in range(3)]
        codes += [_post(sb, {'token': 'x'}, client=client, url=CONFIRM_URL)[0].status_code for _ in range(3)]
        assert codes[-1] == 429

    def test_確認でDB例外が出ると固定本文の500になる(self):
        """DB 失敗は詳細を出さない 500。"""
        sb = _sb()
        sb.fail_on = lambda q: q.table == 'restock_subscriptions'
        resp, _ = _post(sb, {'token': 'x'}, url=CONFIRM_URL)
        assert resp.status_code == 500 and resp.json() == {'detail': 'Internal error'}

    def test_ログにトークンが出ない(self, caplog):
        """確認の成功・失敗どちらでもトークンはログに出ない。"""
        sb, token = self._registered()
        with caplog.at_level(logging.DEBUG):
            _post(sb, {'token': token}, url=CONFIRM_URL)
            _post(sb, {'token': 'bad-token-zzz'}, url=CONFIRM_URL)
        assert token not in caplog.text and 'bad-token-zzz' not in caplog.text



def _put_body(stock):
    """商品更新 PUT の正しい入力を返す。

    Args:
        stock: 更新後の在庫数。

    Returns:
        JSON 用の辞書。
    """
    # 1. 最低限の商品内容を作る。
    return {'name': '商品', 'description': '', 'price': 1000, 'stock': stock, 'image_urls': [], 'tags': [],
            'is_published': True, 'display_order': 1, 'category': 'アガベ'}


def _products_sb(before):
    """更新前の在庫 before・更新後の行を返す products 用モックを作る。

    Args:
        before: 更新前の在庫（'fail' なら取得で例外、None なら行なし）。

    Returns:
        モック。
    """
    # 1. 更新前の在庫取得（select）と更新（update）を別々に設定する。
    sb = MagicMock()
    sel = sb.table.return_value.select.return_value.eq.return_value.execute
    if before == 'fail':
        sel.side_effect = Exception('boom')
    else:
        sel.return_value.data = [] if before is None else [{'stock': before}]
    sb.table.return_value.update.return_value.eq.return_value.execute.return_value.data = [{'id': 'p1', 'stock': 5}]
    return sb


def _call(method, before, after):
    """PUT か PATCH を呼び、notify_restock のモックを返す。

    Args:
        method: 'put' か 'patch'。
        before: 更新前の在庫。
        after: 更新後の在庫。

    Returns:
        (レスポンス, notify_restock のモック)。
    """
    # 1. 認証を通し、notify_restock をモックして呼ぶ（TestClient は応答後に BackgroundTasks を実行する）。
    sb = _products_sb(before)
    with as_admin(), patch('app.routes.products.admin_supabase', sb), \
         patch('app.routes.products.notify_restock') as notify:
        c = TestClient(app)
        if method == 'put':
            resp = c.put('/api/products/p1', json=_put_body(after))
        else:
            resp = c.patch('/api/products/p1/stock', json={'stock': after})
    return resp, notify


class TestRestockScheduling:
    """在庫更新で再入荷通知が予約される条件。"""

    def test_PUTで在庫が0から1以上になると通知が予約される(self):
        """PUT で 0 → 5 なら notify_restock が 1 回実行される。"""
        resp, notify = _call('put', 0, 5)
        assert resp.status_code == 200
        notify.assert_called_once_with('p1')

    def test_PATCHで在庫が0から1以上になると通知が予約される(self):
        """PATCH stock で 0 → 3 なら notify_restock が 1 回実行される。"""
        resp, notify = _call('patch', 0, 3)
        assert resp.status_code == 200
        notify.assert_called_once_with('p1')

    def test_在庫が0のままなら予約されない(self):
        """0 → 0 は予約されない。"""
        for m in ('put', 'patch'):
            resp, notify = _call(m, 0, 0)
            assert resp.status_code == 200
            notify.assert_not_called()

    def test_在庫が1以上から1以上でも予約されない(self):
        """2 → 7 は予約されない。"""
        for m in ('put', 'patch'):
            _, notify = _call(m, 2, 7)
            notify.assert_not_called()

    def test_在庫が1以上から0になっても予約されない(self):
        """4 → 0 は予約されない。"""
        for m in ('put', 'patch'):
            _, notify = _call(m, 4, 0)
            notify.assert_not_called()

    def test_更新前の在庫が取れないときは予約されず更新は成功する(self):
        """取得失敗・行なしでも更新は 200 で、通知は予約されない。"""
        for before in ('fail', None):
            for m in ('put', 'patch'):
                resp, notify = _call(m, before, 5)
                assert resp.status_code == 200
                notify.assert_not_called()

    def test_更新前の在庫が負でも1以上になれば予約される(self):
        """-1 → 2 は 0 以下からの遷移なので予約される。"""
        _, notify = _call('patch', -1, 2)
        notify.assert_called_once_with('p1')



def _run(sb, key='re_test', send=None):
    """notify_restock を DB・メールをモックして実行する。

    Args:
        sb: FakeSb。
        key: RESEND_API_KEY の値。
        send: send_mail の代わり。

    Returns:
        (送信件数, send_mail モック)。
    """
    # 1. 差し替えて実行する。
    mail = send or MagicMock(return_value='id')
    with patch.object(restock_notify, 'admin_supabase', sb), \
         patch.object(restock_notify, 'RESEND_API_KEY', key), \
         patch.object(restock_notify, 'send_mail', mail):
        return notify_restock(PID), mail


# 公開中の商品行
PRODUCT = [{'id': PID, 'name': 'アガベ チタノタ', 'is_published': True}]


def _confirmed(n, **kw):
    """確認済みで未通知の登録行を n 件ぶん作る。"""
    return [{'email': f'u{i}@x.com', 'confirmed_at': _ago(10), **kw} for i in range(1, n + 1)]


class TestNotifyRestock:
    """notify_restock の動き。"""

    def test_確認済みで未通知の登録者全員にメールを送る(self):
        """確認済み 2 件に 1 通ずつ送り、notified_at が入る。"""
        sb = FakeSb(PRODUCT, [{'email': 'a@x.com', 'confirmed_at': _ago(5)},
                              {'email': 'b@x.com', 'lang': 'en', 'confirmed_at': _ago(5)}])
        n, mail = _run(sb)
        assert n == 2
        assert [c.args[1]['to'] for c in mail.call_args_list] == [['a@x.com'], ['b@x.com']]
        assert all(r['notified_at'] for r in sb.subs)

    def test_確認前の登録には再入荷メールを送らない(self):
        """confirmed_at が NULL の行は対象外。権利も取らない。"""
        sb = FakeSb(PRODUCT, [{'email': 'a@x.com'}, {'email': 'b@x.com', 'confirmed_at': _ago(5)}])
        n, mail = _run(sb)
        assert n == 1 and mail.call_args.args[1]['to'] == ['b@x.com']
        assert sb.subs[0]['notified_at'] is None

    def test_通知済みの行には送らない(self):
        """notified_at がある行は対象外。"""
        sb = FakeSb(PRODUCT, [{'email': 'a@x.com', 'confirmed_at': _ago(5), 'notified_at': _ago(1)}])
        n, mail = _run(sb)
        assert n == 0 and mail.call_count == 0

    def test_別の商品の登録には送らない(self):
        """product_id が違う行は対象外。"""
        sb = FakeSb(PRODUCT, [{'email': 'a@x.com', 'product_id': 'other', 'confirmed_at': _ago(5)}])
        assert _run(sb)[0] == 0

    def test_権利を取れなかった行には送らない(self):
        """取得のあとで他が notified_at を入れた行は更新が 0 件で、送らない。"""
        sb = FakeSb(PRODUCT, _confirmed(2))
        sb.race[('restock_subscriptions', 'sub-1')] = {'notified_at': _ago(0)}
        n, mail = _run(sb)
        assert n == 1 and mail.call_count == 1
        assert mail.call_args.args[1]['to'] == ['u2@x.com']

    def test_送信に失敗するとnotified_atをNULLに戻し他の登録者へは送り続ける(self):
        """1 件目が失敗しても 2 件目は送り、1 件目だけ NULL に戻る。"""
        sb = FakeSb(PRODUCT, _confirmed(2))
        mail = MagicMock(side_effect=[Exception('resend down'), 'id'])
        n, _ = _run(sb, send=mail)
        assert n == 1 and mail.call_count == 2
        assert sb.subs[0]['notified_at'] is None and sb.subs[1]['notified_at']

    def test_全員の送信が失敗しても無限ループせず各1回だけ試す(self):
        """失敗して戻した行が次の取得に再び出ても、seen で除かれて 1 回ずつで終わる。"""
        sb = FakeSb(PRODUCT, _confirmed(3))
        mail = MagicMock(side_effect=Exception('down'))
        n, _ = _run(sb, send=mail)
        assert n == 0 and mail.call_count == 3
        assert all(r['notified_at'] is None for r in sb.subs)

    def test_1回の取得件数を超える登録者にも未通知がなくなるまで送る(self):
        """PAGE_SIZE=2 で 5 件でも、ループして全員に送る。"""
        sb = FakeSb(PRODUCT, _confirmed(5))
        with patch.object(restock_notify, 'PAGE_SIZE', 2):
            n, mail = _run(sb)
        assert n == 5 and mail.call_count == 5
        assert all(r['notified_at'] for r in sb.subs)

    def test_ループは最大回数で打ち切られる(self):
        """PAGE_SIZE=2・MAX_ROUNDS=2 で 5 件なら 4 件まで（残りは次回）。"""
        sb = FakeSb(PRODUCT, _confirmed(5))
        with patch.object(restock_notify, 'PAGE_SIZE', 2), patch.object(restock_notify, 'MAX_ROUNDS', 2):
            n, _ = _run(sb)
        assert n == 4
        assert sum(1 for r in sb.subs if r['notified_at'] is None) == 1

    def test_RESEND_API_KEY未設定なら何もしない(self):
        """キーが空なら DB にもメールにも触れず 0。"""
        sb = FakeSb(PRODUCT, _confirmed(1))
        n, mail = _run(sb, key='')
        assert n == 0 and mail.call_count == 0 and sb.update_log == []

    def test_非公開商品では何もしない(self):
        """is_published=False なら送らず権利も取らない。"""
        sb = FakeSb([{**PRODUCT[0], 'is_published': False}], _confirmed(1))
        n, mail = _run(sb)
        assert n == 0 and mail.call_count == 0 and sb.update_log == []

    def test_商品が無いときは何もしない(self):
        """商品行が無ければ 0。"""
        n, mail = _run(FakeSb([], _confirmed(1)))
        assert n == 0 and mail.call_count == 0

    def test_DB取得で例外が出ても外へ出さず0を返す(self):
        """DB 例外は握りつぶして 0。"""
        sb = FakeSb(PRODUCT, _confirmed(1))
        sb.fail_on = lambda q: True
        n, _ = _run(sb)
        assert n == 0

    def test_対象が0件なら送らない(self):
        """確認済み未通知の登録が無ければ送らない。"""
        n, mail = _run(FakeSb(PRODUCT, []))
        assert n == 0 and mail.call_count == 0

    def test_日本語の登録者には日本語の件名と本文が届く(self):
        """ja の件名・本文に商品名と商品ページ URL が入る。"""
        sb = FakeSb(PRODUCT, _confirmed(1))
        _, mail = _run(sb)
        payload = mail.call_args.args[1]
        assert '再入荷しました' in payload['subject']
        assert 'アガベ チタノタ' in payload['subject']
        assert 'アガベ チタノタ' in payload['text']
        assert f'/official/shop/{PID}' in payload['text']

    def test_英語の登録者には英語の件名と本文が届く(self):
        """en の件名・本文に商品名と商品ページ URL が入る。"""
        sb = FakeSb(PRODUCT, _confirmed(1, lang='en'))
        _, mail = _run(sb)
        payload = mail.call_args.args[1]
        assert 'Back in stock' in payload['subject']
        assert 'アガベ チタノタ' in payload['subject']
        assert 'is back in stock' in payload['text']
        assert f'/official/shop/{PID}' in payload['text']

    def test_未知の言語は日本語として扱う(self):
        """build_restock_mail は ja・en 以外を ja の文面にする。"""
        subject, _ = build_restock_mail(PID, '鉢', 'fr')
        assert '再入荷しました' in subject

    def test_ログにメールアドレスを出さない(self, caplog):
        """送信失敗の例外メッセージにメールが含まれていても、ログに出ない。"""
        sb = FakeSb(PRODUCT, [{'email': 'secret@x.com', 'confirmed_at': _ago(5)}])
        mail = MagicMock(side_effect=Exception('failed for secret@x.com'))
        with caplog.at_level(logging.DEBUG):
            _run(sb, send=mail)
        assert 'secret@x.com' not in caplog.text
