"""季節・暦の計算（日本時間）。

発信案の「今の季節」「近い祝日・行事」を AI の記憶に頼らずサーバーで計算して、資料として渡す。
- 二十四節気は毎年 ±1 日ほどずれるため「目安」の固定の月日で持つ（正確な日付は国立天文台の暦要項による）
- 祝日は「国民の祝日に関する法律」の規則（固定日・ハッピーマンデー・春分/秋分の近似式・振替休日・国民の休日）で計算する。
  春分・秋分の近似式は 1980〜2099 年で有効。法改正による臨時の祝日の移動（例: 2020・2021 年の五輪）は反映しない
- 記事を作る日かどうか（曜日と週の番号で 1 ブランドに順番に割り当てる）もここで決める
"""
from datetime import date, timedelta

from .constants import ARTICLE_WEEKDAYS, BRAND_KEYS

# 曜日の表記（date.weekday() の 0 = 月曜 … 6 = 日曜）
WEEKDAY_JA: tuple[str, ...] = ('月', '火', '水', '木', '金', '土', '日')

# 二十四節気の目安の月日（年によって ±1 日ずれる）。(月, 日, 名前) を暦の順に並べる
SEKKI: tuple[tuple[int, int, str], ...] = (
    (1, 5, '小寒'), (1, 20, '大寒'), (2, 4, '立春'), (2, 19, '雨水'),
    (3, 5, '啓蟄'), (3, 20, '春分'), (4, 4, '清明'), (4, 20, '穀雨'),
    (5, 5, '立夏'), (5, 21, '小満'), (6, 5, '芒種'), (6, 21, '夏至'),
    (7, 7, '小暑'), (7, 22, '大暑'), (8, 7, '立秋'), (8, 23, '処暑'),
    (9, 7, '白露'), (9, 22, '秋分'), (10, 8, '寒露'), (10, 23, '霜降'),
    (11, 7, '立冬'), (11, 22, '小雪'), (12, 7, '大雪'), (12, 21, '冬至'),
)

# 祝日・行事を「近いもの」として渡す日数
UPCOMING_DAYS = 30


def _nth_weekday(year: int, month: int, weekday: int, n: int) -> date:
    """ある月の第 n 何曜日を返す（ハッピーマンデーや母の日の計算）。

    Args:
        year: 年
        month: 月
        weekday: 曜日（0 = 月曜 … 6 = 日曜）
        n: 何番目か（1 から）

    Returns:
        その日付
    """
    # 1. 月の 1 日から、最初のその曜日までの日数を足し、さらに (n-1) 週を足す
    # 変数の内容: first: 月の 1 日、offset: 最初のその曜日までの日数。
    first = date(year, month, 1)
    offset = (weekday - first.weekday()) % 7
    return first + timedelta(days=offset + 7 * (n - 1))


def _equinox_days(year: int) -> tuple[int, int]:
    """春分の日・秋分の日（3 月・9 月の日）を近似式で返す（1980〜2099 年で有効）。

    Args:
        year: 年

    Returns:
        (春分の日の日, 秋分の日の日)
    """
    # 1. よく使われる近似式（海上保安庁・国立天文台の値と 1980〜2099 年で一致する）
    # 変数の内容: y: 1980 年からの年数。
    y = year - 1980
    spring = int(20.8431 + 0.242194 * y - int(y / 4))
    autumn = int(23.2488 + 0.242194 * y - int(y / 4))
    return spring, autumn


def japanese_holidays(year: int) -> dict[date, str]:
    """その年の国民の祝日（振替休日・国民の休日を含む）を返す。

    Args:
        year: 年

    Returns:
        日付 → 祝日名 の辞書
    """
    # 1. 法律で決まった祝日（固定日・ハッピーマンデー・春分/秋分）
    # 変数の内容: spring・autumn: 春分・秋分の日、days: 日付 → 祝日名。
    spring, autumn = _equinox_days(year)
    days: dict[date, str] = {
        date(year, 1, 1): '元日',
        _nth_weekday(year, 1, 0, 2): '成人の日',
        date(year, 2, 11): '建国記念の日',
        date(year, 2, 23): '天皇誕生日',
        date(year, 3, spring): '春分の日',
        date(year, 4, 29): '昭和の日',
        date(year, 5, 3): '憲法記念日',
        date(year, 5, 4): 'みどりの日',
        date(year, 5, 5): 'こどもの日',
        _nth_weekday(year, 7, 0, 3): '海の日',
        date(year, 8, 11): '山の日',
        _nth_weekday(year, 9, 0, 3): '敬老の日',
        date(year, 9, autumn): '秋分の日',
        _nth_weekday(year, 10, 0, 2): 'スポーツの日',
        date(year, 11, 3): '文化の日',
        date(year, 11, 23): '勤労感謝の日',
    }
    # 2. 国民の休日: 前日と翌日が祝日で、その日が祝日でない平日（主に 9 月の敬老の日と秋分の日の間）
    # 変数の内容: base: 法律で決まった祝日だけの写し。
    base = dict(days)
    for d in list(base):
        # 変数の内容: middle: 2 日後の祝日との間の日。
        middle = d + timedelta(days=1)
        if middle not in base and (d + timedelta(days=2)) in base and middle.weekday() != 6:
            days[middle] = '国民の休日'
    # 3. 振替休日: 祝日が日曜なら、その後の最初の祝日でない日
    for d in sorted(base):
        if d.weekday() == 6:
            # 変数の内容: sub: 振替休日の候補の日。
            sub = d + timedelta(days=1)
            while sub in days:
                sub += timedelta(days=1)
            days[sub] = '振替休日'
    return days


