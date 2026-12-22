"""注文からポイント利用額と付与予定を計算する、副作用のない部品。

料率は基点（1% = 100）で指定し、管理画面への接続はまだ行わない。
付与数の小数点以下は、業務仕様の確認が必要な暫定方針として切り捨てる。
"""
from dataclasses import dataclass

# JavaScript と JSON の間で正確に表現できる整数の上限。
MAX_SAFE_INTEGER = 9_007_199_254_740_991
# 料率の表現は 0〜100%（0〜10000 基点）を仮定する。
MAX_RATE_BASIS_POINTS = 10_000
# ポイントを使うときの単位。
POINT_USE_UNIT = 100


@dataclass(frozen=True)
class PointCalculation:
    """ポイント適用後の金額と、将来確定する付与予定。"""

    discounted_subtotal: int
    shipping_fee: int
    total: int
    points_used: int
    points_to_award: int


def _nonnegative_integer(name: str, value: object, maximum: int) -> int:
    """bool や小数を除く範囲内の非負整数を返す。不正な値は ValueError。"""
    if type(value) is not int or not 0 <= value <= maximum:
        raise ValueError(f'{name} の値が不正です')
    return value


def calculate_points(*, subtotal: int, shipping_fee: int, points_to_use: int,
                     available_points: int, rate_basis_points: int, is_member: bool) -> PointCalculation:
    """ポイント適用額と送料込み合計、付与予定を整数演算で求める。

    Args:
        subtotal: 値引き前の商品代金（円）。送料を含めない。
        shipping_fee: 送料（円）。ポイントは充当しない。
        points_to_use: 使用希望数。0 または 100 の倍数。
        available_points: 利用可能な確定済みポイント数。
        rate_basis_points: 付与率（基点）。1% は 100。
        is_member: 会員本人と認証済みなら True。ゲストには付与しない。
    Returns:
        値引き後の商品代金・送料・合計・使用数・付与予定数。
    Raises:
        ValueError: 型・範囲・会員条件・使用数・合計額が不正な場合。
    """
    # 1. 外部入力の型と安全な範囲を確かめる（bool は整数として扱わない）。
    subtotal = _nonnegative_integer('商品小計', subtotal, MAX_SAFE_INTEGER)
    shipping_fee = _nonnegative_integer('送料', shipping_fee, MAX_SAFE_INTEGER)
    points_to_use = _nonnegative_integer('使用ポイント', points_to_use, MAX_SAFE_INTEGER)
    available_points = _nonnegative_integer('利用可能ポイント', available_points, MAX_SAFE_INTEGER)
    rate_basis_points = _nonnegative_integer('付与率', rate_basis_points, MAX_RATE_BASIS_POINTS)
    if type(is_member) is not bool:
        raise ValueError('会員区分の値が不正です')
    # 2. 使用条件を確かめる。送料へポイントを充当しない。
    if points_to_use and (not is_member or points_to_use % POINT_USE_UNIT != 0
                          or points_to_use > subtotal or points_to_use > available_points):
        raise ValueError('使用ポイントを適用できません')
    discounted = subtotal - points_to_use
    total = discounted + shipping_fee
    if total > MAX_SAFE_INTEGER:
        raise ValueError('合計金額が上限を超えています')
    # 3. 会員のみ、送料を除く値引き後の商品代金に率を掛ける。
    #    整数演算で誤差を避け、端数の切り捨ては暫定の業務上の仮定。
    award = discounted * rate_basis_points // 10_000 if is_member else 0
    return PointCalculation(discounted, shipping_fee, total, points_to_use, award)
