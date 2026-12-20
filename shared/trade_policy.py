"""Shipment-bound review and returns. No government submission or automatic relief."""
from contextlib import closing
from datetime import date
from decimal import Decimal
from pathlib import Path
import json, re, sqlite3, time
from trade_base import encode, require
from customs_world import CURRENCIES
from trade_sync import norm, SCHEMA

WATCH={'危険物・電池':['lithium','リチウム','锂电池','powerbank','モバイルバッテリー','un3480','un3481','un3090','un3091'],
       '危険物・可燃物':['perfume','香水','aerosol','スプレー','paintthinner','gasoline','ガソリン','fireworks','花火'],
       '禁制品候補':['narcotic','麻薬','explosive','爆薬','ammunition','弾薬','counterfeit','偽造'],
       '輸出管理要確認':['drone','ドローン','軍用','military','dualuse','暗視','nightvision','laser','レーザー']}
EU=set('AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE'.split())
CHANNELS={'EAD':'郵便事業者契約・内容品・差出人と受取人・引受番号',
          'ICS2':'EORI・提出者の役割・STI適合試験または委託契約・ENSデータ',
          'ACE':'CBP担当者・対象EDI区分・提出者番号・接続試験'}
STEPS={'requested':['received','cancelled'],'received':['reimported','reexported','closed'],
       'reimported':['filed','closed'],'reexported':['filed','closed'],'filed':['paid','denied']}
def ref(x):
    require(isinstance(x,str) and re.fullmatch('[A-Za-z0-9_-]{1,48}',x),'証拠番号を確認してください。')
    return x

def num(x):
    require(isinstance(x,str) and re.fullmatch(r'[0-9]{1,12}(\.[0-9]{1,6})?',x))
    return Decimal(x)

def origin(rule,item,proof,day):
    if not proof: return '証明未登録'
    if not (proof['agreement']==rule['agreement'] and proof['origin']==item['origin']
            and proof['kind'] in rule['proofs'] and proof['direct'] is True
            and date.fromisoformat(proof['issued'])<=day<=date.fromisoformat(proof['expiry'])):
        return '協定・原産国・積送・証明期間を要確認'
    ref(proof['certificate'])
    ref(proof['production'])
    test=rule['criterion']
    if test=='WO':
        passed=proof['wholly'] is True
    elif test in ('CC','CTH','CTSH'):
        length={'CC':2,'CTH':4,'CTSH':6}[test]
        parts=proof['materials']
        passed=bool(parts) and all(re.fullmatch('[0-9]{6}',x) and x[:length]!=item['hs'][:length] for x in parts)
    elif test=='RVC':
        total,foreign=num(proof['value']),num(proof['nonorigin'])
        threshold=num(rule['minimum'])
        require(total>0 and foreign<=total and 0<threshold<=100)
        passed=100*(total-foreign)>=threshold*total
    else:
        return '基準未対応'
    return '優遇候補・原本確認待ち' if passed else '投入条件では基準未達'

