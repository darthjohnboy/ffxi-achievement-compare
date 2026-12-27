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
 *
 * ASKBRUNO MAILBOX (added 2026-12-26): in-game //ask
 * questions + answers via the script cache. Needs Script
 * Property ASKBRUNO_TOKEN set (value held by Bruno + the
 * PC helper config, never in this file). See askQuestion.
 * CLAN BETA (2026-12-27): clan helpers hold NO master token.
 * They post questions with their own KEY_<player> and fetch
 * ONLY their own answers with player+key. Question fetch,
 * answer post and chat-send slots stay master-token only.
 * Per-player caps: max 3 pending, min 5s between questions,
 * max 20 questions/day for clan players (drafts count;
 * John's Darthjohnboy/Darksyn/Palisia exempt from daily cap).
 * Revoke a player by
 * deleting their KEY_<player> Script Property.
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
  else if (params.askpending) result = askPending();
  else if (params.ask) result = askGet(params.ask, params.token);
  else if (params.askanswer) result =
    askGetAnswer(params.askanswer, params.token,
                 params.player, params.key);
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
    if (body && body.type === 'askbruno_question') {
      return askQuestion(body);
    }
    if (body && body.type === 'askbruno_answer') {
      return askAnswer(body);
    }
    if (body && body.type === 'askbruno_get_answer') {
      // Clan answer fetch: player+key in the POST body so the
      // key never rides in a URL. Own answers only.
      return jsonOut(askGetAnswer(body.id, '', body.player,
                                  body.key));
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

// ---- AskXI mailbox (legacy askbruno_* protocol) ----
// In-game //ask questions land here; the wake hook polls
// ?askpending=1 (ids only, no content), fetches the question
// with the mailbox token, and POSTs the answer back.
//   POST {type:'askbruno_question', player, key, id, question,
//         assistant, job, zone, target}  key checked like syncs
//   POST {type:'askbruno_answer', token, id, answer}
//        MASTER TOKEN ONLY (posting answers / chat slots)
//   POST {type:'askbruno_get_answer', player, key, id}
//        clan fetch: own answer only, key checked
//   GET ?askpending=1          -> {pending:[{id,player,at}]}
//   GET ?ask=<id>&token=...    -> {ok, question:{...}}
//        MASTER TOKEN ONLY (clan keys cannot fetch questions)
//   GET ?askanswer=<id>&token=...            owner fetch
//   GET ?askanswer=<id>&player=..&key=..     clan own fetch
// Chat-send slots (id 'chattell-<player>') are master-token
// only in both directions: clan keys can never read, post
// or ack them. Token: Script Property ASKBRUNO_TOKEN (never
// in this file). Storage is the script cache (6h TTL): a
// mailbox, not an archive.
// Clan caps per player (drafts count as questions):
//   max 3 pending unanswered, min 5s between questions,
//   max 20 questions per day. John's own characters
//   (Darthjohnboy/Darksyn/Palisia) are exempt from the
//   daily cap only. Revoke: delete KEY_<player>.
var ASK_TTL = 21600;
var ASK_MAX_PENDING = 3;
var ASK_MIN_INTERVAL_MS = 5000;
var ASK_DAILY_CAP = 20;
var ASK_DAILY_EXEMPT = {
  Darthjohnboy: true, Darksyn: true, Palisia: true
};

function askTokenOk(token) {
  var expected = PropertiesService.getScriptProperties()
    .getProperty('ASKBRUNO_TOKEN');
  return !!expected && !!token && String(token) === expected;
}

function askPlayerKeyOk(player, key) {
  player = String(player || '').trim();
  if (!/^[A-Za-z][A-Za-z0-9]{1,30}$/.test(player)) return false;
  var expected = PropertiesService.getScriptProperties()
    .getProperty('KEY_' + player);
  return !!expected && !!key && String(key) === expected;
}

function askPendingIds(c) {
  try {
    var ids = JSON.parse(c.get('ASK_PENDING') || '[]');
    return Array.isArray(ids) ? ids : [];
  } catch (e) { return []; }
}

function askQuestion(body) {
  var player = String(body.player || '').trim();
  if (!/^[A-Za-z][A-Za-z0-9]{1,30}$/.test(player)) {
    return jsonOut({ok: false, error: 'bad player'});
  }
  var expectedKey = PropertiesService.getScriptProperties()
    .getProperty('KEY_' + player);
  if (!expectedKey || body.key !== expectedKey) {
    return jsonOut({ok: false, error: 'key rejected'});
  }
  var id = String(body.id || '');
  if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) {
    return jsonOut({ok: false, error: 'bad id'});
  }
  var question = String(body.question || '').trim().slice(0, 500);
  if (!question) return jsonOut({ok: false, error: 'empty question'});
  var c = scriptCache();
  if (!c) return jsonOut({ok: false, error: 'cache unavailable'});
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    // Duplicate re-post of the same id is a no-op success and
    // does not count against the caps.
    if (c.get('ASK_Q_' + id)) return jsonOut({ok: true, id: id,
                                              duplicate: true});
    // Per-player caps. Pending = unanswered questions of this
    // player in the pending list. Rate state lives in Script
    // Properties (ASK_RATE_<player> = day|count|lastMs) so the
    // daily cap survives cache expiry; one small write per
    // accepted question, clan scale only.
    var pendingIds = askPendingIds(c);
    var mine = 0;
    for (var pi = 0; pi < pendingIds.length; pi++) {
      if (c.get('ASK_A_' + pendingIds[pi])) continue;
      var praw = c.get('ASK_Q_' + pendingIds[pi]);
      if (!praw) continue;
      try {
        if (JSON.parse(praw).player === player) mine++;
      } catch (e) {}
    }
    if (mine >= ASK_MAX_PENDING) {
      return jsonOut({ok: false, error: 'too many pending ' +
        'questions (max ' + ASK_MAX_PENDING +
        ') - wait for the answer'});
    }
    var props = PropertiesService.getScriptProperties();
    var today = new Date().toISOString().slice(0, 10);
    var rate = String(props.getProperty('ASK_RATE_' + player) || '')
      .split('|');
    var count = rate[0] === today ? (Number(rate[1]) || 0) : 0;
    var lastMs = Number(rate[2]) || 0;
    var nowMs = Date.now();
    if (nowMs - lastMs < ASK_MIN_INTERVAL_MS) {
      return jsonOut({ok: false, error: 'slow down - one ' +
        'question every ' + (ASK_MIN_INTERVAL_MS / 1000) +
        ' seconds'});
    }
    if (!ASK_DAILY_EXEMPT[player] && count >= ASK_DAILY_CAP) {
      return jsonOut({ok: false, error: 'daily AskXI cap ' +
        'reached (' + ASK_DAILY_CAP + '/day) - try tomorrow'});
    }
    props.setProperty('ASK_RATE_' + player,
      today + '|' + (count + 1) + '|' + nowMs);
    var assistant = String(body.assistant || 'XI');
    if (!/^[A-Za-z]{2,16}$/.test(assistant)) assistant = 'XI';
    var entry = {
      id: id, player: player, assistant: assistant,
      question: question,
      job: String(body.job || '').slice(0, 24),
      zone: String(body.zone || '').slice(0, 60),
      target: String(body.target || '').slice(0, 60),
      at: new Date().toISOString()
    };
    c.put('ASK_Q_' + id, JSON.stringify(entry), ASK_TTL);
    var ids = askPendingIds(c).filter(function(x) { return x !== id; });
    ids.push(id);
    if (ids.length > 100) ids = ids.slice(ids.length - 100);
    c.put('ASK_PENDING', JSON.stringify(ids), ASK_TTL);
    return jsonOut({ok: true, id: id});
  } finally {
    lock.releaseLock();
  }
}

