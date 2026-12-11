"""ワークショップ予約の API。

公開: 予約の作成（POST /api/reserve）・キャンセル（POST /api/reserve/cancel）・Resend の配信失敗の通知の受け口
管理者: 予約一覧・ステータスの変更・当日参加の登録

予約者には Habitat Oides 名義（HABITAT_RESEND_API_KEY）で受付・キャンセルのメールを送る。
メールの送信に失敗しても予約・キャンセルそのものは成立させる。
"""
import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import time
import threading
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Iterator, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, EmailStr, Field

from ..auth import require_auth
from ..config import HABITAT_ADMIN_EMAIL, HABITAT_RESEND_API_KEY, HABITAT_SENDER, SITE_ORIGIN
from ..db import admin_supabase, supabase
from ..db_utils import execute_or_404, fetch_one_or_404, fetch_one_or_none, first_or_404
from ..mail import esc, send_mail
from ..rate_limit import cancel_limiter, client_ip, reserve_limiter
from ..services.calendar_ics import build_ics, ics_attachment
from ..services.reservation_mail_content import _html_wrap, _row, _rows_table
from ..services.reservation_capacity import count_session_reservations
from ..services.reservation_policy import (
    is_multi_day_event,
    is_session_available_on,
    is_workshop_day,
    reservation_date_error,
)
from ..utils.dates import today_jst
from ..utils.errors import error_summary
from ..utils.event_visibility import is_event_published

# 変数の内容: logger: モジュール名を使って記録するロガー、router: この API 群のルーター。
logger = logging.getLogger(__name__)

# main.py から登録する、このモジュールの FastAPI エンドポイントをまとめるルーター。
router = APIRouter(prefix='/reserve', tags=['reserve'])

# 1 件の予約で申し込める最大人数
MAX_PARTICIPANTS = 10
# 新しく作るキャンセルトークンのバイト数（token_urlsafe で約 22 文字になる。推測されないよう十分に長くする）
CANCEL_TOKEN_BYTES = 16
# キャンセルトークンとして受け付ける最大の長さ（以前の 8 桁の数字のトークンも受け付ける）
CANCEL_TOKEN_MAX_LEN = 64
# 予約のステータス。pending=受付済・confirmed=確定（受付済と同じ扱いの古い値）・cancelled=キャンセル
ReservationStatus = Literal['pending', 'confirmed', 'cancelled']
# 日付の形（YYYY-MM-DD）
_DATE_PATTERN = r'^\d{4}-\d{2}-\d{2}$'

@dataclass
class _LockEntry:
    """時間枠 1 つ分のロックと、そのロックを今使っている（待っている）処理の数。"""

    # 同じ時間枠への同時の予約を 1 つずつ通すロック
    lock: threading.Lock = field(default_factory=threading.Lock)
    # このロックを取っている・取ろうとしている処理の数。0 になったら辞書から消す
    users: int = 0


# 時間枠の ID → ロック。使っている処理があるあいだだけ置き、使い終わったら消す
# （任意の session_id でロックが作られて残り続け、メモリが増え続けるのを防ぐ）
_session_locks: dict[str, _LockEntry] = {}
# _session_locks を読み書きするときに取るロック
_session_locks_mu = threading.Lock()


@contextmanager
def _session_lock(session_id: str) -> Iterator[None]:
    """時間枠ごとのロックを取る。with の中では同じ時間枠の満席確認と保存が 1 つずつ行われる。

    ロックは使う処理の数を数え、最後の処理が抜けたら辞書から消す。
    使用中のロックは消さないので、同じ時間枠の処理が別々のロックを取ることはない。

    Args:
        session_id: ワークショップの時間枠の ID（呼び出し元で存在を確かめておく）

    Yields:
        なし（with の中がロックを取った状態）

    Returns:
        注釈に示した形式の応答（Iterator[None]）。
    """
    # 1. ロックを取り出し（無ければ作り）、使う数を 1 増やす
    with _session_locks_mu:
        # 変数の内容: entry: 処理対象の一覧項目。
        entry = _session_locks.get(session_id)
        if entry is None:
            # 変数の内容: entry: 処理対象の一覧項目。
            entry = _session_locks[session_id] = _LockEntry()
        entry.users += 1
    try:
        # 2. ロックを取って with の中を実行する
        with entry.lock:
            yield
    finally:
        # 3. 使う数を 1 減らし、誰も使っていなければ辞書から消す
        with _session_locks_mu:
            entry.users -= 1
            if entry.users == 0:
                _session_locks.pop(session_id, None)


class ReserveBody(BaseModel):
    """予約フォームから送られる予約の内容。"""

    # 予約するイベントの ID（UUID）
    event_id: str = Field(max_length=64)
    # 予約者の名前
    name: str = Field(min_length=1, max_length=100)
    # 予約者のメールアドレス（受付・キャンセルのメールの宛先）
    email: EmailStr
    # 電話番号（任意）
    phone: Optional[str] = Field(default=None, max_length=30)
    # 参加人数（1〜MAX_PARTICIPANTS）
    participants: int = Field(default=1, ge=1, le=MAX_PARTICIPANTS)
    # 備考（任意）
    note: Optional[str] = Field(default=None, max_length=2000)
    # 予約する時間枠（ws_sessions の ID）。時間枠の無いイベントでは None
    session_id: Optional[str] = Field(default=None, max_length=64)
    # 植物を持ち込むか
    bring_plant: bool = False
    # 鉢を持ち込むか
    bring_pot: bool = False
    # 予約する日（YYYY-MM-DD）。複数日のイベントで使う
    preferred_date: Optional[str] = Field(default=None, pattern=_DATE_PATTERN)
    # 希望の時間（時間枠を使わない古い形式の予約で使う文字列）
    preferred_time: Optional[str] = Field(default=None, max_length=100)
    # メールの言語。'en' なら英語、それ以外は日本語
    lang: Optional[str] = Field(default=None, max_length=10)


class ReserveStatusPatch(BaseModel):
    """管理画面から予約のステータスを変えるときの入力。"""

    # 新しいステータス
    status: ReservationStatus


class CancelBody(BaseModel):
    """キャンセル画面から送られるキャンセルトークン。"""

    # 受付メールに書いたキャンセル ID（新しい形式は英数字と - _ の約 22 文字、古い形式は 8 桁の数字）
    token: str = Field(min_length=1, max_length=CANCEL_TOKEN_MAX_LEN)


class WalkInBody(BaseModel):
    """管理画面から当日参加を登録するときの入力。"""

    # 参加するイベントの ID
    event_id: str = Field(max_length=64)
    # 参加人数（1〜MAX_PARTICIPANTS）
    participants: int = Field(default=1, ge=1, le=MAX_PARTICIPANTS)
    # 参加する時間枠（ws_sessions の ID）
    session_id: Optional[str] = Field(default=None, max_length=64)
    # 時間（時間枠を使わない場合の文字列）
    preferred_time: Optional[str] = Field(default=None, max_length=100)
    # 参加する日（YYYY-MM-DD）
    preferred_date: Optional[str] = Field(default=None, pattern=_DATE_PATTERN)


def _generate_cancel_token() -> str:
    """推測されにくいキャンセルトークン（URL に入れられる英数字と - _ の約 22 文字）を作る。

    以前は 8 桁の数字だった。古いトークンもキャンセル API ではそのまま使える。

    Returns:
        キャンセルトークンの文字列
    """
    # 1. 推測されにくいキャンセルトークン（URL に入れられる英数字と - _ の約 22 文字）を作る。
    return secrets.token_urlsafe(CANCEL_TOKEN_BYTES)


