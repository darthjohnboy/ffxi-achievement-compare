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
 *     newest 200 kept (max 50 per player, so one key cannot
 *     prune everyone else). Re-uploading the same fight is a
 *     no-op. Uploads are validated reject-not-coerce (duration
 *     10-7200s, started within +/-7 days, party <=18 including
 *     the uploader, category/job/difficulty allowlists, numeric
 *     fields must be numbers within sane caps) and capped at
 *     30 accepted uploads/player/day (BC_RATE_<player>).
 *     20 failed key attempts/hour locks uploads (BC_FAIL_) and
 *     deletes (BC_DELFAIL_) separately.
 *   GET ?fights=1        -> {fights:[{id,player,target,duration,
 *                            started,uploaded_at,total_dps}, ...]}
 *                            newest first (JSONP with &callback=).
 *                            Returns EVERYTHING retention keeps:
 *                            newest 200 overall, max 50/player
 *                            (the old list silently truncated to
 *                            100, hiding retained fights 101-200).
 *                            The list is cached in CacheService
 *                            for 60s, chunked under the 100KB
 *                            per-value limit (a full 200-fight
 *                            meta list is ~200-400KB), and
 *                            invalidated on every accepted
 *                            upload and delete (generation counter
 *                            BC_FIGHTS_GEN + cache removal), so a
 *                            new/deleted fight shows at once;
 *                            60s TTL only bounds staleness if an
 *                            invalidation is ever missed.
 *   GET ?fight=<id>      -> {fight:{...}, meta:{...}}
 *   POST {type:'battlecoach_delete', player, key, id}
 *     Deletes (trashes) one fight. player is the ADMIN doing the
 *     deleting: ONLY Darthjohnboy and Stoutheart may delete, and
 *     they may delete ANY player's fight (bad-log cleanup);
 *     every other player is denied even for their own logs.
 *     key must be the SEPARATE delete key from Script Property
 *     DELETE_KEY_<player> (a new value, different from the
 *     upload KEY_<player> -- see deleteFight for migration).
 *     Add DELETE_KEY_Darthjohnboy + DELETE_KEY_Stoutheart
 *     BEFORE deploying this version or delete stays disabled.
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
 *
 * AUTH / BLAST RADIUS (P1 hardening): player KEYS are
 * POST-body only -- no GET handler accepts a key any more
 * (the old GET ?askanswer=<id>&player=..&key=.. clan fetch
 * is gone; clan helpers already POST askbruno_get_answer).
 * ?askpending=1 without the master token returns ONLY
 * {pending_count:N} (no ids/players/times to scrape); with
 * the token it returns the full pending list the wake hook
 * needs. The master TOKEN is still accepted on GET for
 * ?askpending / ?ask / ?askanswer during transition ONLY,
 * because the VM wake hook, its worker prompt and the owner
 * PC helper already call those URLs; POST equivalents
 * (askbruno_pending / askbruno_get_question, token in body)
 * exist so each caller can move off URL tokens, after which
 * GET token acceptance can be dropped in a later version.
 * JSONP callbacks are honoured only on the public endpoints
 * (players/fights/fight), never on ask* responses.
 * TRANSITION ORDER: update the wake hook FIRST to send the
 * token on ?askpending=1 (the old receiver ignores the extra
 * parameter and still returns the list, so the new hook works
 * against both versions), THEN paste+redeploy this receiver.
 * Redeploying this receiver first leaves the old hook seeing
 * only pending_count, so it never wakes: questions sit in the
 * mailbox (6h TTL, nothing lost or marked seen) until the
 * hook is updated, then they wake normally.
 *
 * FUTURE: SPLIT ASKXI INTO ITS OWN DEPLOYMENT. Today sync,
 * BattleCoach and the AskXI mailbox share one Apps Script
 * project: one execution quota, one script cache, one lock,
 * one set of Script Properties, one /exec URL. A public-endpoint
 * abuse/quota event (fights list, uploads) can therefore
 * starve the private mailbox, and rotating the mailbox token
 * or redeploying for BattleCoach touches AskXI too. The fix
 * is a second Apps Script project containing ONLY the ask*
 * handlers (own ASKBRUNO_TOKEN + KEY_<player> properties, own
 * cache/lock/quota, execute-as-me, anyone-access), with the
 * hook URL, worker prompt and helper receiver_url pointed at
 * it; keep the ask* handlers here during overlap, then delete
 * them from this file once every helper has moved. Not done
 * yet because it needs a new deployment + config change on
 * every clan helper; this header is the plan of record.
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
  // Public endpoints (JSONP allowed): players, fights, fight.
  // AskXI endpoints: plain JSON only, master token required
  // for anything beyond a pending COUNT. Player keys are
  // never accepted on GET (POST body only) -- a key in a URL
  // lands in logs/history; clan answer fetch is the POST
  // askbruno_get_answer type. GET token acceptance here is
  // transition-only (wake hook / worker / owner helper);
  // POST equivalents exist for askpending + question fetch.
  var isAsk = !!(params.askpending || params.ask ||
                 params.askanswer);
  if (params.fights) result = listFights();
  else if (params.fight) result = getFight(params.fight);
  else if (params.askpending) result = askPending(params.token);
  else if (params.ask) result = askGet(params.ask, params.token);
  else if (params.askanswer) result =
    // Token only: params.key / params.player are ignored on
    // GET, so a leaked-in-URL player key fetches nothing.
    askGetAnswer(params.askanswer, params.token, '', '');
  else result = buildPlayersJson();
  if (isAsk) callback = ''; // never JSONP an ask* response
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
var FIGHT_KEEP = 200;           // global retention cap
var FIGHT_KEEP_PER_PLAYER = 50; // fairness cap within the global cap
var BC_UPLOAD_DAILY_CAP = 30;   // accepted uploads / player / UTC day
var BC_FAIL_MAX = 20;           // failed-key attempts before lockout
var BC_FAIL_WINDOW_MS = 3600000; // ...within one hour (per scope)

