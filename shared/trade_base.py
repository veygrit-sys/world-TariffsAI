import json

def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)

def require(ok, msg='入力項目を確認してください。'):
    if not ok:
        raise ValueError(msg)
