"""カレンダー追加用の iCalendar（.ics）を組み立てる副作用のない関数。

予約完了メールと前日リマインドメールに添付する。日時は日本時間（JST）として扱い、
カレンダーアプリがどのタイムゾーンでも正しく解釈できるよう UTC に変換して書く。
時間が読み取れない予約は、その日の終日の予定にする。
"""
import base64
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any, Optional

from ..utils.dates import JST

# 1 つの時刻（範囲の片側）から「時:分」を取り出す正規表現。数字の前後に別の数字が続く形（'13時123分' など）は一致させない。
#   '10:00'・'10：00'・'10:5'（コロン形式。グループ 1 が時、2 が分。時・分とも 1〜2 桁）
#   '13時'・'13時30分'・'13時半'（日本語形式。グループ 3 が時、4 が分、5 が「半」）
_TIME_PATTERN = re.compile(
    r'(?<!\d)(?:(\d{1,2})\s*[:：]\s*(\d{1,2})(?!\d)'
    r'|(\d{1,2})\s*時(?:\s*(?:(\d{1,2})(?!\d)\s*分?|(半)))?(?!\s*\d))'
)
# 範囲の区切り（〜 ～ ~ - – —）。最初の 1 つで左右に分ける
_RANGE_SEPARATOR = re.compile(r'\s*[〜～~\-–—]\s*')
# 午前・午後・AM・PM を含む表記（12 時間表記は解釈を誤りやすいので読まず、終日にする）
_MERIDIEM_PATTERN = re.compile(r'午前|午後|[AaPp]\.?[Mm]')
# 終了時刻が読み取れないときに、開始から何時間の予定にするか
_DEFAULT_DURATION = timedelta(hours=2)
# .ics を添付ファイルにするときのファイル名
ICS_FILENAME = 'workshop.ics'


def _parse_one_time(text: str) -> Optional[tuple[int, int]]:
    """範囲の片側の文字列から、1 つの時刻（時, 分）を取り出す。

    Args:
        text: 片側の文字列（例 '13時30分'・'10:00 開始'）

    Returns:
        (時, 分)。読み取れない・範囲外（時が 24 以上、分が 60 以上）なら None
    """
    # 1. 最初に一致した時刻の形を取り出す（数字の境界が崩れた形は一致しない）
    m = _TIME_PATTERN.search(text)
    if not m:
        return None
    # 2. コロン形式か日本語形式かで時と分を決める（「半」は 30 分、分の省略は 0 分）
    if m.group(1) is not None:
        h, mi = int(m.group(1)), int(m.group(2))
    else:
        h = int(m.group(3))
        mi = 30 if m.group(5) else int(m.group(4) or 0)
    # 3. 範囲外は不採用にする
    if h >= 24 or mi >= 60:
        return None
    return h, mi


def parse_time_range(time_label: str) -> Optional[tuple[tuple[int, int], Optional[tuple[int, int]]]]:
    """時間の表記から開始時刻と終了時刻（時, 分）を取り出す。

    午前・午後・AM・PM を含む表記は誤読を避けるため読まない（None）。
    範囲の区切り（〜 ~ - など）の左右をそれぞれ別に検証する。開始が確定できなければ None、
    終了だけ読めなければ終了は None（呼び出し側が開始の 2 時間後にする）。終了を開始に繰り上げることはしない。

    Args:
        time_label: 時間枠の表示名（例 '10:00〜12:00'・'13時30分〜15時'）。空でもよい

    Returns:
        ((開始の時, 分), (終了の時, 分) または None)。開始が読み取れなければ None
    """
    # 1. 空・12 時間表記は読まない
    label = time_label or ''
    if not label or _MERIDIEM_PATTERN.search(label):
        return None
    # 2. 最初の区切りで左右に分け、左を開始として検証する（区切りが無ければ全体を開始とみなす）
    # 変数の内容: parts: 区切りで分けた左右、start: 開始の (時, 分)。
    parts = _RANGE_SEPARATOR.split(label, maxsplit=1)
    start = _parse_one_time(parts[0])
    if start is None:
        return None
    # 3. 右を終了として検証する（読めなければ None）
    end = _parse_one_time(parts[1]) if len(parts) > 1 else None
    return start, end


def _escape_text(value: str) -> str:
    """iCalendar のテキスト値に入れる文字をエスケープする（\\ ; , と改行）。

    Args:
        value: 入れる文字列

    Returns:
        エスケープ済みの文字列
    """
    # 1. バックスラッシュを最初に処理し、区切り文字と改行を置き換える
    return (
        value.replace('\\', '\\\\').replace(';', '\\;').replace(',', '\\,')
        .replace('\r\n', '\\n').replace('\n', '\\n').replace('\r', '\\n')
    )


