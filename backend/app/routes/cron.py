"""定期処理の API（Render の cron から呼ぶ）。

- POST /api/cron/reservation-reminders: 翌日（日本時間）に予約がある人へ前日リマインドメールを送る
- POST /api/cron/weekly-summary: 管理者へ直近 7 日の注文・予約のサマリーメールを送る
- POST /api/cron/pr-daily: 広報部エージェントの毎朝の発信案の生成（3 ブランド。?dry_run=true で材料の件数だけ）

認証は管理者のログインではなく、環境変数 CRON_SECRET の合言葉
（'Authorization: Bearer <CRON_SECRET>'）で行う。CRON_SECRET が未設定なら 503 を返して何もしない。
合言葉・個人情報（メールアドレス・氏名）はログに出さない。
"""
import logging
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, Header, HTTPException
from fastapi.concurrency import run_in_threadpool

from ..config import (
    CONTACT_TO_EMAIL,
    CRON_SECRET,
    HABITAT_RESEND_API_KEY,
    HABITAT_SENDER,
    PR_GEMINI_API_KEY,
    RESEND_API_KEY,
    SENDER,
    SITE_ORIGIN,
)
from ..db import admin_supabase
from ..mail import esc, send_mail
from ..services.calendar_ics import build_ics, ics_attachment
from ..services.pr import runner as pr_runner
from ..services.reservation_mail_content import _html_wrap, _row, _rows_table
from ..utils.dates import JST, event_end_date
from ..utils.errors import error_summary
from ..utils.event_visibility import is_event_published
from ..utils.formatting import fmt_yen

# 変数の内容: logger: モジュール名を使って記録するロガー、router: この API 群のルーター。
logger = logging.getLogger(__name__)
router = APIRouter(prefix='/cron', tags=['cron'])

# Authorization ヘッダーの先頭に付く文字列
_BEARER_PREFIX = 'Bearer '
# 1 回の問い合わせで読む最大件数（PostgREST の既定の上限に合わせる）
_PAGE_SIZE = 1000
# 週次サマリーが対象にする日数
_SUMMARY_DAYS = 7


def require_cron_secret(authorization: Optional[str] = Header(None)) -> None:
    """定期処理の合言葉（CRON_SECRET）を確かめる依存関数。

    Args:
        authorization: Authorization リクエストヘッダーの値（'Bearer <CRON_SECRET>'）

    Raises:
        HTTPException(503): CRON_SECRET が未設定の場合（誤って公開状態にならないよう動かさない）
        HTTPException(401): ヘッダーが無い・形が違う・合言葉が違う場合

    Returns:
        なし。
    """
    # 1. 合言葉が設定されていなければ、誰も呼べないようにする
    if not CRON_SECRET:
        raise HTTPException(status_code=503, detail='Cron is not configured')
    # 2. 形を確かめる
    if not authorization or not authorization.startswith(_BEARER_PREFIX):
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 3. 時間差で合言葉を推測されないよう、定数時間で比べる
    # 変数の内容: given: ヘッダーで渡された合言葉。
    given = authorization.removeprefix(_BEARER_PREFIX)
    if not secrets.compare_digest(given.encode('utf-8'), CRON_SECRET.encode('utf-8')):
        raise HTTPException(status_code=401, detail='Unauthorized')


def _fetch_all(build_query) -> list[dict]:
    """1000 件を超えても全件読めるよう、ページに分けて読み切る。

    Args:
        build_query: ページごとに新しい問い合わせを返す関数（呼ぶたびに作り直す）

    Returns:
        読み取った全行
    """
    # 1. 1 ページずつ読み、満たないページが来たら終わる
    # 変数の内容: rows: 読み取った全行、offset: 次に読む開始位置。
    rows: list[dict] = []
    offset = 0
    while True:
        # 変数の内容: page: 今回読んだ 1 ページ分の行。
        page = build_query().range(offset, offset + _PAGE_SIZE - 1).execute().data or []
        rows += page
        if len(page) < _PAGE_SIZE:
            return rows
        offset += _PAGE_SIZE


# ---------------------------------------------------------------------------
# 前日リマインド
# ---------------------------------------------------------------------------

