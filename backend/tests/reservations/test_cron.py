"""
定期処理 API のテスト。
対象: backend/app/routes/cron.py
  POST /api/cron/reservation-reminders ・ POST /api/cron/weekly-summary

合言葉（401/503）・リマインド対象の抽出・二重送信防止・送信失敗時の印の巻き戻し・dry_run・週次集計を確かめる。
DB（admin_supabase）と Resend（send_mail）はモックで、実際には接続しない。
"""
import base64
from contextlib import ExitStack
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.routes import cron as cron_module

client = TestClient(app)

# テストで使う合言葉と「明日」
SECRET = 'test-cron-secret'
TOMORROW = '2026-12-07'
AUTH = {'Authorization': f'Bearer {SECRET}'}
REMIND = '/api/cron/reservation-reminders'
SUMMARY = '/api/cron/weekly-summary'


class FakeQuery:
    """supabase のメソッドチェーンを真似る問い合わせ。呼ばれた操作を記録し、execute で用意したデータを返す。"""

    def __init__(self, db: 'FakeDb', table: str):
        """問い合わせを作る。

        Args:
            db: 親の FakeDb
            table: テーブル名
        """
        self.db, self.table, self.op, self.payload, self.calls = db, table, 'select', None, []

    def __getattr__(self, name):
        """select・eq・neq・in_・is_ などのチェーン用メソッドを、自分を返す関数として扱う。"""
        def chain(*args, **kwargs):
            self.calls.append((name, args))
            return self
        return chain

    def update(self, payload):
        """更新の操作として記録する。"""
        self.op, self.payload = 'update', payload
        return self

    def execute(self):
        """記録して、用意したデータを返す。"""
        self.db.log.append((self.table, self.op, self.payload, self.calls))
        if self.op == 'update':
            return MagicMock(data=self.db.update_result(self))
        return MagicMock(data=self.db.select_result(self))


class FakeDb:
    """admin_supabase の代わり。テーブルごとの select 結果を持ち、更新の記録と「権利取得」の結果を管理する。"""

    def __init__(self, tables: dict, claimed_ids=None):
        """用意する。

        Args:
            tables: テーブル名 → 行の一覧（range の offset 0 のときだけ返す）
            claimed_ids: 権利を取れる予約 ID（None なら全部取れる）
        """
        self.tables, self.claimed_ids, self.log = tables, claimed_ids, []

    def table(self, name):
        """問い合わせを作る。"""
        return FakeQuery(self, name)

    def select_result(self, q):
        """select の結果。range の開始位置が 0 以外なら空（ページの終わり）。"""
        for name, args in q.calls:
            if name == 'range' and args[0] != 0:
                return []
        return self.tables.get(q.table, [])

    def update_result(self, q):
        """update の結果。reminder_sent_at に値を入れる更新は、権利を取れた行だけ返す。"""
        rid = next((a[1] for n, a in q.calls if n == 'eq' and a[0] == 'id'), None)
        if q.payload.get('reminder_sent_at') is None:
            return [{'id': rid}]
        if self.claimed_ids is None or rid in self.claimed_ids:
            return [{'id': rid}]
        return []

    def updates(self):
        """reservations への更新の (id, payload) 一覧。"""
        out = []
        for table, op, payload, calls in self.log:
            if table == 'workshop_reservations' and op == 'update':
                out.append((next(a[1] for n, a in calls if n == 'eq'), payload))
        return out


def _event(**kw):
    """明日を含むイベントの行。"""
    return {'id': 'ev1', 'name': 'Workshop, Tokyo', 'start_date': '2026-12-06', 'end_date': '2026-12-08', 'location': '会場', **kw}


def _res(rid='r1', **kw):
    """リマインド対象になる予約の行。"""
    return {'id': rid, 'event_id': 'ev1', 'name': '花子', 'email': 'a@example.com', 'participants': 2,
            'preferred_date': TOMORROW, 'session_id': 's1', 'preferred_time': None, 'cancel_token': 'tok-1',
            'lang': 'ja', 'status': 'confirmed', 'reminder_sent_at': None, **kw}