// Upload validation is REJECT-NOT-COERCE: a field of the wrong
// type or outside its sane range rejects the whole upload.
// Nothing is Number()/String()-coerced into acceptance, because
// coerced values are exactly how a forged fight (1s duration,
// string "damage" carrying markup) used to reach the public
// charts. This applies to NEW uploads only: listFights/getFight
// stay tolerant so fights already stored keep listing/rendering.
var BC_CATEGORIES = {
  'Ambuscade': true, 'Dynamis Divergence': true,
  // Canonical client spelling is 'Geas Fete'; 'GeasFete' is
  // accepted as the same category for older/manual payloads.
  'Geas Fete': true, 'GeasFete': true,
  'High Tier BF': true, 'Limbus': true, 'Master Trials': true,
  'Odyssey': true, 'Omen': true, 'Sortie': true,
  'Exemplar': true, 'Other': true
};
var BC_DIFFICULTIES = {'': true, 'VE': true, 'E': true,
  'N': true, 'D': true, 'VD': true};
var BC_JOBS = {
  WAR: true, MNK: true, WHM: true, BLM: true, RDM: true,
  THF: true, PLD: true, DRK: true, BST: true, BRD: true,
  RNG: true, SAM: true, NIN: true, DRG: true, SMN: true,
  BLU: true, COR: true, PUP: true, DNC: true, SCH: true,
  GEO: true, RUN: true
};
// Keys that must hold JSON numbers wherever they appear in a
// fight (deep scan). A string in any of these is rejected, not
// coerced. 'at'/'deaths' are excluded: deaths[].at is a string
// and fight.deaths is an array; both are checked in context.
var BC_NUMERIC_KEYS = {
  version: true, duration: true, started: true,
  sample_secs: true, dealt: true, taken: true, healed: true,
  sc_damage: true, sc_count: true, active_secs: true,
  job_level: true, sub_job_level: true, kills: true, ep: true,
  ep_per_hour: true, kills_per_hour: true, downtime_secs: true,
  downtime_pct: true, longest_gap_secs: true,
  top_mob_kills: true, hpp: true, dmg: true, sc: true,
  tp: true, interval: true, amt: true, count: true,
  total: true, max: true, avg_dmg: true, avg_tp: true,
  dmg_per_1000tp: true, held_2000: true, misses: true, hits: true,
  avg_interval: true
};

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

/* ---- failed-key throttling (upload + delete scopes) ----
 * BC_FAIL_<player> (uploads) and BC_DELFAIL_<player> (deletes)
 * hold "windowStartMs|count". BC_FAIL_MAX failures inside one
 * hour locks that scope for the rest of the window, even for
 * the correct key; a success clears the counter. Scopes are
 * separate so upload guessing cannot lock out deletes (or the
 * reverse). Counters are only written for players who actually
 * have a key configured, so random names cannot spam Script
 * Properties. AskXI auth is deliberately untouched. */
function bcFailProp(scope, player) {
  return (scope === 'delete' ? 'BC_DELFAIL_' : 'BC_FAIL_') + player;
}

function bcKeyLocked(scope, player) {
  var raw = PropertiesService.getScriptProperties()
    .getProperty(bcFailProp(scope, player));
  if (!raw) return false;
  var parts = String(raw).split('|');
  var start = Number(parts[0]) || 0;
  var count = Number(parts[1]) || 0;
  return count >= BC_FAIL_MAX &&
    (Date.now() - start) < BC_FAIL_WINDOW_MS;
}

function bcRecordKeyFail(scope, player) {
  var props = PropertiesService.getScriptProperties();
  var name = bcFailProp(scope, player);
  var parts = String(props.getProperty(name) || '').split('|');
  var start = Number(parts[0]) || 0;
  var count = Number(parts[1]) || 0;
  var now = Date.now();
  if (!start || (now - start) >= BC_FAIL_WINDOW_MS) {
    start = now;
    count = 0;
  }
  props.setProperty(name, start + '|' + (count + 1));
}

function bcClearKeyFails(scope, player) {
  var props = PropertiesService.getScriptProperties();
  var name = bcFailProp(scope, player);
  if (props.getProperty(name)) props.deleteProperty(name);
}

/* ---- upload validation helpers ---- */
function bcNum(v, min, max, integer) {
  return typeof v === 'number' && isFinite(v) &&
    v >= min && v <= max &&
    (!integer || Math.floor(v) === v);
}