def _sync_reserved_count(session_id: str) -> None:
    """ws_sessions.reserved_count をキャンセル除外の実予約合計で上書き同期する。

    ws_sessions.reserved_count はデノーマライズ値のため、予約の追加・変更・キャンセルのたびに
    呼び出して整合性を保つ（空き状況の API は毎回数え直すが、DB を直接見る場合のため）。

    Args:
        session_id: 同期対象のワークショップセッションID

    Returns:
        なし。
    """
    # 1. キャンセル以外の予約から、対象セッションの参加人数を取得する。
    # 変数の内容: result: セッションに紐づく予約レコードの DB 応答、total: キャンセル以外の予約人数の合計。
    result = admin_supabase.table('workshop_reservations') \
        .select('participants') \
        .eq('session_id', session_id) \
        .neq('status', 'cancelled') \
        .execute()
    # 2. 参加人数を合計し、セッションの集計値を上書きする。
    # 変数の内容: total: 参加人数の合計、r: 合計対象の予約レコード。
    total = sum(r['participants'] for r in (result.data or []))
    admin_supabase.table('ws_sessions').update({'reserved_count': total}).eq('id', session_id).execute()


def _sync_reserved_count_safely(session_id: Optional[str]) -> None:
    """_sync_reserved_count を呼び、失敗してもログだけ残して続ける。

    Args:
        session_id: 同期するセッション ID。None なら何もしない

    Returns:
        なし。
    """
    # 1. 同期対象がある場合だけ件数を更新し、失敗はログに残して予約処理を継続する。
    if not session_id:
        return
    try:
        _sync_reserved_count(session_id)
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        logger.error('reserved_count の同期に失敗しました: %s', error_summary(e))


def _session_used_count(event_id: str, session: dict, preferred_date: Optional[str]) -> int:
    """時間枠にすでに入っている人数（キャンセルを除く）を数える。

    空き状況の API（events.get_sessions）と同じく、session_id が無い古い予約は
    preferred_time が時間枠の表示名と同じものを数える（二重に数えないため）。

    Args:
        event_id: イベントの ID
        session: ws_sessions の行（id・time_label を含む）
        preferred_date: 予約日（YYYY-MM-DD）。指定するとその日の予約だけ数える

    Returns:
        入っている人数の合計
    """
    # 1. キャンセル以外の予約を対象イベントで検索し、必要なら予約日も絞る。
    # 変数の内容: query: 対象イベント・予約日を指定する予約検索。
    query = admin_supabase.table('workshop_reservations') \
        .select('session_id, participants, preferred_time') \
        .eq('event_id', event_id) \
        .neq('status', 'cancelled')
    if preferred_date:
        # 変数の内容: query: DB へ渡す検索条件。
        query = query.eq('preferred_date', preferred_date)
    # 2. 既存の検索結果を時間枠ごとの純粋な集計関数へ渡す。
    # 変数の内容: reservations: DB 検索で返ったキャンセル以外の予約行。
    reservations = query.execute().data or []
    return count_session_reservations(reservations, session)


def _load_session_for_event(session_id: str, event_id: str) -> dict:
    """時間枠を読み、そのイベントの時間枠であることを確かめて返す。

    Args:
        session_id: ws_sessions の ID
        event_id: 予約するイベントの ID

    Returns:
        ws_sessions の行（id・event_id・max_participants・time_label・session_date）

    Raises:
        HTTPException(400): 時間枠が無い、または別のイベントの時間枠の場合
    """
    # 変数の内容: session: 処理対象の予約時間枠。
    # 列の名前を並べず '*' で読む（session_date を含める。migrations/023 の前でも列が無いことで失敗しないため）
    session = fetch_one_or_none(
        admin_supabase.table('ws_sessions')
        .select('*')
        .eq('id', session_id)
    )
    # 1. 取得した時間枠が指定イベントに属するかを検証する。
    if not session or session.get('event_id') != event_id:
        raise HTTPException(400, 'ワークショップの時間枠が正しくありません')
    # 2. 旧レコードに id が含まれない場合は検索に使った ID を補って返す。
    # 古いデータで id が返らない場合に備え、検索に使った ID を入れておく
    session.setdefault('id', session_id)
    return session


# 予約の保存のトリガー（migrations/023 の check_reservation_session）が出す例外の SQLSTATE
# P0410: 時間枠が予約日に使えない（別の日の枠）、P0411: 時間枠が無い・別のイベントの枠
_SQLSTATE_SESSION_NOT_ON_DAY = 'P0410'
_SQLSTATE_SESSION_INVALID = 'P0411'
# P0412: 予約日がワークショップを実施しない日（トリガーと reinstate_reservation が出す）
_SQLSTATE_NOT_WORKSHOP_DAY = 'P0412'
# P0413: キャンセルから戻すときに時間枠が満席、P0404: 予約が無い（reinstate_reservation が出す）
_SQLSTATE_SESSION_FULL = 'P0413'
_SQLSTATE_NOT_FOUND = 'P0404'
# P0414: キャンセルからの戻しを reinstate_reservation を通さずに行おうとした（トリガーが出す。アプリはふつう出さない）
_SQLSTATE_REINSTATE_REQUIRES_FUNCTION = 'P0414'
# P0411 のうち、「その日に使える枠があるのに枠なし」で止めたときの例外の文言（トリガーが出す）
_TRIGGER_SESSION_REQUIRED = 'reservation_session_required'
# キャンセルから戻すときに時間枠が満席だったときの文言
_REINSTATE_FULL = 'この時間枠は満席のため、キャンセルを取り消せません'


def _insert_reservation(data: dict, invalid_detail: str) -> dict:
    """予約の行を保存し、保存した行を返す。DB での確認（トリガー）や id の誤りは 400 にする。

    DB のトリガーは、イベントの行・時間枠の行に共有ロックを取ってから「予約日がワークショップを実施する日か」
    「同じイベントの枠か」「予約日に使える枠か」を確かめる（アプリの確認のあとに管理者が実施日や枠の日付を変えても、
    実施しない日・別の日の枠で保存されないようにするため）。

    Args:
        data: 保存する予約の列
        invalid_detail: 時間枠・イベントの id が正しくないときの 400 の文言

    Returns:
        保存した予約の行

    Raises:
        HTTPException(400): 時間枠が予約日に使えない（P0410）・時間枠が無い／別のイベントの枠（P0411）・
            予約日が実施しない日（P0412）・その日に枠があるのに枠なし（P0411 の reservation_session_required。
            「時間枠を選んでください」）・id の形が違う（22P02）・参照先が無い（23503）場合
        Exception: そのほかの DB の失敗（そのまま投げ直す）
    """
    # 1. 保存し、DB が出した例外の SQLSTATE を見て 400 に変える。
    try:
        return admin_supabase.table('workshop_reservations').insert(data).execute().data[0]
    # 変数の内容: e: except で捕捉した処理例外、code: 例外の SQLSTATE。
    except Exception as e:
        code = getattr(e, 'code', None)
        if code == _SQLSTATE_SESSION_NOT_ON_DAY:
            raise HTTPException(400, _SESSION_NOT_ON_DAY)
        if code == _SQLSTATE_NOT_WORKSHOP_DAY:
            raise HTTPException(400, _NOT_WORKSHOP_DAY)
        if code == _SQLSTATE_SESSION_INVALID and getattr(e, 'message', None) == _TRIGGER_SESSION_REQUIRED:
            # 確かめたあとで管理者がその日の枠を足した（枠なしでは受け付けない）
            raise HTTPException(400, '時間枠を選んでください')
        if code in (_SQLSTATE_SESSION_INVALID, '22P02', '23503'):
            raise HTTPException(400, invalid_detail)
        raise


