"""
カレンダー追加用 .ics の組み立てのテスト。
対象: backend/app/services/calendar_ics.py（build_ics・ics_attachment）

時間あり・終日・終了が読めないとき・不正な日付・エスケープ・Base64 添付を確かめる。外部接続はない。
"""
import base64

from app.services.calendar_ics import build_ics, ics_attachment


class TestBuildIcs:
    """build_ics の出力を確かめる。"""

    def test_時間ありの予約はJSTをUTCに直した開始と終了になる(self):
        """'10:00〜12:00' の 2026-12-07 は UTC の 01:00〜03:00 になる。"""
        ics = build_ics('uid1@x', 'WS', '2026-12-07', '10:00〜12:00')
        assert 'DTSTART:20261207T010000Z' in ics
        assert 'DTEND:20261207T030000Z' in ics
        assert 'BEGIN:VCALENDAR' in ics and ics.endswith('END:VCALENDAR\r\n')
        assert 'UID:uid1@x' in ics and 'SUMMARY:WS' in ics

    def test_終了が読めないときは開始の2時間後になる(self):
        """'14:30' だけなら UTC 05:30 開始、07:30 終了。"""
        ics = build_ics('u', 'WS', '2026-12-07', '14:30')
        assert 'DTSTART:20261207T053000Z' in ics
        assert 'DTEND:20261207T073000Z' in ics

    def test_終了が開始以前のときも開始の2時間後になる(self):
        """'12:00-10:00' のように逆転していたら 2 時間後にする。"""
        ics = build_ics('u', 'WS', '2026-12-07', '12:00-10:00')
        assert 'DTEND:20261207T050000Z' in ics

    def test_全角コロンの時間も読める(self):
        """'10：00-12：00' も時間ありとして扱う。"""
        ics = build_ics('u', 'WS', '2026-12-07', '10：00-12：00')
        assert 'DTSTART:20261207T010000Z' in ics

    def test_日本語の時間表記を読んでJSTからUTCに直す(self):
        """'13時'・'13時30分'・'13時半'・'13時〜15時'・'13時30分〜15時' の開始・終了（JST 13:00 = UTC 04:00）。"""
        cases = {
            '13時': ('20261207T040000Z', '20261207T060000Z'),
            '13時30分': ('20261207T043000Z', '20261207T063000Z'),
            '13時半': ('20261207T043000Z', '20261207T063000Z'),
            '13時〜15時': ('20261207T040000Z', '20261207T060000Z'),
            '13時30分〜15時': ('20261207T043000Z', '20261207T060000Z'),
            '13時 30分 〜 15時半': ('20261207T043000Z', '20261207T063000Z'),
        }
        for label, (start, end) in cases.items():
            ics = build_ics('u', 'WS', '2026-12-07', label)
            assert f'DTSTART:{start}' in ics and f'DTEND:{end}' in ics, label

    def test_日本語表記の範囲外は捨て読めなければ終日になる(self):
        """'25時' '13時60分' '時間未定' は終日。'25時〜13時' も開始が読めないので終日（右側を開始にしない）。"""
        for label in ('25時', '13時60分', '時間未定', '25時〜13時'):
            assert 'DTSTART;VALUE=DATE:20261207' in build_ics('u', 'WS', '2026-12-07', label), label

    def test_午前午後AMPMを含む表記は読まず終日になる(self):
        """12 時間表記は誤読を避けるため終日（時刻は付かない）。"""
        for label in ('午後1時半〜午後3時', '午前10時', '1:00PM', '10am-12pm', '3 P.M.'):
            ics = build_ics('u', 'WS', '2026-12-07', label)
            assert 'DTSTART;VALUE=DATE:20261207' in ics and 'DTSTART:' not in ics, label

    def test_分が3桁なら不採用で13時12分に切り詰めない(self):
        """'13時123分' は終日。13:12 の時刻は付かない。"""
        ics = build_ics('u', 'WS', '2026-12-07', '13時123分')
        assert 'DTSTART;VALUE=DATE:20261207' in ics and 'T0412' not in ics

    def test_終了だけ範囲外なら開始の2時間後になる(self):
        """'13時〜25時' は 13 時開始（UTC 04:00）・終了は開始の 2 時間後（UTC 06:00）。"""
        ics = build_ics('u', 'WS', '2026-12-07', '13時〜25時')
        assert 'DTSTART:20261207T040000Z' in ics and 'DTEND:20261207T060000Z' in ics

    def test_区切りの種類が違っても左右を読める(self):
        """'10:00～12:00'・'10:00~12:00'・'10:00–12:00'・'10:00—12:00' は 01:00〜03:00(UTC)。"""
        for label in ('10:00～12:00', '10:00~12:00', '10:00–12:00', '10:00—12:00'):
            ics = build_ics('u', 'WS', '2026-12-07', label)
            assert 'DTSTART:20261207T010000Z' in ics and 'DTEND:20261207T030000Z' in ics, label

    def test_時と分は1桁でも読める(self):
        """'9:5' は 09:05 JST（UTC 00:05）。"""
        assert 'DTSTART:20261207T000500Z' in build_ics('u', 'WS', '2026-12-07', '9:5')

    def test_コロン形式と日本語形式の混在も読める(self):
        """'10:00〜12時' は 10:00 開始・12:00 終了。"""
        ics = build_ics('u', 'WS', '2026-12-07', '10:00〜12時')
        assert 'DTSTART:20261207T010000Z' in ics and 'DTEND:20261207T030000Z' in ics

    def test_時間が空なら終日の予定になる(self):
        """DTSTART/DTEND が VALUE=DATE で、終了は翌日。"""
        ics = build_ics('u', 'WS', '2026-12-31', '')
        assert 'DTSTART;VALUE=DATE:20261231' in ics
        assert 'DTEND;VALUE=DATE:20270101' in ics

    def test_範囲外の時刻だけなら終日の予定になる(self):
        """'25:99' は無効なので終日。"""
        ics = build_ics('u', 'WS', '2026-12-07', '25:99')
        assert 'DTSTART;VALUE=DATE:20261207' in ics

    def test_不正な日付はNoneを返す(self):
        """壊れた日付・None・空文字は None（添付なし）。"""
        assert build_ics('u', 'WS', 'not-a-date') is None
        assert build_ics('u', 'WS', '2026-13-40', '10:00') is None
        assert build_ics('u', 'WS', None) is None
        assert build_ics('u', 'WS', '') is None

    def test_カンマとセミコロンと改行がエスケープされる(self):
        """, ; \\ 改行がテキスト値のエスケープになる。"""
        ics = build_ics('u', 'A,B;C\\D', '2026-12-07', '10:00', location='東京, 渋谷;1\n2', description='l1\nl2')
        assert 'SUMMARY:A\\,B\\;C\\\\D' in ics
        assert 'LOCATION:東京\\, 渋谷\\;1\\n2' in ics
        assert 'DESCRIPTION:l1\\nl2' in ics

    def test_場所と説明が空なら行を出さない(self):
        """LOCATION・DESCRIPTION は値があるときだけ。"""
        ics = build_ics('u', 'WS', '2026-12-07', '10:00')
        assert 'LOCATION' not in ics and 'DESCRIPTION' not in ics

    def test_長い行は75バイトで折り返され全行がCRLFで終わる(self):
        """折り返しの続きの行は先頭が空白で、各行は 75 バイト以内。"""
        ics = build_ics('u', 'あ' * 60, '2026-12-07', '10:00')
        for line in ics.split('\r\n'):
            assert len(line.encode('utf-8')) <= 75
        assert '\r\n ' in ics
        assert '\n' not in ics.replace('\r\n', '')


class TestIcsAttachment:
    """ics_attachment の戻り値を確かめる。"""

    def test_Noneや空なら添付なしの空リスト(self):
        """None / '' は []。"""
        assert ics_attachment(None) == []
        assert ics_attachment('') == []

    def test_Base64で復元できる添付を1件返す(self):
        """filename・content_type が付き、content を戻すと元の文字列になる。"""
        ics = build_ics('u', 'WS', '2026-12-07', '10:00')
        att = ics_attachment(ics)
        assert len(att) == 1
        assert att[0]['filename'] == 'workshop.ics'
        assert att[0]['content_type'].startswith('text/calendar')
        assert base64.b64decode(att[0]['content']).decode('utf-8') == ics