function bcStr(v, minLen, maxLen) {
  return typeof v === 'string' && v.length >= minLen &&
    v.length <= maxLen && !/[<>\x00-\x1F\x7F]/.test(v);
}

// Deep scan: any known numeric key holding a non-number (the
// classic string-with-markup payload) rejects the upload.
function bcNumericKeysOk(node, depth) {
  if (!node || typeof node !== 'object') return true;
  if (depth > 12) return false;
  var i, k;
  if (Array.isArray(node)) {
    for (i = 0; i < node.length; i++) {
      if (!bcNumericKeysOk(node[i], depth + 1)) return false;
    }
    return true;
  }
  for (k in node) {
    if (BC_NUMERIC_KEYS[k] && (k === 'interval' ? node[k] !== null : true) &&
        (typeof node[k] !== 'number' || !isFinite(node[k]))) {
      return false;
    }
    if (!bcNumericKeysOk(node[k], depth + 1)) return false;
  }
  return true;
}

// Parse-stat blocks are counters only: numbers/booleans in
// nested objects, never strings.
function bcParseOk(node, depth, budget) {
  if (typeof node === 'number') return isFinite(node);
  if (typeof node === 'boolean' || node === null) return true;
  if (!node || typeof node !== 'object' || depth > 6) return false;
  if (--budget.n < 0) return false;
  for (var k in node) {
    if (k.length > 60 || /[<>\x00-\x1F\x7F]/.test(k)) return false;
    if (!bcParseOk(node[k], depth + 1, budget)) return false;
  }
  return true;
}

function bcJobInfoOk(info, jobRequired) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) {
    return false;
  }
  var job = info.job === undefined ? '' : info.job;
  var sub = info.sub_job === undefined ? '' : info.sub_job;
  if (typeof job !== 'string' || typeof sub !== 'string') {
    return false;
  }
  if (jobRequired ? !BC_JOBS[job] : (job !== '' && !BC_JOBS[job])) {
    return false;
  }
  if (sub !== '' && !BC_JOBS[sub]) return false;
  if (info.job_level !== undefined &&
      !bcNum(info.job_level, 0, 99, true)) return false;
  if (info.sub_job_level !== undefined &&
      !bcNum(info.sub_job_level, 0, 99, true)) return false;
  return true;
}

function bcBuffMapOk(map, nested) {
  if (map === undefined) return true;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    return false;
  }
  var n = 0;
  for (var k in map) {
    if (++n > 64 || !bcStr(k, 1, 60)) return false;
    if (nested) {
      if (!bcBuffMapOk(map[k], false)) return false;
    } else if (!bcNum(map[k], 0, 7200, false)) {
      return false;
    }
  }
  return true;
}