def _fetch_one_or_none_for_input(query) -> Optional[dict]:
    """入力で送られた id で 1 件読む。見つからない・id の形が違うときは None を返す。

    fetch_one_or_none と同じだが、入力の id の誤りとして扱うエラー（23503）も None にする
    （当日参加の登録で、送られた event_id・session_id の誤りを 500 ではなく 400 にするため）。

    Args:
        query: `.single()` を付ける前の Supabase のクエリ

    Returns:
        行の dict。見つからないときは None

    Raises:
        Exception: 接続の失敗など、id の誤り以外のエラー（そのまま投げ直す）
    """
    # 1. 1 件読み、id の誤りを表すエラーだけ None にする。
    try:
        return fetch_one_or_none(query)
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        if getattr(e, 'code', None) in ('22P02', '23503'):
            return None
        raise


def _check_reservable(event: dict, preferred_date: Optional[str]) -> None:
    """イベントの予約受付期間と、予約日が開催期間内かを確かめる。

    Args:
        event: events の行（start_date・end_date）
        preferred_date: 予約日（YYYY-MM-DD）。None なら日付の確認はしない

    Raises:
        HTTPException(400): イベントが終わっている・予約日が開催期間外・予約日が過ぎている場合

    Returns:
        なし。
    """
    # 変数の内容: today: 日付比較の基準となる日本時間の今日、detail: 予約不可の理由。
    today = today_jst()
    # 1. 純粋な日付ポリシーで予約可否を判定する。
    detail = reservation_date_error(event, preferred_date, today)
    # 2. 判定結果が理由を持つ場合だけ、既存と同じ HTTP 400 に変換する。
    if detail:
        raise HTTPException(400, detail)


# ワークショップを実施しない日を選んだときの文言
_NOT_WORKSHOP_DAY = 'この日はワークショップを実施していません'
# その日に使えない時間枠（別の日の枠）を選んだときの文言
_SESSION_NOT_ON_DAY = 'この時間枠は選んだ日には使えません'


def _load_event_sessions(event_id: str) -> list[dict]:
    """イベントの時間枠を全部読む（その日に使える枠を選ぶために使う）。

    列の名前を並べず '*' で読む（migrations/023 を実行する前でも session_date が無いことで失敗しないため）。

    Args:
        event_id: イベントの ID

    Returns:
        ws_sessions の行のリスト（無ければ空のリスト）
    """
    # 1. 対象イベントの時間枠を読む。
    return admin_supabase.table('ws_sessions').select('*').eq('event_id', event_id).execute().data or []


def _check_workshop_reservation(event: dict, body: ReserveBody) -> Optional[str]:
    """ワークショップのあるイベントへの予約で、日付と時間枠の決まりを確かめる。

    has_workshop が false のイベントは何も確かめない（今までどおり、日付の確認だけで受け付ける）。
    has_workshop が true のイベントでは、次の順に確かめる。
    1. 予約不要のワークショップ（ws_requires_reservation が false）は受け付けない
    2. 複数日のイベントは予約日（preferred_date）が必須。1 日のイベントで省いたら開始日とみなす
    3. 予約日がワークショップを実施する日か（ws_dates・開催期間）
    4. その日に使える枠（session_date が NULL か、その日のもの）が 1 つ以上あれば、時間枠の指定が必須で、
       指定された枠はその日に使えるものであること。使える枠が 0 件なら、時間枠なしで受け付ける
       （人数の上限は確かめない）

    Args:
        event: events の行（has_workshop・ws_requires_reservation・start_date・end_date・ws_dates）
        body: 予約の入力

    Raises:
        HTTPException(400): 上の決まりに合わない場合

    Returns:
        確かめに使った予約日（YYYY-MM-DD。呼び出し元はこれを preferred_date として保存する）。
        ワークショップの無いイベントでは None（何も確かめないので、予約日は送られたまま保存する）
    """
    # 1. ワークショップの無いイベントは、今までどおり何もしない。
    if not event.get('has_workshop'):
        return None
    # 2. 予約不要のワークショップは予約を受け付けない（列が無い古い行は予約が要る扱い）。
    if event.get('ws_requires_reservation') is False:
        raise HTTPException(400, 'このワークショップは予約不要です。当日会場へお越しください。')
    # 3. 予約日を決める。複数日では必須、1 日のイベントでは開始日とみなす。
    # 変数の内容: day: 確かめに使う予約日（YYYY-MM-DD）。
    day = body.preferred_date
    if not day:
        if is_multi_day_event(event):
            raise HTTPException(400, '予約日を選んでください')
        day = event.get('start_date') or ''
    # 4. その日がワークショップを実施する日か確かめる。
    if not is_workshop_day(event, day):
        raise HTTPException(400, _NOT_WORKSHOP_DAY)
    # 5. その日に使える時間枠を求め、時間枠の指定を確かめる。
    # 変数の内容: sessions: イベントの全部の時間枠、usable_ids: その日に使える時間枠の ID の集合。
    sessions = _load_event_sessions(body.event_id)
    usable_ids = {s.get('id') for s in sessions if is_session_available_on(s, day)}
    if body.session_id:
        if body.session_id in usable_ids:
            return day
        # 変数の内容: all_ids: イベントの全部の時間枠の ID の集合。
        all_ids = {s.get('id') for s in sessions}
        # このイベントの枠だが別の日の枠なら、そのことを伝える（ほかのイベントの枠・無い枠は今までの文言）
        if body.session_id in all_ids:
            raise HTTPException(400, _SESSION_NOT_ON_DAY)
        raise HTTPException(400, 'ワークショップの時間枠が正しくありません')
    if usable_ids:
        raise HTTPException(400, '時間枠を選んでください')
    return day