def _env(db, send=None, secret=SECRET, habitat_key='hk', resend_key='rk', to='admin@example.com'):
    """設定とモックをまとめて差し込む ExitStack を返す。"""
    st = ExitStack()
    st.enter_context(patch.object(cron_module, 'admin_supabase', db))
    st.enter_context(patch.object(cron_module, 'CRON_SECRET', secret))
    st.enter_context(patch.object(cron_module, 'HABITAT_RESEND_API_KEY', habitat_key))
    st.enter_context(patch.object(cron_module, 'RESEND_API_KEY', resend_key))
    st.enter_context(patch.object(cron_module, 'CONTACT_TO_EMAIL', to))
    st.enter_context(patch.object(cron_module, '_tomorrow_jst', return_value=TOMORROW))
    mock_send = send if send is not None else MagicMock(return_value='mail-id')
    st.enter_context(patch.object(cron_module, 'send_mail', mock_send))
    return st, mock_send


def _db(reservations=None, events=None, sessions=None, **kw):
    """リマインド用の FakeDb。"""
    return FakeDb({
        'events': events if events is not None else [_event()],
        'workshop_reservations': reservations if reservations is not None else [_res()],
        'ws_sessions': sessions if sessions is not None else [{'id': 's1', 'time_label': '10:00〜12:00'}],
    }, **kw)


class TestCronAuth:
    """合言葉の確認。"""

    @pytest.mark.parametrize('path', [REMIND, SUMMARY])
    def test_合言葉が無いと401になる(self, path):
        """Authorization ヘッダーなしは 401 で、DB に触れない。"""
        db = _db()
        st, send = _env(db)
        with st:
            res = client.post(path)
        assert res.status_code == 401
        assert db.log == [] and send.call_count == 0

    @pytest.mark.parametrize('path', [REMIND, SUMMARY])
    @pytest.mark.parametrize('header', ['Bearer wrong', 'Basic ' + SECRET, SECRET, 'Bearer '])
    def test_合言葉が誤りか形が違うと401になる(self, path, header):
        """誤った値・Bearer でない形・空の合言葉は 401。"""
        st, send = _env(_db())
        with st:
            res = client.post(path, headers={'Authorization': header})
        assert res.status_code == 401
        assert send.call_count == 0

    @pytest.mark.parametrize('path', [REMIND, SUMMARY])
    def test_CRON_SECRETが未設定だと正しそうな値でも503になる(self, path):
        """未設定（空）のときは誰も呼べない。空の合言葉での突破もできない。"""
        st, send = _env(_db(), secret='')
        with st:
            assert client.post(path, headers=AUTH).status_code == 503
            assert client.post(path, headers={'Authorization': 'Bearer '}).status_code == 503
        assert send.call_count == 0