// Returns an error string, or null when the fight is valid.
// Ranges are generous for real alliance content (a 2h Dynamis
// run, ~100k DPS for one player) and still far below forged
// leaderboard numbers.
function validateFight(fight, player) {
  if (!fight || typeof fight !== 'object' ||
      Array.isArray(fight)) {
    return 'not a fight.json';
  }
  if (!bcNumericKeysOk(fight, 0)) {
    return 'numeric field has wrong type';
  }
  if (fight.version !== undefined &&
      !bcNum(fight.version, 1, 10, true)) {
    return 'bad version';
  }
  // Duration: a real uploaded fight is 10s..2h. The client's
  // own auto-upload floor is higher; 10s leaves //coach upload
  // force-uploads of short kills working.
  if (!bcNum(fight.duration, 10, 7200, true)) {
    return 'duration out of range (10-7200s)';
  }
  var dur = fight.duration;
  // Started: epoch seconds within +/-7 days of receipt. This
  // bounds backdated/future-dated forgeries; a queue stuck
  // offline longer than a week must be re-recorded, by design.
  var nowSec = Math.floor(Date.now() / 1000);
  if (!bcNum(fight.started, nowSec - 604800, nowSec + 604800,
             true)) {
    return 'started out of range (+/-7 days)';
  }
  if (fight.sample_secs !== undefined &&
      !bcNum(fight.sample_secs, 0, 7200, false)) {
    return 'bad sample_secs';
  }
  if (typeof fight.category !== 'string' ||
      !BC_CATEGORIES[fight.category]) {
    return 'unknown category';
  }
  if (typeof fight.difficulty !== 'string' ||
      !BC_DIFFICULTIES[fight.difficulty]) {
    return 'unknown difficulty';
  }
  if (!bcStr(fight.target, 1, 80)) return 'bad target';
  if (fight.zone !== undefined && !bcStr(fight.zone, 0, 80)) {
    return 'bad zone';
  }
  if (fight.boss_name !== undefined &&
      !bcStr(fight.boss_name, 0, 80)) {
    return 'bad boss_name';
  }
  // The stamped uploader, when present, must be the key owner.
  if (fight.uploader !== undefined && fight.uploader !== '' &&
      fight.uploader !== player) {
    return 'uploader does not match player';
  }
  if (!Array.isArray(fight.party) || fight.party.length < 1 ||
      fight.party.length > 18) {
    return 'party size out of range (1-18)';
  }
  var inParty = false;
  var totalDealt = 0;
  for (var i = 0; i < fight.party.length; i++) {
    var p = fight.party[i];
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      return 'bad party entry';
    }
    if (!bcStr(p.name, 1, 40)) return 'bad party name';
    if (p.name === player) inParty = true;
    if (!bcJobInfoOk(p, false)) return 'bad party job';
    // dealt/taken/healed ("healing"): required real numbers,
    // absolute caps plus per-second rate caps.
    if (!bcNum(p.dealt, 0, 200000000, false) ||
        p.dealt > 100000 * dur) {
      return 'dealt out of range';
    }
    if (!bcNum(p.taken, 0, 100000000, false) ||
        p.taken > 25000 * dur) {
      return 'taken out of range';
    }
    if (!bcNum(p.healed, 0, 100000000, false) ||
        p.healed > 25000 * dur) {
      return 'healed out of range';
    }
    totalDealt += p.dealt;
    if (p.sc_damage !== undefined &&
        (!bcNum(p.sc_damage, 0, 200000000, false) ||
         p.sc_damage > 100000 * dur)) {
      return 'sc_damage out of range';
    }
    if (p.sc_count !== undefined &&
        !bcNum(p.sc_count, 0, 100000, true)) {
      return 'sc_count out of range';
    }
    if (p.active_secs !== undefined &&
        !bcNum(p.active_secs, 0, 7200, false)) {
      return 'active_secs out of range';
    }
    if (p.deaths !== undefined &&
        !bcNum(p.deaths, 0, 100, true)) {
      return 'deaths out of range';
    }
    var buckets = ['dealt_b', 'taken_b', 'healed_b'];
    for (var b = 0; b < buckets.length; b++) {
      var arr = p[buckets[b]];
      if (arr === undefined) continue;
      if (!Array.isArray(arr) || arr.length > 7200) {
        return 'bad ' + buckets[b];
      }
      for (var s = 0; s < arr.length; s++) {
        if (!bcNum(arr[s], 0, 5000000, false)) {
          return 'bad ' + buckets[b] + ' value';
        }
      }
    }
    if (p.parse !== undefined && p.parse !== null &&
        !bcParseOk(p.parse, 0, {n: 5000})) {
      return 'bad parse block';
    }
  }
  if (!inParty) return 'uploader not in party';
  if (totalDealt > 1000000 * dur) {
    return 'total dealt out of range';
  }
  if (fight.self_job !== undefined &&
      !bcJobInfoOk(fight.self_job, false)) {
    return 'bad self_job';
  }
  if (fight.jobs !== undefined) {
    if (!fight.jobs || typeof fight.jobs !== 'object' ||
        Array.isArray(fight.jobs)) {
      return 'bad jobs';
    }
    var jobCount = 0;
    for (var jn in fight.jobs) {
      if (++jobCount > 18 || !bcStr(jn, 1, 40) ||
          !bcJobInfoOk(fight.jobs[jn], true)) {
        return 'bad jobs entry';
      }
    }
  }
  if (fight.session !== undefined && fight.session !== null) {
    var ses = fight.session;
    if (typeof ses !== 'object' || Array.isArray(ses)) {
      return 'bad session';
    }
    var sesCaps = {kills: 20000, kills_per_hour: 20000,
      ep: 100000000, ep_per_hour: 10000000,
      downtime_secs: 7200, downtime_pct: 100,
      longest_gap_secs: 7200, active_secs: 7200,
      top_mob_kills: 20000};
    for (var sk in sesCaps) {
      if (ses[sk] !== undefined &&
          !bcNum(ses[sk], 0, sesCaps[sk], false)) {
        return 'session ' + sk + ' out of range';
      }
    }
    if (ses.top_mob !== undefined &&
        !bcStr(ses.top_mob, 0, 80)) {
      return 'bad session top_mob';
    }
  }
  if (!bcBuffMapOk(fight.buffs, false) ||
      !bcBuffMapOk(fight.party_buffs, true) ||
      !bcBuffMapOk(fight.party_debuffs, true)) {
    return 'bad buff data';
  }
  if (fight.features !== undefined) {
    if (!fight.features || typeof fight.features !== 'object' ||
        Array.isArray(fight.features)) {
      return 'bad features';
    }
    for (var fk in fight.features) {
      if (!bcStr(fk, 1, 40) ||
          typeof fight.features[fk] !== 'boolean') {
        return 'bad features entry';
      }
    }
  }
  // Timeline-shaped arrays: bounded lengths, numeric fields
  // already type-checked by the deep scan; range-check here.
  var lists = [
    {key: 'deaths', max: 200}, {key: 'boss_hp', max: 7200},
    {key: 'phases', max: 100}, {key: 'events', max: 5000},
    {key: 'ws_all', max: 20000}
  ];
  for (var li = 0; li < lists.length; li++) {
    var list = fight[lists[li].key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > lists[li].max) {
      return 'bad ' + lists[li].key;
    }
    for (var ei = 0; ei < list.length; ei++) {
      var e = list[ei];
      if (!e || typeof e !== 'object' || Array.isArray(e)) {
        return 'bad ' + lists[li].key + ' entry';
      }
      if (lists[li].key === 'deaths') {
        if ((e.at !== undefined && !bcStr(e.at, 0, 20)) ||
            (e.name !== undefined && !bcStr(e.name, 0, 40)) ||
            (e.cause !== undefined && !bcStr(e.cause, 0, 120))) {
          return 'bad deaths entry';
        }
        if (e.recap !== undefined) {
          if (!Array.isArray(e.recap) || e.recap.length > 20) {
            return 'bad death recap';
          }
          for (var ri = 0; ri < e.recap.length; ri++) {
            if (!bcStr(e.recap[ri], 0, 300)) {
              return 'bad death recap line';
            }
          }
        }
      } else {
        if (e.at !== undefined &&
            !bcNum(e.at, 0, dur + 60, false)) {
          return 'bad ' + lists[li].key + ' time';
        }
        if (e.hpp !== undefined && !bcNum(e.hpp, 0, 100, false)) {
          return 'bad boss_hp hpp';
        }
        if (e.dmg !== undefined &&
            !bcNum(e.dmg, 0, 5000000, false)) {
          return 'bad ws dmg';
        }
        if (e.sc !== undefined &&
            !bcNum(e.sc, 0, 5000000, false)) {
          return 'bad ws sc';
        }
        if (e.tp !== undefined && !bcNum(e.tp, 0, 3000, false)) {
          return 'bad ws tp';
        }
        if (e.amt !== undefined &&
            !bcNum(e.amt, 0, 5000000, false)) {
          return 'bad event amt';
        }
        var strKeys = ['name', 'who', 'kind', 'detail'];
        for (var si = 0; si < strKeys.length; si++) {
          if (e[strKeys[si]] !== undefined &&
              !bcStr(e[strKeys[si]], 0, 120)) {
            return 'bad ' + lists[li].key + ' text';
          }
        }
      }
    }
  }
  if (fight.ws_efficiency !== undefined &&
      fight.ws_efficiency !== null) {
    var we = fight.ws_efficiency;
    if (typeof we !== 'object' || Array.isArray(we)) {
      return 'bad ws_efficiency';
    }
    var weCaps = {count: 20000, misses: 20000,
      total: 200000000, avg_dmg: 5000000, avg_tp: 3000,
      dmg_per_1000tp: 5000000, held_2000: 20000};
    for (var wk in weCaps) {
      if (we[wk] !== undefined &&
          !bcNum(we[wk], 0, weCaps[wk], false)) {
        return 'ws_efficiency ' + wk + ' out of range';
      }
    }
    if (we.list !== undefined) {
      if (!Array.isArray(we.list) || we.list.length > 5000) {
        return 'bad ws_efficiency list';
      }
      for (var wi = 0; wi < we.list.length; wi++) {
        var w = we.list[wi];
        if (!w || typeof w !== 'object' || Array.isArray(w) ||
            (w.at !== undefined &&
             !bcNum(w.at, 0, dur + 60, false)) ||
            (w.name !== undefined && !bcStr(w.name, 0, 60)) ||
            (w.dmg !== undefined &&
             !bcNum(w.dmg, 0, 5000000, false)) ||
            (w.sc !== undefined &&
             !bcNum(w.sc, 0, 5000000, false)) ||
            (w.tp !== undefined && !bcNum(w.tp, 0, 3000, false)) ||
            (w.interval !== undefined && w.interval !== null &&
             !bcNum(w.interval, 0, 7200, false)) ||
            (w.miss !== undefined &&
             typeof w.miss !== 'boolean')) {
          return 'bad ws_efficiency entry';
        }
      }
    }
  }
  return null;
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
    if (body && body.type === 'askbruno_pending') {
      // Wake-hook pending list with the token in the POST
      // body (preferred over GET ?askpending&token=...).
      return jsonOut(askPending(body.token));
    }
    if (body && body.type === 'askbruno_get_question') {
      // Worker question fetch, token in body (preferred over
      // GET ?ask=<id>&token=...).
      return jsonOut(askGet(body.id, body.token));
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
    if (!expectedKey) {
      return jsonOut({ok: false, error: 'key rejected'});
    }
    if (bcKeyLocked('upload', player)) {
      return jsonOut({ok: false, error: 'too many failed key ' +
        'attempts - try again later'});
    }
    if (typeof body.key !== 'string' || body.key !== expectedKey) {
      bcRecordKeyFail('upload', player);
      return jsonOut({ok: false, error: 'key rejected'});
    }
    bcClearKeyFails('upload', player);
    var fight = body.fight;
    var invalid = validateFight(fight, player);
    if (invalid) {
      return jsonOut({ok: false, error: 'fight rejected: ' +
                      invalid});
    }
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      var folder = fightFolder(true);
      var started = fight.started;
      var target = fight.target;
      var name = 'fight_' + started + '_' + player + '_' +
        target.replace(/[^A-Za-z0-9]+/g, '_') + '.json';
      var existing = folder.getFilesByName(name);
      if (existing.hasNext()) {
        // Duplicate re-upload: no-op, does not spend daily cap.
        return jsonOut({ok: true, duplicate: true,
                        id: existing.next().getId()});
      }
      // Per-player daily upload cap, same Script Property
      // pattern as AskXI's ASK_RATE_<player>:
      // BC_RATE_<player> = "YYYY-MM-DD|count" (UTC day).
      var props = PropertiesService.getScriptProperties();
      var today = new Date().toISOString().slice(0, 10);
      var rate = String(props.getProperty('BC_RATE_' + player) ||
        '').split('|');
      var count = rate[0] === today ? (Number(rate[1]) || 0) : 0;
      if (count >= BC_UPLOAD_DAILY_CAP) {
        return jsonOut({ok: false, error: 'daily upload cap ' +
          'reached (' + BC_UPLOAD_DAILY_CAP +
          '/day) - try tomorrow'});
      }
      var total = 0;
      for (var i = 0; i < fight.party.length; i++) {
        total += fight.party[i].dealt;
      }
      var duration = fight.duration;
      var meta = {
        player: player, target: target, duration: duration,
        category: fight.category,
        zone: fight.zone || '',
        // HTMB/Ambuscade difficulty tag (VE/E/N/D/VD, '' = untagged)
        difficulty: fight.difficulty,
        started: started, uploaded_at: new Date().toISOString(),
        total_dps: Math.round(total / duration)
      };
      // Job meta: uploader job (for character rows +
      // filter/sort by job) + compact party jobs list. All
      // values were validated above; nothing is coerced here.
      var sj = (fight.self_job && fight.self_job.job)
        ? fight.self_job : null;
      if (!sj) {
        for (var pi = 0; pi < fight.party.length; pi++) {
          if (fight.party[pi].name === player &&
              fight.party[pi].job) {
            sj = fight.party[pi]; break;
          }
        }
      }
      sj = sj || {};
      meta.job = sj.job || '';
      meta.sub_job = sj.sub_job || '';
      meta.job_level = sj.job_level || 0;
      meta.sub_job_level = sj.sub_job_level || 0;
      meta.party_jobs = [];
      var jobsSrc = fight.jobs || {};
      for (var jn in jobsSrc) {
        var ji = jobsSrc[jn];
        meta.party_jobs.push({
          name: jn, job: ji.job,
          sub_job: ji.sub_job || '',
          job_level: ji.job_level || 0,
          sub_job_level: ji.sub_job_level || 0});
      }
      if (!meta.party_jobs.length) {
        for (var pj = 0; pj < fight.party.length; pj++) {
          var pp = fight.party[pj];
          if (pp.job) meta.party_jobs.push({
            name: pp.name, job: pp.job,
            sub_job: pp.sub_job || '',
            job_level: pp.job_level || 0,
            sub_job_level: pp.sub_job_level || 0});
        }
      }
      if (fight.session) {
        meta.session = true;
        meta.kills = fight.session.kills || 0;
        meta.ep = fight.session.ep || 0;
        meta.ep_per_hour =
          Math.round(fight.session.ep_per_hour || 0);
        meta.kills_per_hour =
          Math.round(fight.session.kills_per_hour || 0);
        meta.downtime_pct =
          Math.round(fight.session.downtime_pct || 0);
      }
      var file = folder.createFile(name,
        JSON.stringify({meta: meta, fight: fight}),
        MimeType.PLAIN_TEXT);
      file.setDescription(JSON.stringify(meta));
      props.setProperty('BC_RATE_' + player,
        today + '|' + (count + 1));
      pruneFights(folder);
      invalidateFightListCache();
      return jsonOut({ok: true, id: file.getId()});
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    return jsonOut({ok: false, error: String(err)});
  }
}

