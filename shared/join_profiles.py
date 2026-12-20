"""Join on alpha-2 only. Keep geography hints out of tariff eligibility."""
import csv, json, hashlib, sys, re
from pathlib import Path

def join(snapshot,bid,countries):
    files=[snapshot,bid/'data/kappa/territories.json',bid/'data/lambda/countries.csv',countries]
    s,k,c=[json.loads(p.read_bytes()) for p in (files[0],files[1],files[3])]
    if s['schema']!='country-stats-v0.1' or len(s['profiles'])!=250 or not k['format'].startswith('geography-border-id/kappa-'):
        raise ValueError('review source schema')
    with files[2].open(encoding='utf-8-sig') as src:
        postal={r['country'] for r in csv.DictReader(src)}
    commercial={r['code'] for r in c if r['inScope']}
    rows={}
    for code,r in s['profiles'].items():
        if not re.fullmatch('[A-Z]{2}',code): raise ValueError(code)
        hints=k['territories'].get(code,{})
        rows[code]=dict(currencyHint=r.get('currency_code',{}).get('value'),
            addressLanguages=hints.get('address_languages',[]),postalReference=code in postal,
            inScope=code in commercial and code not in ('KP','AQ'))
    return dict(schema=1,sources={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in files},
                bidRevision=k['source_version'],regions=rows)

if __name__=='__main__':
    result=join(Path(sys.argv[1]),Path(sys.argv[2]),Path(__file__).parent.parent/'data/countries.json')
    print(json.dumps(result,sort_keys=True,ensure_ascii=False,separators=(',',':')))