@router.post('')
def create_reservation(body: ReserveBody, request: Request) -> dict:
    """ワークショップ予約を作成し、受付確認メールと管理者通知を送信する。

    session_id が指定されている場合はセッションロックを取得して満席チェックと
    DB挿入をアトミックに行う。メール送信失敗は予約成立を妨げない。

    Args:
        body: 予約情報（名前・メール・セッションID・参加人数・言語など）
        request: 回数制限に使う送り元の IP を読むためのリクエスト

    Returns:
        作成した予約レコード（cancel_token・resend_email_id などを含む）

    Raises:
        HTTPException(400): 受付終了・予約日が開催期間外・時間枠が別のイベントのものの場合。
            ワークショップのあるイベントでは、予約不要・予約日なし（複数日）・実施しない日・
            時間枠の指定なし（その日に枠があるとき）・別の日の時間枠の場合も（_check_workshop_reservation）
        HTTPException(404): イベントが見つからない場合
        HTTPException(409): セッションが満席の場合
        HTTPException(429): 同じ IP から短時間に送りすぎた場合
    """
    # 1. 回数制限
    reserve_limiter.check(client_ip(request))
    # 2. イベントがあり、予約を受け付けている期間か確かめる
    #    （列の名前を並べず '*' で読む。migrations/023 の前でも ws_dates が無いことで失敗しないため）
    # 変数の内容: event_row: 予約期間の検証に使うイベント行、data: DB に保存する予約項目とキャンセルトークン。
    event_row = fetch_one_or_404(
        supabase.table('events').select('*').eq('id', body.event_id),
        'イベントが見つかりません',
    )
    # 2-1. 非公開のイベントは予約を受け付けない（存在しないものと同じ 404）
    if not is_event_published(event_row):
        raise HTTPException(404, 'イベントが見つかりません')
    _check_reservable(event_row, body.preferred_date)
    # 2-2. ワークショップのあるイベントなら、予約不要でないか・実施する日か・時間枠の指定が合うかを確かめる
    # 変数の内容: day: 確かめに使った予約日（ワークショップの無いイベントは None）。
    day = _check_workshop_reservation(event_row, body)
    data = body.model_dump()
    data['cancel_token'] = _generate_cancel_token()
    # 2-3. 確かめに使った予約日を必ず保存する（1 日のイベントで省いたら開始日）。
    #      日付の無い予約は、日付で絞って数える満席の確認に入らず、定員を超えてしまうため
    if day:
        data['preferred_date'] = day
    # 3. 時間枠があれば、先に時間枠があることを確かめてから（無い id でロックを作らないため）、
    #    ロックの中で枠を読み直し、満席を確かめて保存する
    if body.session_id:
        _load_session_for_event(body.session_id, body.event_id)
        with _session_lock(body.session_id):
            # 3-1. 保存の直前に枠を session_date 込みで読み直し、まだこのイベントの枠で、予約日に使えるか確かめる
            #      （確かめたあとに管理者が枠の日付を変えた場合に備える。DB のトリガーでも確かめる）
            # 変数の内容: session: 読み直した予約時間枠。
            session = _load_session_for_event(body.session_id, body.event_id)
            if not is_session_available_on(session, data.get('preferred_date') or ''):
                raise HTTPException(400, _SESSION_NOT_ON_DAY)
            # 3-2. 予約日と枠の組で満席を確かめる
            # 変数の内容: used: 予約済みの参加人数。
            used = _session_used_count(body.event_id, session, data.get('preferred_date'))
            if used + body.participants > session['max_participants']:
                raise HTTPException(409, 'このセッションは満席です')
            # 3-3. 枠の表示名を preferred_time に入れて保存する（枠を作り直したときの付け替えの手がかり）
            data['preferred_time'] = session.get('time_label') or data.get('preferred_time')
            # 変数の内容: row: DB から取得した単一レコード。
            row = _insert_reservation(data, 'ワークショップの時間枠が正しくありません')
    else:
        # 変数の内容: row: DB から取得した単一レコード。
        row = _insert_reservation(data, 'ワークショップの時間枠が正しくありません')
    _sync_reserved_count_safely(body.session_id)
    # 4. 予約者への受付メール。失敗したら email_failed を立てて管理画面で気づけるようにする
    # 変数の内容: mail_event: メール本文用のイベント情報、time_label: 表示する時間、update: 送信結果として予約行へ保存する変更。
    mail_event, time_label = _load_mail_context(body.event_id, body.session_id, body.preferred_time)
    update: dict = {}
    try:
        if HABITAT_RESEND_API_KEY and not mail_event:
            # イベント情報を読めず受付メールを送れなかった
            raise RuntimeError('mail context unavailable')
        # 変数の内容: resend_email_id: Resend が返すメール ID。
        resend_email_id = _send_confirmation(body, data['cancel_token'], mail_event, time_label, (row or {}).get('id'))
        if resend_email_id:
            update['resend_email_id'] = resend_email_id
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        logger.error('予約の受付メールの送信に失敗しました: %s', error_summary(e))
        update['email_failed'] = True
    if update:
        try:
            admin_supabase.table('workshop_reservations').update(update).eq('id', row['id']).execute()
            row.update(update)
        # 変数の内容: e: except で捕捉した処理例外。
        except Exception as e:
            logger.error('予約のメール送信結果の保存に失敗しました: %s', error_summary(e))
    # 5. 管理者への通知
    try:
        _send_admin_notification(body, mail_event, time_label)
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        logger.error('予約の管理者通知の送信に失敗しました: %s', error_summary(e))
    return row


@router.post('/cancel')
def cancel_by_token(body: CancelBody, request: Request) -> dict:
    """キャンセルトークンで予約を取り消し、キャンセル確認メールを送信する。

    応答には予約者の情報（名前・メールなど）を含めない（トークンを知っているだけの第三者に見せないため）。
    同一トークンが複数イベントで再利用される可能性があるため（古い 8 桁のトークン）、
    最新の未キャンセル行を対象にする。

    Args:
        body: キャンセルトークンを含むリクエストボディ
        request: 回数制限に使う送り元の IP を読むためのリクエスト

    Returns:
        {"ok": True}

    Raises:
        HTTPException(404): トークンが存在しない場合
        HTTPException(400): 予約がすでにキャンセル済みの場合
        HTTPException(429): 同じ IP から短時間に送りすぎた場合（トークンの総当たり対策）
    """
    # 1. 回数制限
    cancel_limiter.check(client_ip(request))
    # 2. トークンの行を新しい順に読み、未登録とキャンセル済みを区別して返す
    # 変数の内容: all_rows: キャンセルトークンに一致する予約を作成日時の降順で読んだ DB 応答。
    all_rows = admin_supabase.table('workshop_reservations') \
        .select('id, status, session_id, event_id, name, email, created_at') \
        .eq('cancel_token', body.token) \
        .order('created_at', desc=True) \
        .execute()
    if not all_rows.data:
        raise HTTPException(404, 'キャンセルIDが見つかりません')
    # 変数の内容: row: DB から取得した単一レコード。
    # 変数の内容: r: キャンセル済みでない予約候補。
    row = next((r for r in all_rows.data if r['status'] != 'cancelled'), None)
    if not row:
        raise HTTPException(400, 'この予約はすでにキャンセル済みです')
    # 3. キャンセルにして、時間枠の人数を数え直す
    first_or_404(
        admin_supabase.table('workshop_reservations').update({'status': 'cancelled'}).eq('id', row['id']).execute(),
        'キャンセルIDが見つかりません',
    )
    _sync_reserved_count_safely(row.get('session_id'))
    # 4. キャンセルのメール（失敗してもキャンセルは成立）
    try:
        _send_cancel_confirmation(row)
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        logger.error('キャンセルのメールの送信に失敗しました: %s', error_summary(e))
    return {'ok': True}


def _load_mail_context(event_id: str, session_id: Optional[str], preferred_time: Optional[str]) -> tuple[Optional[dict], str]:
    """メールに書くイベントの情報と時間を読む（受付メールと管理者通知で 1 回だけ読む）。

    読み取りに失敗してもメールの送信を試せるよう、例外は投げずにログだけ残す。

    Args:
        event_id: イベントの ID
        session_id: 時間枠の ID（あれば時間枠の表示名を使う）
        preferred_time: 時間枠が無いときに使う希望の時間

    Returns:
        (events の行（name・start_date・location）または None, 時間の表示名（無ければ ''）)
    """
    if not HABITAT_RESEND_API_KEY:
        return None, ''
    try:
        # 1. イベント情報を読み、時間枠 ID がある場合は表示名を優先する。
        # 変数の内容: event: メールに使うイベント情報、time_label: 希望または時間枠から選んだ表示時刻。
        event = fetch_one_or_none(supabase.table('events').select('name, start_date, location').eq('id', event_id))
        time_label = preferred_time or ''
        if session_id:
            # 変数の内容: session: 処理対象の予約時間枠、time_label: 画面やメールに表示する時間枠名。
            session = fetch_one_or_none(admin_supabase.table('ws_sessions').select('time_label').eq('id', session_id))
            time_label = session['time_label'] if session else ''
        # 2. 読めたイベント情報と選んだ時間表示を返す。
        return event, time_label
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        # 3. 読み取り失敗はログに残し、メール本文なしで処理を続ける。
        logger.error('予約メール用のイベント情報の読み取りに失敗しました: %s', error_summary(e))
        return None, ''


