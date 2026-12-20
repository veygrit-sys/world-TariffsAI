"""Country choices, ISO 4217 precision and dated FX scenarios. No remote rate service."""
from datetime import date
from decimal import Context, Decimal, ROUND_HALF_UP, localcontext
import json
from pathlib import Path
import re

WORLD = json.loads(Path(__file__).with_suffix('.json').read_text(encoding='utf-8'))
LOCATIONS = {**WORLD['countries'], 'XK':['EUR']}  # supplemental, not ISO-assigned
CURRENCIES = {k:v['places'] for k,v in WORLD['units'].items() if v['places'] is not None}
SNAPSHOT = WORLD['published'] + '/' + WORLD['hashes'][1][:12]


def conversion(source, totals, request, expected_day):
    if not totals or type(request) is not dict or set(request) != {'target','rate','date','sourceRef'}:
        raise ValueError('保存版の試算と換算条件を確認してください。')
    if any(type(x) is not str for x in request.values()):
        raise ValueError('換算条件を確認してください。')
    target = request['target']
    if source not in CURRENCIES or target not in CURRENCIES or source == target:
        raise ValueError('異なる計算対象通貨を指定してください。')
    if not re.fullmatch(r'[0-9]{1,12}(?:\.[0-9]{1,16})?',request['rate']) or Decimal(request['rate'])<=0:
        raise ValueError('換算率は正の値を小数16桁以内で入力してください。')
    if request['date'] != expected_day or date.fromisoformat(expected_day).isoformat()!=expected_day:
        raise ValueError('この試算では輸入予定日に適用するレートを指定してください。')
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,40}',request['sourceRef']):
        raise ValueError('レートの資料番号を英数字・下線・ハイフンで指定してください。')
    with localcontext(Context(prec=72,rounding=ROUND_HALF_UP)):
        rate = Decimal(request['rate'])
        places = CURRENCIES[target]
        quantum = Decimal(1).scaleb(-places)
        keys = ('goods','freight','insurance','fees','duty','tax','customsValue','landed')
        values = {k:(Decimal(totals[k])*rate).quantize(quantum) for k in keys}
        values['rounding'] = values['landed'] - sum(values[k] for k in keys[:6])
        return dict(**request,source=source,amounts={k:f'{v:.{places}f}' for k,v in values.items()})