// Retention with fairness: newest FIGHT_KEEP fights overall,
// but no player may hold more than FIGHT_KEEP_PER_PLAYER of
// them. Over-cap players lose their OWN oldest fights first,
// so one busy (or abusive) key cannot prune everyone else's
// logs out of the global window. Owner comes from the file
// description meta, falling back to the filename.
function pruneFights(folder) {
  var files = [];
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    var owner = '';
    try {
      owner = JSON.parse(f.getDescription() || '{}').player || '';
    } catch (e) {}
    if (!owner) {
      var m = /^fight_\d+_([A-Za-z][A-Za-z0-9]*)_/
        .exec(f.getName() || '');
      owner = m ? m[1] : '';
    }
    files.push({file: f, owner: owner,
                created: f.getDateCreated().getTime()});
  }
  files.sort(function(a, b) { return b.created - a.created; });
  var kept = [];
  var perPlayer = {};
  for (var i = 0; i < files.length; i++) {
    var n = perPlayer[files[i].owner] || 0;
    if (files[i].owner && n >= FIGHT_KEEP_PER_PLAYER) {
      files[i].file.setTrashed(true);
    } else {
      perPlayer[files[i].owner] = n + 1;
      kept.push(files[i]);
    }
  }
  for (var j = FIGHT_KEEP; j < kept.length; j++) {
    kept[j].file.setTrashed(true);
  }
}

