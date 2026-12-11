"""イベントの応募一覧の API（管理者のみ）。

応募中のイベントを登録し、「出店」で確定するとイベント一覧（events）に非公開で追加する。
「落選」で落選にでき、誤操作は「応募中に戻す」で取り消せる。
状態（status）: applied = 応募中、accepted = 出店確定、rejected = 落選

予期しない例外は main.py のミドルウェアが一般的な文言の 500 にする。
"""
import logging
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, ValidationError, field_validator

from ..auth import require_auth
from ..db import admin_supabase
from ..db_utils import execute_or_404, fetch_one_or_none, first_or_404
from ..utils.errors import error_summary
from ..utils.ids import is_uuid
from ..utils.urls import normalize_url
from .events import AdminInfoBody, EventBody, _event_row

# 変数の内容: logger: モジュール名を使って記録するロガー、router: この API 群のルーター。
logger = logging.getLogger(__name__)

# main.py から登録する、このモジュールの FastAPI エンドポイントをまとめるルーター。
router = APIRouter(prefix='/event-applications', tags=['event_applications'])

# 応募の状態の値
STATUS_APPLIED = 'applied'
STATUS_ACCEPTED = 'accepted'
STATUS_REJECTED = 'rejected'
# 一覧の絞り込みに使える状態の一覧
_STATUSES = (STATUS_APPLIED, STATUS_ACCEPTED, STATUS_REJECTED)

# 応募が見つからないときの文言
_NOT_FOUND = '応募が見つかりません'


class ApplicationBody(BaseModel):
    """応募の作成・更新の入力。status・event_id は専用の操作（出店・落選・戻す）でだけ変える。"""

    # イベント名
    name: str = Field(min_length=1)
    # 開始日（YYYY-MM-DD）
    start_date: str = Field(min_length=1)
    # 終了日（YYYY-MM-DD・1 日だけは None）
    end_date: Optional[str] = None
    # 開催時間の文字列（例 '10:00〜17:00'）
    time: Optional[str] = None
    # 会場名
    location: str = Field(min_length=1)
    # 会場の住所
    address: Optional[str] = None
    # 出店料（円）
    booth_fee: Optional[int] = Field(default=None, ge=0)
    # ブースサイズ（例 '3m×3m'）
    booth_size: Optional[str] = None
    # 出店するブランド名の一覧
    brands: list[str] = Field(default_factory=list)
    # 主催者の公式サイトの URL
    official_url: Optional[str] = None
    # 応募の締切日（YYYY-MM-DD）
    apply_deadline: Optional[str] = None
    # 結果の発表日（YYYY-MM-DD）
    result_date: Optional[str] = None
    # 備考
    notes: Optional[str] = None

    @field_validator(
        'end_date', 'time', 'address', 'booth_fee', 'booth_size', 'official_url', 'apply_deadline', 'result_date', 'notes',
        mode='before',
    )
    @classmethod
    def empty_str_to_none(cls, v: object) -> object:
        """画面から空文字で送られた任意の項目を None（未設定）にする。

        Args:
            v: 送られてきた値

        Returns:
            空文字なら None、それ以外はそのまま
        """
        # 1. 空文字は未設定として扱う。
        return None if v == '' else v

    @field_validator('official_url', mode='before')
    @classmethod
    def check_official_url(cls, v: object) -> Optional[str]:
        """URL の形を確かめる（http:// か https://のみ。空は未設定）。

        Args:
            v: 送られてきた URL

        Returns:
            確認済みの URL（空なら None）

        Raises:
            ValueError: 許可しない形のとき（422 になる）
        """
        # 1. 共通の検証関数で形を確かめる。
        return normalize_url(v)


def _ensure_id(application_id: str) -> None:
    """応募の ID が UUID の形か確かめる。

    Args:
        application_id: 応募の ID

    Raises:
        HTTPException(404): UUID の形でない場合（DB に渡すと 22P02 で 500 になるため）
    """
    # 1. UUID でなければ見つからないものとして 404 にする。
    if not is_uuid(application_id):
        raise HTTPException(404, _NOT_FOUND)


