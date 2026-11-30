"""Prepare the shared public browse index before releasing its frontend."""
import argparse
import json
import os
from pathlib import Path
import sys

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--qq-manifest', type=Path, required=True)
parser.add_argument('--env-file', type=Path)
args = parser.parse_args()
if args.env_file:
    from dotenv import dotenv_values
    os.environ.update({key: value for key, value in dotenv_values(args.env_file).items() if value is not None})
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from fastapi_app.services import mixed_browse as mixed
from fastapi_app.dependencies import get_supabase_public

count = mixed.seed_qq(args.qq_manifest)
mixed.sync_mangadex(force=True)
mixed.refresh_statistics(get_supabase_public())
target = mixed.store()
with target.connection() as db:
    counts = dict(db.execute('SELECT source,count(*) FROM cards GROUP BY source'))
if not counts.get('mangadex') or counts.get('truyenqq') != count:
    raise RuntimeError('Both source catalogs must be prepared before release')
for mature in (False, True):
    for order in ('popular', 'latest', 'rating', 'alphabetical'):
        target.page(sort=order, mature=mature)
print(json.dumps({'catalog_prepared': True, 'counts': counts, 'worker_requests': 0,
    'disk_mb': round(target.path.stat().st_size / 1048576, 2)}))