function askAnswer(body) {
  if (!askTokenOk(body.token)) {
    return jsonOut({ok: false, error: 'token rejected'});
  }
  var id = String(body.id || '');
  if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) {
    return jsonOut({ok: false, error: 'bad id'});
  }
  // FFXI chat is Shift-JIS: keep the answer plain ASCII.
  var answer = String(body.answer || '')
    .replace(/[^\x20-\x7E\n]/g, '?').trim().slice(0, 2000);
  if (!answer) return jsonOut({ok: false, error: 'empty answer'});
  var c = scriptCache();
  if (!c) return jsonOut({ok: false, error: 'cache unavailable'});
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    c.put('ASK_A_' + id, answer, ASK_TTL);
    // Stamp the owning player (from the question) so clan
    // player+key fetches can prove ownership. Chat-send
    // slots have no question, hence no owner, hence clan
    // keys can never read them.
    var qraw = c.get('ASK_Q_' + id);
    if (qraw) {
      try {
        var owner = JSON.parse(qraw).player;
        if (owner) c.put('ASK_AOWNER_' + id, String(owner),
                         ASK_TTL);
      } catch (e) {}
    }
    var ids = askPendingIds(c).filter(function(x) { return x !== id; });
    c.put('ASK_PENDING', JSON.stringify(ids), ASK_TTL);
    return jsonOut({ok: true, id: id});
  } finally {
    lock.releaseLock();
  }
}

