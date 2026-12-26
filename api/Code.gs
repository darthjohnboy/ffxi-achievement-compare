/**
 * FFXI Achievement Sync — public JSON API.
 *
 * Reads the "FFXI Achievement Sync" Google Form, validates each
 * submission's player key against Script Properties, keeps the latest
 * valid payload per player, strips keys out, and serves clean JSON.
 *
 * SETUP (see README_DEPLOY.md for the full steps):
 *   1. Paste this file into a project at script.google.com.
 *   2. In Project Settings > Script Properties, set one property per
 *      player:  KEY_Darthjohnboy, KEY_Stoutheart, KEY_Enz, KEY_Jessse,
 *      KEY_Sidd, KEY_Makenshi, KEY_Derk, KEY_Meeze, KEY_Rajatia
 *      (values come from John's private key list — never put them here).
 *   3. Deploy > New deployment > Web app. Execute as: Me.
 *      Who has access: Anyone. Copy the /exec URL into the site's
 *      app.js (API_URL constant at the top of the file).
 *
 * WHY IT IS FAST: the form grows by a row on every zone-change sync,
 * so reading every response on every page load gets slower forever
 * (70s+ executions were seen once the form passed 50 rows). Instead
 * the script remembers each player's latest payload in the script
 * cache and only reads responses newer than a stored watermark, so a
 * normal page load touches a handful of rows. When the cache is cold
 * (first run, or after ~6h idle) it does one full scan to rebuild.
 * If a cached payload ever goes missing, the watermark is discarded
 * and the next call rebuilds from a full scan — a player only ever
 * drops off the board until their next sync.
 * WHY JSONP: Apps Script web apps send no CORS headers, so a plain
 * fetch() from another origin is blocked by the browser even for a
 * simple GET. The working pattern is JSONP: the site loads this URL
 * in a <script> tag with ?callback=someFunction, and this script
 * answers with someFunction({...}). A plain request with no callback
 * still returns plain JSON (handy for testing in a browser).
 *
 * What it returns:
 *   { "players": { "Darthjohnboy": <sync payload>, ... },
 *     "updated_at": "2026-11-15T22:47:29Z" }
 * The payload is the sync JSON as posted by the helper (counts,
 * scalars, titles_by_content, title_points_groups, titles, flags).
 * The submitted Key is never included in the output.
 *
 * BATTLECOACH FIGHTS (added 2026-12-25): the same web app also
 * receives BattleCoach fight uploads and serves them to the
 * charts page (charts.html).
 *   POST {type:'battlecoach_fight', player, key, fight:{...}}
 *     Key checked against KEY_<player> exactly like syncs; the
 *     fight is stored as one JSON file per fight in the Drive
 *     folder "BattleCoach Fights" (created on first upload),
 *     newest 200 kept. Re-uploading the same fight is a no-op.
 *   GET ?fights=1        -> {fights:[{id,player,target,duration,
 *                            started,uploaded_at,total_dps}, ...]}
 *                            newest first (JSONP with &callback=)
 *   GET ?fight=<id>      -> {fight:{...}, meta:{...}}
 *   POST {type:'battlecoach_delete', player, key, id}
 *     Deletes (trashes) one fight. player is the ADMIN doing the
 *     deleting: ONLY Darthjohnboy and Stoutheart keys may delete,
 *     and they may delete ANY player's fight (bad-log cleanup);
 *     every other player is denied even for their own logs.
 *   Plain GET (no params) still returns the players JSON above.
 * First deploy of this version asks to authorize Drive access.
 */

var FORM_ID = '1oFK68D6n_kTSVLCo3uTunlsIs7r_w0YB84jMJYOh8Zo';

// The form's questions, matched by TITLE (Apps Script item IDs are not
// the same as the Forms API question IDs, but titles are unique here).
var FIELD_TITLES = {
  player: 'Player',
  server: 'Server',
  key: 'Key',
  payload: 'Payload',
  syncedAt: 'Synced At'
};

function doGet(e) {
  var callback = (e && e.parameter && e.parameter.callback) || '';
  var params = (e && e.parameter) || {};
  var result;
  if (params.fights) result = listFights();
  else if (params.fight) result = getFight(params.fight);
  else result = buildPlayersJson();
  var json = JSON.stringify(result);
  var out;
  if (callback) {
    // JSONP: only allow safe callback names (letters, digits, _ $ .).
    if (!/^[A-Za-z_$][A-Za-z0-9_$\.]*$/.test(callback)) {
      out = ContentService.createTextOutput('{"error":"bad callback"}')
        .setMimeType(ContentService.MimeType.JSON);
    } else {
      out = ContentService.createTextOutput(callback + '(' + json + ');')
        .setMimeType(ContentService.MimeType.JAVASCRIPT);
    }
  } else {
    out = ContentService.createTextOutput(json)
      .setMimeType(ContentService.MimeType.JSON);
  }
  return out;
}