# 受付メールの言語ごとの文言（ja: 日本語・en: 英語）
_CONFIRM_TEXTS: dict[str, dict[str, str]] = {
    'ja': {
        'event': 'イベント名', 'date': '開催日', 'venue': '会場', 'reserved_date': '予約日',
        'time': '予約時間', 'participants': '参加人数', 'participants_unit': ' 名',
        'bring_plant': '植物持ち込み', 'bring_pot': '鉢持ち込み', 'yes': 'あり', 'note': '備考',
        'greeting': '{name} 様',
        'lead': 'ワークショップへのお申し込みありがとうございます。<br>\n            以下の内容で予約を受け付けました。',
        'lead_text': 'ワークショップへのお申し込みありがとうございます。',
        'cancel_lead': 'ご都合によりキャンセルされる場合は、以下のボタンよりお手続きください。',
        'cancel_button': '予約をキャンセルする', 'cancel_id': 'キャンセルID',
        'cancel_text': 'キャンセルはこちら',
        'subject': '[Habitat Oides] ワークショップ予約を受け付けました: {event}',
    },
    'en': {
        'event': 'Event', 'date': 'Date', 'venue': 'Venue', 'reserved_date': 'Reserved date',
        'time': 'Time slot', 'participants': 'Participants', 'participants_unit': '',
        'bring_plant': 'Bring plant', 'bring_pot': 'Bring pot', 'yes': 'Yes', 'note': 'Notes',
        'greeting': 'Dear {name},',
        'lead': 'Thank you for signing up for our workshop.<br>\n            Your reservation has been received with the following details.',
        'lead_text': 'Thank you for signing up for our workshop.',
        'cancel_lead': 'If you need to cancel, please use the button below.',
        'cancel_button': 'Cancel reservation', 'cancel_id': 'Cancellation ID',
        'cancel_text': 'Cancel here',
        'subject': '[Habitat Oides] Workshop reservation received: {event}',
    },
}


def _send_confirmation(
    body: ReserveBody, cancel_token: str, event: Optional[dict], time_label: str, reservation_id: Optional[str] = None,
) -> str | None:
    """予約者に受付確認メールを送信し、ResendのメールIDを返す。

    body.lang が 'en' の場合は英語メール、それ以外は日本語メールを送る。
    HABITAT_RESEND_API_KEY が未設定、またはイベント情報が無い場合は何もせず None を返す。
    HTML に入れる値（利用者の入力・イベント情報）はすべてエスケープする。

    Args:
        body: 予約情報（言語・人数・備考などを含む）
        cancel_token: メール本文に埋め込むキャンセル用トークン
        event: events の行（name・start_date・location）。None なら送らない
        time_label: 予約した時間の表示名（無ければ ''）
        reservation_id: 予約の ID。.ics の UID に使う（cron のリマインドと同じ UID になる）。
            キャンセル用トークンは .ics に入れない（カレンダー共有で漏れるとキャンセルされるため）。
            None のときはランダムな UUID にする

    Returns:
        送信成功時は Resend が発行したメールID、未設定時は None

    Raises:
        Exception: Resend の送信に失敗した場合
    """
    if not HABITAT_RESEND_API_KEY or not event:
        return None
    # 1. 言語を決め、その言語の文言を使う
    # 変数の内容: lang: メール本文の言語、t: 言語別の文言一覧、cancel_url: 予約を取り消すための公開 URL。
    lang = 'en' if body.lang == 'en' else 'ja'
    t = _CONFIRM_TEXTS[lang]
    cancel_url = f'{SITE_ORIGIN}/official/cancel?id={cancel_token}'
    # 2. 予約内容の表を作る（値はすべて _row の中でエスケープされる）
    # 変数の内容: rows_html: 予約内容をメールの HTML 表にする行。
    rows_html = _row(t['event'], event['name'])
    rows_html += _row(t['date'], event['start_date'])
    rows_html += _row(t['venue'], event['location'])
    if body.preferred_date:
        rows_html += _row(t['reserved_date'], body.preferred_date)
    if time_label:
        rows_html += _row(t['time'], time_label)
    rows_html += _row(t['participants'], f'{body.participants}{t["participants_unit"]}')
    if body.bring_plant:
        rows_html += _row(t['bring_plant'], t['yes'])
    if body.bring_pot:
        rows_html += _row(t['bring_pot'], t['yes'])
    # 備考は予約者向けのメールに載せない（他人のメールアドレスで予約して、備考に偽の案内文を書くことで、
    # 公式のドメインから第三者へ任意の文章を送れてしまうのを防ぐ。備考は管理者向けの通知と管理画面には載る）
    # 3. 本文（HTML とテキスト）を組み立てる
    # 変数の内容: content: 予約者へ送る HTML 本文、text: 同じ内容のテキスト本文。
    content = f'''
          <p style="margin:0 0 8px;font-size:16px;color:#333333;">{t['greeting'].format(name=esc(body.name))}</p>
          <p style="margin:0 0 24px;font-size:14px;color:#555555;line-height:1.8;">
            {t['lead']}
          </p>
          {_rows_table(rows_html)}
          <div style="margin-top:28px;padding:20px 24px;background:#f8f8f4;border-radius:4px;border:1px solid #e8e8e0;">
            <p style="margin:0 0 12px;font-size:13px;color:#555555;line-height:1.8;">
              {t['cancel_lead']}
            </p>
            <a href="{esc(cancel_url)}" style="display:inline-block;padding:12px 28px;background:#2d3a24;color:#ffffff;text-decoration:none;border-radius:4px;font-size:14px;">
              {t['cancel_button']}
            </a>
            <p style="margin:12px 0 0;font-size:11px;color:#aaaaaa;">
              {t['cancel_id']}: {esc(cancel_token)}
            </p>
          </div>
        '''
    text = (
        f'{t["greeting"].format(name=body.name)}\n\n{t["lead_text"]}\n'
        f'{t["event"]}: {event["name"]}\n{t["date"]}: {event["start_date"]}\n{t["venue"]}: {event["location"]}\n'
        f'{t["participants"]}: {body.participants}{t["participants_unit"]}\n\n'
        f'{t["cancel_text"]}: {cancel_url}\n\nHabitat Oides\n{SITE_ORIGIN}'
    )
    # 4. カレンダー追加用の .ics を作る（予約日があればその日、無ければ開催初日。日本時間）。
    #    作れなければ（日付が読めないなど）添付なしで送る
    # 変数の内容: ics: .ics の中身（作れなければ None）。
    ics = build_ics(
        # 予約 ID 由来の UID（cancel_token は入れない）。ID が無いときだけランダム値にする
        uid=f'{reservation_id or uuid.uuid4()}@habitatoides.com',
        summary=event['name'],
        day=body.preferred_date or event['start_date'],
        time_label=time_label,
        location=event['location'] or '',
        description=f'Habitat Oides\n{SITE_ORIGIN}',
    )
    # 5. 送る
    # 変数の内容: email_id: Resend が発行した送信メール ID。
    # 変数の内容: payload: Resend に渡す内容（.ics があるときだけ attachments を付ける）。
    payload = {
        'from': HABITAT_SENDER,
        'to': [body.email],
        'subject': t['subject'].format(event=event['name']),
        'html': _html_wrap(content),
        'text': text,
    }
    if ics:
        payload['attachments'] = ics_attachment(ics)
    email_id = send_mail(HABITAT_RESEND_API_KEY, payload)
    logger.info('予約の受付メールを送信しました（resend id: %s）', email_id)
    return email_id


