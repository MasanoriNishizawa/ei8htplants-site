"""決済後の注文保存（_finish_attempt）の失敗通知と、_points_note の文面のテスト（backend/app/routes/orders.py）。

確かめること:
- attempt_save_order が「held points on paid attempt with existing order」で失敗したとき、500 と、
  手作業の確認を求める件名・本文（attempt_settle_charged_points・order_exists。「再送で自動的に保存」は無い）
- 別の例外なら従来の件名・本文（再送で自動的に保存される）
- _points_note に point_state の案内が入り、古い固定文（確保したまま…）が無い
- 在庫が戻されている通知（_StockAlreadyReleased）にも point_state の案内が入る

DB 関数・管理者通知はモック。本番には接続しない。
"""
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from app.routes import orders as orders_module
from app.routes.orders import _finish_attempt, _points_note
from tests.orders.test_orders_attempts import _snap
from tests.orders.test_orders_checkout_id import CID_A

# 変数の内容: _HELD_ERROR: DB 関数が出す「確保中のポイントがあり既存の注文もある」エラー。
_HELD_ERROR = 'held points on paid attempt with existing order'


def _run(rpc_effect=None, rpc_data=None, points_used: int = 500):
    """_finish_attempt を DB モックで呼び、(例外または None, 通知のモック) を返す。

    Args:
        rpc_effect: attempt_save_order の execute が出す例外（None なら rpc_data を返す）
        rpc_data: execute が返す data
        points_used: snapshot に入れる使用ポイント
    """
    sb = MagicMock()
    execute = sb.rpc.return_value.execute
    if rpc_effect is not None:
        execute.side_effect = rpc_effect
    else:
        execute.return_value.data = rpc_data
    snapshot = _snap()
    snapshot['order']['points_used'] = points_used
    with patch.object(orders_module, 'admin_supabase', sb), \
            patch.object(orders_module, '_notify_admin_critical') as notify:
        try:
            _finish_attempt(CID_A, 1, snapshot, 'pay-1')
            err = None
        except HTTPException as e:
            err = e
    return err, notify


class TestFinishAttemptNotice:
    """_finish_attempt の失敗通知。"""

    def test_確保中ポイントと既存注文のエラーなら500で手作業の通知になる(self):
        """DB 関数が held points ... のエラーを出すと 500 になり、件名に「手作業での確認が必要」、本文に
        attempt_settle_charged_points と order_exists が入り、「再送で自動的に保存」は入らないこと。"""
        err, notify = _run(rpc_effect=Exception(_HELD_ERROR))
        assert err is not None and err.status_code == 500
        assert err.detail == orders_module._PAID_SAVE_ERROR_MESSAGE
        notify.assert_called_once()
        subject, text = notify.call_args.args
        assert '手作業での確認が必要' in subject
        assert 'attempt_settle_charged_points' in text and 'order_exists' in text
        assert '再送で自動的に保存' not in text

    def test_別の例外なら従来の件名と本文になる(self):
        """別のエラー（ポイント未使用）では 500 のまま、件名は「課金済み注文レコード作成失敗」、本文に「再送で自動的に保存」が入り、
        手作業の案内（attempt_settle_charged_points）は入らないこと。"""
        err, notify = _run(rpc_effect=Exception('db down'), points_used=0)
        assert err is not None and err.status_code == 500
        subject, text = notify.call_args.args
        assert subject == '課金済み注文レコード作成失敗'
        assert '再送で自動的に保存' in text
        assert 'attempt_settle_charged_points' not in text and '手作業での確認が必要' not in subject

    def test_在庫が戻されている通知にもpoint_stateの案内が入る(self):
        """attempt_save_order が注文 ID なし（在庫が戻された）を返すと 500 になり、通知の本文に
        point_state の案内と「ポイント使用あり（500 pt）」が入ること。"""
        err, notify = _run(rpc_data=[{'saved_order_id': None, 'created': False}])
        assert err is not None and err.status_code == 500
        subject, text = notify.call_args.args
        assert subject == '課金済みだが在庫が戻されている'
        assert 'point_state' in text and 'ポイント使用あり（500 pt）' in text


class TestPointsNote:
    """_points_note の文面。"""

    def test_使用ありならpoint_stateを案内し古い固定文が無い(self):
        """_points_note(5) に point_state が入り、「確保したまま（口座から減らしたまま）です」の固定文は無いこと。"""
        note = _points_note(5)
        assert 'ポイント使用あり（5 pt）' in note
        assert 'point_state' in note
        assert '確保したまま（口座から減らしたまま）です' not in note

    @pytest.mark.parametrize('value', [0, -1, None, True, '5'])
    def test_使っていないなら空文字(self, value):
        """0・負・None・bool・文字列は使っていない扱いで空文字になること。"""
        assert _points_note(value) == ''
