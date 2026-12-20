// Identifies SkillCorner files, converts them with in-browser DuckDB into
// the common format the viewer reads (frames, players, matches and events,
// one parquet table each; README "The common format"), and caches them in
// OPFS. The SQL that knows the provider lives beside this file:
// skillcorner-parser.sql (tracking + match) and skillcorner-events.sql.
// Design rules:
//  * files are identified by the content instead of filenames
//  * files do not leave the browser: File buffers go straight into DuckDB's
//    virtual FS via registerFileBuffer, the SQL reshapes them, and the
//    resulting parquet lands in OPFS (origin-private, on-device)
//  * the match id comes from INSIDE match.json

import * as duckdb from '@duckdb/duckdb-wasm';
import duckdbWasmUrl from '@duckdb/duckdb-wasm/dist/duckdb-eh.wasm?url';
import duckdbWorkerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';
import parserSQL from './skillcorner-parser.sql?raw';
import eventsSQL from './skillcorner-events.sql?raw';
import { isPoseLine, hasPose } from './pose-store.js';

// the common format's tables, one parquet file each in the cache
const TABLES = ['frames', 'players', 'matches', 'events'];

// a provider SQL file, run verbatim, statement by statement
async function runSQL(conn, sql) {
  for (const stmt of sql.replace(/--[^\n]*/g, '').split(';')) {
    if (!stmt.trim()) continue;
    await conn.query(stmt);
  }
}

// The app's root: one level above this file, both as served from the source
// (match/convert.js) and as built (assets/<chunk>.js). The step up is a
// variable on purpose: Vite rewrites a string literal inside
// new URL(..., import.meta.url) as an asset reference, and in the dev server
// the project root came out as an /@fs/<disk path> URL where the extensions
// are not served; a plain URL resolves at run time on any port.
const UP = '..';
const APP_ROOT = new URL(UP, import.meta.url).href.replace(/\/$/, '');

async function wasmUrlFor(url) {
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    if ((res.headers.get('content-type') || '').includes('application/wasm')) return url;
    return URL.createObjectURL(
      new Blob([await res.arrayBuffer()], { type: 'application/wasm' }));
  } catch {
    return url;
  }
}

export async function bootDuckDB() {
  const worker = new Worker(duckdbWorkerUrl);
  const db = new duckdb.AsyncDuckDB(new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING), worker);
  await db.instantiate(await wasmUrlFor(duckdbWasmUrl));
  const conn = await db.connect();
  await conn.query(`SET custom_extension_repository='${APP_ROOT}/duckdb-ext'`);
  return { db, conn, worker };
}

// ---------- content sniffing ----------
// match.json — ONE JSON object with home_team / players keys
// tracking   — NDJSON whose lines are objects with frame / ball_data keys
// pose       — the same lines at 25 fps with a `joints` field per player
//              (plain NDJSON here; the gzip and zip the files ship as are
//              opened by pose-store.js, which streams them)
// events     — CSV whose header row has event_type AND frame_start
//              (frame_start alone is not enough: phases_of_play.csv has it too)
const SNIFF_BYTES = 256 * 1024;
const MATCH_JSON_MAX = 32 * 1024 * 1024;

export function identify(bytes) {
  const head = new TextDecoder().decode(
    bytes.subarray(0, SNIFF_BYTES)).replace(/^﻿/, '');
  const trimmed = head.trimStart();
  if (trimmed.startsWith('{')) {
    // frames, an object per line: the first line with players says which
    // kind (a match's first frames are empty, nobody on the pitch yet)
    let frames = false;
    for (const line of trimmed.split('\n')) {
      let o;
      try { o = JSON.parse(line); } catch { break; }   // not one-object-per-line, or the head's cut-off last line
      if (!(o && typeof o === 'object' && 'frame' in o && 'ball_data' in o)) break;
      frames = true;
      if (Array.isArray(o.player_data) && o.player_data.length)
        return { kind: isPoseLine(o) ? 'pose' : 'tracking' };
    }
    if (frames) return { kind: 'tracking' };
    if (bytes.length <= MATCH_JSON_MAX) {
      try {
        const o = JSON.parse(new TextDecoder().decode(bytes));
        if (o && typeof o === 'object' && o.home_team && Array.isArray(o.players))
          return { kind: 'match', json: o };
      } catch { /* not valid JSON at all */ }
    }
    return { kind: null };
  }
  const header = trimmed.split('\n', 1)[0];
  if (header.includes(',')) {
    const cols = header.split(',').map(c => c.trim());
    if (cols.includes('event_type') && cols.includes('frame_start'))
      return { kind: 'events' };
  }
  return { kind: null };
}