def _send_admin_notification(body: ReserveBody, event: Optional[dict], time_label: str) -> None:
    """新規予約の内容を管理者（HABITAT_ADMIN_EMAIL）に通知メールとして送信する。

    HABITAT_RESEND_API_KEY が未設定、またはイベント情報が無い場合は何もしない。

    Args:
        body: 予約情報（名前・メール・電話・参加人数・持ち込み情報などを含む）
        event: events の行（name・start_date・location）
        time_label: 予約した時間の表示名（無ければ ''）

    Raises:
        Exception: Resend の送信に失敗した場合

    Returns:
        なし。
    """
    if not HABITAT_RESEND_API_KEY or not event:
        return
    # 1. 予約内容の表を作る（メールアドレスのリンクだけは自分で組み立ててエスケープする）
    # 変数の内容: email_link: エスケープ済みメールリンク、rows_html: 管理者通知に載せる予約情報の表。
    email_link = f'<a href="mailto:{esc(body.email)}" style="color:#4a6741;">{esc(body.email)}</a>'
    rows_html = _row('イベント名', event['name'])
    rows_html += _row('開催日', event['start_date'])
    rows_html += _row('会場', event['location'])
    if body.preferred_date:
        rows_html += _row('予約日', body.preferred_date)
    if time_label:
        rows_html += _row('予約時間', time_label)
    rows_html += _row('お名前', body.name)
    rows_html += _row('メール', email_link, raw_html=True)
    rows_html += _row('電話番号', body.phone or '未記入')
    rows_html += _row('参加人数', f'{body.participants} 名')
    if body.bring_plant:
        rows_html += _row('植物持ち込み', 'あり')
    if body.bring_pot:
        rows_html += _row('鉢持ち込み', 'あり')
    if body.note:
        rows_html += _row('備考', body.note)
    # 2. 本文を組み立てて送る
    # 変数の内容: content: 管理者向け HTML 本文、text: 管理者向けテキスト本文。
    content = f'''
      <p style="margin:0 0 24px;font-size:14px;color:#555555;">新しいワークショップ予約が入りました。</p>
      {_rows_table(rows_html)}
    '''
    text = (
        f'新しいワークショップ予約が入りました。\n'
        f'イベント名: {event["name"]}\nお名前: {body.name}\nメール: {body.email}\n参加人数: {body.participants} 名\n'
    )
    send_mail(HABITAT_RESEND_API_KEY, {
        'from': HABITAT_SENDER,
        'to': [HABITAT_ADMIN_EMAIL],
        'subject': f'[予約通知] {event["name"]} に新しい予約が入りました',
        'html': _html_wrap(content),
        'text': text,
    })


def _send_cancel_confirmation(reservation: dict) -> None:
    """予約キャンセル完了を予約者にメールで通知する。

    HABITAT_RESEND_API_KEY が未設定、またはメールアドレスが取得できない場合は何もしない。

    Args:
        reservation: キャンセル対象の予約レコード（name・email・event_id などを含む辞書）

    Raises:
        Exception: Resend の送信に失敗した場合

    Returns:
        なし。
    """
    if not HABITAT_RESEND_API_KEY:
        return
    # 変数の内容: email: 送信先または利用者のメールアドレス、name: 予約メール本文に表示する予約者名。
    name = reservation.get('name', '')
    email = reservation.get('email', '')
    if not email:
        return
    # 1. イベントの情報を読む（無くてもメールは送る）
    # 変数の内容: event_id: 予約に記録されたイベント ID、event: メールに載せるイベント情報。
    event_id = reservation.get('event_id')
    event = None
    if event_id:
        # 変数の内容: event: 処理対象のイベント。
        event = fetch_one_or_none(supabase.table('events').select('name, start_date, location').eq('id', event_id))
    # 変数の内容: event_name: イベント名、rows_html: メール本文に挿入する表の行。
    event_name = event['name'] if event else ''
    rows_html = ''
    if event:
        # 変数の内容: rows_html: メール本文に挿入する表の行。
        rows_html = _row('イベント名', event['name']) + _row('開催日', event['start_date']) + _row('会場', event['location'])
    # 2. 本文を組み立てて送る
    # 変数の内容: content: 予約者へ送るキャンセル通知の HTML 本文。
    content = f'''
      <p style="margin:0 0 8px;font-size:16px;color:#333333;">{esc(name)} 様</p>
      <p style="margin:0 0 24px;font-size:14px;color:#555555;line-height:1.8;">
        ワークショップのご予約をキャンセルしました。<br>
        またのご参加をお待ちしております。
      </p>
      {_rows_table(rows_html) if rows_html else ''}
    '''
    # 変数の内容: text: 同じキャンセル通知のテキスト本文。
    text = f'{name} 様\n\nワークショップのご予約をキャンセルしました。\nまたのご参加をお待ちしております。\n\nHabitat Oides\n{SITE_ORIGIN}'
    send_mail(HABITAT_RESEND_API_KEY, {
        'from': HABITAT_SENDER,
        'to': [email],
        'subject': f'[Habitat Oides] ワークショップ予約をキャンセルしました{": " + event_name if event_name else ""}',
        'html': _html_wrap(content),
        'text': text,
    })


def _mark_email_failed(email_id: str) -> None:
    """Resend のメール ID が一致する予約に email_failed を立てる（スレッドプールで呼ぶ）。

    Args:
        email_id: Resend のメール ID

    Returns:
        なし。
    """
    # 1. Resend のメール ID が一致する予約に email_failed を立てる（スレッドプールで呼ぶ）。
    admin_supabase.table('workshop_reservations') \
        .update({'email_failed': True}) \
        .eq('resend_email_id', email_id).execute()


# 変数の内容: _WEBHOOK_TOLERANCE_SECONDS: Webhook のタイムスタンプが現在時刻から許される差（秒）。5 分。
_WEBHOOK_TOLERANCE_SECONDS = 300
# 変数の内容: _MAX_TIMESTAMP_DIGITS: svix-timestamp として受け付ける最大の桁数（UNIX 秒は 10 桁。巨大な値を弾く）。
_MAX_TIMESTAMP_DIGITS = 12


def verify_svix_signature(secret: str, body: bytes, svix_id: str, svix_timestamp: str, svix_signature: str,
                          now: Optional[float] = None) -> bool:
    """Svix 形式（Resend の Webhook）の署名を確かめる。

    署名対象は '{svix-id}.{svix-timestamp}.{本文}'。秘密の値（'whsec_' + base64）を base64 復号した鍵で
    HMAC-SHA256 を取り、base64 にしたものが svix-signature（'v1,xxx v1,yyy' の空白区切り）のどれかと
    一致すれば正しい。タイムスタンプが現在から 5 分（300 秒）を超えてずれていたら不正（再送攻撃の防止）。
    ちょうど 300 秒のずれは通る。

    次の場合は空の鍵で検証せず False を返す: 秘密の値が接頭辞だけ・厳密な Base64 として不正・復号後が空。
    時刻ヘッダーは数字のみ・12 桁以内を先に確かめ、巨大な値で例外を出さない。

    Args:
        secret: Webhook の秘密の値（'whsec_...'）
        body: リクエストの生の本文
        svix_id: svix-id ヘッダー
        svix_timestamp: svix-timestamp ヘッダー（UNIX 秒）
        svix_signature: svix-signature ヘッダー
        now: 現在時刻（UNIX 秒。テスト用。省略時は time.time()）

    Returns:
        署名が正しく、時刻が許容内なら True
    """
    # 1. ヘッダーが揃っているか確かめる。
    if not (svix_id and svix_timestamp and svix_signature):
        return False
    # 2. タイムスタンプの形（数字のみ・12 桁以内の ASCII）を先に確かめてから、現在から 5 分以内か確かめる。
    if not (svix_timestamp.isascii() and svix_timestamp.isdigit() and len(svix_timestamp) <= _MAX_TIMESTAMP_DIGITS):
        return False
    ts = int(svix_timestamp)
    current = time.time() if now is None else now
    if abs(current - ts) > _WEBHOOK_TOLERANCE_SECONDS:
        return False
    # 3. 秘密の値から鍵を作る（'whsec_' を除いて厳密に base64 復号。不正・空の鍵は拒否）。
    raw = secret.removeprefix('whsec_')
    try:
        key = base64.b64decode(raw, validate=True)
    except Exception:
        logger.warning('RESEND_WEBHOOK_SECRET が Base64 として不正です。設定を確認してください')
        return False
    if not key:
        logger.warning('RESEND_WEBHOOK_SECRET の鍵が空です。設定を確認してください')
        return False
    # 4. 期待する署名を計算する。
    signed = f'{svix_id}.{svix_timestamp}.'.encode() + body
    expected = base64.b64encode(hmac.new(key, signed, hashlib.sha256).digest()).decode()
    # 5. ヘッダーの各署名（'v1,xxx'）と定数時間で比べる。
    for part in svix_signature.split():
        version, _, sig = part.partition(',')
        if version == 'v1' and secrets.compare_digest(sig.encode(), expected.encode()):
            return True
    return False