def _tomorrow_jst() -> str:
    """日本時間の明日の日付を 'YYYY-MM-DD' で返す。

    Returns:
        例 '2026-12-07'
    """
    # 1. 日本時間の今日に 1 日足す
    return (datetime.now(JST).date() + timedelta(days=1)).isoformat()


def _find_reminder_targets(tomorrow: str) -> list[tuple[dict, dict, str, str]]:
    """明日に参加する、まだリマインドしていない予約を探す。

    キャンセル済み（status が cancelled）と、送信済み（reminder_sent_at がある）は除く。
    予約日（preferred_date）が無い予約は、イベントの開始日を参加日として扱う。

    Args:
        tomorrow: 日本時間の明日（'YYYY-MM-DD'）

    Returns:
        (予約の行, イベントの行, 参加日, 時間の表示名) の一覧
    """
    # 1. 明日が開催期間に入るイベントを探す（開始日が明日以前のものを読み、最終日で絞る）
    # 変数の内容: events: 開催期間に明日を含むイベントの辞書（id → 行）。
    events = {
        e['id']: e
        for e in _fetch_all(lambda: admin_supabase.table('events').select('id, name, start_date, end_date, location, is_published').lte('start_date', tomorrow).order('id'))
        # 非公開のイベントにはリマインドを送らない
        if event_end_date(e) >= tomorrow and is_event_published(e)
    }
    if not events:
        return []
    # 2. そのイベントの、キャンセルでなく未送信の予約を読む
    # 変数の内容: reservations: 候補の予約の一覧。
    reservations = _fetch_all(
        lambda: admin_supabase.table('workshop_reservations').select('*')
        .in_('event_id', list(events)).neq('status', 'cancelled').is_('reminder_sent_at', 'null').order('id')
    )
    # 3. 参加日が明日の予約だけに絞る
    # 変数の内容: picked: 参加日が明日の (予約, イベント, 参加日) の一覧。
    picked = []
    for r in reservations:
        # 変数の内容: event: この予約のイベント、day: 参加日。
        event = events[r['event_id']]
        day = r.get('preferred_date') or event['start_date']
        # 当日参加（is_walkin）はダミーの宛先なので除く
        if day == tomorrow and r.get('email') and not r.get('is_walkin'):
            picked.append((r, event, day))
    if not picked:
        return []
    # 4. 時間枠の表示名をまとめて読む（枠が無ければ希望の時間を使う）
    # 変数の内容: session_ids: 時間枠の ID、labels: 時間枠 ID → 表示名。
    session_ids = sorted({r['session_id'] for r, _, _ in picked if r.get('session_id')})
    labels: dict[str, str] = {}
    if session_ids:
        labels = {s['id']: s['time_label'] for s in admin_supabase.table('ws_sessions').select('id, time_label').in_('id', session_ids).execute().data or []}
    return [(r, e, d, labels.get(r.get('session_id')) or r.get('preferred_time') or '') for r, e, d in picked]


# リマインドメールの言語ごとの文言（ja: 日本語・en: 英語）
_REMINDER_TEXTS: dict[str, dict[str, str]] = {
    'ja': {
        'subject': '[Habitat Oides] 明日のワークショップのご案内: {event}',
        'greeting': '{name} 様',
        'lead': 'ご予約のワークショップは明日の開催です。お待ちしております。',
        'event': 'イベント名', 'date': '参加日', 'time': '時間', 'venue': '会場', 'participants': '参加人数', 'unit': ' 名',
        'cancel_lead': 'ご都合が悪くなった場合は、こちらからキャンセルできます。',
    },
    'en': {
        'subject': '[Habitat Oides] Reminder: your workshop is tomorrow - {event}',
        'greeting': 'Dear {name},',
        'lead': 'This is a reminder that your workshop is tomorrow. We look forward to seeing you.',
        'event': 'Event', 'date': 'Date', 'time': 'Time slot', 'venue': 'Venue', 'participants': 'Participants', 'unit': '',
        'cancel_lead': 'If you can no longer attend, you can cancel here.',
    },
}


