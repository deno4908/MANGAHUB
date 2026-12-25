"""Fix genre arrays in the existing source application without replacing it."""
from pathlib import Path
import json, os, shutil, subprocess, time

root = Path('/home/ubuntu/apps/coianime')
target = root / 'src/parser.js'
text = target.read_text()
before = "arr.map((g) => ({ name: g.name || g.slug, slug: g.slug })).filter((g) => g.slug)"
after = "arr.map((g) => typeof g === 'string' ? ({name:g, slug:g.normalize('NFD').replace(/[\\u0300-\\u036f]/g,'').replace(/[đĐ]/g,'d').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')}) : ({name:g.name || g.slug,slug:g.slug})).filter((g) => g.slug)"
if before in text:
    assert text.count(before) == 1
    backup = Path('/opt/mangahub/private-backups') / ('anime-parser-' + str(int(time.time())))
    backup.mkdir(mode=0o700, parents=True)
    shutil.copy2(target, backup / 'parser.js')
    staged = target.with_suffix('.next.js')
    staged.write_text(text.replace(before, after))
    check = subprocess.run(['node', '--check', str(staged)], capture_output=True)
    assert check.returncode == 0
    stat = target.stat()
    os.chown(staged, stat.st_uid, stat.st_gid)
    os.chmod(staged, stat.st_mode)
    os.replace(staged, target)
    subprocess.run(['systemctl', 'restart', 'coianime-api.service'], check=True, capture_output=True)
else:
    assert after in text, 'Source parser has changed; inspect before patching'
print(json.dumps({'string_genres_supported': True}))