def assess(db,d,rules,proofs):
    day=date.fromisoformat(d['importDate'])
    feeds={}
    for k,url,checked,h,error,facts in db.execute('SELECT f.*,h.facts FROM trade_feed f LEFT JOIN trade_history h USING(id,hash)'):
        feeds[k]=dict(url=url,checked=checked,hash=h,error=error,valid=not error and 0<=time.time()-checked<=86400,
                      facts=json.loads(facts or '{}'))
    changes=db.execute('SELECT id,at,kind FROM trade_updates ORDER BY rowid DESC LIMIT 20')
    history=[list(c) for c in changes]
    flags=[]
    if not feeds.get('CSL',{}).get('valid'): flags.append('米国CSL未更新')
    for k,f in feeds.items():
        if (k.startswith('law:') or k.endswith(':law')) and not f['valid']: flags.append(k+' 更新要確認')
    for role in ['exporter','importer']:
        name=norm(d[role])
        if not name: flags.append(role+' 未入力')
        elif db.execute('SELECT 1 FROM trade_names WHERE name=? LIMIT 1',(name,)).fetchone():
            flags.append(role+' 米国CSL名称一致・本人性確認')
    lines=[]
    for i,x in enumerate(d['items']):
        checks=[k for k,v in WATCH.items() if any(norm(word) in norm(x['description']) for word in v)]
        if x['hs'].startswith(('93','36','2844','8806')): checks.append('HS輸出管理照会')
        if not x['hs']: checks.append('HS未設定')
        if not x['origin']: checks.append('原産国未設定')
        matches=[]
        code=x['tariffCode']
        if d['destination']=='US': code=code[:8]
        rate=feeds.get(d['destination']+':'+code)
        if rate and rate['facts'] and 'start' in rate['facts']:
            if not date.fromisoformat(rate['facts']['start'])<=day<=date.fromisoformat(rate['facts']['end']):
                rate=None
        if rate and d['destination']=='GB' and rate['facts'] and isinstance(rate['facts']['general'],list):
            rows=[r for r in rate['facts']['general'] if (not r[1] or r[1][:10]<=str(day)) and (not r[2] or r[2][:10]>=str(day))]
            rate=dict(rate,facts=dict(rate['facts'],general=rows)) if rows else None
        if not rate or not rate['valid'] or not x['hs'] or not code.startswith(x['hs']):
            checks.append('有効な参考税率なし')
            rate=None
        for rule in rules:
            if not (rule['from']==d['source'] and rule['to']==d['destination'] and
                    x['hs'] and x['hs'].startswith(rule['hs']) and rule['mode'] in ('*',d['mode']) and
                    date.fromisoformat(rule['start'])<=day<=date.fromisoformat(rule['end'])): continue
            require(rule['source'].startswith('https://') and rule['reviewed'] is True)
            if rule['type']=='preference':
                if x['origin'] not in rule['origins'] or not rule['hs']==x['hs']: continue
                result=origin(rule,x,proofs.get(str(i)),day)
                matches.append([rule['agreement'],result,rule['source']])
            elif rule['type'] in ('ban','license','danger'):
                checks.append(rule['type']+' '+rule['source'])
            else: raise ValueError('規則の種類が未対応です。')
        lines.append(dict(sku=x['sku'],qty=x['qty'],hs=x['hs'],checks=checks,rate=rate,agreements=matches))
    channels=[]
    if d['mode']=='postal': channels.append('EAD')
    if d['destination'] in EU and d['source'] not in EU: channels.append('ICS2')
    if d['destination']=='US' and d['source']!='US': channels.append('ACE')
    return dict(history=history,flags=flags,lines=lines,channels={k:CHANNELS[k] for k in channels},feeds=feeds,
                submission=False,decision='保留' if flags or any(x['checks'] for x in lines) else '専門担当者の確認待ち')

def returns(db,case,fp,d,s,p):
    key=ref(p['rma']).upper()
    stage=p['stage']
    rows=s['returns']
    if key not in rows:
        require(stage=='requested')
        i=p['line']
        qty=p['qty']
        require(type(i) is int and 0<=i<len(d['items']) and type(qty) is int and qty>0)
        require(sum(r['qty'] for r in rows.values() if r['line']==i and r['stage']!='cancelled')+qty<=d['items'][i]['qty'],'返品数量超過')
        original=ref(p['entry']).upper()
        db.execute('CREATE TABLE IF NOT EXISTS trade_entries(entry TEXT PRIMARY KEY,fp TEXT)')
        db.execute('INSERT OR IGNORE INTO trade_entries VALUES(?,?)',(original,fp))
        require(db.execute('SELECT fp FROM trade_entries WHERE entry=?',(original,)).fetchone()[0]==fp,'元申告は別版に登録済みです。')
        rows[key]=dict(entry=original,line=i,qty=qty,stage=stage)
    else:
        row=rows[key]
        require(stage in STEPS.get(row['stage'],[]),'返品の順序を確認してください。')
        row['stage']=stage
        if stage=='filed':
            cur=p['currency']
            require(cur in CURRENCIES)
            amount,paid=num(p['claim']),num(p['duty'])
            require(all(v.as_tuple().exponent>=-CURRENCIES[cur] for v in [amount,paid]))
            other=[r for r in rows.values() if r['entry']==row['entry'] and 'claim' in r]
            require(all(r['currency']==cur and num(r['duty'])==paid for r in other))
            require(0<amount<=paid-sum(num(r.get('refund',r['claim'])) for r in other if r['stage']!='denied'),'納付額超過')
            row.update(claim=p['claim'],duty=p['duty'],currency=cur)
        if stage=='paid':
            amount=num(p['refund'])
            require(0<amount<=num(row['claim']) and amount.as_tuple().exponent>=-CURRENCIES[row['currency']])
            row['refund']=p['refund']
    rows[key][stage]=ref(p['evidence'])