def _send_reminder(reservation: dict, event: dict, day: str, time_label: str) -> None:
    """予約者 1 人へ前日リマインドメール（カレンダー追加用の .ics 付き）を送る。

    Args:
        reservation: 予約の行（name・email・participants・cancel_token・lang など）
        event: イベントの行（name・location）
        day: 参加日（'YYYY-MM-DD'）
        time_label: 時間の表示名（無ければ ''）

    Raises:
        Exception: Resend の送信に失敗した場合

    Returns:
        なし。
    """
    # 1. 言語を決める（予約に lang があり 'en' のときだけ英語）
    # 変数の内容: t: 言語別の文言、name: 予約者名。
    t = _REMINDER_TEXTS['en' if reservation.get('lang') == 'en' else 'ja']
    name = reservation.get('name') or ''
    # 2. 予約内容の表（値は _row の中でエスケープされる）
    # 変数の内容: rows: 予約内容の表の行。
    rows = _row(t['event'], event['name']) + _row(t['date'], day)
    if time_label:
        rows += _row(t['time'], time_label)
    if event.get('location'):
        rows += _row(t['venue'], event['location'])
    rows += _row(t['participants'], f"{reservation.get('participants') or 1}{t['unit']}")
    # 3. キャンセルのリンク（合言葉がある予約だけ）
    # 変数の内容: cancel_url: キャンセル用の公開 URL（無ければ ''）、cancel_html: 本文に入れるキャンセルの案内。
    token = reservation.get('cancel_token')
    cancel_url = f'{SITE_ORIGIN}/official/cancel?id={token}' if token else ''
    cancel_html = (
        f'<p style="margin:24px 0 0;font-size:13px;color:#555555;line-height:1.8;">{t["cancel_lead"]}<br>'
        f'<a href="{esc(cancel_url)}" style="color:#4a6741;">{esc(cancel_url)}</a></p>'
    ) if cancel_url else ''
    # 4. 本文を組み立てる
    # 変数の内容: content: HTML 本文、text: テキスト本文。
    content = (
        f'<p style="margin:0 0 8px;font-size:16px;color:#333333;">{t["greeting"].format(name=esc(name))}</p>'
        f'<p style="margin:0 0 24px;font-size:14px;color:#555555;line-height:1.8;">{t["lead"]}</p>'
        f'{_rows_table(rows)}{cancel_html}'
    )
    text = (
        f'{t["greeting"].format(name=name)}\n\n{t["lead"]}\n'
        f'{t["event"]}: {event["name"]}\n{t["date"]}: {day}\n'
        + (f'{t["time"]}: {time_label}\n' if time_label else '')
        + (f'{t["venue"]}: {event["location"]}\n' if event.get('location') else '')
        + (f'\n{t["cancel_lead"]}\n{cancel_url}\n' if cancel_url else '')
        + f'\nHabitat Oides\n{SITE_ORIGIN}'
    )
    # 5. カレンダー追加用の .ics（受付メールと同じ予約 ID 由来の UID なので、すでに追加済みなら同じ予定として扱われる。
    #    キャンセル用の合言葉は .ics に入れない）
    # 変数の内容: payload: Resend に渡す内容。
    ics = build_ics(
        uid=f'{reservation["id"]}@habitatoides.com',
        summary=event['name'], day=day, time_label=time_label,
        location=event.get('location') or '', description=f'Habitat Oides\n{SITE_ORIGIN}',
    )
    payload: dict[str, Any] = {
        'from': HABITAT_SENDER,
        'to': [reservation['email']],
        'subject': t['subject'].format(event=event['name']),
        'html': _html_wrap(content),
        'text': text,
    }
    if ics:
        payload['attachments'] = ics_attachment(ics)
    send_mail(HABITAT_RESEND_API_KEY, payload)


