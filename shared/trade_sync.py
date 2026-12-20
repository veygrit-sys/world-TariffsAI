"""Operator-run HTTPS source monitor. Keep imported facts separate from reviewed rules."""
import argparse, csv, io, json, re, sqlite3, time, unicodedata, html
from datetime import date
from html.parser import HTMLParser
from hashlib import sha256
from urllib.request import build_opener, HTTPRedirectHandler
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from customs_world import LOCATIONS
from trade_base import encode, require

SCHEMA="""
CREATE TABLE IF NOT EXISTS trade_feed(id TEXT PRIMARY KEY, url TEXT, checked INTEGER, hash TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS trade_history(id TEXT, hash TEXT, seen INTEGER, facts TEXT, PRIMARY KEY(id,hash));
CREATE TABLE IF NOT EXISTS trade_updates(id TEXT, at INTEGER, previous TEXT, current TEXT, kind TEXT);
CREATE TABLE IF NOT EXISTS trade_names(name TEXT, agency TEXT, ref TEXT);
CREATE INDEX IF NOT EXISTS trade_index ON trade_names(name);
CREATE TABLE IF NOT EXISTS trade_cases(id TEXT, fingerprint TEXT, revision INTEGER, state TEXT, PRIMARY KEY(id,fingerprint));
CREATE TABLE IF NOT EXISTS trade_log(id TEXT,fingerprint TEXT,revision INTEGER,action TEXT,detail TEXT, at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(id,fingerprint,revision));
"""
CSL='https://data.trade.gov/downloadable_consolidated_screening_list/v1/consolidated.csv'
JP='https://www.customs.go.jp/tariff/'
def norm(s):
    return ''.join(x for x in unicodedata.normalize('NFKC',s).casefold() if x.isalnum())

class Direct(HTTPRedirectHandler):
    def redirect_request(self,*args):
        raise ValueError('redirect')

def fetch(url):
    require(url.startswith('https://'))
    with build_opener(Direct()).open(url,timeout=45) as r:
        data=r.read(40000001)
        require(0<len(data)<=40000000)
        return data

