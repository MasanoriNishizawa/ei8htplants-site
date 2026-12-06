"""
予約の受付メールの .ics 添付のテスト。
対象: backend/app/routes/reserve.py の _send_confirmation

日付が読めれば .ics を添付し、読めなければ添付なしで送ることを確かめる。Resend（send_mail）はモック。
"""
import base64
from unittest.mock import patch

from app.routes import reserve as reserve_module
from app.routes.reserve import ReserveBody

# 予約するイベント
EVENT = {'id': 'ev1', 'name': 'テスト, WS', 'start_date': '2026-12-07', 'end_date': '2026-12-09', 'location': '渋谷;会場'}


def _body(**kw):
    """予約の入力を作る。"""
    return ReserveBody(event_id='ev1', name='花子', email='a@example.com', participants=2, **kw)


def _send(body, event=EVENT, time_label='10:00〜12:00', reservation_id='res-77'):
    """_send_confirmation を実行し、send_mail に渡った (キー, payload) を返す。"""
    with patch.object(reserve_module, 'HABITAT_RESEND_API_KEY', 'hk'), \
         patch.object(reserve_module, 'send_mail', return_value='id1') as send:
        result = reserve_module._send_confirmation(body, 'tok-9', event, time_label, reservation_id)
    return result, send


def _ics(send):
    """送られた添付の .ics を文字列に戻す。"""
    return base64.b64decode(send.call_args[0][1]['attachments'][0]['content']).decode('utf-8')


class TestConfirmationIcs:
    """受付メールの .ics。"""

    def test_予約日と時間枠から作ったicsが添付される(self):
        """preferred_date の日の 10:00〜12:00（UTC 01:00〜03:00）で、UID は予約 ID 由来。"""
        result, send = _send(_body(preferred_date='2026-12-08'))
        assert result == 'id1'
        att = send.call_args[0][1]['attachments']
        assert len(att) == 1 and att[0]['filename'] == 'workshop.ics'
        ics = _ics(send)
        assert 'UID:res-77@habitatoides.com' in ics
        assert 'DTSTART:20261208T010000Z' in ics and 'DTEND:20261208T030000Z' in ics
        assert 'SUMMARY:テスト\\, WS' in ics and 'LOCATION:渋谷\\;会場' in ics

    def test_icsのどこにもcancel_tokenが入らない(self):
        """カレンダー共有で漏れるとキャンセルされるため、.ics 全体に cancel_token を含めない。"""
        _, send = _send(_body(preferred_date='2026-12-08'))
        assert 'tok-9' not in _ics(send)

    def test_予約IDが無いときはランダムなUUIDのUIDになりcancel_tokenは入らない(self):
        """reservation_id が None でも UID は {uuid}@habitatoides.com で、毎回別の値になる。"""
        _, s1 = _send(_body(), reservation_id=None)
        _, s2 = _send(_body(), reservation_id=None)
        u1 = [l for l in _ics(s1).splitlines() if l.startswith('UID:')][0]
        u2 = [l for l in _ics(s2).splitlines() if l.startswith('UID:')][0]
        assert u1.endswith('@habitatoides.com') and u1 != u2
        assert 'tok-9' not in u1

    def test_受付メールとリマインドで同じ予約なら同じUIDになる(self):
        """受付メールの UID と cron のリマインドの UID はどちらも {予約ID}@habitatoides.com。"""
        _, send = _send(_body(), reservation_id='r1')
        assert 'UID:r1@habitatoides.com' in _ics(send)

    def test_予約日が無ければ開催初日の予定になる(self):
        """preferred_date なしは event.start_date。"""
        _, send = _send(_body())
        assert 'DTSTART:20261207T010000Z' in _ics(send)

    def test_日本語の時間枠表記の受付メールicsはJSTの開始時刻になる(self):
        """time_label が '13時30分〜15時' なら JST 13:30〜15:00（UTC 04:30〜06:00）。"""
        _, send = _send(_body(preferred_date='2026-12-08'), time_label='13時30分〜15時')
        ics = _ics(send)
        assert 'DTSTART:20261208T043000Z' in ics and 'DTEND:20261208T060000Z' in ics

    def test_時間枠が無ければ終日の予定になる(self):
        """time_label が空なら VALUE=DATE。"""
        _, send = _send(_body(), time_label='')
        assert 'DTSTART;VALUE=DATE:20261207' in _ics(send)

    def test_日付が不正なら添付なしで送る(self):
        """開始日が壊れていても予約メール自体は送られ、attachments キーが無い。"""
        result, send = _send(_body(), event={**EVENT, 'start_date': 'broken'})
        assert result == 'id1' and send.call_count == 1
        assert 'attachments' not in send.call_args[0][1]

    def test_メールキー未設定なら何も送らない(self):
        """HABITAT_RESEND_API_KEY が空なら None を返し送らない。"""
        with patch.object(reserve_module, 'HABITAT_RESEND_API_KEY', ''), \
             patch.object(reserve_module, 'send_mail') as send:
            assert reserve_module._send_confirmation(_body(), 'tok-9', EVENT, '') is None
        assert send.call_count == 0
