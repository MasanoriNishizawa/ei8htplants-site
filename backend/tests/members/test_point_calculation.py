"""決済未接続の純粋なポイント計算を境界値とともに確認する。"""
import pytest

from app.services.point_calculation import MAX_SAFE_INTEGER, calculate_points


def calculate(**overrides):
    """標準の注文に指定値を上書きして計算する。"""
    args = {'subtotal': 2350, 'shipping_fee': 800, 'points_to_use': 300,
            'available_points': 500, 'rate_basis_points': 100, 'is_member': True}
    return calculate_points(**{**args, **overrides})


def test_値引後の商品小計だけで付与し送料は値引かない():
    result = calculate()
    assert (result.discounted_subtotal, result.shipping_fee, result.total, result.points_used, result.points_to_award) == (2050, 800, 2850, 300, 20)
    assert calculate(shipping_fee=0).points_to_award == result.points_to_award


@pytest.mark.parametrize('used,balance,subtotal', [(1, 500, 2350), (99, 500, 2350), (101, 500, 2350), (600, 500, 2350), (2400, 3000, 2350)])
def test_100単位違反や残高または商品小計超過は拒否する(used, balance, subtotal):
    with pytest.raises(ValueError):
        calculate(points_to_use=used, available_points=balance, subtotal=subtotal)


def test_残高と商品小計ちょうどの100単位利用を許す():
    result = calculate(subtotal=500, available_points=500, points_to_use=500)
    assert (result.discounted_subtotal, result.total, result.points_to_award) == (0, 800, 0)


def test_非会員は付与されずポイントも利用できない():
    assert calculate(is_member=False, points_to_use=0).points_to_award == 0
    with pytest.raises(ValueError):
        calculate(is_member=False, points_to_use=100)


def test_0円の注文は0ポイントで計算できる():
    result = calculate(subtotal=0, shipping_fee=0, points_to_use=0, available_points=0)
    assert (result.total, result.points_to_award) == (0, 0)


@pytest.mark.parametrize('field', ['subtotal', 'shipping_fee', 'points_to_use', 'available_points', 'rate_basis_points'])
@pytest.mark.parametrize('invalid', [True, False, -1, 1.5])
def test_各数値入力はboolや負数や小数を拒否する(field, invalid):
    with pytest.raises(ValueError):
        calculate(**{field: invalid})


@pytest.mark.parametrize('invalid', [0, 1, None, 'true'])
def test_会員区分は真偽値以外を拒否する(invalid):
    with pytest.raises(ValueError):
        calculate(is_member=invalid)


@pytest.mark.parametrize('field', ['subtotal', 'shipping_fee', 'points_to_use', 'available_points'])
def test_各金額やポイントは安全整数上限を超えると拒否する(field):
    with pytest.raises(ValueError):
        calculate(**{field: MAX_SAFE_INTEGER + 1})


def test_合計の上限ちょうどは許し送料を足して超えると拒否する():
    assert calculate(subtotal=MAX_SAFE_INTEGER, shipping_fee=0, points_to_use=0, rate_basis_points=10000).total == MAX_SAFE_INTEGER
    with pytest.raises(ValueError):
        calculate(subtotal=MAX_SAFE_INTEGER, shipping_fee=1, points_to_use=0)


@pytest.mark.parametrize('subtotal,rate,award', [(99, 100, 0), (101, 100, 1), (199, 100, 1), (100, 0, 0), (123, 10000, 123)])
def test_付与の端数は切り捨て料率の両端を許す(subtotal, rate, award):
    assert calculate(subtotal=subtotal, points_to_use=0, rate_basis_points=rate).points_to_award == award


def test_100パーセントを超える料率を拒否する():
    with pytest.raises(ValueError):
        calculate(rate_basis_points=10001)
