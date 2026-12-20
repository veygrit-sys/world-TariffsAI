"""Offline quality gates. No data upload, model promotion or production writes."""
from pathlib import Path
import csv, json, math, sys
from datetime import date
from statistics import mean

ROOT=Path(__file__).parent
def targets():
    with (ROOT/'targets.tsv').open() as f:
        return {r['id']:r for r in csv.DictReader(f,delimiter='\t')}

def score(task,rows):
    t=targets()[task]
    m=t['metric']
    den=hits=0
    ids=set()
    for r in rows:
        if r['id'] in ids: raise ValueError('duplicate')
        ids.add(r['id'])
        y,p=r['truth'],r['prediction']
        if m=='mae_hours':
            if type(y) not in (int,float) or type(p) not in (int,float) or not all(math.isfinite(x) and x>=0 for x in (p,y)): raise ValueError('hours')
            den+=1
            hits+=abs(y-p)
        elif m=='top3':
            if not isinstance(p,list) or not isinstance(y,str) or not y: raise ValueError('labels')
            den+=1
            hits+=y in p[:3]
        elif m=='exact':
            if y is None or y=='': raise ValueError('empty reference')
            den+=1
            hits+=type(y)==type(p) and y==p
        else:
            if type(y)!=bool or type(p)!=bool: raise ValueError('binary labels')
            hits+=y and p
            den+=y if m=='recall' else p
    value=hits/den if den else None
    ok=den>=int(t['minimum']) and (value<=float(t['target']) if m=='mae_hours' else value>=float(t['target']))
    eligible=bool(rows) and all(x.get('independent') is True and x.get('approved') is True and x.get('source') for x in rows)
    if m in ('precision','recall') and len({r['truth'] for r in rows})<2: eligible=False
    return dict(task=task,metric=m,denominator=den,value=value,target=float(t['target']),thresholdMet=ok,
                reviewCandidate=bool(ok and eligible),released=False)

def split(rows,cutoff):
    train=[r for r in rows if date.fromisoformat(r['day'])<cutoff]
    test=[r for r in rows if date.fromisoformat(r['day'])>=cutoff]
    future={r['group'] for r in test}
    return [r for r in train if r['group'] not in future],test

def experiment(rows,augmented=False):
    from sklearn.feature_extraction.text import TfidfVectorizer
    from sklearn.model_selection import GroupKFold
    from sklearn.metrics.pairwise import cosine_similarity
    import unicodedata
    text=[' '.join(unicodedata.normalize('NFKC',r['description']).casefold().split()) for r in rows]
    features=[t+' '+' '.join(str(v) for v in r['attributes'].values()) if augmented else t for t,r in zip(text,rows)]
    samples=[]
    for train,test in GroupKFold(5).split(text,groups=text):
        model=TfidfVectorizer(analyzer='char',ngram_range=(2,4),sublinear_tf=True)
        X=model.fit_transform([features[i] for i in train])
        distances=cosine_similarity(model.transform([features[i] for i in test]),X)
        for i,dist in zip(test,distances):
            candidates=list(dict.fromkeys(rows[train[j]]['expectedHs6'] for j in (-dist).argsort() if dist[j]>0))
            samples.append(dict(id=int(i),truth=rows[i]['expectedHs6'],prediction=candidates[:3]))
    return dict(source='classification-countries fixture only',uniqueDescriptions=len(set(text)),**score('hs',samples))

if __name__=='__main__':
    if len(sys.argv)==1:
        rows=json.loads((ROOT.parent/'tests/fixtures/classification-countries.json').read_text())
        print(json.dumps(dict(text=experiment(rows),attributes=experiment(rows,True)),indent=2))
    else:
        rows=[json.loads(l) for l in Path(sys.argv[1]).read_text().splitlines()]
        print(json.dumps([score(k,[r for r in rows if r['task']==k]) for k in targets()],indent=2))