class Visible(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts=[]
        self.hidden=0
    def handle_starttag(self,tag,attrs):
        if tag in ('script','style','noscript'): self.hidden+=1
    def handle_endtag(self,tag):
        if tag in ('script','style','noscript'): self.hidden=max(0,self.hidden-1)
    def handle_data(self,data):
        if not self.hidden: self.parts.extend(data.split())

def parse(kind,code,b):
    if kind=='CSL':
        rows=[]
        for r in csv.DictReader(io.StringIO(b.decode('utf-8-sig'))):
            for n in [r['name'],*re.split('[;]',r['alt_names'])]:
                if norm(n):
                    rows.append((norm(n),r['source'],r['_id']))
        require(len(rows)>1000)
        return {'aliases':len(rows)},rows
    if kind=='GB':
        j=json.loads(b)
        require(j['data']['attributes']['goods_nomenclature_item_id']==code)
        objs={(x['type'],x['id']):x for x in j['included']}
        ids={x['id'] for x in j['data']['relationships']['import_measures']['data']}
        values=[]
        for idx in sorted(ids):
            m=objs['measure',idx]
            rel=m['relationships']
            if rel['measure_type']['data']['id']=='103':
                duty=objs['duty_expression',rel['duty_expression']['data']['id']]
                values.append([duty['attributes']['base'],m['attributes']['effective_start_date'],m['attributes']['effective_end_date']])
    elif kind=='US':
        values=[[r['htsno'],r['general'],r['special'],r['additionalDuties']] for r in json.loads(b)
                if r['htsno'] and r['htsno'].replace('.','')==code and r['general']]
    elif kind=='JP':
        values=[]
        for row in re.findall(r'<tr\b[^>]*>(.*?)</tr>',b.decode('cp932'),re.I|re.S):
            cells=[' '.join(html.unescape(re.sub('<[^>]*>','',c)).split()) for c in re.findall('<td[^>]*>(.*?)</td>',row,re.I|re.S)]
            if len(cells)>5 and cells[0].replace('.','')+cells[1]==code:
                values.append(cells[2:6])
    elif kind=='law':
        require(len(b)>200 and b'<html' in b.lower() and b'404 Not Found' not in b)
        page=Visible()
        page.feed(b.decode('cp932' if b'shift_jis' in b.lower()[:2000] else 'utf-8'))
        page.close()
        require(len(' '.join(page.parts))>100)
        return {'review':'原文の差分を確認','textHash':sha256(' '.join(page.parts).encode()).hexdigest()},[]
    else:
        raise ValueError('source')
    require(values)
    return {'code':code,'general':values},[]

def retrieve(key):
    if key=='CSL':
        url=CSL
        kind,code=key,''
    elif key.startswith('law:'):
        kind,code='law',''
        url={'law:JP':JP+'index.htm','law:EU':'https://taxation-customs.ec.europa.eu/customs/customs-security/import-control-system-2_en',
             'law:UPU':'https://www.upu.int/en/universal-postal-union/outreach-campaigns/dangerous-goods'}[key]
    else:
        kind,code=key.split(':')
        require(re.fullmatch('[0-9]+',code) and len(code)=={'GB':10,'US':8,'JP':9}[kind])
        if kind=='JP':
            editions=re.findall(rb'href="(\d{4}_\d\d_\d\d)/index.htm"',fetch(JP+'index.htm'))
            edition=max(e.decode() for e in editions if e.decode()<=date.today().strftime('%Y_%m_%d'))
            url=JP+edition+'/data/j_'+code[:2]+'.htm'
        elif kind=='GB':
            url='https://www.trade-tariff.service.gov.uk/api/v2/commodities/'+code
        else:
            url='https://hts.usitc.gov/reststop/search?keyword='+code[:4]+'.'+code[4:6]
    b=fetch(url)
    facts,rows=parse(kind,code,b)
    return url,sha256(b).hexdigest(),facts,rows

def update(path,key,loader=retrieve):
    with closing(sqlite3.connect(path,timeout=30)) as db:
        db.executescript(SCHEMA)
        try:
            url,h,facts,rows=loader(key)
            with db:
                db.execute('BEGIN IMMEDIATE')
                old=db.execute('SELECT hash FROM trade_feed WHERE id=?',(key,)).fetchone()
                if old!=(h,):
                    before=db.execute('SELECT facts FROM trade_history WHERE id=? AND hash=?',(key,old[0])).fetchone() if old else None
                    kind='初回取得' if not before else 'データ変更'
                    if before and 'textHash' in facts:
                        kind='本文変更' if json.loads(before[0]).get('textHash')!=facts['textHash'] else '本文一致・原文変更'
                    db.execute('INSERT INTO trade_updates VALUES(?,?,?,?,?)',(key,int(time.time()),old[0] if old else '',h,kind))
                if rows:
                    db.execute('DELETE FROM trade_names')
                    db.executemany('INSERT INTO trade_names VALUES(?,?,?)',rows)
                db.execute('INSERT OR IGNORE INTO trade_history VALUES(?,?,?,?)',(key,h,int(time.time()),encode(facts)))
                db.execute('REPLACE INTO trade_feed VALUES(?,?,?,?,?)',(key,url,int(time.time()),h,''))
                return key,'changed' if old!=(h,) else 'same',facts
        except Exception as e:
            with db:
                db.execute("INSERT INTO trade_feed VALUES(?,'',0,'',?) ON CONFLICT(id) DO UPDATE SET error=excluded.error",(key,type(e).__name__))
            return key,'failed',str(e)[:90]

def configured(key,url):
    # Provisioned by the operator, never supplied by a browser request.
    b=fetch(url)
    country,code=key.split(':')
    require(country in LOCATIONS)
    if code=='law':
        facts,_=parse('law','',b)
    else:
        d=json.loads(b)
        require(re.fullmatch('[0-9]{6,12}',code) and d['country']==country and d['code']==code)
        require(date.fromisoformat(d['start'])<=date.fromisoformat(d['end']))
        require(isinstance(d['general'],str) and 0<len(d['general'])<=160)
        facts={k:d[k] for k in ('code','general','start','end')}
    return url,sha256(b).hexdigest(),facts,[]

if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('db')
    p.add_argument('sources',nargs='*',default=['GB:0901110000','JP:090111000','US:09011100','CSL','law:JP','law:EU','law:UPU'])
    p.add_argument('--manifest',type=argparse.FileType('r'))
    p.add_argument('--every',type=int,default=0)
    a=p.parse_args()
    require(not a.every or a.every>=3600)
    extra=json.load(a.manifest) if a.manifest else {}
    require(all(k.split(':')[0] in LOCATIONS and k not in a.sources and u.startswith('https://') for k,u in extra.items()))
    def load(k):
        return configured(k,extra[k]) if k in extra else retrieve(k)
    while True:
        with ThreadPoolExecutor(3) as pool:
            result=list(pool.map(lambda k:update(a.db,k,load),dict.fromkeys(a.sources+list(extra))))
        for x in result: print(*x,flush=True)
        if not a.every: raise SystemExit(int(any(x[1]=='failed' for x in result)))
        time.sleep(a.every)