@router.post('/webhook/resend')
async def resend_webhook(request: Request) -> dict:
    """Resendのメール配信失敗Webhookを処理し、該当予約レコードにemail_failedフラグを設定する。

    email.bounced または email.failed イベントの場合、resend_email_id で予約を特定して更新する。
    JSONパース失敗など予期しないエラーはログに残し、常に {"ok": True} を返す
    （Resend が再送を繰り返さないようにするため）。
    環境変数 RESEND_WEBHOOK_SECRET が設定されているときだけ、Svix 形式の署名を検証する
    （未設定のときは従来どおり検証しない）。

    Args:
        request: WebhookリクエストのRawボディ（Resend形式のJSON）

    Returns:
        {"ok": True} の固定レスポンス

    Raises:
        HTTPException(401): RESEND_WEBHOOK_SECRET が設定されていて、署名が正しくない・古い場合
    """
    # 1. 本文を生のまま読む（署名は生の本文で計算されるため）。
    raw_body = await request.body()
    # 2. 秘密の値が設定されているときだけ署名を検証し、不一致なら 401。
    # 変数の内容: webhook_secret: Webhook 署名用の秘密の値（未設定なら空文字）。
    webhook_secret = os.getenv('RESEND_WEBHOOK_SECRET', '')
    if webhook_secret and not verify_svix_signature(
        webhook_secret, raw_body,
        request.headers.get('svix-id', ''),
        request.headers.get('svix-timestamp', ''),
        request.headers.get('svix-signature', ''),
    ):
        raise HTTPException(status_code=401, detail='Unauthorized')
    # 3. JSON を読む（読めなければ何もしない）
    try:
        # 変数の内容: payload: DB に保存する値。
        payload = json.loads(raw_body)
    except Exception:
        logger.warning('Resend の Webhook の本文を JSON として読めませんでした')
        return {'ok': True}
    if not isinstance(payload, dict):
        return {'ok': True}
    # 4. 配信失敗のイベントなら、該当する予約に印を付ける（同期の DB 呼び出しはスレッドプールで行う）
    # 変数の内容: event_type: Resend が通知したメール配信イベントの種別。
    event_type = payload.get('type', '')
    if event_type in ('email.bounced', 'email.failed'):
        # 変数の内容: data: Resend Webhook の受信データ。、email_id: Resend メール ID。
        data = payload.get('data') if isinstance(payload.get('data'), dict) else {}
        email_id = data.get('email_id') or data.get('id')
        if email_id:
            try:
                await run_in_threadpool(_mark_email_failed, str(email_id))
            # 変数の内容: e: except で捕捉した処理例外。
            except Exception as e:
                logger.error('email_failed の保存に失敗しました: %s', error_summary(e))
    return {'ok': True}


@router.post('/walkin', dependencies=[Depends(require_auth)])
def add_walkin(body: WalkInBody) -> dict:
    """管理者が当日参加を登録する。確認メールは送らず、ステータスは即時 confirmed。

    当日の受付で人数を記録するためのもので、満席の確認はしない（会場で調整するため）。

    参加日の決め方: 送られた preferred_date があればその日。無ければ、1 日のイベントは開始日
    （終わったイベントにあとから記録しても通るように）、複数日のイベントは日本時間の今日。
    決めた参加日は preferred_date として保存し、時間枠があれば枠の表示名を preferred_time に入れる。

    Args:
        body: イベント・人数・時間枠・日付

    Returns:
        作成した予約レコード

    Raises:
        HTTPException(400): event_id・session_id が UUID の形でない、または存在しない場合。
            参加日がワークショップを実施しない日（ワークショップなし・開催期間外・ws_dates に無い）の場合。
            session_id がその日に使えない枠（別の日の枠）の場合
    """
    # 0. イベントを読み、参加日がワークショップを実施する日か確かめる
    # 変数の内容: event: 参加するイベントの行（無ければ None）。
    event = _fetch_one_or_none_for_input(admin_supabase.table('events').select('*').eq('id', body.event_id))
    if event is None:
        raise HTTPException(400, 'イベントまたは時間枠が正しくありません')
    # 変数の内容: day: 参加日（YYYY-MM-DD）。
    day = body.preferred_date or (today_jst() if is_multi_day_event(event) else (event.get('start_date') or ''))
    if not is_workshop_day(event, day):
        raise HTTPException(400, _NOT_WORKSHOP_DAY)
    # 0-2. 時間枠があれば、そのイベントの枠で、その日に使える枠か確かめる
    # 変数の内容: session_label: 時間枠の表示名（preferred_time に入れる。枠が無ければ送られた値）。
    session_label = body.preferred_time
    if body.session_id:
        # 変数の内容: session: 参加する時間枠の行（無ければ None）。
        session = _fetch_one_or_none_for_input(admin_supabase.table('ws_sessions').select('*').eq('id', body.session_id))
        if session is None or session.get('event_id') != body.event_id:
            raise HTTPException(400, 'イベントまたは時間枠が正しくありません')
        if not is_session_available_on(session, day):
            raise HTTPException(400, _SESSION_NOT_ON_DAY)
        session_label = session.get('time_label') or session_label
    # 1. 必須のメール欄には配信されないダミー値を設定する（.invalid は実在しないドメイン）。
    # 変数の内容: dummy_email: 当日参加レコードに必要な配信用途の無いメール値、data: DB に登録する予約情報。
    dummy_email = f'walkin-{uuid.uuid4().hex[:12]}@nomail.invalid'
    data = {
        'event_id': body.event_id,
        'name': '当日参加',
        'email': dummy_email,
        'participants': body.participants,
        'session_id': body.session_id,
        # 枠の表示名（枠を作り直したときの付け替えの手がかり）
        'preferred_time': session_label,
        # 確かめに使った参加日を必ず保存する（日付で絞って数える満席の確認に入るように）
        'preferred_date': day,
        'status': 'confirmed',
        'cancel_token': _generate_cancel_token(),
        # 当日参加の目印。DB のトリガーは、当日参加だけ「その日に枠があっても枠なし（時間の自由入力）」を認める
        'is_walkin': True,
    }
    # 2. 予約を確定状態で登録し、3. 時間枠の予約人数を同期して登録行を返す。
    # 変数の内容: row: 新規登録された当日参加予約行。
    row = _insert_reservation(data, 'イベントまたは時間枠が正しくありません')
    _sync_reserved_count_safely(body.session_id)
    return row


@router.get('s')
def list_reservations(event_id: Optional[str] = None, _=Depends(require_auth)) -> list[dict]:
    """予約一覧を新着順で返す（管理者のみ）。

    Args:
        event_id: 指定するとそのイベントの予約だけにする
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        予約レコードのリスト

    Raises:
        HTTPException(404): event_id が UUID の形でない場合
    """
    # 1. 新着順の予約一覧クエリを作り、イベント指定があれば絞り込む。
    # 変数の内容: q: DB テーブルに対するクエリ。
    q = admin_supabase.table('workshop_reservations').select('*').order('created_at', desc=True)
    if event_id:
        # 変数の内容: q: DB テーブルに対するクエリ。
        q = q.eq('event_id', event_id)
    # 2. クエリを実行し、予約一覧を返す。
    return execute_or_404(q, 'イベントが見つかりません').data


