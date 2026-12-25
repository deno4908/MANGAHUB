"""Enable the exact anime origin on the existing canonical auth vhost."""
from pathlib import Path
import json
import re
import shutil
import subprocess
import time

target = Path('/etc/nginx/sites-enabled/mangahub-api-auth').resolve()
assert target in {Path('/etc/nginx/sites-available/mangahub-api-auth'), Path('/etc/nginx/sites-enabled/mangahub-api-auth')}
before = target.read_text()
updated = before
rows = {
    'mh_api_origin': '"https://anime.mangahub.art" "https://mangahub.art";',
    'mh_api_referer': '"https://anime.mangahub.art" "https://mangahub.art/";',
    'mh_api_cors_origin': '"https://anime.mangahub.art" "https://anime.mangahub.art";',
    'mh_api_oauth_callback': '"https://anime.mangahub.art" "https://anime.mangahub.art/auth/callback";',
    'mh_api_oauth_callback_encoded': '"https://anime.mangahub.art" "https%3A%2F%2Fanime.mangahub.art%2Fauth%2Fcallback";',
}
for name, row in rows.items():
    pattern = r'map [^\n]+ \$' + name + r'\s*\{[^}]+\}'
    match = re.search(pattern, updated)
    assert match, 'Expected canonical auth map missing'
    if 'https://anime.mangahub.art' not in match.group(0):
        replacement = match.group(0)[:-1] + '    ' + row + '\n}'
        updated = updated[:match.start()] + replacement + updated[match.end():]
match = re.search(r'map [^\n]+ \$mh_api_preflight\s*\{[^}]+\}', updated)
assert match, 'Expected preflight map missing'
if '(standby\\.)?' in match.group(0):
    replacement = match.group(0).replace('(standby\\.)?', '((standby|anime)\\.)?')
    updated = updated[:match.start()] + replacement + updated[match.end():]
assert '((standby|anime)\\.)?' in updated
if updated != before:
    backup = Path('/opt/mangahub/private-backups') / ('anime-shared-auth-' + str(int(time.time())))
    backup.mkdir(parents=True, mode=0o700)
    shutil.copy2(target, backup / 'nginx.conf')
    target.write_text(updated)
    check = subprocess.run(['nginx', '-t'], capture_output=True)
    if check.returncode:
        target.write_text(before)
        raise RuntimeError('Nginx validation failed, previous configuration restored')
    subprocess.run(['systemctl', 'reload', 'nginx'], check=True, capture_output=True)
print(json.dumps({'shared_auth_configured': True, 'origins': ['mangahub.art', 'standby.mangahub.art', 'anime.mangahub.art']}))
