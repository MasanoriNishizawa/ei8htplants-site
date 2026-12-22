"""管理者のポイント調整の入力 PointAdjustBody.reason のテスト（backend/app/routes/members.py）。

確かめること:
- 前後の空白は数えず、空白を除いて 200 文字までなら通る（空白込みで 201 文字以上でも）
- 空白を除いて 201 文字なら 422、空白だけなら 422、文字列以外は 422
- 通ったときの値は、空白を除いた文字列
"""
import uuid

import pytest
from pydantic import ValidationError

from app.routes.members import PointAdjustBody


def _make(reason):
    """reason だけを変えた入力を作る。"""
    return PointAdjustBody(delta=100, reason=reason, operation_id=uuid.uuid4())


class TestPointAdjustReason:
    """reason の検証。"""

    def test_前後に空白があり合計201文字以上でも空白を除いて200文字なら通る(self):
        """前後に空白を足して合計 205 文字でも、空白を除いて 200 文字なら通り、値は空白を除いたものになること。"""
        core = 'あ' * 200
        body = _make('  \t' + core + ' \n ')
        assert len(body.reason) == 200 and body.reason == core

    def test_空白を除いて201文字なら422になる(self):
        """空白を除いて 201 文字だと検証エラー（API では 422）になること。"""
        with pytest.raises(ValidationError):
            _make('  ' + 'あ' * 201 + '  ')

    @pytest.mark.parametrize('value', ['', '   ', '\n\t　'])
    def test_空白だけなら422になる(self, value):
        """空文字・半角や全角の空白・改行だけの理由は検証エラーになること。"""
        with pytest.raises(ValidationError):
            _make(value)

    @pytest.mark.parametrize('value', [123, 1.5, None, True, ['a'], {'a': 1}])
    def test_文字列以外は422になる(self, value):
        """数値・None・bool・配列・辞書は検証エラーになること。"""
        with pytest.raises(ValidationError):
            _make(value)

    def test_通った値は空白を除いた文字列になる(self):
        """前後の空白は除かれ、中の空白は残ること。"""
        assert _make('  手動 調整  ').reason == '手動 調整'