def _load(application_id: str) -> dict:
    """応募を 1 件読む。

    Args:
        application_id: 応募の ID

    Returns:
        応募の行

    Raises:
        HTTPException(404): 応募が無い・ID が UUID の形でない場合
    """
    # 1. ID の形を確かめてから読み、無ければ 404 にする。
    _ensure_id(application_id)
    row = fetch_one_or_none(admin_supabase.table('event_applications').select('*').eq('id', application_id))
    if row is None:
        raise HTTPException(404, _NOT_FOUND)
    return row


def _now() -> str:
    """更新日時に入れる現在時刻（UTC・ISO 形式）を返す。

    Returns:
        ISO 8601 の文字列
    """
    # 1. 現在の UTC 時刻を文字列にして返す。
    return datetime.now(timezone.utc).isoformat()


@router.get('')
def list_applications(status: Optional[str] = None, _=Depends(require_auth)) -> list[dict]:
    """応募の一覧を開始日の新しい順で返す（管理者のみ）。

    Args:
        status: 状態で絞り込む（applied / accepted / rejected）。省略で全件
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        応募の行のリスト

    Raises:
        HTTPException(400): status が許可された値でない場合
    """
    # 1. 状態の指定があれば値を確かめる。
    if status is not None and status not in _STATUSES:
        raise HTTPException(400, 'status は applied・accepted・rejected のどれかにしてください')
    # 2. 開始日の新しい順に読む（状態の指定があれば絞る）。
    query = admin_supabase.table('event_applications').select('*')
    if status is not None:
        query = query.eq('status', status)
    return query.order('start_date', desc=True).execute().data


@router.post('')
def create_application(body: ApplicationBody, _=Depends(require_auth)) -> dict:
    """応募を登録する。状態は応募中（applied）になる（管理者のみ）。

    Args:
        body: 応募の内容
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        作成した応募の行
    """
    # 1. 入力をそのまま保存する（status は DB の既定値 applied）。
    return admin_supabase.table('event_applications').insert(body.model_dump()).execute().data[0]


@router.put('/{application_id}')
def update_application(application_id: str, body: ApplicationBody, _=Depends(require_auth)) -> dict:
    """応募の内容を更新する。状態・イベントは変えない（管理者のみ）。

    Args:
        application_id: 応募の ID
        body: 応募の内容
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        更新後の応募の行

    Raises:
        HTTPException(404): 応募が無い・ID が UUID の形でない場合
    """
    # 1. ID の形を確かめ、内容と更新日時を保存して、無ければ 404 にする。
    _ensure_id(application_id)
    data = {**body.model_dump(), 'updated_at': _now()}
    result = execute_or_404(admin_supabase.table('event_applications').update(data).eq('id', application_id), _NOT_FOUND)
    return first_or_404(result, _NOT_FOUND)


@router.delete('/{application_id}')
def delete_application(application_id: str, _=Depends(require_auth)) -> dict:
    """応募を削除する。出店確定で作ったイベントは消さない（管理者のみ）。

    Args:
        application_id: 応募の ID
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        {"ok": True}

    Raises:
        HTTPException(404): ID が UUID の形でない場合
    """
    # 1. ID の形を確かめて削除する（対象が無くても成功とする）。
    _ensure_id(application_id)
    execute_or_404(admin_supabase.table('event_applications').delete().eq('id', application_id), _NOT_FOUND)
    return {'ok': True}


def _claim(application_id: str, from_status: str, to_status: str, extra: Optional[dict] = None) -> Optional[dict]:
    """状態が from_status のときだけ to_status に変える（二重押し・同時押しで 2 回通らないための条件付き更新）。

    Args:
        application_id: 応募の ID
        from_status: 変更前に必要な状態
        to_status: 変更後の状態
        extra: 同時に更新する列（任意）

    Returns:
        更新した行。状態が from_status でなかった（先に別の操作が通った）ときは None
    """
    # 1. 「id と状態が一致する行」だけを更新し、更新できた行を返す。
    data = {'status': to_status, 'updated_at': _now(), **(extra or {})}
    result = admin_supabase.table('event_applications').update(data).eq('id', application_id).eq('status', from_status).execute()
    rows = result.data
    return rows[0] if rows else None


