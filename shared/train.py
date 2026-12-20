"""Train an offline baseline with a forward holdout; only aggregate scores leave the process."""
from datetime import date
from pathlib import Path
import argparse, hashlib, json, math
from benchmark import targets, score, split

def fit(rows, task, cutoff):
    from sklearn.feature_extraction.text import TfidfVectorizer
    from sklearn.linear_model import LogisticRegression, Ridge
    spec=targets()[task]
    metric=spec['metric']
    if metric=='exact':
        raise ValueError('Supply validated deterministic / OCR output to benchmark.py')
    if not rows or len({r['id'] for r in rows})!=len(rows):
        raise ValueError('empty or duplicate ID')
    for r in rows:
        if (r['task']!=task or not r['group'] or not r['source'] or r['approved'] is not True
            or not str(r['features']).strip() or r['allowed'] is not True):
            raise ValueError('data contract')
        y=r['truth']
        if metric in ('precision','recall') and type(y)!=bool: raise ValueError('boolean target')
        if metric=='top3' and (type(y)!=str or not y): raise ValueError('label')
        if metric=='mae_hours' and (type(y) not in (int,float) or not math.isfinite(y) or y<0): raise ValueError('duration')
    train,test=split(rows,cutoff)
    if not train or not test: raise ValueError('empty holdout')
    def feature(r): return ' '.join(r['features'].casefold().split())
    if {feature(r) for r in train}&{feature(r) for r in test}: raise ValueError('feature leakage')
    vec=TfidfVectorizer(analyzer='char',ngram_range=(2,4),sublinear_tf=True,max_features=30000)
    X=vec.fit_transform(map(feature,train))
    Y=vec.transform(map(feature,test))
    model=Ridge(solver='lsqr') if metric=='mae_hours' else LogisticRegression(class_weight='balanced',max_iter=1000,random_state=17)
    model.fit(X,[r['truth'] for r in train])
    if metric=='top3':
        predictions=[list(model.classes_[(-prob).argsort()[:3]].tolist()) for prob in model.predict_proba(Y)]
    elif metric=='mae_hours':
        predictions=[max(0,float(x)) for x in model.predict(Y)]
    else:
        predictions=model.predict(Y).tolist()
    result=score(task,[dict(r,prediction=p) for r,p in zip(test,predictions)])
    return dict(result,training=len(train),evaluation=len(test),cutoff=cutoff.isoformat())

if __name__=='__main__':
    ap=argparse.ArgumentParser()
    ap.add_argument('task',choices=list(targets()))
    ap.add_argument('input',type=Path)
    ap.add_argument('cutoff',type=date.fromisoformat)
    args=ap.parse_args()
    raw=args.input.read_bytes()
    result=fit([json.loads(s) for s in raw.splitlines()],args.task,args.cutoff)
    print(json.dumps(dict(result,inputHash=hashlib.sha256(raw).hexdigest())))
