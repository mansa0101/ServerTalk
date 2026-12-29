/**
 * ServTalk - Google Apps Script Live Voice Push-to-Talk Server
 *
 * Uses CacheService as a low-latency shared audio relay buffer so everyone
 * connected to the Web App hears whoever presses the microphone button.
 */

const CHUNK_TTL_SEC = 120;      // Keep audio chunks for 2 minutes
const META_TTL_SEC = 3600;      // Keep room sequence metadata for 1 hour
const USERS_TTL_SEC = 300;      // Keep room presence list for 5 minutes
const USER_STALE_MS = 15000;    // Consider user offline after 15s without poll
const MAX_CATCHUP_CHUNKS = 8;   // Max chunks returned per poll
const MAX_CHUNK_B64_LEN = 95000; // Stay safely under CacheService 100KB limit

/**
 * Web App entry point (serves HTML UI by default, or JSON API when ?action=... is provided).
 */
function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};

  // JSON API mode (for external HTTPS frontend such as GitHub Pages / Netlify / localhost)
  if (params.action) {
    return jsonResponse_(handleApiAction_(params.action, params));
  }

  const rawRoom = params.room ? String(params.room) : 'main';
  const room = sanitizeRoomId_(rawRoom);

  const template = HtmlService.createTemplateFromFile('Index');
  template.initialRoom = room;

  return template
    .evaluate()
    .setTitle('ServTalk - Live Voice Intercom')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * HTTP POST JSON API endpoint (uses text/plain body so browsers skip CORS preflight).
 */
function doPost(e) {
  try {
    const rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const body = JSON.parse(rawBody);
    const action = body.action || (e && e.parameter && e.parameter.action) || '';
    return jsonResponse_(handleApiAction_(action, body));
  } catch (err) {
    return jsonResponse_({ ok: false, error: 'Invalid JSON body: ' + err.message });
  }
}

