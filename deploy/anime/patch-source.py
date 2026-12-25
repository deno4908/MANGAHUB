"""Patch metadata extraction in the existing source application, preserving it."""
from pathlib import Path
import json, os, shutil, subprocess, time

root = Path('/home/ubuntu/apps/coianime')
target = root / 'src/parser.js'
text = target.read_text()
helper = Path(__file__).with_name('source-metadata.cjs')
assert helper.is_file(), 'Upload the metadata helper next to this installer'
before = "arr.map((g) => ({ name: g.name || g.slug, slug: g.slug })).filter((g) => g.slug)"
after = "arr.map((g) => typeof g === 'string' ? ({name:g, slug:g.normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').replace(/[đĐ]/g,'d').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')}) : ({name:g.name || g.slug,slug:g.slug})).filter((g) => g.slug)"
if before in text:
    assert text.count(before) == 1
    text = text.replace(before, after)
else:
    assert after in text, 'Source parser has changed; inspect before patching'
anchor = '  // ── metadata HTML ──'
metadata = "  const metadata = require('./anime-metadata.cjs').extractMetadata(src, mv);\n"
if metadata not in text:
    assert text.count(anchor) == 1
    text = text.replace(anchor, metadata + anchor)
    assert text.count('    directors,\n    actors,') == 1
    text = text.replace('    directors,\n    actors,',
        '    year: metadata.year,\n    authors: metadata.authors,\n    metadataVersion: metadata.metadataVersion,\n    directors: directors.length ? directors : metadata.directors,\n    actors,')
backup = Path('/opt/mangahub/private-backups') / ('anime-parser-' + str(int(time.time())))
backup.mkdir(mode=0o700, parents=True)
shutil.copy2(target, backup / 'parser.js')
installed_helper = target.with_name('anime-metadata.cjs')
if installed_helper.exists():
    shutil.copy2(installed_helper, backup / installed_helper.name)
stat = target.stat()
staged = target.with_suffix('.next.js')
staged.write_text(text)
try:
    check = subprocess.run(['node', '--check', str(staged)], capture_output=True)
    assert check.returncode == 0
    check = subprocess.run(['node', '--check', str(helper)], capture_output=True)
    assert check.returncode == 0
    shutil.copyfile(helper, installed_helper)
    os.chown(installed_helper, stat.st_uid, stat.st_gid)
    os.chmod(installed_helper, stat.st_mode)
    os.chown(staged, stat.st_uid, stat.st_gid)
    os.chmod(staged, stat.st_mode)
    os.replace(staged, target)
    subprocess.run(['systemctl', 'restart', 'coianime-api.service'], check=True, capture_output=True)
except Exception:
    shutil.copy2(backup / 'parser.js', target)
    if (backup / installed_helper.name).exists():
        shutil.copy2(backup / installed_helper.name, installed_helper)
    subprocess.run(['systemctl', 'restart', 'coianime-api.service'], capture_output=True)
    raise
print(json.dumps({'string_genres_supported': True, 'release_year_and_credits_supported': True}))
