"""広報部エージェントのテストの共通の準備。

再試行の前の待ち（runner._sleep。本番は 2〜4 秒）を、すべてのテストで「待たずに記録だけする」ものに差し替える。
5xx の再試行を通るテストが実時間を待って遅くならないようにするため。待った秒数を確かめたいテストは、
このフィクスチャ（retry_sleeps）を引数で受け取って記録を見る。
"""
import pytest

from app.services.pr import runner as R


@pytest.fixture(autouse=True)
def retry_sleeps(monkeypatch) -> list[float]:
    """runner._sleep を、待たずに秒数を記録するだけの関数に差し替える。

    Args:
        monkeypatch: pytest の差し替え（テストの終わりに元に戻る）

    Returns:
        待とうとした秒数の記録（呼ばれた順）
    """
    # 1. 記録用の配列と、記録するだけの関数で差し替える
    # 変数の内容: calls: 待とうとした秒数の一覧。
    calls: list[float] = []
    monkeypatch.setattr(R, '_sleep', calls.append)
    return calls
