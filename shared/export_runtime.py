"""Generate the offline distribution shipped with Veyseed, VeyPOS and VeyExpress."""
import sys, json, hashlib, argparse
from pathlib import Path

MODULES='customs_ai.py customs_cost.py customs_reconcile.py customs_world.py customs_world.json customs_unicode_license.txt trade_base.py trade_policy.py trade_sync.py trade_review.py regions.json'.split()
root=Path(__file__).parent
def export(dst,check):
    hashes={}
    for name in MODULES:
        data=(root/name).read_bytes()
        hashes[name]=hashlib.sha256(data).hexdigest()
        if check:
            if (dst/name).read_bytes()!=data: raise ValueError(name)
        else: (dst/name).write_bytes(data)
    marker=dst/'trade-runtime.json'
    version=json.loads((root.parent/'package.json').read_text())['version']
    manifest=json.dumps(dict(source='veygrit-sys/world-TariffsAI/shared',version=version,sha256=hashes),indent=2)+'\n'
    if check:
        if marker.read_text()!=manifest: raise ValueError('manifest')
    else: marker.write_text(manifest)
    print(version,len(hashes),'files')
if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('workspace',type=Path)
    p.add_argument('--check',action='store_true')
    a=p.parse_args()
    export(a.workspace,a.check)