class TestReminderTargets:
    """リマインド対象の抽出と送信。"""

    def test_明日の予約に送り送信済みの印を付ける(self):
        """1 件送って sent=1。宛先・件名・時間枠が入り、印の更新が 1 回。"""
        db = _db()
        st, send = _env(db)
        with st:
            res = client.post(REMIND, headers=AUTH)
        assert res.status_code == 200
        assert res.json() == {'date': TOMORROW, 'targets': 1, 'sent': 1, 'failed': 0, 'dry_run': False}
        key, payload = send.call_args[0]
        assert key == 'hk'
        assert payload['to'] == ['a@example.com']
        assert 'Workshop, Tokyo' in payload['subject']
        assert '10:00〜12:00' in payload['text']
        assert [(i, bool(p['reminder_sent_at'])) for i, p in db.updates()] == [('r1', True)]

    def test_キャンセル済みと送信済みはDBの条件で除外される(self):
        """neq status cancelled と is reminder_sent_at null の絞り込みが予約の問い合わせに付く。"""
        db = _db()
        st, _ = _env(db)
        with st:
            client.post(REMIND, headers=AUTH)
        calls = next(c for t, op, _, c in db.log if t == 'workshop_reservations' and op == 'select')
        assert ('neq', ('status', 'cancelled')) in calls
        assert ('is_', ('reminder_sent_at', 'null')) in calls

    def test_参加日が明日でない予約は送らない(self):
        """preferred_date が今日・明後日の予約は対象外。"""
        db = _db([_res('r1', preferred_date='2026-12-06'), _res('r2', preferred_date='2026-12-08'), _res('r3')])
        st, send = _env(db)
        with st:
            res = client.post(REMIND, headers=AUTH)
        assert res.json()['targets'] == 1 and res.json()['sent'] == 1
        assert [i for i, _ in db.updates()] == ['r3']

    def test_予約日が無ければイベントの開始日で判定する(self):
        """preferred_date なし: 開始日が明日のイベントなら対象、そうでなければ対象外。"""
        db = _db([_res('r1', preferred_date=None)], events=[_event(start_date=TOMORROW, end_date=None)])
        st, send = _env(db)
        with st:
            assert client.post(REMIND, headers=AUTH).json()['sent'] == 1
        db2 = _db([_res('r1', preferred_date=None)])  # 開始日 12-06 なので対象外
        st2, send2 = _env(db2)
        with st2:
            assert client.post(REMIND, headers=AUTH).json()['targets'] == 0
        assert send2.call_count == 0

    def test_開催期間に明日を含まないイベントの予約は対象外(self):
        """最終日が今日までのイベントは除外される。"""
        db = _db([_res()], events=[_event(end_date='2026-12-06')])
        st, send = _env(db)
        with st:
            assert client.post(REMIND, headers=AUTH).json()['targets'] == 0
        assert send.call_count == 0

    def test_メールアドレスが無い予約は送らない(self):
        """email が空なら対象にしない。"""
        db = _db([_res(email=None)])
        st, send = _env(db)
        with st:
            assert client.post(REMIND, headers=AUTH).json()['targets'] == 0

    def test_対象が無ければ0件で正常終了する(self):
        """イベントが無い日は 200 で 0 件。"""
        db = _db(events=[])
        st, send = _env(db)
        with st:
            res = client.post(REMIND, headers=AUTH)
        assert res.status_code == 200 and res.json()['targets'] == 0 and send.call_count == 0

    def test_時間枠が無ければ希望の時間を表示する(self):
        """session_id なし・preferred_time ありなら本文にその値が入る。"""
        db = _db([_res(session_id=None, preferred_time='午後')])
        st, send = _env(db)
        with st:
            client.post(REMIND, headers=AUTH)
        assert '午後' in send.call_args[0][1]['text']

    def test_リマインドに合言葉付きのキャンセルURLとics添付が付く(self):
        """cancel_token からキャンセル URL を作り、.ics は予約 ID 由来の UID・UTC 時刻で添付され、cancel_token は入らない。"""
        db = _db()
        st, send = _env(db)
        with st:
            client.post(REMIND, headers=AUTH)
        payload = send.call_args[0][1]
        assert '/official/cancel?id=tok-1' in payload['text']
        att = payload['attachments'][0]
        ics = base64.b64decode(att['content']).decode('utf-8')
        assert 'UID:r1@habitatoides.com' in ics
        assert 'DTSTART:20261207T010000Z' in ics
        assert 'tok-1' not in ics

    def test_日本語の時間枠表記でもリマインドのicsはJSTの開始時刻になる(self):
        """時間枠が '13時半〜15時' なら UTC 04:30〜06:00（日本時間 13:30〜15:00）。"""
        db = _db(sessions=[{'id': 's1', 'time_label': '13時半〜15時'}])
        st, send = _env(db)
        with st:
            client.post(REMIND, headers=AUTH)
        ics = base64.b64decode(send.call_args[0][1]['attachments'][0]['content']).decode('utf-8')
        assert 'DTSTART:20261207T043000Z' in ics and 'DTEND:20261207T060000Z' in ics

    def test_当日参加の予約はリマインドの対象にならない(self):
        """is_walkin の予約（ダミー宛先）は、日付・宛先が条件に合っていても送らない。"""
        db = _db([_res('r1', is_walkin=True), _res('r2')])
        st, send = _env(db)
        with st:
            res = client.post(REMIND, headers=AUTH)
        assert res.json()['targets'] == 1 and res.json()['sent'] == 1
        assert send.call_count == 1
        assert [i for i, _ in db.updates()] == ['r2']

    def test_英語の予約は英語の件名で送る(self):
        """lang が en なら Reminder の件名。"""
        db = _db([_res(lang='en')])
        st, send = _env(db)
        with st:
            client.post(REMIND, headers=AUTH)
        assert 'Reminder' in send.call_args[0][1]['subject']