// Cache keys for the remembered latest payload per player. CacheService
// values cap at 100KB; one sync payload is at most ~28KB, so one key
// per player fits. REMEMBERED_KEY lists which players are cached —
// if it is missing (or a listed payload is gone) the cache is cold
// and we rebuild from a full scan.
var REMEMBERED_KEY = 'REMEMBERED_PLAYERS';
var WATERMARK_KEY = 'LAST_SCAN_ISO';
var MAX_CACHE_TTL = 21600; // 6h, the CacheService maximum

function scriptCache() {
  try {
    return CacheService.getScriptCache();
  } catch (e) {
    return null;
  }
}

// Latest payloads remembered from earlier calls, plus whether the
// remembered set is intact. A missing marker or a missing payload
// means the cache went cold and the caller must do a full scan.
function loadRemembered() {
  var c = scriptCache();
  var out = { players: {}, intact: false };
  if (!c) return out;
  var marker = c.get(REMEMBERED_KEY);
  if (!marker) return out;
  var names;
  try {
    names = JSON.parse(marker);
  } catch (e) {
    return out;
  }
  for (var i = 0; i < names.length; i++) {
    var raw = c.get('LATEST_' + names[i]);
    if (!raw) return out;
    try {
      out.players[names[i]] = JSON.parse(raw);
    } catch (e) {
      return out;
    }
  }
  out.intact = true;
  return out;
}

// Remember every player's latest payload (also refreshes the TTL, so
// the cache stays warm as long as the site keeps getting loaded).
function rememberAll(players) {
  var c = scriptCache();
  if (!c) return;
  var names = [];
  for (var name in players) {
    names.push(name);
    c.put('LATEST_' + name, JSON.stringify(players[name]), MAX_CACHE_TTL);
  }
  c.put(REMEMBERED_KEY, JSON.stringify(names), MAX_CACHE_TTL);
}

function buildPlayersJson() {
  var props = PropertiesService.getScriptProperties();
  var form = FormApp.openById(FORM_ID);
  var remembered = loadRemembered();
  var players = remembered.players;
  var fullScan = !remembered.intact;
  var watermark = props.getProperty(WATERMARK_KEY);
  var responses;
  if (!fullScan && watermark) {
    var since = new Date(watermark);
    if (isNaN(since.getTime())) {
      fullScan = true;
    } else {
      responses = form.getResponses(since);
    }
  }
  if (fullScan) {
    players = {};
    responses = form.getResponses();
  }
  // Newest response seen (even for skipped rows) becomes the next
  // watermark, so a later call never re-reads these rows. It is only
  // stored after the loop, so a crash mid-loop re-processes the
  // remainder instead of skipping it.
  var newest = watermark;
  var latestAt = null;
  for (var i = 0; i < responses.length; i++) {
    var ts = responses[i].getTimestamp();
    var iso = toIso(ts);
    if (iso && (!newest || iso > newest)) newest = iso;
    var answers = readAnswers(responses[i]);
    if (!answers.player || !answers.payload) continue;

    // Key check: Script Property KEY_<PlayerName>. No key set for this
    // player, or a wrong key, means the submission is ignored.
    var expectedKey = props.getProperty('KEY_' + answers.player);
    if (!expectedKey || answers.key !== expectedKey) continue;

    var payload;
    try {
      payload = JSON.parse(answers.payload);
    } catch (err) {
      continue; // unparseable payload — ignore it
    }
    if (!payload || typeof payload !== 'object' || !payload.counts) continue;

    // Latest submission wins (responses arrive oldest-first).
    players[answers.player] = payload;
  }
  rememberAll(players);
  if (newest) props.setProperty(WATERMARK_KEY, newest);
  for (var name in players) {
    var stamp = players[name].synced_at;
    if (stamp) {
      var stampIso = toIso(stamp);
      if (stampIso && (!latestAt || stampIso > latestAt)) latestAt = stampIso;
    }
  }
  return { players: players, updated_at: latestAt };
}

// Map one form response's answers by question title.
function readAnswers(response) {
  var out = { player: '', server: '', key: '', payload: '', syncedAt: '' };
  var items = response.getItemResponses();
  for (var i = 0; i < items.length; i++) {
    var title = items[i].getItem().getTitle();
    var value = items[i].getResponse();
    if (typeof value !== 'string') value = '';
    if (title === FIELD_TITLES.player) out.player = value.trim();
    else if (title === FIELD_TITLES.server) out.server = value.trim();
    else if (title === FIELD_TITLES.key) out.key = value.trim();
    else if (title === FIELD_TITLES.payload) out.payload = value;
    else if (title === FIELD_TITLES.syncedAt) out.syncedAt = value.trim();
  }
  return out;
}

