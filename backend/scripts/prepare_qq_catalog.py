"""Finite, resumable public catalog preparation on the local VN connection.

No MangaHub cookie, token, API, relay, image download or Worker is used.
"""
import concurrent.futures, json, sys, threading, time
from datetime import datetime, timezone
from pathlib import Path
import requests

import argparse
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('--output',type=Path,default=Path('.mixed-catalog/qq-manifest.json'))
args=parser.parse_args()
ROOT=args.output.resolve().parent
ROOT.mkdir(parents=True,exist_ok=True)
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'truyenapi'))
from truyenapi.parsers import parse_listing

PAGES=ROOT/'qq-pages';PAGES.mkdir(exist_ok=True)
local=threading.local();lock=threading.Lock();last_start=0;stop=threading.Event()

def session():
    if not hasattr(local,'session'):
        local.session=requests.Session()
        local.session.headers.update({'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
            'Referer':'https://truyenqqko.com/','Accept-Language':'vi,en;q=0.7'})
    return local.session

def page(number, fresh=False):
    global last_start
    target=PAGES/f'{number:04}.json'
    if target.is_file() and not fresh:
        value=json.loads(target.read_text(encoding='utf-8'))
        if value.get('items') and value.get('page')==number:return value
    for attempt in range(2):
        if stop.is_set():raise RuntimeError('Catalog preparation stopped after a source error')
        with lock:
            time.sleep(max(0,.4-(time.monotonic()-last_start)))
            last_start=time.monotonic()
        try:
            url=f'https://truyenqqko.com/truyen-moi-cap-nhat/trang-{number}'
            response=session().get(url,timeout=(4,12));response.raise_for_status()
            if response.url!=url:raise ValueError('Public source moved; inspect before following it')
            value={**parse_listing(response.text,response.url),'page':number,
                'fetched_at':datetime.now(timezone.utc).isoformat()}
            if not value['items']:raise ValueError('Source page contains no titles')
            temp=target.with_suffix('.tmp');temp.write_text(json.dumps(value,ensure_ascii=False),encoding='utf-8');temp.replace(target)
            return value
        except (requests.RequestException,ValueError):
            if attempt:stop.set();raise
            time.sleep(3)

first=page(1,fresh=True);total=first['total_pages']
assert 1<=total<=1000, 'Catalog changed size; inspect before preparing it'
print(json.dumps({'phase':'public-catalog-preparation','source_pages':total,'workers':2,'worker_requests':0}),flush=True)
done=1
with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
    jobs={pool.submit(page,number):number for number in range(2,total+1)}
    for future in concurrent.futures.as_completed(jobs):
        future.result();done+=1
        if done%25==0 or done==total:
            print(json.dumps({'completed_pages':done,'total_pages':total,'worker_requests':0}),flush=True)
items={}
for number in range(1,total+1):
    value=json.loads((PAGES/f'{number:04}.json').read_text(encoding='utf-8'))
    for item in value['items']:
        # Earlier official release pages contain the latest version of a title.
        items.setdefault(item['id'],{**item,'fetched_at':value['fetched_at']})
output={'source':'truyenqq','source_pages':total,'prepared_at':datetime.now(timezone.utc).isoformat(),
    'items':list(items.values())}
temporary=args.output.resolve().with_suffix('.next.json')
temporary.write_text(json.dumps(output,ensure_ascii=False),encoding='utf-8')
temporary.replace(args.output.resolve())
print(json.dumps({'catalog_prepared':True,'unique_titles':len(items),
    'genres_known':sum(bool(i.get('genres')) for i in items.values()),
    'source_pages':total,'worker_requests':0}),flush=True)