class TestReminderIdempotency:
    """二重送信防止と失敗時の巻き戻し。"""

    def test_先に別の呼び出しが権利を取った予約には送らない(self):
        """更新が空を返す（権利を取れない）予約は送らず、sent に数えない。"""
        db = _db([_res('r1'), _res('r2')], claimed_ids={'r2'})
        st, send = _env(db)
        with st:
            res = client.post(REMIND, headers=AUTH)
        assert res.json()['targets'] == 2 and res.json()['sent'] == 1 and res.json()['failed'] == 0
        assert send.call_count == 1 and send.call_args[0][1]['to'] == ['a@example.com']

    def test_権利取得は未送信の行だけを条件に更新する(self):
        """update に is reminder_sent_at null の条件が付く。"""
        db = _db()
        st, _ = _env(db)
        with st:
            client.post(REMIND, headers=AUTH)
        calls = next(c for t, op, p, c in db.log if op == 'update' and p['reminder_sent_at'])
        assert ('is_', ('reminder_sent_at', 'null')) in calls and ('eq', ('id', 'r1')) in calls

    def test_権利取得はキャンセル済みでない行だけを条件に更新する(self):
        """候補取得後にキャンセルされた予約へ送らないよう、update に neq status cancelled が付く。"""
        db = _db()
        st, _ = _env(db)
        with st:
            client.post(REMIND, headers=AUTH)
        calls = next(c for t, op, p, c in db.log if op == 'update' and p['reminder_sent_at'])
        assert ('neq', ('status', 'cancelled')) in calls

    def test_権利取得の直前にキャンセルされた予約には送らない(self):
        """候補には入ったが、更新の条件に合わず権利が取れない（空）なら送らず sent に数えない。"""
        db = _db([_res('r1')], claimed_ids=set())
        st, send = _env(db)
        with st:
            res = client.post(REMIND, headers=AUTH)
        assert res.json()['targets'] == 1 and res.json()['sent'] == 0 and res.json()['failed'] == 0
        assert send.call_count == 0

    def test_送信に失敗したら印をNULLに戻し次回再送できる(self):
        """send_mail が例外 → failed=1・sent=0、reminder_sent_at=None に戻す更新が入る。1 件の失敗で他は止まらない。"""
        send = MagicMock(side_effect=[RuntimeError('boom'), 'ok'])
        db = _db([_res('r1'), _res('r2')])
        st, _ = _env(db, send=send)
        with st:
            res = client.post(REMIND, headers=AUTH)
        assert res.status_code == 200
        assert res.json()['sent'] == 1 and res.json()['failed'] == 1
        ups = db.updates()
        assert ('r1', {'reminder_sent_at': None}) in ups
        assert not any(i == 'r2' and p['reminder_sent_at'] is None for i, p in ups)

    def test_印を戻す更新も失敗しても全体は200で返る(self):
        """巻き戻しの例外は握りつぶして記録するだけ。"""
        db = _db()
        orig = db.update_result

        def update_result(q):
            """巻き戻し（None）の更新だけ例外にする。"""
            if q.payload.get('reminder_sent_at') is None:
                raise RuntimeError('db down')
            return orig(q)
        db.update_result = update_result
        st, _ = _env(db, send=MagicMock(side_effect=RuntimeError('boom')))
        with st:
            res = client.post(REMIND, headers=AUTH)
        assert res.status_code == 200 and res.json()['failed'] == 1

    def test_ログに個人情報を出さない(self, caplog):
        """失敗時のログにメールアドレス・氏名・合言葉が含まれない。"""
        db = _db()
        st, _ = _env(db, send=MagicMock(side_effect=RuntimeError('boom')))
        with st, caplog.at_level('DEBUG'):
            client.post(REMIND, headers=AUTH)
        assert 'a@example.com' not in caplog.text and '花子' not in caplog.text and SECRET not in caplog.text