function toIso(value) {
  try {
    if (value instanceof Date) return value.toISOString();
    var d = new Date(value);
    return isNaN(d.getTime()) ? null : d.toISOString();
  } catch (err) {
    return null;
  }
}

/* ---------------- BattleCoach fights ---------------- */

var FIGHT_FOLDER = 'BattleCoach Fights';
var FIGHT_MAX_BYTES = 1500000;
var FIGHT_KEEP = 200;

function fightFolder(create) {
  var it = DriveApp.getFoldersByName(FIGHT_FOLDER);
  if (it.hasNext()) return it.next();
  return create ? DriveApp.createFolder(FIGHT_FOLDER) : null;
}

// One-time setup: run this manually from the Apps Script editor
// (select setupBattleCoachDrive, click Run) to trigger the Drive
// authorization prompt and create the "BattleCoach Fights" folder,
// so fight uploads don't fail on first POST. Safe to re-run.
function setupBattleCoachDrive() {
  var folder = fightFolder(true);
  Logger.log('BattleCoach Drive folder ready: ' + folder.getName() +
    ' (' + folder.getId() + ')');
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// POST a BattleCoach fight. Body:
// {type:'battlecoach_fight', player, key, fight:{...fight.json...}}
// The key is checked exactly like XIchecklist syncs and never stored.
function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) || '';
    if (!raw || raw.length > FIGHT_MAX_BYTES) {
      return jsonOut({ok: false, error: 'bad or oversized body'});
    }
    var body = JSON.parse(raw);
    if (body && body.type === 'battlecoach_delete') {
      return deleteFight(body);
    }
    if (!body || body.type !== 'battlecoach_fight') {
      return jsonOut({ok: false, error: 'unknown type'});
    }
    var player = String(body.player || '').trim();
    if (!/^[A-Za-z][A-Za-z0-9]{1,30}$/.test(player)) {
      return jsonOut({ok: false, error: 'bad player'});
    }
    var expectedKey = PropertiesService.getScriptProperties()
      .getProperty('KEY_' + player);
    if (!expectedKey || body.key !== expectedKey) {
      return jsonOut({ok: false, error: 'key rejected'});
    }
    var fight = body.fight;
    if (!fight || typeof fight !== 'object' ||
        !Array.isArray(fight.party)) {
      return jsonOut({ok: false, error: 'not a fight.json'});
    }
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      var folder = fightFolder(true);
      var started = Number(fight.started) || 0;
      var target = String(fight.target || 'Fight');
      var name = 'fight_' + started + '_' + player + '_' +
        target.replace(/[^A-Za-z0-9]+/g, '_') + '.json';
      var existing = folder.getFilesByName(name);
      if (existing.hasNext()) {
        return jsonOut({ok: true, duplicate: true,
                        id: existing.next().getId()});
      }
      var total = 0;
      for (var i = 0; i < fight.party.length; i++) {
        total += Number(fight.party[i].dealt) || 0;
      }
      var duration = Number(fight.duration) || 0;
      var meta = {
        player: player, target: target, duration: duration,
        category: String(fight.category || 'Other/EP').slice(0, 40),
        zone: String(fight.zone || '').slice(0, 60),
        // v1.10.6/7 HTMB/Ambuscade difficulty tag (VE/E/N/D/VD, '' = untagged)
        difficulty: ['VE','E','N','D','VD'].indexOf(
          String(fight.difficulty || '')) >= 0
          ? String(fight.difficulty) : '',
        started: started, uploaded_at: new Date().toISOString(),
        total_dps: duration > 0 ? Math.round(total / duration) : 0
      };
      // v1.9.1 job meta: uploader job (for character rows +
      // filter/sort by job) + compact party jobs list.
      var sj = (fight.self_job && typeof fight.self_job === 'object')
        ? fight.self_job : {};
      if (!sj.job && Array.isArray(fight.party)) {
        for (var pi = 0; pi < fight.party.length; pi++) {
          if (fight.party[pi].name === player && fight.party[pi].job) {
            sj = fight.party[pi]; break;
          }
        }
      }
      meta.job = String(sj.job || '').slice(0, 8);
      meta.sub_job = String(sj.sub_job || '').slice(0, 8);
      meta.job_level = Number(sj.job_level) || 0;
      meta.sub_job_level = Number(sj.sub_job_level) || 0;
      meta.party_jobs = [];
      var jobsSrc = (fight.jobs && typeof fight.jobs === 'object')
        ? fight.jobs : {};
      for (var jn in jobsSrc) {
        var ji = jobsSrc[jn] || {};
        if (ji.job) meta.party_jobs.push({
          name: String(jn).slice(0, 24),
          job: String(ji.job).slice(0, 8),
          sub_job: String(ji.sub_job || '').slice(0, 8),
          job_level: Number(ji.job_level) || 0,
          sub_job_level: Number(ji.sub_job_level) || 0});
      }
      if (!meta.party_jobs.length && Array.isArray(fight.party)) {
        for (var pj = 0; pj < fight.party.length; pj++) {
          var pp = fight.party[pj];
          if (pp && pp.job) meta.party_jobs.push({
            name: String(pp.name || '').slice(0, 24),
            job: String(pp.job).slice(0, 8),
            sub_job: String(pp.sub_job || '').slice(0, 8),
            job_level: Number(pp.job_level) || 0,
            sub_job_level: Number(pp.sub_job_level) || 0});
        }
      }
      if (fight.session && typeof fight.session === 'object') {
        meta.session = true;
        meta.kills = Number(fight.session.kills) || 0;
        meta.ep = Number(fight.session.ep) || 0;
        meta.ep_per_hour =
          Math.round(Number(fight.session.ep_per_hour) || 0);
        meta.kills_per_hour =
          Math.round(Number(fight.session.kills_per_hour) || 0);
        meta.downtime_pct =
          Math.round(Number(fight.session.downtime_pct) || 0);
      }
      var file = folder.createFile(name,
        JSON.stringify({meta: meta, fight: fight}),
        MimeType.PLAIN_TEXT);
      file.setDescription(JSON.stringify(meta));
      pruneFights(folder);
      return jsonOut({ok: true, id: file.getId()});
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return jsonOut({ok: false, error: String(err)});
  }
}