def _run_reminders(dry_run: bool) -> dict:
    """前日リマインドの送信を実行する（同期処理。スレッドプールで呼ぶ）。

    二重送信を防ぐため、送る前に reminder_sent_at を「未送信の行だけ」更新して送信の権利を取る
    （同時に 2 回呼ばれても片方だけが取れる）。送信に失敗したら NULL に戻し、次の呼び出しで再送できるようにする。

    Args:
        dry_run: True なら送らず、対象の件数だけ返す

    Returns:
        {'date': 対象日, 'targets': 対象の件数, 'sent': 送った件数, 'failed': 失敗した件数, 'dry_run': bool}
    """
    # 1. 明日の対象を探す
    # 変数の内容: tomorrow: 対象日、targets: 送る対象、sent・failed: 結果の件数。
    tomorrow = _tomorrow_jst()
    targets = _find_reminder_targets(tomorrow)
    sent = failed = 0
    if dry_run:
        return {'date': tomorrow, 'targets': len(targets), 'sent': 0, 'failed': 0, 'dry_run': True}
    # 2. 1 件ずつ、権利を取ってから送る
    for reservation, event, day, time_label in targets:
        # 変数の内容: claimed: 権利を取れたとき更新後の行が入る（別の呼び出しが先に取っていたら空）。
        claimed = admin_supabase.table('workshop_reservations').update(
            {'reminder_sent_at': datetime.now(timezone.utc).isoformat()}
        ).eq('id', reservation['id']).is_('reminder_sent_at', 'null').neq('status', 'cancelled').execute().data
        # 候補の取得後にキャンセルされた予約は、ここで権利が取れず送らない
        if not claimed:
            continue
        try:
            _send_reminder(reservation, event, day, time_label)
            sent += 1
        # 変数の内容: e: except で捕捉した処理例外。
        except Exception as e:
            # 3. 失敗したら権利を戻し、次の呼び出しで再送できるようにする（個人情報は出さない）
            failed += 1
            logger.error('前日リマインドメールの送信に失敗しました: %s', error_summary(e))
            try:
                admin_supabase.table('workshop_reservations').update({'reminder_sent_at': None}).eq('id', reservation['id']).execute()
            # 変数の内容: e2: 権利を戻す処理の例外。
            except Exception as e2:
                logger.error('リマインド送信済みの印を戻せませんでした: %s', error_summary(e2))
    return {'date': tomorrow, 'targets': len(targets), 'sent': sent, 'failed': failed, 'dry_run': False}


@router.post('/reservation-reminders', dependencies=[Depends(require_cron_secret)])
async def send_reservation_reminders(dry_run: bool = False) -> dict:
    """翌日（日本時間）に予約がある人へ前日リマインドメールを送る。

    1 日 1 回、前日の夕方などに Render の cron から呼ぶ。同じ日に何度呼んでも、送信済みの予約には送らない。

    Args:
        dry_run: true なら送らず、対象の件数だけ返す

    Returns:
        {'date', 'targets', 'sent', 'failed', 'dry_run'}

    Raises:
        HTTPException(401): 合言葉が無い・違う場合
        HTTPException(503): CRON_SECRET または HABITAT_RESEND_API_KEY が未設定の場合
    """
    # 1. メールを送れる設定か確かめる（試走のときは不要）
    if not dry_run and not HABITAT_RESEND_API_KEY:
        raise HTTPException(status_code=503, detail='Mail is not configured')
    # 2. 同期の DB 処理・メール送信はスレッドプールで動かす
    return await run_in_threadpool(_run_reminders, dry_run)


# ---------------------------------------------------------------------------
# 週次サマリー
# ---------------------------------------------------------------------------

def _build_summary(since_iso: str) -> dict:
    """直近の注文・予約を集計する。キャンセルは数えない。

    Args:
        since_iso: この日時（ISO 8601）以降に作られたものを数える

    Returns:
        {'orders': 注文数, 'sales': 売上（円）, 'reservations': 予約数, 'participants': 予約の延べ人数}
    """
    # 1. 注文（キャンセルを除く）の件数と合計金額
    # 変数の内容: orders: 対象の注文、reservations: 対象の予約。
    orders = _fetch_all(lambda: admin_supabase.table('orders').select('total').gte('created_at', since_iso).neq('status', 'cancelled').order('created_at'))
    # 2. 予約（キャンセルを除く）の件数と延べ人数
    reservations = _fetch_all(lambda: admin_supabase.table('workshop_reservations').select('participants').gte('created_at', since_iso).neq('status', 'cancelled').order('created_at'))
    return {
        'orders': len(orders),
        'sales': sum(o.get('total') or 0 for o in orders),
        'reservations': len(reservations),
        'participants': sum(r.get('participants') or 0 for r in reservations),
    }