def seasonal_events(year: int) -> dict[date, str]:
    """祝日ではないが、発信の話題になる季節の行事の日付を返す。

    Args:
        year: 年

    Returns:
        日付 → 行事名 の辞書
    """
    # 1. 固定日の行事と、曜日で決まる行事
    return {
        date(year, 2, 3): '節分（目安）',
        date(year, 2, 14): 'バレンタインデー',
        date(year, 3, 3): 'ひな祭り',
        date(year, 3, 14): 'ホワイトデー',
        _nth_weekday(year, 5, 6, 2): '母の日',
        _nth_weekday(year, 6, 6, 3): '父の日',
        date(year, 7, 7): '七夕',
        date(year, 8, 13): 'お盆（目安）',
        date(year, 10, 31): 'ハロウィン',
        date(year, 12, 24): 'クリスマスイブ',
        date(year, 12, 25): 'クリスマス',
        date(year, 12, 31): '大晦日',
    }


def _season(month: int) -> str:
    """月から季節の名前を返す（気象庁の区分: 3〜5 月 春、6〜8 月 夏、9〜11 月 秋、12〜2 月 冬）。

    Args:
        month: 月（1〜12）

    Returns:
        '春' / '夏' / '秋' / '冬'
    """
    # 1. 月の範囲で分ける
    if 3 <= month <= 5:
        return '春'
    if 6 <= month <= 8:
        return '夏'
    if 9 <= month <= 11:
        return '秋'
    return '冬'


def _sekki_window(today: date) -> tuple[str, str, int]:
    """今の二十四節気（目安）と、次の節気・それまでの日数を返す。

    Args:
        today: 日本時間の今日

    Returns:
        (今の節気, 次の節気, 次の節気までの日数)
    """
    # 1. 前年の最後〜翌年の最初まで並べ、今日以前で最後のものと今日より後で最初のものを探す
    # 変数の内容: entries: (日付, 名前) を暦の順に並べたもの。
    entries = [(date(today.year + dy, m, d), n) for dy in (-1, 0, 1) for (m, d, n) in SEKKI]
    # 変数の内容: current: 今の節気、upcoming: 次の節気。
    current = [e for e in entries if e[0] <= today][-1]
    upcoming = [e for e in entries if e[0] > today][0]
    return current[1], upcoming[1], (upcoming[0] - today).days


def _upcoming(table_for_year, today: date) -> list[dict]:
    """今日から UPCOMING_DAYS 日以内の日付の一覧を作る（年をまたぐ場合も含む）。

    Args:
        table_for_year: 年を受け取り「日付 → 名前」を返す関数
        today: 日本時間の今日

    Returns:
        [{'name': 名前, 'month': 月, 'day': 日, 'weekday': 曜日, 'days_until': 日数}, ...]（近い順）
    """
    # 1. 今年と来年の表を合わせ、範囲内のものを近い順に並べる
    # 変数の内容: end: 範囲の最終日、merged: 今年と来年の表を合わせたもの。
    end = today + timedelta(days=UPCOMING_DAYS)
    merged = {**table_for_year(today.year), **table_for_year(today.year + 1)}
    return [
        {'name': n, 'month': d.month, 'day': d.day, 'weekday': WEEKDAY_JA[d.weekday()], 'days_until': (d - today).days}
        for d, n in sorted(merged.items()) if today <= d <= end
    ]


def article_brand_for(today: date, enabled: list[str] | tuple[str, ...] = BRAND_KEYS) -> str | None:
    """その日が記事を作る日なら、記事を作るブランドを返す（週 2 本まで、ブランドを順番に回す）。

    ARTICLE_WEEKDAYS の曜日だけが記事の日。その日の担当は、ISO 週番号と曜日の何番目かから
    有効なブランドの中で順番に決める（同じ日に複数のブランドが記事を作らない）。

    Args:
        today: 日本時間の今日
        enabled: 提案を作るブランドのキー（pr_settings.enabled_brands）

    Returns:
        ブランドのキー。記事の日でない・有効なブランドが無いときは None
    """
    # 1. 記事の曜日でなければ None
    if today.weekday() not in ARTICLE_WEEKDAYS or not enabled:
        return None
    # 2. 週の番号と、その週の何回目の記事の日かで、有効なブランドを順番に選ぶ
    # 変数の内容: order: 標準の並び順の有効なブランド、slot: 通しの記事の回数。
    order = [b for b in BRAND_KEYS if b in enabled]
    slot = today.isocalendar()[1] * len(ARTICLE_WEEKDAYS) + ARTICLE_WEEKDAYS.index(today.weekday())
    return order[slot % len(order)]


def calendar_context(today: date) -> dict:
    """発信案の資料に入れる、季節・暦の情報をまとめる。

    Args:
        today: 日本時間の今日

    Returns:
        {'year', 'month', 'day', 'weekday', 'season', 'sekki', 'next_sekki', 'days_to_next_sekki',
         'is_holiday', 'holiday_name', 'upcoming_holidays', 'upcoming_events'}
    """
    # 1. 今日の祝日・節気
    # 変数の内容: holidays: 今年の祝日、sekki・next_sekki・days_to_next: 節気の情報。
    holidays = japanese_holidays(today.year)
    sekki, next_sekki, days_to_next = _sekki_window(today)
    # 2. 近い祝日・行事（今日を含む 30 日以内）
    return {
        'year': today.year,
        'month': today.month,
        'day': today.day,
        'weekday': WEEKDAY_JA[today.weekday()],
        'season': _season(today.month),
        'sekki': sekki,
        'next_sekki': next_sekki,
        'days_to_next_sekki': days_to_next,
        'is_holiday': today in holidays,
        'holiday_name': holidays.get(today),
        'upcoming_holidays': _upcoming(japanese_holidays, today),
        'upcoming_events': _upcoming(seasonal_events, today),
    }