def _reinstate_reservation(reservation_id: str, status: str) -> dict:
    """DB 関数 reinstate_reservation で、予約の状態をキャンセル以外（pending・confirmed）に変える。

    関数はイベント → 時間枠 → 予約 の順にロックを取り、ロックを取ったあとの状態で判断する
    （予約の行を先にロックすると、枠を消す日程の保存と互いに待って行き詰まるため。migrations/023 を参照）。
    - ロックを取ったあとの状態がキャンセルでなければ、確かめずに状態だけを変える
    - キャンセルなら（前に読んだときは受付済でも、そのあとでキャンセルされた場合を含む）、
      実施日・枠の日付・満席を確かめてから戻す

    Args:
        reservation_id: 予約の ID
        status: 戻したあとの状態（'pending' か 'confirmed'）

    Returns:
        更新後の予約の行

    Raises:
        HTTPException(404): 予約が無い場合（P0404・id の形が違う 22P02）
        HTTPException(400): 予約日が実施しない日（P0412）・枠が予約日に使えない（P0410）・
            枠が無い／別のイベントの枠／その日に枠があるのに枠が無い（P0411）場合
        HTTPException(409): 時間枠が満席の場合（P0413）
        Exception: そのほかの DB の失敗（そのまま投げ直して 500 にする）
    """
    # 1. 関数を呼び、出した例外の SQLSTATE を HTTP の応答に変える。
    try:
        # 変数の内容: data: 関数の戻り値（更新後の予約の行）。
        data = admin_supabase.rpc('reinstate_reservation', {
            'p_reservation_id': reservation_id, 'p_status': status,
        }).execute().data
    # 変数の内容: e: except で捕捉した処理例外、code: 例外の SQLSTATE。
    except Exception as e:
        code = getattr(e, 'code', None)
        if code in (_SQLSTATE_NOT_FOUND, '22P02'):
            raise HTTPException(404, 'Not found')
        if code == _SQLSTATE_NOT_WORKSHOP_DAY:
            raise HTTPException(400, _NOT_WORKSHOP_DAY)
        if code == _SQLSTATE_SESSION_NOT_ON_DAY:
            raise HTTPException(400, _SESSION_NOT_ON_DAY)
        if code == _SQLSTATE_SESSION_INVALID:
            raise HTTPException(400, 'ワークショップの時間枠が正しくありません')
        if code == _SQLSTATE_SESSION_FULL:
            raise HTTPException(409, _REINSTATE_FULL)
        raise
    # 2. 戻り値（JSON の 1 行）を辞書にして返す（PostgREST の形の違いに備えて、リストなら 1 件目）。
    if isinstance(data, list):
        # 変数の内容: data: 1 件目の行。
        data = data[0] if data else None
    if not isinstance(data, dict):
        raise RuntimeError('reinstate_reservation が予約の行を返しませんでした')
    return data


@router.patch('s/{reservation_id}')
def update_reservation_status(reservation_id: str, body: ReserveStatusPatch, _=Depends(require_auth)) -> dict:
    """予約ステータスを更新し、キャンセルに変更した場合はキャンセル確認メールを送信する（管理者のみ）。

    1. ステータスが変わらないときは何もせず今の行を返す（メールも送らない）
    2. キャンセル以外（pending・confirmed）への変更は、前に読んだ状態にかかわらず DB 関数 reinstate_reservation で行う。
       関数はイベント → 枠 → 予約 の順にロックを取り、ロックを取ったあとの状態がキャンセルなら、
       実施日・枠の日付・満席（アプリの満席の確認と同じ数え方）を確かめてから戻す。
       時間枠があれば、新規予約と同じアプリのロックの中で呼ぶ（同じプロセスの中の予約と 1 つずつ通す）。
       キャンセルへの変更は、状態だけを変える
    3. キャンセルに変えたときだけ予約者にメールを送る
    session_id が存在する場合は reserved_count も同期する。

    Args:
        reservation_id: 更新対象の予約ID
        body: 新しいステータス値を含むリクエストボディ
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        更新後の予約レコード

    Raises:
        HTTPException(404): 予約が存在しない場合
        HTTPException(409): キャンセルから戻すときに時間枠が満席の場合
        HTTPException(400): キャンセルから戻すときに、予約日が実施しない日・枠が予約日に使えない・
            枠が無い（その日に枠があるのに枠の無い予約も）場合
    """
    # 変数の内容: row: DB から取得した単一レコード。
    row = fetch_one_or_404(admin_supabase.table('workshop_reservations').select('*').eq('id', reservation_id))
    # 1. 変わらなければ何もしない
    if row.get('status') == body.status:
        return row
    # 変数の内容: session_id: 対象の予約時間枠 ID。
    session_id = row.get('session_id')

    def _update() -> dict:
        """ステータスを書き換えて更新後の行を返す（キャンセルへの変更）。

        DB のトリガーの例外が出たら変換する（キャンセルにする変更では、ふつうトリガーは確かめない）。
        P0410・P0411・P0412 は今の文言の 400、P0414（戻しを関数を通さずに行おうとした）は 409。

        Returns:
            注釈に示した形式の応答（dict）。

        Raises:
            HTTPException(400): トリガーが止めた場合
        """
        # 1. ステータスを書き換えて更新後の行を返す。
        try:
            # 変数の内容: result: 更新の結果。
            result = admin_supabase.table('workshop_reservations').update({'status': body.status}).eq('id', reservation_id).execute()
        # 変数の内容: e: except で捕捉した処理例外、code: 例外の SQLSTATE。
        except Exception as e:
            code = getattr(e, 'code', None)
            if code == _SQLSTATE_SESSION_NOT_ON_DAY:
                raise HTTPException(400, _SESSION_NOT_ON_DAY)
            if code == _SQLSTATE_NOT_WORKSHOP_DAY:
                raise HTTPException(400, _NOT_WORKSHOP_DAY)
            if code == _SQLSTATE_SESSION_INVALID:
                raise HTTPException(400, 'ワークショップの時間枠が正しくありません')
            if code == _SQLSTATE_REINSTATE_REQUIRES_FUNCTION:
                raise HTTPException(409, '予約の状態が変わりました。画面を読み込み直してください')
            raise
        return first_or_404(result)

    # 2. キャンセル以外への変更は、前に読んだ状態にかかわらず DB 関数で行う
    #    （読んだあとで別のリクエストがキャンセルしていても、関数がロックを取ったあとの状態で判断し、
    #      キャンセルからの戻しなら実施日・枠・満席を確かめる。時間枠があれば新規予約と同じアプリのロックの中で）。
    #    キャンセルへの変更は、確かめることが無いので状態だけを変える
    if body.status != 'cancelled' and session_id:
        with _session_lock(session_id):
            # 変数の内容: updated: 更新後の DB レコード。
            updated = _reinstate_reservation(reservation_id, body.status)
    elif body.status != 'cancelled':
        # 変数の内容: updated: 更新後の DB レコード。
        updated = _reinstate_reservation(reservation_id, body.status)
    else:
        # 変数の内容: updated: 更新後の DB レコード。
        updated = _update()
    _sync_reserved_count_safely(session_id)
    # 3. キャンセルに変えたときだけメールを送る
    if body.status == 'cancelled':
        try:
            _send_cancel_confirmation(row)
        # 変数の内容: e: except で捕捉した処理例外。
        except Exception as e:
            logger.error('キャンセルのメールの送信に失敗しました: %s', error_summary(e))
    return updated