async function cacheRoot() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('matches');
}

const mainThreadWritable = typeof FileSystemFileHandle !== 'undefined'
  && 'createWritable' in FileSystemFileHandle.prototype;
let opfsWorker = null;
function workerWrite(path, bytes) {
  if (!opfsWorker) {
    const src = `self.onmessage = async e => {
      const { path, bytes } = e.data;
      try {
        let dir = await navigator.storage.getDirectory();
        for (const seg of path.slice(0, -1))
          dir = await dir.getDirectoryHandle(seg, { create: true });
        const fh = await dir.getFileHandle(path[path.length - 1], { create: true });
        const h = await fh.createSyncAccessHandle();
        try { h.truncate(0); h.write(bytes); h.flush(); } finally { h.close(); }
        self.postMessage({ ok: true });
      } catch (err) {
        self.postMessage({ ok: false, err: String(err && err.message || err) });
      }
    };`;
    opfsWorker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  }
  return new Promise((resolve, reject) => {
    opfsWorker.onmessage = e => e.data.ok ? resolve() : reject(new Error('OPFS write: ' + e.data.err));
    opfsWorker.onerror = e => reject(new Error(e.message || 'OPFS worker error'));
    opfsWorker.postMessage({ path, bytes });
  });
}

async function writeFile(path, data) {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  if (!mainThreadWritable) return workerWrite(path, bytes);
  let dir = await navigator.storage.getDirectory();
  for (const seg of path.slice(0, -1))
    dir = await dir.getDirectoryHandle(seg, { create: true });
  const fh = await dir.getFileHandle(path[path.length - 1], { create: true });
  const w = await fh.createWritable();
  await w.write(bytes);
  await w.close();
}

