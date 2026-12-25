// One-time, bounded migration of existing snapshots after installing the parser.
// No video or image downloads. Ordinary catalog requests keep using snapshots.
'use strict';
const path = require('node:path');
const { CoiAnimeSite } = require(path.resolve(process.argv[2] || process.cwd(), 'src/site.js'));
async function main() {
  const site = new CoiAnimeSite();
  let updated = 0, failed = 0;
  try {
    const movies = site.snapshots.list().filter(row => site.snapshots.get(row.slug)?.detail?.metadataVersion !== 1).slice(0, 200);
    for (const movie of movies) {
      try {
        const detail = await site._fetchMovieLive(movie.slug);
        if (detail.metadataVersion !== 1) throw new Error('Parser version mismatch');
        updated++;
      } catch {
        failed++;
        if (failed >= 3) break;
      }
      await new Promise(resolve => setTimeout(resolve, 800));
    }
  } finally {
    await site.close();
  }
  console.log(JSON.stringify({metadata_refresh_completed:true, updated, failed}));
}
main().catch(() => {console.error('Metadata refresh failed'); process.exitCode = 1;});