def _send_summary(summary: dict, start_label: str, end_label: str) -> None:
    """集計を管理者（CONTACT_TO_EMAIL）へメールで送る。

    Args:
        summary: _build_summary の戻り値
        start_label: 期間の開始日（日本時間 'YYYY-MM-DD'）
        end_label: 期間の終了日（日本時間 'YYYY-MM-DD'）

    Raises:
        Exception: Resend の送信に失敗した場合

    Returns:
        なし。
    """
    # 1. 本文を組み立てる
    # 変数の内容: period: 期間の表示、rows: 集計の表の行。
    period = f'{start_label} 〜 {end_label}'
    rows = (
        _row('期間', period)
        + _row('注文数', f"{summary['orders']} 件")
        + _row('売上（税込・送料込）', fmt_yen(summary['sales']))
        + _row('ワークショップ予約数', f"{summary['reservations']} 件（延べ {summary['participants']} 名）")
    )
    # 変数の内容: content: HTML 本文、text: テキスト本文。
    content = (
        '<p style="margin:0 0 24px;font-size:14px;color:#555555;line-height:1.8;">直近 7 日間の集計です（キャンセルは含みません）。</p>'
        f'{_rows_table(rows)}'
    )
    text = (
        f'直近 7 日間の集計です（キャンセルは含みません）。\n\n期間: {period}\n'
        f"注文数: {summary['orders']} 件\n売上（税込・送料込）: {fmt_yen(summary['sales'])}\n"
        f"ワークショップ予約数: {summary['reservations']} 件（延べ {summary['participants']} 名）\n\n{SITE_ORIGIN}/admin"
    )
    # 2. 管理者へ送る
    send_mail(RESEND_API_KEY, {
        'from': SENDER,
        'to': [CONTACT_TO_EMAIL],
        'subject': f'[ei8ht plants] 週次サマリー {period}',
        'html': _html_wrap(content),
        'text': text,
    })


def _run_weekly_summary(dry_run: bool) -> dict:
    """週次サマリーの集計と送信を実行する（同期処理。スレッドプールで呼ぶ）。

    Args:
        dry_run: True なら送らず、集計だけ返す

    Returns:
        {'period': {'start', 'end'}, 'summary': 集計, 'sent': bool, 'dry_run': bool}
    """
    # 1. 現在から 7 日前までを対象にする（表示は日本時間の日付）
    # 変数の内容: now: 現在、since: 集計の開始日時、start_label・end_label: 表示用の日付。
    now = datetime.now(timezone.utc)
    since = now - timedelta(days=_SUMMARY_DAYS)
    start_label = since.astimezone(JST).date().isoformat()
    end_label = now.astimezone(JST).date().isoformat()
    # 2. 集計して、試走でなければ送る
    summary = _build_summary(since.isoformat())
    if not dry_run:
        _send_summary(summary, start_label, end_label)
    return {'period': {'start': start_label, 'end': end_label}, 'summary': summary, 'sent': not dry_run, 'dry_run': dry_run}


@router.post('/weekly-summary', dependencies=[Depends(require_cron_secret)])
async def send_weekly_summary(dry_run: bool = False) -> dict:
    """直近 7 日の注文数・売上・予約数をまとめ、管理者（CONTACT_TO_EMAIL）へメールで送る。

    週 1 回、Render の cron から呼ぶ。

    Args:
        dry_run: true なら送らず、集計だけ返す

    Returns:
        {'period', 'summary', 'sent', 'dry_run'}

    Raises:
        HTTPException(401): 合言葉が無い・違う場合
        HTTPException(503): CRON_SECRET・RESEND_API_KEY・CONTACT_TO_EMAIL が未設定の場合
        HTTPException(502): メールの送信に失敗した場合
    """
    # 1. メールを送れる設定か確かめる（試走のときは不要）
    if not dry_run and not (RESEND_API_KEY and CONTACT_TO_EMAIL):
        raise HTTPException(status_code=503, detail='Mail is not configured')
    # 2. 集計と送信。送信の失敗は 502 にする
    try:
        return await run_in_threadpool(_run_weekly_summary, dry_run)
    # 変数の内容: e: except で捕捉した処理例外。
    except HTTPException:
        raise
    except Exception as e:
        logger.error('週次サマリーの処理に失敗しました: %s', error_summary(e))
        raise HTTPException(status_code=502, detail='Weekly summary failed')