export async function readCached(matchId, name) {
  try {
    const dir = await (await cacheRoot()).getDirectoryHandle(String(matchId));
    const file = await (await dir.getFileHandle(name)).getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch { return null; }
}

async function removeCachedFile(matchId, name) {
  try {
    const dir = await (await cacheRoot()).getDirectoryHandle(String(matchId));
    await dir.removeEntry(name);
  } catch { /* not there */ }
}

// The events table for the viewer: registers events.parquet in its DuckDB
// and returns true, or false when the match was cached without events. A
// match converted before events.parquet existed still holds the provider's
// raw events.csv: that is converted here, once, the table cached beside the
// others and the raw file removed, so the cache holds only the common format.
export async function ensureEvents(db, conn, matchId, onStep = () => {}) {
  const bytes = await readCached(matchId, 'events.parquet');
  if (bytes) { await db.registerFileBuffer('events.parquet', bytes); return true; }
  const csv = await readCached(matchId, 'events.csv');
  if (!csv) return false;
  onStep('converting the cached events into the common format (once)');
  const roster = await readCached(matchId, 'players.parquet');
  if (!roster) throw new Error(`players.parquet not in cache for match ${matchId}`);
  await db.registerFileBuffer('events.csv', csv);
  await db.registerFileBuffer('roster.parquet', roster);
  try {
    await conn.query(`CREATE TABLE players_t AS SELECT * FROM 'roster.parquet'`);
    await runSQL(conn, eventsSQL);
    // the table stays in DuckDB's file system for this page; a copy is cached
    await conn.query(`COPY (SELECT * FROM events_t) TO 'events.parquet' (FORMAT PARQUET)`);
  } finally {
    await conn.query('DROP TABLE IF EXISTS events_t');
    await conn.query('DROP TABLE IF EXISTS players_t');
    await db.dropFile('events.csv').catch(() => {});
    await db.dropFile('roster.parquet').catch(() => {});
  }
  await writeFile(['matches', String(matchId), 'events.parquet'],
                  await db.copyFileToBuffer('events.parquet'));
  await removeCachedFile(matchId, 'events.csv');
  return true;
}

export async function cachedMatches() {
  const out = [];
  try {
    const root = await cacheRoot();
    for await (const [id, handle] of root.entries()) {
      if (handle.kind !== 'directory') continue;
      try {
        const f = await (await handle.getFileHandle('meta.json')).getFile();
        const meta = JSON.parse(await f.text());
        meta.pose = await hasPose(id);          // converted body-pose data beside the parquet
        out.push(meta);
      } catch { /* half-written cache entry — ignore */ }
    }
  } catch { /* no cache yet, or no OPFS */ }
  return out.sort((a, b) => (b.cachedAt || 0) - (a.cachedAt || 0));
}

// the player ids of cached matches, Map(match id -> Set): from meta.json
// where a conversion wrote them, else from players.parquet (one DuckDB boot
// for all of them). A body-pose file names no match, so a file dropped on
// its own is matched to the cached match whose roster holds its players.
export async function rosterIdsOf(metas) {
  const out = new Map();
  const todo = [];
  for (const m of metas) {
    if (Array.isArray(m.pids) && m.pids.length) out.set(String(m.id), new Set(m.pids));
    else todo.push(m);
  }
  if (!todo.length) return out;
  const { db, conn, worker } = await bootDuckDB();
  try {
    for (const m of todo) {
      const bytes = await readCached(m.id, 'players.parquet');
      if (!bytes) continue;
      await db.registerFileBuffer('roster.parquet', bytes);
      const rows = (await conn.query(`SELECT player_id FROM 'roster.parquet'`)).toArray();
      out.set(String(m.id), new Set(rows.map(r => Number(r.player_id))));
      await db.dropFile('roster.parquet').catch(() => {});
    }
  } finally {
    await conn.close().catch(() => {});
    await db.terminate().catch(() => {});
    worker.terminate();
  }
  return out;
}

export async function deleteCached(matchId) {
  try {
    const root = await cacheRoot();
    await root.removeEntry(String(matchId), { recursive: true });
  } catch { /* already gone */ }
}

export async function convertMatch({ matchBytes, trackingBytes, eventsBytes }, onStep = () => {}) {
  if (!eventsBytes) throw new Error('events .csv is required (dynamic events)');
  const matchJson = identify(matchBytes).json;
  if (!matchJson) throw new Error('match.json did not parse');
  const matchId = String(matchJson.id ?? '');
  if (!/^[0-9]{1,12}$/.test(matchId))
    throw new Error(`match.json has no usable id (got ${JSON.stringify(matchJson.id)})`);

  onStep('starting DuckDB…');
  const { db, conn, worker } = await bootDuckDB();
  try {
    await db.registerFileBuffer('match.json', matchBytes);
    await db.registerFileBuffer('tracking.jsonl', trackingBytes);
    await db.registerFileBuffer('events.csv', eventsBytes);

    onStep('converting — parsing tracking…');
    await runSQL(conn, parserSQL);

    const stats = (await conn.query(
      `SELECT (SELECT count(*) FROM frames_t) AS nf,
              (SELECT count(*) FROM players_t) AS np`)).toArray()[0].toJSON();
    if (Number(stats.nf) < 1000)
      throw new Error(`tracking parsed to only ${stats.nf} rows — file truncated or not a full match?`);
    if (Number(stats.np) < 2)
      throw new Error('match.json has no players');

    // the events are the extra: a file this SQL cannot read (another
    // export's columns) costs the events, not the match
    onStep('converting — reading events…');
    let eventsOk = true;
    try { await runSQL(conn, eventsSQL); }
    catch (e) { eventsOk = false; console.warn('events not converted', e); onStep(`events not read (${e.message.split('\n')[0]}) — tracking only`); }
    const tables = TABLES.filter(t => t !== 'events' || eventsOk);

    onStep('writing parquet…');
    for (const t of tables)
      await conn.query(`COPY (SELECT * FROM ${t}_t) TO '${t}.parquet' (FORMAT PARQUET)`);

    onStep('caching on this device…');
    const meta = {
      id: matchId,
      home: matchJson.home_team?.short_name, away: matchJson.away_team?.short_name,
      homeAcr: matchJson.home_team?.acronym, awayAcr: matchJson.away_team?.acronym,
      hs: matchJson.home_team_score, as: matchJson.away_team_score,
      date: matchJson.date_time,
      pids: matchJson.players.map(p => Number(p.id)).filter(Number.isInteger),   // for matching a pose file dropped later
      cachedAt: Date.now(),
    };
    const base = ['matches', String(matchId)];
    for (const t of tables)
      await writeFile([...base, `${t}.parquet`], await db.copyFileToBuffer(`${t}.parquet`));
    await removeCachedFile(matchId, 'events.csv');   // a match first cached before events.parquet
    await writeFile([...base, 'meta.json'], JSON.stringify(meta));
    return meta;
  } finally {
    await conn.close().catch(() => {});
    await db.terminate().catch(() => {});
    worker.terminate();
  }
}