/* ---- fight-list cache ----
 * ?fights=1 is the site's hot path and Drive folder scans
 * are slow, so the finished list JSON is cached for
 * BC_FIGHTS_CACHE_TTL seconds. A full list (200 fights with
 * party_jobs meta) is roughly 200-400KB, over the 100KB
 * CacheService per-value limit, so the JSON string is split
 * into BC_FIGHTS_CHUNK_CHARS chunks: BC_FIGHTS_LIST (manifest
 * {gen, chunks, count}) + BC_FIGHTS_LIST_0..n-1. 80000 chars
 * stays under 100KB even with multi-byte characters in
 * names/zones. Any missing/corrupt chunk = cache miss and a
 * rebuild from Drive; cache write failures are swallowed
 * (serve uncached rather than fail the list).
 * Invalidation: accepted uploads and deletes bump the
 * BC_FIGHTS_GEN Script Property and remove the cached keys.
 * The generation check also closes the rebuild race: a list
 * rebuild that started before an upload caches under the old
 * generation, so the next read sees the mismatch and
 * rebuilds instead of serving the stale list for the TTL. */
var BC_FIGHTS_CACHE_TTL = 60; // seconds
var BC_FIGHTS_CHUNK_CHARS = 80000;
var BC_FIGHTS_CACHE_KEY = 'BC_FIGHTS_LIST';
var BC_FIGHTS_GEN_PROP = 'BC_FIGHTS_GEN';

