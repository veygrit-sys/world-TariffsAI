"""Local, single-currency scenarios. No lookup of legal rates or exemptions."""
from decimal import Context, Decimal, ROUND_HALF_UP, localcontext
import re


from customs_world import CURRENCIES


def _number(value, field, digits, places):
    pattern = rf'[0-9]{{1,{digits}}}'
    if places:
        pattern += rf'(?:\.[0-9]{{1,{places}}})?'
    if type(value) is not str or not re.fullmatch(pattern, value):
        raise ValueError(f'{field}は必須です。半角数字で整数部{digits}桁以内、小数部{places}桁以内の'
                         '非負の値を指定してください。')
    return Decimal(value)


def _rate(value, field):
    percent = _number(value, field, 4, 4)
    if percent > 1000:
        raise ValueError(f'{field}は試算の上限（1000%）以下にしてください。')
    return percent.scaleb(-2)


def _allocate(extra, goods, unit):
    """Allocate freight + insurance by value in whole minor units, ties by input order."""
    units = int(extra / unit)
    weights = [int(amount / unit) for amount in goods]
    total = sum(weights)
    shares, remainders = zip(*(divmod(units * w, total) for w in weights))
    result = list(shares)
    remaining = units - sum(result)
    by_remainder = sorted(range(len(weights)), key=lambda i: (-remainders[i], i))
    for i in by_remainder[:remaining]:
        result[i] += 1
    return [n * unit for n in result]


def estimate(draft):
    """Estimate ad valorem costs with explicit rates. Return fixed-point strings."""
    if type(draft) is not dict:
        raise ValueError('試算に必要な項目を入力してください。')
    currency = draft.get('currency')
    if type(currency) is not str or currency not in CURRENCIES:
        raise ValueError('試算に対応した通貨を選択してください。')
    places = CURRENCIES[currency]
    if type(draft.get('includeFreight')) is not bool:
        raise ValueError('課税価格に運賃と保険料を含めるかを選択してください。')
    items = draft.get('items')
    if type(items) is not list or not 1 <= len(items) <= 500:
        raise ValueError('試算には1〜500件の明細を指定してください。')

    # Explicit context prevents other modules' decimal precision/rounding affecting bills.
    with localcontext(Context(prec=48, rounding=ROUND_HALF_UP)):
        unit = Decimal(1).scaleb(-places)
        freight = _number(draft.get('freight'), '運賃', 12, places)
        insurance = _number(draft.get('insurance'), '保険料', 12, places)
        fees = _number(draft.get('fees'), '手数料', 12, places)
        tax_rate = _rate(draft.get('taxRate'), '輸入税率')
        goods, rates = [], []
        for n, item in enumerate(items, 1):
            if type(item) is not dict:
                raise ValueError(f'{n}行目の明細を確認してください。')
            qty = item.get('qty')
            if type(qty) is not int or not 1 <= qty <= 1_000_000:
                raise ValueError(f'{n}行目の数量は1〜1,000,000の整数にしてください。')
            price = _number(item.get('unitPrice'), f'{n}行目の単価', 12, places)
            if price == 0:
                raise ValueError(f'{n}行目の単価は正の値が必要です。無償品の評価は別途確認してください。')
            goods.append(price * qty)
            rates.append(_rate(item.get('dutyRate'), f'{n}行目の関税率'))

        extra = freight + insurance if draft['includeFreight'] else Decimal(0)
        allocated = _allocate(extra, goods, unit)
        rows = []
        for value, share, rate in zip(goods, allocated, rates):
            base = value + share
            duty = (base * rate).quantize(unit)
            tax = ((base + duty) * tax_rate).quantize(unit)
            rows.append(dict(goods=value, customsValue=base, duty=duty, tax=tax))

        totals = {k: sum(row[k] for row in rows) for k in rows[0]}
        landed = totals['goods'] + freight + insurance + fees + totals['duty'] + totals['tax']
        totals.update(freight=freight, insurance=insurance, fees=fees, landed=landed)

        def money(record):
            return {k: f'{v:.{places}f}' for k, v in record.items()}

        return {**money(totals), 'items': [money(row) for row in rows]}
