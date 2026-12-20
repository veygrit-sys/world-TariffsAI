"""Single-version cost comparison. Neither a payment instruction nor a clearance decision."""
from decimal import Context, Decimal, localcontext
import re

from customs_cost import CURRENCIES, estimate


CHARGES = {'duty': '関税', 'tax': '輸入税', 'fees': '手数料'}
FIELDS = {'reference', 'currency', 'prepaid', *CHARGES}


def _parse(bill):
    if type(bill) is not dict or set(bill) != FIELDS or any(type(x) is not str for x in bill.values()):
        raise ValueError('請求参照、通貨、関税、輸入税、手数料、支払済額を文字列で指定してください。')
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,24}', bill['reference']):
        raise ValueError('請求参照は半角英数字、ハイフン、アンダースコアの1〜24文字で指定してください。')
    places = CURRENCIES.get(bill['currency'])
    if places is None:
        raise ValueError('請求に対応した通貨を選択してください。')
    pattern = r'[0-9]{1,24}' + (rf'(?:\.[0-9]{{1,{places}}})?' if places else '')
    amounts = {}
    for key, label in {**CHARGES, 'prepaid': '支払済額'}.items():
        raw = bill[key]
        if raw and not re.fullmatch(pattern, raw):
            raise ValueError(f'請求の{label}は整数部24桁以内、小数部{places}桁以内の非負の半角数字で入力してください。')
        amounts[key] = Decimal(raw) if raw else None
    return amounts


def reconcile(draft, bill):
    """Compare pre-credit charges with their estimate. An empty charge is unknown."""
    amounts = _parse(bill)
    if type(draft) is not dict or type(draft.get('currency')) is not str or draft['currency'] not in CURRENCIES:
        raise ValueError('試算の通貨を確認してください。')
    currency = draft['currency']
    places = CURRENCIES[currency]
    issues = []
    notes = []
    with localcontext(Context(prec=48)):
        def money(value):
            return None if value is None else f'{value:.{places}f}'

        try:
            quote = estimate(draft)
        except ValueError as error:
            issues.append(f'試算保留。{error}')
            quote = None
        expected = sum(Decimal(quote[k]) for k in CHARGES) if quote else None
        actual = delta = balance = None
        if currency != bill['currency']:
            issues.append('請求通貨と試算通貨が異なります。換算根拠を確認し、同一通貨で照合してください。')
        else:
            for key, label in CHARGES.items():
                amount = amounts[key]
                if amount is None:
                    issues.append(f'{label}が未入力です。請求なしを確認した場合は0を入力してください。')
                elif quote and amount != Decimal(quote[key]):
                    change = amount - Decimal(quote[key])
                    direction = '高い' if change > 0 else '低い'
                    issues.append(f'{label}が試算より{money(abs(change))} {currency}{direction}ため、内訳を確認してください。')
            if all(amounts[k] is not None for k in CHARGES):
                actual = sum(amounts[k] for k in CHARGES)
                if expected is not None:
                    delta = actual - expected
            paid = amounts['prepaid']
            if paid is None:
                issues.append('支払済額が不明です。前払いや決済時の徴収記録を確認してください。')
            elif actual is not None:
                balance = actual - paid
                if balance < 0:
                    issues.append('支払済額が請求合計を超えています。重複徴収や返金の記録を確認してください。')
                elif balance == 0:
                    notes.append('差引残額は0です。重複請求を避けるため支払記録と照合してください。')
                else:
                    notes.append('差引残額があります。支払いの状況と請求先を確認してください。')
        terms = draft.get('incoterm')
        if terms in ('DDP', 'DAP'):
            party = '発送側' if terms == 'DDP' else '受取側'
            notes.append(f'{terms}で{party}負担を仮定しています。契約と配送業者の請求先を別途確認してください。')
        else:
            issues.append('費用負担の想定が未確認です。取引条件と契約を確認してください。')
        notes.append('照合結果から請求・徴収・返金は行いません。')
        return dict(status='review' if issues else 'matched', messages=issues + notes,
                    expected=money(expected), actual=money(actual), delta=money(delta), balance=money(balance))
