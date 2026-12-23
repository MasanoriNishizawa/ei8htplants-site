"""鉢作家の API（価格計算の画面で選ぶ作家の一覧）。

公開: 一覧
管理者: 追加・削除
予期しない例外は main.py のミドルウェアが一般的な文言の 500 にする。
"""
from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from ..auth import require_auth
from ..db import admin_supabase, supabase
from ..db_utils import execute_or_404

# 変数の内容: router: この API 群のルーター。
# main.py から登録する、このモジュールの FastAPI エンドポイントをまとめるルーター。
router = APIRouter(prefix='/pot-artists', tags=['pot_artists'])


class PotArtistBody(BaseModel):
    """鉢作家の追加の入力。"""

    # 作家の名前
    name: str = Field(min_length=1)


@router.get('')
def list_pot_artists() -> list[dict]:
    """鉢作家の一覧を登録順で返す。

    Returns:
        鉢作家の行のリスト
    """
    # 1. pot_artists を登録日の古い順に全件読んで返す（公開用のクライアントで読む）。
    return supabase.table('pot_artists').select('*').order('created_at').execute().data


@router.post('')
def add_pot_artist(body: PotArtistBody, _=Depends(require_auth)) -> dict:
    """鉢作家を追加する（管理者のみ）。

    Args:
        body: 作家の名前
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        作成した行
    """
    # 1. 入力を pot_artists に 1 行追加し、追加した行を返す。
    return admin_supabase.table('pot_artists').insert(body.model_dump()).execute().data[0]


@router.delete('/{artist_id}')
def delete_pot_artist(artist_id: str, _=Depends(require_auth)) -> dict:
    """鉢作家を削除する（管理者のみ）。

    Args:
        artist_id: 作家の ID
        _: 認証確認のために注入される値（この関数内では使用しません）。

    Returns:
        {"ok": True}

    Raises:
        HTTPException(404): id が UUID の形でない場合
    """
    # 1. 指定 ID の削除を実行し、ID 形式が不正なら 404 にする（対象行が無くても成功応答を返す）。
    execute_or_404(admin_supabase.table('pot_artists').delete().eq('id', artist_id))
    return {'ok': True}