def _fold_line(line: str) -> str:
    """75 バイトを超える行を、RFC 5545 の決まりどおり折り返す（続きの行は先頭に空白 1 つ）。

    Args:
        line: 折り返す前の 1 行

    Returns:
        CRLF + 空白で折り返した文字列（短ければそのまま）
    """
    # 1. UTF-8 の文字の途中で切らないよう、文字ごとにバイト数を数えて詰める
    # 変数の内容: parts: 折り返した各行、current: 作っている行、size: current のバイト数（続きの行は先頭の空白の 1 を含む）。
    parts: list[str] = []
    current = ''
    size = 0
    for ch in line:
        # 変数の内容: ch_size: この文字の UTF-8 でのバイト数。
        ch_size = len(ch.encode('utf-8'))
        if size + ch_size > 75:
            parts.append(current)
            current, size = ch, ch_size + 1
        else:
            current += ch
            size += ch_size
    parts.append(current)
    return '\r\n '.join(parts)


def build_ics(
    uid: str,
    summary: str,
    day: str,
    time_label: str = '',
    location: str = '',
    description: str = '',
) -> Optional[str]:
    """予約 1 件分の .ics の中身を組み立てる。

    Args:
        uid: 予定の一意な ID（同じ予約なら同じ値にして、再送しても重複しないようにする）
        summary: 予定の名前（イベント名）
        day: 予定の日（日本時間の 'YYYY-MM-DD'）
        time_label: 時間の表記（例 '10:00〜12:00'）。読み取れなければ終日の予定にする
        location: 場所
        description: 補足の説明

    Returns:
        .ics の文字列（行の区切りは CRLF）。日付が読み取れなければ None
    """
    # 1. 日付を読む。壊れた値ならカレンダーを付けない
    try:
        # 変数の内容: d: 予定の日。
        d = date.fromisoformat(day)
    except (TypeError, ValueError):
        return None
    # 2. 時間があれば UTC に直した開始・終了にし、無ければ終日の予定にする
    # 変数の内容: parsed: 読み取った時間、start_lines: DTSTART と DTEND の 2 行。
    parsed = parse_time_range(time_label)
    if parsed:
        (sh, sm), end_hm = parsed
        # 変数の内容: start: 開始（日本時間）、end: 終了（日本時間。無い・開始以前なら開始の 2 時間後）。
        start = datetime(d.year, d.month, d.day, sh, sm, tzinfo=JST)
        end = datetime(d.year, d.month, d.day, end_hm[0], end_hm[1], tzinfo=JST) if end_hm else start + _DEFAULT_DURATION
        if end <= start:
            end = start + _DEFAULT_DURATION
        # 変数の内容: fmt: UTC の 'YYYYMMDDTHHMMSSZ' に直す関数。
        fmt = lambda dt: dt.astimezone(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        start_lines = [f'DTSTART:{fmt(start)}', f'DTEND:{fmt(end)}']
    else:
        start_lines = [f'DTSTART;VALUE=DATE:{d:%Y%m%d}', f'DTEND;VALUE=DATE:{d + timedelta(days=1):%Y%m%d}']
    # 3. 行を並べる
    # 変数の内容: lines: .ics の各行（折り返し前）。
    lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Habitat Oides//Workshop Reservation//JA',
        'CALSCALE:GREGORIAN',
        'METHOD:PUBLISH',
        'BEGIN:VEVENT',
        f'UID:{_escape_text(uid)}',
        f'DTSTAMP:{datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")}',
        *start_lines,
        f'SUMMARY:{_escape_text(summary)}',
    ]
    if location:
        lines.append(f'LOCATION:{_escape_text(location)}')
    if description:
        lines.append(f'DESCRIPTION:{_escape_text(description)}')
    lines += ['END:VEVENT', 'END:VCALENDAR']
    # 4. 折り返して CRLF でつなぐ
    return '\r\n'.join(_fold_line(line) for line in lines) + '\r\n'


def ics_attachment(ics: Optional[str]) -> list[dict[str, Any]]:
    """Resend の attachments に渡す形（Base64）にする。

    Args:
        ics: build_ics の戻り値（None なら添付なし）

    Returns:
        添付 1 件の一覧。ics が None なら空の一覧
    """
    # 1. 無ければ添付なし。あれば Base64 にして MIME の種類を付ける
    if not ics:
        return []
    return [{
        'filename': ICS_FILENAME,
        'content': base64.b64encode(ics.encode('utf-8')).decode('ascii'),
        'content_type': 'text/calendar; charset=utf-8; method=PUBLISH',
    }]