function handleApiAction_(action, data) {
  switch (String(action)) {
    case 'join':
      return joinRoom(data.roomId || data.room, data.clientId, data.userName);
    case 'push':
      return pushAudioChunk(data);
    case 'poll':
      return pollRoom(
        data.roomId || data.room,
        data.clientId,
        data.userName,
        data.lastSeq,
        data.shouldUpdatePresence === true || data.shouldUpdatePresence === '1' || data.shouldUpdatePresence === 'true'
      );
    case 'speaking':
      return setSpeakingState(
        data.roomId || data.room,
        data.clientId,
        data.userName,
        data.speaking === true || data.speaking === '1' || data.speaking === 'true'
      );
    case 'leave':
      return leaveRoom(data.roomId || data.room, data.clientId);
    default:
      return { ok: false, error: 'Unknown action: ' + action };
  }
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Join a voice room and receive the latest sequence number + active users.
 */
function joinRoom(roomId, clientId, userName) {
  const room = sanitizeRoomId_(roomId);
  const cid = sanitizeId_(clientId);
  const name = sanitizeName_(userName);
  const cache = CacheService.getScriptCache();
  const now = Date.now();

  const meta = getRoomMeta_(cache, room);
  const users = updateUserPresence_(cache, room, cid, name, false, now);

  return {
    ok: true,
    roomId: room,
    seq: meta.seq,
    users: users,
    serverTime: now
  };
}

/**
 * Upload an encoded audio chunk (G.711 u-law base64) to broadcast to the room.
 */
function pushAudioChunk(payload) {
  if (!payload || !payload.ulawBase64) {
    return { ok: false, error: 'Missing audio payload' };
  }

  const ulawBase64 = String(payload.ulawBase64);
  if (ulawBase64.length > MAX_CHUNK_B64_LEN) {
    return { ok: false, error: 'Audio chunk exceeds 95KB cache limit' };
  }

  const room = sanitizeRoomId_(payload.roomId);
  const cid = sanitizeId_(payload.clientId);
  const name = sanitizeName_(payload.senderName);
  const sampleRate = Number(payload.sampleRate) || 12000;
  const speaking = payload.speaking !== false;
  const isFinal = payload.isFinal === true;

  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  const now = Date.now();
  let nextSeq = 1;

  if (!lock.tryLock(4000)) {
    return { ok: false, error: 'Server busy, please retry' };
  }

  try {
    const meta = getRoomMeta_(cache, room);
    nextSeq = meta.seq + 1;

    const chunkObj = {
      seq: nextSeq,
      senderId: cid,
      senderName: name,
      sampleRate: sampleRate,
      ulawBase64: ulawBase64,
      isFinal: isFinal,
      ts: now
    };

    const metaKey = keyMeta_(room);
    const chunkKey = keyChunk_(room, nextSeq);

    cache.put(chunkKey, JSON.stringify(chunkObj), CHUNK_TTL_SEC);
    cache.put(metaKey, JSON.stringify({ seq: nextSeq, updatedAt: now }), META_TTL_SEC);
  } finally {
    lock.releaseLock();
  }

  updateUserPresence_(cache, room, cid, name, speaking, now);

  return {
    ok: true,
    seq: nextSeq,
    serverTime: now
  };
}

/**
 * Update a user's speaking indicator (e.g., when releasing the mic button).
 */
function setSpeakingState(roomId, clientId, userName, speaking) {
  const room = sanitizeRoomId_(roomId);
  const cid = sanitizeId_(clientId);
  const name = sanitizeName_(userName);
  const cache = CacheService.getScriptCache();
  const now = Date.now();

  const users = updateUserPresence_(cache, room, cid, name, !!speaking, now);
  return { ok: true, users: users, serverTime: now };
}

/**
 * Poll for any new audio chunks after lastSeq and refresh room presence.
 */
function pollRoom(roomId, clientId, userName, lastSeq, shouldUpdatePresence) {
  const room = sanitizeRoomId_(roomId);
  const cid = sanitizeId_(clientId);
  const name = sanitizeName_(userName);
  const prevSeq = Math.max(0, Number(lastSeq) || 0);
  const cache = CacheService.getScriptCache();
  const now = Date.now();

  const meta = getRoomMeta_(cache, room);
  const currentSeq = meta.seq;
  const chunks = [];

  if (currentSeq > prevSeq) {
    const startSeq = Math.max(prevSeq + 1, currentSeq - MAX_CATCHUP_CHUNKS + 1);
    const keys = [];
    for (let s = startSeq; s <= currentSeq; s++) {
      keys.push(keyChunk_(room, s));
    }

    if (keys.length > 0) {
      const rawMap = cache.getAll(keys);
      for (let s = startSeq; s <= currentSeq; s++) {
        const raw = rawMap[keyChunk_(room, s)];
        if (raw) {
          try {
            chunks.push(JSON.parse(raw));
          } catch (err) {
            // Ignore malformed chunk
          }
        }
      }
    }
  }

  let users;
  if (shouldUpdatePresence) {
    users = updateUserPresence_(cache, room, cid, name, null, now);
  } else {
    users = getActiveUsers_(cache, room, now);
  }

  return {
    ok: true,
    seq: currentSeq,
    chunks: chunks,
    users: users,
    serverTime: now
  };
}

/**
 * Remove user from room presence list.
 */
function leaveRoom(roomId, clientId) {
  const room = sanitizeRoomId_(roomId);
  const cid = sanitizeId_(clientId);
  const cache = CacheService.getScriptCache();
  const usersKey = keyUsers_(room);
  const raw = cache.get(usersKey);
  if (!raw) return { ok: true };

  try {
    const map = JSON.parse(raw);
    if (map && map[cid]) {
      delete map[cid];
      cache.put(usersKey, JSON.stringify(map), USERS_TTL_SEC);
    }
  } catch (err) {
    // Ignore
  }
  return { ok: true };
}

/* ==================== Internal Helpers ==================== */

function keyMeta_(room) {
  return 'st:' + room + ':meta';
}

function keyChunk_(room, seq) {
  return 'st:' + room + ':c:' + seq;
}

function keyUsers_(room) {
  return 'st:' + room + ':users';
}

function getRoomMeta_(cache, room) {
  const raw = cache.get(keyMeta_(room));
  if (!raw) return { seq: 0, updatedAt: 0 };
  try {
    const parsed = JSON.parse(raw);
    return {
      seq: Number(parsed.seq) || 0,
      updatedAt: Number(parsed.updatedAt) || 0
    };
  } catch (err) {
    return { seq: 0, updatedAt: 0 };
  }
}

function updateUserPresence_(cache, room, clientId, userName, speakingOrNull, now) {
  const usersKey = keyUsers_(room);
  let map = {};
  const raw = cache.get(usersKey);
  if (raw) {
    try {
      map = JSON.parse(raw) || {};
    } catch (err) {
      map = {};
    }
  }

  const prev = map[clientId] || {};
  const speaking = (speakingOrNull === null || speakingOrNull === undefined)
    ? Boolean(prev.speaking && (now - (prev.speakingAt || 0) < 6000))
    : Boolean(speakingOrNull);

  map[clientId] = {
    id: clientId,
    name: userName,
    lastSeen: now,
    speaking: speaking,
    speakingAt: speaking ? now : (prev.speakingAt || 0)
  };

  // Prune stale users
  const pruned = {};
  const list = [];
  const ids = Object.keys(map);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const u = map[id];
    if (u && (now - (u.lastSeen || 0) <= USER_STALE_MS)) {
      if (u.speaking && (now - (u.speakingAt || 0) > 6000)) {
        u.speaking = false;
      }
      pruned[id] = u;
      list.push({
        id: u.id,
        name: u.name,
        speaking: !!u.speaking
      });
    }
  }

  cache.put(usersKey, JSON.stringify(pruned), USERS_TTL_SEC);
  return list;
}

function getActiveUsers_(cache, room, now) {
  const raw = cache.get(keyUsers_(room));
  if (!raw) return [];
  try {
    const map = JSON.parse(raw) || {};
    const list = [];
    const ids = Object.keys(map);
    for (let i = 0; i < ids.length; i++) {
      const u = map[ids[i]];
      if (u && (now - (u.lastSeen || 0) <= USER_STALE_MS)) {
        list.push({
          id: u.id,
          name: u.name,
          speaking: Boolean(u.speaking && (now - (u.speakingAt || 0) <= 6000))
        });
      }
    }
    return list;
  } catch (err) {
    return [];
  }
}

function sanitizeRoomId_(val) {
  const cleaned = String(val || 'main').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
  return cleaned || 'main';
}

function sanitizeId_(val) {
  const cleaned = String(val || 'anon').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  return cleaned || 'anon';
}

function sanitizeName_(val) {
  const cleaned = String(val || 'User').trim().replace(/[<>]/g, '').slice(0, 24);
  return cleaned || 'User';
}
