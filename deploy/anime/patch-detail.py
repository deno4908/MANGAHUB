"""Apply the detail latency fixes to one loopback provider's src directory.

Run as the provider owner, then restart its service. No credentials or data files
are read. Matches the two existing provider layouts and fails on unknown code.
"""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile


def replace_once(text, old, new):
    if text.count(new) == 1:
        return text
    if text.count(old) != 1:
        raise ValueError("Provider has changed. Inspect before updating.")
    return text.replace(old, new, 1)


def changes(root):
    snapshot, site, server = [root / name for name in ('snapshot.js', 'site.js', 'server.js')]
    store = snapshot.read_text(encoding='utf8')
    # List/stats retain their normal full rescan for discovering new releases.
    # Recheck only this slug against the timer's writes, never discard dirty data.
    store = replace_once(store,
        '    if (Date.now() - this._lastScan > 30000) { try { this.reindex(); } catch (_) { /* ignore */ } }',
        """    const current = this.cache.get(slug);
    if (current && !this._dirty.has(slug)) {
      this._detailChecks ??= new WeakMap();
      const now = Date.now();
      if (now - (this._detailChecks.get(current) || this._lastScan) > 30000) {
        const disk = this._loadJson(this._file(slug), null);
        if (disk && disk.slug === slug && String(disk.updatedAt || '') > String(current.updatedAt || '')) {
          if (current.playlists) disk.playlists ||= {};
          this.cache.set(slug, disk);
          this.index[slug] = this._indexEntry(slug, disk);
        }
        this._detailChecks.set(this.cache.get(slug), now);
      }
    }""")
    # Unchanged files need not be read/parsed again by list and stats either.
    store = replace_once(store, '      const data = this._loadJson(path.join(this.dir, f), null);',
        """      const file = path.join(this.dir, f);
      this._scanStamps ??= new Map();
      let stat;
      try { stat = fs.statSync(file); } catch (_) { continue; }
      const stamp = [stat.ino, stat.mtimeMs, stat.size].join(':');
      if (this._scanStamps.get(f) === stamp) continue;
      const data = this._loadJson(file, null);
      if (data && data.slug) this._scanStamps.set(f, stamp);""")
    service = site.read_text(encoding='utf8')
    result = {snapshot: store}
    if 'async _fetchWatchLive(slug)' in service:
        endpoint = server.read_text(encoding='utf8')
        result[server] = replace_once(endpoint,
            "variant: q.get('variant') || null });",
            "variant: q.get('variant') || null, warm: q.get('warm') !== '0' });")
        start = service.index('async _fetchWatchLive(slug)')
        anchor = "this.client.getText(url, { headers: { Accept: 'application/json, */*' }"
    else:
        start = service.index('async _fetchMovieLive(slug)')
        anchor = "this.client.request(url, { headers: { Accept: 'text/html,application/xhtml+xml' }"
    end = service.index('\n  }', start)
    # At most two attempts on the primary source inside the gateway's 13s budget.
    method = replace_once(service[start:end], anchor, anchor + ', timeout: 5000, retries: 1')
    result[site] = service[:start] + method + service[end:]
    return result


def install(root):
    staged = {}
    try:
        for file, content in changes(root).items():
            if content == file.read_text(encoding='utf8'):
                continue
            with tempfile.NamedTemporaryFile(dir=root, suffix='.js', delete=False) as tmp:
                staged[file] = Path(tmp.name)
                tmp.write(content.encode('utf8'))
            staged[file].chmod(file.stat().st_mode & 0o777)
            subprocess.run(['node', '--check', str(staged[file])], check=True)
        for file, temp in staged.items():
            os.replace(temp, file)
    finally:
        for temp in staged.values():
            temp.unlink(missing_ok=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('src', type=Path)
    install(parser.parse_args().src)