# ---------------------------------------------------------------------------
# 広報部エージェントの毎朝の生成
# ---------------------------------------------------------------------------

def _run_pr_daily(dry_run: bool) -> dict:
    """広報の毎朝の生成を実行する（同期処理。スレッドプールで呼ぶ）。

    Args:
        dry_run: True なら Gemini を呼ばず、実行枠・予算・提案の保存を一切しない（材料の件数と入力の文字数だけ返す）

    Returns:
        dry_run なら pr_runner.dry_run の結果、そうでなければ pr_runner.run_generation の結果
    """
    # 1. 対象日は日本時間の今日
    # 変数の内容: target: 対象日。
    target = pr_runner.today_date()
    if dry_run:
        return pr_runner.dry_run(target)
    # 2. cron の実行枠（対象日に 1 件だけ）を確保して生成する
    return pr_runner.run_generation('cron', target)


@router.post('/pr-daily', dependencies=[Depends(require_cron_secret)])
async def pr_daily(dry_run: bool = False) -> dict:
    """広報部エージェントの毎朝の生成（3 ブランド × Instagram・X・Threads、記事の日は 1 ブランドだけ記事も）。

    毎朝 7 時（JST）に Render の Cron Job から呼ぶ（cron 式 '0 22 * * *'（UTC））。
    同じ日にもう一度呼ばれても、成功済み（succeeded・partial）なら何もしないで 200（status: already_done）を返す。
    実行中に落ちた試行は、期限（15 分）を過ぎたら次の呼び出しで再開する。

    Args:
        dry_run: true なら Gemini を呼ばず、実行枠・予算・提案の保存をしない（材料の件数と入力の文字数だけ返す）

    Returns:
        生成の結果（status・run_id・proposals_saved・discarded_count・discard_reasons・brand_results）、または試走の結果

    Raises:
        HTTPException(401): 合言葉が無い・違う
        HTTPException(503): CRON_SECRET または PR_GEMINI_API_KEY が未設定（試走のときは鍵は不要）・
            広報の設定（pr_settings）を読めない・設定の行が無い（既定値では生成しない）
        HTTPException(502): 全ブランドの生成に失敗した（検査に通った案が全ブランド 0 件のときも含む）・想定外の失敗
    """
    # 1. 生成できる設定か確かめる（試走のときは不要）
    if not dry_run and not PR_GEMINI_API_KEY:
        raise HTTPException(status_code=503, detail='PR generation is not configured')
    # 2. 同期の DB 処理・Gemini の呼び出しはスレッドプールで動かす。失敗は要約と種類だけを持ち出す
    # 変数の内容: result: 実行の結果、summary: 失敗の要約（成功なら None）、settings_missing: 設定を読めずに止めたか。
    result: dict = {}
    summary = None
    settings_missing = False
    try:
        result = await run_in_threadpool(_run_pr_daily, dry_run)
    except pr_runner.PrSettingsUnavailable:
        settings_missing = True
    except Exception as e:
        summary = error_summary(e)
    # 2-1. except の外で HTTP の応答に変える（原因の例外を連鎖させない。ログは要約だけ）
    if settings_missing:
        raise HTTPException(status_code=503, detail='PR settings are not available')
    if summary is not None:
        logger.error('広報の毎朝の生成に失敗しました: %s', summary)
        raise HTTPException(status_code=502, detail='PR daily generation failed')
    # 3. 全部失敗なら 502
    if not dry_run and result.get('status') == 'failed':
        raise HTTPException(status_code=502, detail='PR daily generation failed')
    return result
