"""Python half of zero_fork.mjs. Read the same case definitions from stdin."""
import json
import platform
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'sdk/python'))
from vif_client import VifClient

config = json.load(sys.stdin)
results = []
with VifClient(bin=config['guard']) as client:
    for row in config['sdk']:
        times = {'stock': [], 'sdk': []}
        for i in range(config['samples'] + config['warmups']):
            outputs = {}
            for arm in ('stock', 'sdk') if i % 2 == 0 else ('sdk', 'stock'):
                start = time.perf_counter_ns()
                if arm == 'stock':
                    p = subprocess.run(row['stock'], cwd=row['cwd'], capture_output=True,
                                       stdin=subprocess.DEVNULL)
                    status, out, err = p.returncode, p.stdout, p.stderr
                else:
                    p = client.exec(row['vif'], cwd=row['cwd'])
                    status, out, err = p['status'], p['stdout'], p['stderr']
                elapsed = (time.perf_counter_ns() - start) / 1000
                if status or err or not out:
                    raise RuntimeError((row['label'], arm, status, err))
                if i >= config['warmups']:
                    times[arm].append(elapsed)
                outputs[arm] = sorted(out.split(b'\n')) if row['label'] == 'directory' else out
            if outputs['stock'] != outputs['sdk']:
                raise RuntimeError('output mismatch: ' + row['label'])
        results.append({'label': row['label'], 'bytes': len(out), 'times': times})
print(json.dumps({'arch': platform.machine(), 'version': platform.python_version(), 'results': results}))