function askPending() {
  var c = scriptCache();
  if (!c) return {pending: []};
  var out = [];
  var ids = askPendingIds(c);
  for (var i = 0; i < ids.length; i++) {
    if (c.get('ASK_A_' + ids[i])) continue;
    var raw = c.get('ASK_Q_' + ids[i]);
    if (!raw) continue;
    try {
      var q = JSON.parse(raw);
      out.push({id: q.id, player: q.player,
        assistant: q.assistant || 'XI', at: q.at});
    } catch (e) {}
  }
  return {pending: out};
}

function askGet(id, token) {
  if (!askTokenOk(token)) return {ok: false, error: 'token rejected'};
  if (!/^[A-Za-z0-9-]{8,80}$/.test(String(id || ''))) {
    return {ok: false, error: 'bad id'};
  }
  var c = scriptCache();
  var raw = c && c.get('ASK_Q_' + id);
  if (!raw) return {ok: false, error: 'no such question'};
  try { return {ok: true, question: JSON.parse(raw)}; }
  catch (e) { return {ok: false, error: 'no such question'}; }
}

function askGetAnswer(id, token, player, key) {
  id = String(id || '');
  // Chat-send slots: master token only, no exceptions.
  var isChatSlot = id.indexOf('chattell-') === 0;
  if (!askTokenOk(token)) {
    // Clan path: valid player key AND the answer belongs to
    // that player. Anything else is denied without revealing
    // whether an answer exists.
    if (isChatSlot || !askPlayerKeyOk(player, key)) {
      return {ok: false, error: 'key rejected'};
    }
    var cc = scriptCache();
    var owner = cc && cc.get('ASK_AOWNER_' + id);
    if (!owner) {
      // No owner stamp: either still pending, expired, or not
      // a clan-readable answer. If the question itself is
      // theirs and unanswered, say pending; else deny.
      var qraw = cc && cc.get('ASK_Q_' + id);
      if (qraw) {
        try {
          if (JSON.parse(qraw).player ===
              String(player).trim()) {
            return {ok: false, error: 'pending'};
          }
        } catch (e) {}
      }
      return {ok: false, error: 'key rejected'};
    }
    if (owner !== String(player).trim()) {
      return {ok: false, error: 'key rejected'};
    }
  }
  if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) {
    return {ok: false, error: 'bad id'};
  }
  var c = scriptCache();
  var answer = c && c.get('ASK_A_' + id);
  if (!answer) return {ok: false, error: 'pending'};
  return {ok: true, answer: answer};
}