@router.post('/{application_id}/accept')
def accept_application(application_id: str, _=Depends(require_auth)) -> dict:
    """応募を出店確定にし、イベント一覧（events）に非公開で 1 件追加する（管理者のみ）。

    手順: 1. 応募を読む 2. 状態が applied のときだけ accepted に変える（二重押しはここで止まる）
    3. 応募の内容から events に 1 件作る（is_published=false。名前・日付・時間・会場・住所・ブランド・公式 URL を引き継ぐ）
    4. 出店料・ブースサイズを event_admin_info に引き継ぐ 5. 応募に event_id を入れる。
    3〜5 のどこかで失敗したら、作ったイベントを消し、応募を applied に戻してから失敗を返す。

    Args:
        application_id: 応募の ID
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        {"application_id": 応募の ID, "event_id": 作成したイベントの ID, "application": 更新後の応募の行}

    Raises:
        HTTPException(404): 応募が無い・ID が UUID の形でない場合
        HTTPException(409): すでに出店確定済み・落選の場合（応募中でない場合）
        HTTPException(422): 応募の内容（公式サイトの URL など）がイベントの検証を通らない場合（状態は変えない）
        HTTPException(500): イベントの作成などに失敗した場合
    """
    # 1. 応募を読み、応募中でなければ 409 にする。
    app_row = _load(application_id)
    if app_row['status'] != STATUS_APPLIED:
        raise HTTPException(409, _conflict_message(app_row['status']))
    # 2. 状態を変える前に、応募の内容を EventBody に入れて検証する（旧データの不正な URL などは、状態を変えずに 422 にする）。
    try:
        # 変数の内容: event_body: events に作るイベントの入力（応募の内容から組み立てて検証済み）。
        event_body = EventBody(
            name=app_row['name'],
            start_date=str(app_row['start_date']),
            end_date=str(app_row['end_date']) if app_row.get('end_date') else None,
            time=app_row.get('time'),
            location=app_row['location'],
            address=app_row.get('address'),
            official_url=app_row.get('official_url'),
            brands=app_row.get('brands') or [],
        )
    except ValidationError as e:
        logger.warning('accept_application: 応募の内容が検証を通りません: %s', error_summary(e))
        raise HTTPException(422, '公式サイトの URL の形が正しくありません。応募の編集で直してください')
    # 3. 状態を accepted にする。同時に押された場合、先に通った 1 回だけが成功し、後は 409 になる。
    if _claim(application_id, STATUS_APPLIED, STATUS_ACCEPTED) is None:
        raise HTTPException(409, _conflict_message(STATUS_ACCEPTED))
    event_id: Optional[str] = None
    try:
        # 4. events に非公開で 1 件作る（検証済みの event_body を create_event と同じ列の形にそろえる）。
        row = _event_row(event_body)
        row['is_published'] = False
        event_id = admin_supabase.table('events').insert(row).execute().data[0]['id']
        # 5. 出店料・ブースサイズを管理情報に引き継ぐ（新しいイベントなので既存の管理情報は無い）。
        info = AdminInfoBody(booth_fee=app_row.get('booth_fee'), booth_size=app_row.get('booth_size')).model_dump()
        admin_supabase.table('event_admin_info').upsert(
            {'event_id': event_id, 'info': info, 'updated_at': _now()}, on_conflict='event_id'
        ).execute()
        # 6. 応募に作ったイベントを結び付ける。
        result = admin_supabase.table('event_applications').update(
            {'event_id': event_id, 'updated_at': _now()}
        ).eq('id', application_id).execute()
        updated = first_or_404(result, _NOT_FOUND)
    # 変数の内容: e: except で捕捉した処理例外。
    except Exception as e:
        # 7. 失敗したら、作ったイベントを消し（管理情報は ON DELETE CASCADE で消える）、応募を応募中に戻す。
        logger.error('accept_application 失敗（取り消します）: %s', error_summary(e))
        _rollback_accept(application_id, event_id)
        if isinstance(e, HTTPException):
            raise
        raise HTTPException(500, '出店の確定に失敗しました')
    return {'application_id': application_id, 'event_id': event_id, 'application': updated}