function fightListGeneration() {
  try {
    return Number(PropertiesService.getScriptProperties()
      .getProperty(BC_FIGHTS_GEN_PROP)) || 0;
  } catch (e) { return 0; }
}

function invalidateFightListCache() {
  try {
    var props = PropertiesService.getScriptProperties();
    props.setProperty(BC_FIGHTS_GEN_PROP,
      String(fightListGeneration() + 1));
  } catch (e) {}
  var c = scriptCache();
  if (!c) return;
  try {
    var keys = [BC_FIGHTS_CACHE_KEY];
    var manifest = null;
    try { manifest = JSON.parse(c.get(BC_FIGHTS_CACHE_KEY) || 'null'); }
    catch (e) {}
    var n = manifest && Number(manifest.chunks) || 0;
    for (var i = 0; i < n; i++) {
      keys.push(BC_FIGHTS_CACHE_KEY + '_' + i);
    }
    if (c.removeAll) c.removeAll(keys);
    else if (c.remove) keys.forEach(function(k) { c.remove(k); });
  } catch (e) {}
}

function readFightListCache(gen) {
  var c = scriptCache();
  if (!c) return null;
  try {
    var manifest = JSON.parse(c.get(BC_FIGHTS_CACHE_KEY) || 'null');
    if (!manifest || manifest.gen !== gen ||
        !(manifest.chunks >= 1)) return null;
    var parts = [];
    for (var i = 0; i < manifest.chunks; i++) {
      var chunk = c.get(BC_FIGHTS_CACHE_KEY + '_' + i);
      if (chunk === null || chunk === undefined) return null;
      parts.push(chunk);
    }
    var parsed = JSON.parse(parts.join(''));
    return (parsed && Array.isArray(parsed.fights)) ? parsed : null;
  } catch (e) { return null; }
}

function writeFightListCache(gen, result) {
  var c = scriptCache();
  if (!c) return;
  try {
    var json = JSON.stringify(result);
    var chunks = Math.max(1,
      Math.ceil(json.length / BC_FIGHTS_CHUNK_CHARS));
    for (var i = 0; i < chunks; i++) {
      c.put(BC_FIGHTS_CACHE_KEY + '_' + i,
        json.slice(i * BC_FIGHTS_CHUNK_CHARS,
                   (i + 1) * BC_FIGHTS_CHUNK_CHARS),
        BC_FIGHTS_CACHE_TTL);
    }
    // Manifest last: a reader mid-write sees the old/absent
    // manifest, never a manifest pointing at unwritten chunks
    // (and the generation check rejects a torn mix anyway).
    c.put(BC_FIGHTS_CACHE_KEY, JSON.stringify(
      {gen: gen, chunks: chunks, count: result.fights.length}),
      BC_FIGHTS_CACHE_TTL);
  } catch (e) {}
}