class TestReminderDryRun:
    """dry_run と設定不足。"""

    def test_dry_runは送らず印も付けず件数だけ返す(self):
        """sent=0・send_mail 未呼び出し・更新なし。"""
        db = _db()
        st, send = _env(db)
        with st:
            res = client.post(REMIND + '?dry_run=true', headers=AUTH)
        assert res.json() == {'date': TOMORROW, 'targets': 1, 'sent': 0, 'failed': 0, 'dry_run': True}
        assert send.call_count == 0 and db.updates() == []

    def test_Habitatのメールキー未設定なら503で何もしない(self):
        """送信するのにキーが無いと 503。dry_run ならキー無しでも通る。"""
        db = _db()
        st, send = _env(db, habitat_key='')
        with st:
            assert client.post(REMIND, headers=AUTH).status_code == 503
            assert client.post(REMIND + '?dry_run=true', headers=AUTH).status_code == 200
        assert send.call_count == 0 and db.updates() == []


class TestWeeklySummary:
    """週次サマリー。"""

    def _db(self, orders=None, reservations=None):
        """集計用の FakeDb。"""
        return FakeDb({
            'orders': orders if orders is not None else [{'total': 3000}, {'total': 4500}, {'total': None}],
            'workshop_reservations': reservations if reservations is not None else [{'participants': 2}, {'participants': 3}, {'participants': None}],
        })

    def test_売上合計と件数を集計して管理者へ送る(self):
        """注文 3 件・売上 7500・予約 3 件・延べ 5 名。宛先は CONTACT_TO_EMAIL。"""
        db = self._db()
        st, send = _env(db)
        with st:
            res = client.post(SUMMARY, headers=AUTH)
        body = res.json()
        assert res.status_code == 200
        assert body['summary'] == {'orders': 3, 'sales': 7500, 'reservations': 3, 'participants': 5}
        assert body['sent'] is True and body['dry_run'] is False
        assert body['period']['start'] <= body['period']['end']
        key, payload = send.call_args[0]
        assert key == 'rk' and payload['to'] == ['admin@example.com']
        assert '3 件' in payload['text'] and '7,500' in payload['text']

    def test_キャンセルは集計から除く条件が付く(self):
        """注文・予約の問い合わせに neq status cancelled と created_at の下限が付く。"""
        db = self._db()
        st, _ = _env(db)
        with st:
            client.post(SUMMARY, headers=AUTH)
        for table in ('orders', 'workshop_reservations'):
            calls = next(c for t, op, _, c in db.log if t == table and op == 'select')
            assert ('neq', ('status', 'cancelled')) in calls
            assert any(n == 'gte' and a[0] == 'created_at' for n, a in calls)

    def test_データが無くても0で集計して送る(self):
        """空でもエラーにならず 0 件・売上 0。"""
        st, send = _env(self._db([], []))
        with st:
            res = client.post(SUMMARY, headers=AUTH)
        assert res.json()['summary'] == {'orders': 0, 'sales': 0, 'reservations': 0, 'participants': 0}
        assert send.call_count == 1

    def test_dry_runは送らず集計だけ返す(self):
        """sent=False・send_mail 未呼び出し。メール設定が無くても通る。"""
        st, send = _env(self._db(), resend_key='', to='')
        with st:
            res = client.post(SUMMARY + '?dry_run=true', headers=AUTH)
        assert res.status_code == 200 and res.json()['sent'] is False and res.json()['summary']['orders'] == 3
        assert send.call_count == 0

    def test_メール設定が無いと503(self):
        """RESEND_API_KEY か CONTACT_TO_EMAIL が空なら 503。"""
        for kw in ({'resend_key': ''}, {'to': ''}):
            st, send = _env(self._db(), **kw)
            with st:
                assert client.post(SUMMARY, headers=AUTH).status_code == 503
            assert send.call_count == 0

    def test_送信に失敗したら502になる(self):
        """send_mail の例外は 502（詳細は返さない）。"""
        st, _ = _env(self._db(), send=MagicMock(side_effect=RuntimeError('secret detail')))
        with st:
            res = client.post(SUMMARY, headers=AUTH)
        assert res.status_code == 502 and 'secret detail' not in res.text
