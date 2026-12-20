"""Trade review v1. No filing, payment or automated approval."""
import json, re, sys, subprocess, shutil
from pathlib import Path
from decimal import Decimal, ROUND_HALF_UP
from datetime import date
from statistics import median
from customs_ai import classify
from customs_cost import estimate
from customs_world import CURRENCIES
from trade_policy import WATCH, EU, origin, norm, num
from trade_base import require, encode

REGIONS=json.loads(Path(__file__).with_name('regions.json').read_text('utf-8'))['regions']
VERSION='1.0.0-rc.31'
REQUEST={'source','destination','origin','hs','description','currency','valueMinor','mode','incoterm','day'}
def preview(payload):
    require(type(payload) is dict and set(payload)<=REQUEST)
    src,dst=payload['source'],payload['destination']
    require(src in REGIONS and dst in REGIONS)
    mode=payload.get('mode','unknown')
    hs=payload.get('hs','')
    desc=payload.get('description','')
    country=payload.get('origin','')
    require(not country or country in REGIONS)
    require(type(desc) is str and len(desc)<=512 and (not desc or desc.isprintable()))
    require(hs=='' or re.fullmatch('[0-9]{6,12}',hs))
    require(mode in ('air','postal','sea','rail','road','unknown'))
    require(payload.get('incoterm','') in ('','DAP','DDP'))
    require(payload.get('currency','USD') in CURRENCIES)
    if 'valueMinor' in payload:
        require('currency' in payload and type(payload['valueMinor']) is int and 0<=payload['valueMinor']<=9000000000000000)
    if 'day' in payload: date.fromisoformat(payload['day'])
    hints=classify(desc)
    flags=[k for k,v in WATCH.items() if any(norm(w) in norm(desc) for w in v)]
    if hs.startswith(('93','36','2844','8806')): flags.append('HS輸出管理照会')
    missing=[k for k in ('origin','hs','description','day','currency','incoterm','valueMinor') if payload.get(k) in ('',None)]
    if mode=='unknown': missing.append('mode')
    scope=all(REGIONS[k]['inScope'] for k in (src,dst,country) if k)
    channels=[]
    if src!=dst and scope:
        if mode=='postal': channels.append('EAD')
        if dst in EU and src not in EU: channels.append('ICS2')
        if dst=='US': channels.append('ACE')
    if not scope: flags.append('適用対象を要確認')
    return dict(version=VERSION,reviewRequired=True,submission=False,region=REGIONS[dst],channels=channels,
                status='hold' if flags or missing or src==dst else 'review',flags=flags,missing=missing,
                classification=hints,documents=['invoice','packing']+(['postal_declaration'] if 'EAD' in channels else []),
                payer={'DDP':'seller','DAP':'buyer'}.get(payload.get('incoterm'),'review'))

def charge(values):
    """Explicit scenario only. Amounts in minor units, rates in basis points."""
    def integer(k):
        x=values[k]
        require(type(x) is int and 0<=x<=10**14)
        return x
    require(values['currency'] in CURRENCIES)
    base=integer('goods')+integer('freight')+integer('insurance')
    def percent(amount,k):
        rate=integer(k)
        require(rate<=100000)
        return (amount*rate+5000)//10000
    threshold=integer('exemptBelow')
    eligible=base<threshold
    quantity=integer('quantity')
    require(quantity>0)
    within=min(quantity,integer('remaining'))
    reduced=base*within//quantity
    duty=0 if eligible else percent(reduced,'quotaBps')+percent(base-reduced,'normalBps')
    extra=percent(base,'extraBps')
    excise=percent(base,'exciseBps')
    vat=percent(base+duty+extra+excise,'vatBps')
    return dict(base=base,duty=duty,vat=vat,excise=excise,additional=extra,exempt=eligible,
                quotaUnits=within,total=duty+vat+extra+excise,currency=values['currency'],scenarioOnly=True)

def preference_compare(line,proofs,rules,day,value):
    candidates=[]
    for r in rules:
        if (r['type']!='preference' or r['reviewed'] is not True or not r['source'].startswith('https://')
            or (line['source'],line['destination'],line['hs'])!=(r['from'],r['to'],r['hs'])
            or line['origin'] not in r['origins'] or r['mode'] not in ('*',line['mode'])
            or not date.fromisoformat(r['start'])<=day<=date.fromisoformat(r['end'])): continue
        decision=origin(r,line,proofs.get(r['agreement']),day)
        if decision.startswith('優遇候補'):
            require(type(value) is int and value>=0 and type(r['bps']) is int and 0<=r['bps']<=100000)
            candidates.append(dict(agreement=r['agreement'],estimate=(value*r['bps']+5000)//10000,review=True))
    return sorted(candidates,key=lambda x:x['estimate'])

def predict(history,observed):
    """Historical median and robust deviation. No optimization against held-out shipments."""
    require(3<=len(history)<=5000 and all(type(x) is int and 0<=x<=10**12 for x in [*history,observed]))
    centre=median(history)
    mad=median(abs(x-centre) for x in history)
    return dict(median=centre,aboveMedian=observed>centre,anomaly=abs(observed-centre)>max(1,4.5*mad),
                p90=sorted(history)[(9*len(history)-1)//10],n=len(history))

def refund(paid,claimed,returned,quantity):
    require(all(type(x) is int for x in (paid,claimed,returned,quantity)) and
            0<=claimed<=paid and 0<returned<=quantity)
    return dict(candidate=max(0,paid*returned//quantity-claimed),review=True)

def screening(name,records):
    """Operator-local possible matches. Never forward party names to the HTTP API."""
    from difflib import SequenceMatcher
    key=norm(name)
    require(1<=len(key)<=160)
    out=[]
    for label,ref in records:
        other=norm(label)
        if not other or abs(len(other)-len(key))>max(2,len(key)//3): continue
        score=SequenceMatcher(None,key,other,autojunk=False).ratio()
        if score>=0.86: out.append((round(score,4),ref))
    return sorted(out,reverse=True)[:10]

def impact(old,new,orders):
    changed={k for k in set(old)|set(new) if old.get(k)!=new.get(k) or (k in old)!=(k in new)}
    return dict(changes=sorted(changed),review=[o['id'] for o in orders if changed.intersection(o['rules'])])

def receipt(path,language='eng'):
    """Local files only. No tool execution from HTTP."""
    p=Path(path).resolve(strict=True)
    require(p.is_file() and p.stat().st_size<=8_000_000 and language in ('eng','jpn','jpn+eng'))
    executable=shutil.which('tesseract')
    require(executable is not None)
    raw=subprocess.run([executable,str(p),'stdout','-l',language,'--psm','6'],
                        timeout=15,capture_output=True,check=True).stdout.decode()
    return dict(hs=re.findall(r'\b[0-9]{6,12}\b',raw)[:20],
                amounts=re.findall(r'\b[A-Z]{3}\s+[0-9]+(?:\.[0-9]{1,4})?\b',raw)[:20],review=True)

def scenario(goods,draft):
    return dict(hs=classify(goods),scenario=estimate(draft),approved=False)

if __name__=='__main__':
    try:
        print(encode(preview(json.loads(sys.stdin.buffer.read(32769)))))
    except (TypeError,ValueError,KeyError,OverflowError,RecursionError):
        sys.exit(2)