// Metadata for every retained fight, newest first. Meta lives
// in the file description so listing never parses fight
// bodies. Deliberately tolerant: fights stored before upload
// validation existed (legacy categories, odd durations) must
// keep listing. The list applies the SAME caps retention
// enforces (newest FIGHT_KEEP overall, FIGHT_KEEP_PER_PLAYER
// per player) without trashing anything, so what lists is
// exactly what retention keeps even before the next upload
// prunes an over-full folder. (Previously this truncated to
// 100, hiding retained fights 101-200 from the site.)
function listFights() {
  var gen = fightListGeneration();
  var cached = readFightListCache(gen);
  if (cached) return cached;
  var folder = fightFolder(false);
  if (!folder) return {fights: []};
  var entries = [];
  var it = folder.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    var meta = {};
    try { meta = JSON.parse(f.getDescription() || '{}'); } catch (e) {}
    meta.id = f.getId();
    var owner = meta.player || '';
    if (!owner) {
      var m = /^fight_\d+_([A-Za-z][A-Za-z0-9]*)_/
        .exec(f.getName() || '');
      owner = m ? m[1] : '';
    }
    entries.push({meta: meta, owner: owner,
                  created: f.getDateCreated().getTime()});
  }
  entries.sort(function(a, b) {
    var byUploaded = String(b.meta.uploaded_at || '')
      .localeCompare(String(a.meta.uploaded_at || ''));
    return byUploaded || (b.created - a.created);
  });
  var out = [];
  var perPlayer = {};
  for (var i = 0; i < entries.length &&
       out.length < FIGHT_KEEP; i++) {
    var owner2 = entries[i].owner;
    var n = perPlayer[owner2] || 0;
    // Mirror pruneFights: unknown-owner files are not
    // per-player capped, only globally capped.
    if (owner2 && n >= FIGHT_KEEP_PER_PLAYER) continue;
    perPlayer[owner2] = n + 1;
    out.push(entries[i].meta);
  }
  var result = {fights: out};
  writeFightListCache(gen, result);
  return result;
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
//
// KEY SEPARATION: deletes require a SEPARATE Script Property
// DELETE_KEY_<player> (DELETE_KEY_Darthjohnboy /
// DELETE_KEY_Stoutheart) whose value must DIFFER from that
// player's upload/sync KEY_<player>. The old behaviour (delete
// with the ordinary player key) is gone on purpose: a leaked
// upload key can post fights but can no longer wipe the board.
// MIGRATION (do this BEFORE deploying this receiver, or delete
// stays disabled until it is done; uploads/AskXI unaffected):
//   1. Add DELETE_KEY_Darthjohnboy and DELETE_KEY_Stoutheart in
//      Project Settings > Script Properties, each a NEW random
//      value, not a copy of KEY_<player> (a copy is rejected).
//   2. Give Stoutheart his delete key privately; it is never
//      stored in the addon, the site, or this file.
//   3. Admins enter the DELETE key (not their player key) in
//      the site's delete prompt.
var DELETE_ALLOWED = {Darthjohnboy: true, Stoutheart: true};

function deleteFight(body) {
  var player = String(body.player || '').trim();
  if (!DELETE_ALLOWED[player]) {
    return jsonOut({ok: false, error: 'delete not allowed for this player'});
  }
  var props = PropertiesService.getScriptProperties();
  var deleteKey = props.getProperty('DELETE_KEY_' + player);
  var uploadKey = props.getProperty('KEY_' + player);
  if (!deleteKey || (uploadKey && deleteKey === uploadKey)) {
    // Fail closed: no separate delete key configured (or it is
    // just a copy of the upload key, which defeats separation).
    return jsonOut({ok: false, error: 'delete key not ' +
      'configured for this player'});
  }
  if (bcKeyLocked('delete', player)) {
    return jsonOut({ok: false, error: 'too many failed key ' +
      'attempts - try again later'});
  }
  if (typeof body.key !== 'string' || body.key !== deleteKey) {
    bcRecordKeyFail('delete', player);
    return jsonOut({ok: false, error: 'key rejected'});
  }
  bcClearKeyFails('delete', player);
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
    // delete-key check above) may delete any player's fight in it.
    var parents = file.getParents(), inFolder = false;
    while (parents.hasNext()) {
      if (parents.next().getId() === folder.getId()) inFolder = true;
    }
    if (!inFolder) return jsonOut({ok: false, error: 'no such fight'});
    var meta = {};
    try { meta = JSON.parse(file.getDescription() || '{}'); } catch (e) {}
    file.setTrashed(true);
    invalidateFightListCache();
    return jsonOut({ok: true, deleted: id, owner: meta.player || null,
                    deleted_by: player});
  } finally {
    lock.releaseLock();
  }
}

// ---- AskXI mailbox (legacy askbruno_* protocol) ----
// In-game //ask questions land here; the wake hook polls
// ?askpending=1 WITH the mailbox token (ids only, no
// content; unauthenticated polls get a count only), fetches
// the question with the token, and POSTs the answer back.
//   POST {type:'askbruno_question', player, key, id, question,
//         assistant, job, zone, target}  key checked like syncs
//   POST {type:'askbruno_answer', token, id, answer}
//        MASTER TOKEN ONLY (posting answers / chat slots)
//   POST {type:'askbruno_get_answer', player, key, id}
//        clan fetch: own answer only, key checked
//   GET ?askpending=1&token=.. -> {pending:[{id,player,at}],
//        pending_count}  MASTER TOKEN ONLY for the list;
//        without/with a wrong token: {pending_count:N} only
//   POST {type:'askbruno_pending', token}    same, preferred
//   GET ?ask=<id>&token=...    -> {ok, question:{...}}
//        MASTER TOKEN ONLY (clan keys cannot fetch questions)
//   POST {type:'askbruno_get_question', token, id}  preferred
//   GET ?askanswer=<id>&token=...            owner fetch
//   (NO GET player-key fetch: clan own-answer fetch is the
//   POST askbruno_get_answer type only.)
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

// Pending list is master-token only: ids + player names +
// timestamps are exactly what an unauthenticated scraper
// would harvest to target/track clan players. Without a
// valid token this returns ONLY {pending_count:N} -- enough
// to know the mailbox is alive, nothing to leak. The wake
// hook must send the token (GET transition / POST preferred)
// or it will never see ids and never wake; see the header
// transition order before deploying.
function askPending(token) {
  var c = scriptCache();
  if (!c) {
    return askTokenOk(token) ? {pending: [], pending_count: 0}
                             : {pending_count: 0};
  }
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
  if (!askTokenOk(token)) return {pending_count: out.length};
  return {pending: out, pending_count: out.length};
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
