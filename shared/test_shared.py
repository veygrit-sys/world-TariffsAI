import json, sys, tempfile, unittest, subprocess, sqlite3
from contextlib import closing
from datetime import date
from pathlib import Path
from unittest.mock import patch
import benchmark, trade_sync
from trade_review import (charge,preview,receipt,impact,predict,refund,preference_compare,
                          screening,scenario,REGIONS)
from trade_policy import returns,assess
from customs_world import conversion
from customs_reconcile import reconcile

DAY='2026-01-01'
ITEM=dict(source='JP',destination='US',hs='960810',origin='JP',mode='postal',description='油性ボールペン')
DRAFT=dict(currency='USD',includeFreight=False,freight='0',insurance='0',fees='0',taxRate='10',
           items=[dict(unitPrice='100',qty=1,dutyRate='5')])

class Test(unittest.TestCase):
    def test_01_05_and_10(self):
        data=dict(goods=9800,freight=100,insurance=100,normalBps=1000,quotaBps=500,quantity=2,
                  remaining=1,extraBps=500,exciseBps=100,vatBps=1000,currency='USD',exemptBelow=10000)
        r=charge(data)
        self.assertEqual([r[k] for k in ('base','duty','vat','excise','additional','total')],[10000,750,1135,100,500,2485])
        self.assertEqual(charge(dict(data,exemptBelow=10001))['duty'],0)
        with self.assertRaises(ValueError): charge(dict(data,quantity=0))

    def test_06_09(self):
        proof=dict(agreement='TEST',origin='JP',kind='CO',direct=True,issued=DAY,expiry=DAY,
                   production='M1',certificate='CO1',value='100',nonorigin='60')
        rule=dict(type='preference',agreement='TEST',source='https://example.org',reviewed=True,mode='postal',
                  hs='960810',origins=['JP'],start=DAY,end=DAY,criterion='RVC',minimum='40',
                  proofs=['CO'],bps=500,to='US',**{'from':'JP'})
        def check(p):
            return preference_compare(ITEM,{'TEST':p},[rule],date.fromisoformat(DAY),1000)
        self.assertEqual(check(proof)[0]['estimate'],50)
        self.assertFalse(check(dict(proof,nonorigin='60.01')))
        self.assertFalse(check(dict(proof,direct=False)))

    def test_11_20(self):
        row=preview(ITEM)
        self.assertEqual(row['channels'],['EAD','ACE'])
        self.assertIn('postal_declaration',row['documents'])
        self.assertEqual(preview(dict(ITEM,destination='FR'))['channels'],['EAD','ICS2'])
        self.assertFalse(row['submission'])
        self.assertIn('currency',row['missing'])
        self.assertTrue(row['classification']['candidates'])
        for word in ('ammunition','lithium','military'):
            self.assertTrue(preview(dict(ITEM,description=word))['flags'])
        self.assertTrue(screening('Example Co Ltd',[('Example CO. Ltd','ref')]))
        with closing(sqlite3.connect(':memory:')) as db:
            db.executescript(trade_sync.SCHEMA)
            d=dict(source='JP',destination='US',mode='postal',importDate=DAY,exporter='X',importer='Y',
                   items=[dict(ITEM,qty=1,sku='A',tariffCode='96081000')])
            rule=dict(source='https://example.org',hs='96',mode='*',to='US',start=DAY,end=DAY,
                      reviewed=True,type='license',**{'from':'JP'})
            self.assertTrue(any(c.startswith('license') for c in assess(db,d,[rule],{})['lines'][0]['checks']))

    def test_21_25(self):
        self.assertEqual(preview(dict(ITEM,incoterm='DDP'))['payer'],'seller')
        self.assertEqual(preview(dict(ITEM,incoterm='DAP'))['payer'],'buyer')
        result=scenario('pen',DRAFT)
        self.assertFalse(result['approved'])
        fx=conversion('USD',result['scenario'],dict(target='JPY',rate='100',date=DAY,sourceRef='FX'),DAY)
        self.assertEqual(fx['amounts']['duty'],'500')
        bill=dict(reference='R',currency='USD',duty='5',tax='10.50',fees='0',prepaid='0')
        self.assertEqual(reconcile(dict(DRAFT,incoterm='DDP'),bill)['delta'],'0.00')
        self.assertEqual(refund(100,30,1,2)['candidate'],20)
        with closing(sqlite3.connect(':memory:')) as db:
            s={'returns':{}}
            for stage in ('requested','received','reimported','filed','paid'):
                returns(db,'case','fp',DRAFT,s,dict(rma='A',stage=stage,evidence='E',entry='D',
                        currency='USD',line=0,qty=1,duty='10',claim='8',refund='7'))
            self.assertEqual(s['returns']['A']['refund'],'7')

    def test_26_30(self):
        with tempfile.TemporaryDirectory() as tmp:
            db=Path(tmp)/'temp.db'
            for h in ['a','b','b']:
                result=trade_sync.update(db,'law:JP',lambda k:('https://example.org',h,{'textHash':h},[]))
            self.assertEqual(result[1],'same')
            with closing(sqlite3.connect(db)) as con:
                self.assertEqual(con.execute('SELECT count(*) FROM trade_updates').fetchone()[0],2)
        self.assertEqual(impact({'a':2},{'a':3},[dict(id='1',rules=['a']),dict(id='2',rules=['z'])])['review'],['1'])
        self.assertTrue(predict([1,2,3,4],30)['anomaly'])
        self.assertEqual(predict([1,2,3,4],30)['p90'],4)
        self.assertEqual(len(REGIONS),250)
        self.assertFalse(REGIONS['KP']['inScope'])
        self.assertIn('ja-JP',REGIONS['JP']['addressLanguages'])

    def test_ocr(self):
        with tempfile.TemporaryDirectory() as tmp:
            p=Path(tmp)/'test.png'
            subprocess.run(['convert','-size','1100x160','xc:white','-font','DejaVu-Sans','-pointsize','54',
                            '-fill','black','-annotate','+20+100','HS 960810    USD 125.00',str(p)],check=True)
            r=receipt(p)
            self.assertEqual(r['hs'],['960810'])
            self.assertEqual(r['amounts'],['USD 125.00'])

    def test_metrics(self):
        self.assertEqual(len(benchmark.targets()),15)
        for k,t in benchmark.targets().items():
            self.assertFalse(benchmark.score(k,[])['reviewCandidate'])
            y,p={'top3':('a',['a']),'mae_hours':(5,6),'exact':('x','x')}.get(t['metric'],(True,True))
            self.assertEqual(benchmark.score(k,[dict(id=1,truth=y,prediction=p)])['value'],1)
        a,b=benchmark.split([dict(group='p',day='2025-01-01'),dict(group='p',day=DAY)],date.fromisoformat(DAY))
        self.assertEqual((len(a),len(b)),(0,1))

    def test_training(self):
        from train import fit
        for k,t in benchmark.targets().items():
            if t['metric']=='exact': continue
            rows=[dict(task=k,group=str(i),id=i,features=('cargo '+str(i) if i%2 else 'parcel '+str(i)),
                       day='2025-12-15' if i<8 else DAY,source='synthetic',approved=True,allowed=True,
                       truth={'top3':str(i%3),'mae_hours':i}.get(t['metric'],bool(i%2))) for i in range(12)]
            self.assertFalse(fit(rows,k,date.fromisoformat(DAY))['reviewCandidate'])
            rows[-1]['features']=rows[0]['features']
            with self.assertRaises(ValueError): fit(rows,k,date.fromisoformat(DAY))