def _conflict_message(status: str) -> str:
    """応募中でないときの 409 の文言を返す。

    Args:
        status: 今の状態

    Returns:
        画面に出す文言
    """
    # 1. 状態に合わせた文言を返す。
    if status == STATUS_ACCEPTED:
        return 'すでに出店確定しています'
    if status == STATUS_REJECTED:
        return '落選にした応募です。先に応募中に戻してください'
    return '応募中の応募だけ操作できます'


def _rollback_accept(application_id: str, event_id: Optional[str]) -> None:
    """出店確定の途中で失敗したとき、作ったイベントを消して応募を応募中に戻す。

    取り消し自体の失敗もログに残し、元の失敗を隠さないよう例外は投げない。

    Args:
        application_id: 応募の ID
        event_id: 作ったイベントの ID（作る前に失敗したら None）

    Returns:
        なし。
    """
    # 1. 作ったイベントを消す。
    if event_id:
        try:
            admin_supabase.table('events').delete().eq('id', event_id).execute()
        # 変数の内容: e: イベント削除の失敗。
        except Exception as e:
            logger.error('accept_application のイベント削除に失敗: %s', error_summary(e))
    # 2. 応募を応募中に戻し、結び付きも外す。
    try:
        admin_supabase.table('event_applications').update(
            {'status': STATUS_APPLIED, 'event_id': None, 'updated_at': _now()}
        ).eq('id', application_id).execute()
    # 変数の内容: e: 応募の復元の失敗。
    except Exception as e:
        logger.error('accept_application の応募の復元に失敗: %s', error_summary(e))


@router.post('/{application_id}/reject')
def reject_application(application_id: str, _=Depends(require_auth)) -> dict:
    """応募を落選にする。応募中のときだけ（管理者のみ）。

    Args:
        application_id: 応募の ID
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        更新後の応募の行

    Raises:
        HTTPException(404): 応募が無い・ID が UUID の形でない場合
        HTTPException(409): 応募中でない場合
    """
    # 1. 応募中のときだけ落選にする。
    return _transition(application_id, STATUS_APPLIED, STATUS_REJECTED)


@router.post('/{application_id}/reopen')
def reopen_application(application_id: str, _=Depends(require_auth)) -> dict:
    """落選にした応募を応募中に戻す（誤操作の取り消し。管理者のみ）。

    Args:
        application_id: 応募の ID
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        更新後の応募の行

    Raises:
        HTTPException(404): 応募が無い・ID が UUID の形でない場合
        HTTPException(409): 落選でない場合
    """
    # 1. 落選のときだけ応募中に戻す。
    return _transition(application_id, STATUS_REJECTED, STATUS_APPLIED)


def _transition(application_id: str, from_status: str, to_status: str) -> dict:
    """応募の状態を from_status から to_status に変える（reject・reopen の共通処理）。

    Args:
        application_id: 応募の ID
        from_status: 変更前に必要な状態
        to_status: 変更後の状態

    Returns:
        更新後の応募の行

    Raises:
        HTTPException(404): 応募が無い場合
        HTTPException(409): 状態が from_status でない場合
    """
    # 1. 応募があるか確かめ、状態が合わなければ 409、合えば条件付きで更新する。
    current = _load(application_id)
    if current['status'] != from_status:
        raise HTTPException(409, _conflict_message(current['status']))
    row = _claim(application_id, from_status, to_status)
    if row is None:
        raise HTTPException(409, _conflict_message(to_status))
    return row
