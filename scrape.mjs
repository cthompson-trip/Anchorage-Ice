// Reads the Municipality of Anchorage winter-maintenance page and writes ice.json.
// No dependencies. Needs Node 18+ (built-in fetch).
//
//   node scrape.mjs                      fetch the live page, update ice.json
//   node scrape.mjs --html page.html     parse a saved copy instead (for tests)
//   node scrape.mjs --out other.json     write somewhere else
//
// Safety rule: if the page doesn't look the way we expect, exit with an error and
// leave the old ice.json alone. A failed run is better than publishing wrong numbers.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

export const SOURCE_URL = 'https://www.muni.org/departments/parks_and_recreation/winter_maintenance.php';
const HEARTBEAT_MS = 20 * 3600 * 1000; // rewrite at least daily so "checked" stays fresh

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' };
function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
function cellText(html) {
  return decode(
    html.replace(/<br\s*\/?>/gi, ' · ').replace(/<\/(p|div|li)>/gi, ' ').replace(/<[^>]*>/g, ''),
  ).replace(/\s+/g, ' ').replace(/(\s·)+\s*$/, '').replace(/^\s*·\s*/, '').trim();
}

// -> [{header:[...], rows:[[...], ...]}]  (first row of every table is treated as its header)
export function parseTables(html) {
  const out = [];
  for (const t of html.matchAll(/<table\b[\s\S]*?<\/table>/gi)) {
    const rows = [];
    for (const r of t[0].matchAll(/<tr\b[\s\S]*?<\/tr>/gi)) {
      const cells = [...r[0].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => cellText(c[1]));
      if (cells.length) rows.push(cells);
    }
    if (rows.length) out.push({ header: rows[0], rows: rows.slice(1) });
  }
  return out;
}

const norm = (s) => s.toLowerCase().replace(/[^a-z]/g, '');
function inches(s) {
  const m = /^(\d+(?:\.\d+)?)\s*(?:in|")/i.exec(s.trim());
  return m ? Number(m[1]) : null;
}

export function extract(html) {
  const tables = parseTables(html);
  const lakeTables = tables.filter((t) => norm(t.header[0]) === 'lake' && t.header.some((h) => norm(h) === 'icedepth'));
  const rinkTable = tables.find((t) => norm(t.header[0]) === 'rink');
  if (!lakeTables.length) throw new Error('No lake table found: the page layout may have changed.');
  if (!rinkTable) throw new Error('No rink table found: the page layout may have changed.');

  const lakeRow = (r) => {
    if (r.length < 3) throw new Error(`Unexpected lake row: ${JSON.stringify(r)}`);
    return { name: r[0], depth: r[1], depthIn: inches(r[1]), condition: r[2] };
  };
  const lakes = lakeTables[0].rows.map(lakeRow);
  const otherLakes = lakeTables.slice(1).flatMap((t) => t.rows.map(lakeRow));
  const rinks = rinkTable.rows.map((r) => {
    if (r.length < 2) throw new Error(`Unexpected rink row: ${JSON.stringify(r)}`);
    return { name: r[0], condition: r[1] };
  });

  // Sanity checks. Westchester Lagoon is the lake this feed exists for.
  if (!lakes.some((l) => /westchester/i.test(l.name))) throw new Error('Westchester Lagoon missing from the lake table.');
  if (lakes.length > 20 || rinks.length > 30) throw new Error('Tables look far too big.');
  for (const l of [...lakes, ...otherLakes]) {
    if (l.depthIn !== null && (l.depthIn < 0 || l.depthIn > 80)) throw new Error(`Implausible ice depth: ${l.depth}`);
  }
  if (rinks.some((r) => !r.name || !r.condition)) throw new Error('Empty rink name or condition.');
  return { lakes, otherLakes, rinks };
}

// Pure: builds the document to publish from the scraped tables and the previous file (if any).
export function buildDoc(scraped, previous, nowIso) {
  const same = previous && JSON.stringify([previous.lakes, previous.otherLakes, previous.rinks])
    === JSON.stringify([scraped.lakes, scraped.otherLakes, scraped.rinks]);
  return {
    v: 1,
    source: SOURCE_URL,
    checkedAt: nowIso,
    changedAt: same && previous.changedAt ? previous.changedAt : nowIso,
    lakes: scraped.lakes,
    otherLakes: scraped.otherLakes,
    rinks: scraped.rinks,
  };
}

// Should we write the file? Yes if content changed, or the last write is old (heartbeat).
export function shouldWrite(previous, doc) {
  if (!previous) return true;
  if (previous.changedAt !== doc.changedAt) return true;
  return Date.parse(doc.checkedAt) - Date.parse(previous.checkedAt) > HEARTBEAT_MS;
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const outPath = arg('--out', 'ice.json');
  const htmlPath = arg('--html', null);

  let html;
  if (htmlPath) html = readFileSync(htmlPath, 'utf8');
  else {
    const res = await fetch(SOURCE_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ice-feed; personal dashboard)', Accept: 'text/html' },
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`City page returned HTTP ${res.status}`);
    html = await res.text();
  }

  let previous = null;
  if (existsSync(outPath)) { try { previous = JSON.parse(readFileSync(outPath, 'utf8')); } catch { previous = null; } }
  const doc = buildDoc(extract(html), previous, new Date().toISOString());
  if (shouldWrite(previous, doc)) {
    writeFileSync(outPath, JSON.stringify(doc, null, 2) + '\n');
    console.log(`Wrote ${outPath}: ${doc.lakes.length} lakes, ${doc.rinks.length} rinks, changedAt ${doc.changedAt}`);
  } else console.log('No change; nothing written.');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
}