// Keep only the newest FIGHT_KEEP fights; older ones go to trash.
function pruneFights(folder) {
  var files = [];
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    files.push({file: f, created: f.getDateCreated().getTime()});
  }
  files.sort(function(a, b) { return b.created - a.created; });
  for (var i = FIGHT_KEEP; i < files.length; i++) {
    files[i].file.setTrashed(true);
  }
}

// Metadata for every stored fight, newest first. Meta lives in the
// file description so listing never parses fight bodies.
function listFights() {
  var folder = fightFolder(false);
  if (!folder) return {fights: []};
  var out = [];
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    var meta = {};
    try { meta = JSON.parse(f.getDescription() || '{}'); } catch (e) {}
    meta.id = f.getId();
    out.push(meta);
  }
  out.sort(function(a, b) {
    return String(b.uploaded_at || '').localeCompare(
      String(a.uploaded_at || ''));
  });
  return {fights: out.slice(0, 100)};
}

function getFight(id) {
  var folder = fightFolder(false);
  if (!folder || !/^[A-Za-z0-9_-]+$/.test(String(id || ''))) {
    return {error: 'no such fight'};
  }
  try {
    var file = DriveApp.getFileById(id);
    // Only serve files that actually live in the fights folder.
    var parents = file.getParents();
    var inFolder = false;
    while (parents.hasNext()) {
      if (parents.next().getId() === folder.getId()) inFolder = true;
    }
    if (!inFolder) return {error: 'no such fight'};
    return JSON.parse(file.getBlob().getDataAsString());
  } catch (err) {
    return {error: 'no such fight'};
  }
}

// Only these two admins may delete fights, but they may delete ANY
// player's fight. Everyone else is denied even with a valid key
// for their own logs.
var DELETE_ALLOWED = {Darthjohnboy: true, Stoutheart: true};

function deleteFight(body) {
  var player = String(body.player || '').trim();
  if (!DELETE_ALLOWED[player]) {
    return jsonOut({ok: false, error: 'delete not allowed for this player'});
  }
  var expectedKey = PropertiesService.getScriptProperties()
    .getProperty('KEY_' + player);
  if (!expectedKey || body.key !== expectedKey) {
    return jsonOut({ok: false, error: 'key rejected'});
  }
  var id = String(body.id || '');
  if (!/^[A-Za-z0-9_-]+$/.test(id)) {
    return jsonOut({ok: false, error: 'bad id'});
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var folder = fightFolder(false);
    if (!folder) return jsonOut({ok: false, error: 'no such fight'});
    var file;
    try { file = DriveApp.getFileById(id); }
    catch (err) { return jsonOut({ok: false, error: 'no such fight'}); }
    // Only files actually in the fights folder. Admins (whitelist +
    // key check above) may delete any player's fight in it.
    var parents = file.getParents(), inFolder = false;
    while (parents.hasNext()) {
      if (parents.next().getId() === folder.getId()) inFolder = true;
    }
    if (!inFolder) return jsonOut({ok: false, error: 'no such fight'});
    var meta = {};
    try { meta = JSON.parse(file.getDescription() || '{}'); } catch (e) {}
    file.setTrashed(true);
    return jsonOut({ok: true, deleted: id, owner: meta.player || null,
                    deleted_by: player});
  } finally {
    lock.releaseLock();
  }
}
