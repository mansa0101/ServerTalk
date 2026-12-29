/**
 * ServTalk - Google Apps Script Live Voice Push-to-Talk Server
 *
 * - Persistent Room Registry & Password Auth: PropertiesService (ScriptProperties)
 * - Low-Latency Audio Relay, Presence & WebRTC Signaling: CacheService + LockService
 */

const CHUNK_TTL_SEC = 60;        // Keep audio chunks for 60s
const META_TTL_SEC = 3600;       // Keep room sequence metadata for 1 hour
const USERS_TTL_SEC = 300;       // Keep room presence list for 5 minutes
const SIGNAL_TTL_SEC = 45;       // Keep WebRTC signaling messages for 45s
const PENDING_TTL_SEC = 300;     // Keep join requests for 5 minutes
const APPROVED_TTL_SEC = 3600;   // Remember approved members for 1 hour
const USER_STALE_MS = 15000;     // Consider user offline after 15s without poll
const MAX_CATCHUP_CHUNKS = 6;    // Max chunks returned per poll
const MAX_CHUNK_B64_LEN = 95000; // Stay safely under CacheService 100KB limit

const PROP_ROOMS_KEY = 'SERVTALK_ROOMS_V1';
const PROP_SECRET_KEY = 'SERVTALK_SERVER_SECRET';

/**
 * Web App entry point (serves HTML UI by default, or JSON API when ?action=... is provided).
 */
function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};

  if (params.action) {
    return jsonResponse_(handleApiAction_(params.action, params));
  }

  const rawRoom = params.room ? String(params.room) : '';
  const template = HtmlService.createTemplateFromFile('Index');
  template.initialRoom = rawRoom ? sanitizeRoomId_(rawRoom) : '';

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
    case 'rooms':
      return listRooms();
    case 'createRoom':
      return createRoom(data);
    case 'join':
      return joinRoom(data.roomId || data.room, data.clientId, data.userName, data.password, data.ownerKey);
    case 'checkApproval':
      return checkApproval(data.roomId || data.room, data.clientId, data.userName);
    case 'approveMember':
      return approveMember(data);
    case 'cancelJoin':
      return cancelJoin(data.roomId || data.room, data.clientId);
    case 'push':
      return pushAudioChunk(data);
    case 'poll':
      return pollRoom(
        data.roomId || data.room,
        data.clientId,
        data.userName,
        data.lastSeq,
        data.shouldUpdatePresence === true || data.shouldUpdatePresence === '1' || data.shouldUpdatePresence === 'true',
        data.roomToken,
        data.ownerKey
      );
    case 'speaking':
      return setSpeakingState(
        data.roomId || data.room,
        data.clientId,
        data.userName,
        data.speaking === true || data.speaking === '1' || data.speaking === 'true',
        data.roomToken
      );
    case 'leave':
      return leaveRoom(data.roomId || data.room, data.clientId);
    case 'signal':
      return sendSignal(data);
    default:
      return { ok: false, error: 'Unknown action: ' + action };
  }
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ==================== Room Management & Auth ==================== */

/**
 * List all available rooms along with current online user counts.
 */
function listRooms() {
  const roomsMap = getRoomsMap_();
  const roomIds = Object.keys(roomsMap);
  const cache = CacheService.getScriptCache();
  const now = Date.now();

  const userKeys = roomIds.map(function (id) { return keyUsers_(id); });
  const usersCacheMap = userKeys.length > 0 ? cache.getAll(userKeys) : {};

  const rooms = roomIds.map(function (id) {
    const r = roomsMap[id];
    const activeUsers = parseActiveUsersFromRaw_(usersCacheMap[keyUsers_(id)], now);
    return {
      id: r.id,
      name: r.name,
      hasPassword: !!r.hasPassword,
      requireApproval: !!r.requireApproval,
      onlineCount: activeUsers.length,
      createdAt: r.createdAt || 0
    };
  });

  // Sort: 'main' first, then newest created
  rooms.sort(function (a, b) {
    if (a.id === 'main') return -1;
    if (b.id === 'main') return 1;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });

  return { ok: true, rooms: rooms, serverTime: now };
}

/**
 * Create a new room with a name and optional/required password.
 */
function createRoom(payload) {
  const rawName = payload && payload.roomName ? String(payload.roomName).trim() : '';
  const password = payload && payload.password !== undefined ? String(payload.password).trim() : '';
  const createdBy = sanitizeName_(payload && payload.userName ? payload.userName : 'User');
  const hostId = sanitizeId_(payload && payload.clientId ? payload.clientId : 'host');
  const ownerKey = payload && payload.ownerKey ? String(payload.ownerKey).trim() : '';
  const requireApproval = true; // Always require creator approval for all rooms

  const cleanName = rawName.replace(/[<>]/g, '').slice(0, 40);
  if (!cleanName) {
    return { ok: false, error: 'กรุณากรอกชื่อห้อง' };
  }
  if (password.length > 50) {
    return { ok: false, error: 'รหัสห้องยาวเกินไป (สูงสุด 50 ตัวอักษร)' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(4000)) {
    return { ok: false, error: 'เซิร์ฟเวอร์กำลังยุ่ง กรุณาลองใหม่' };
  }

  try {
    const roomsMap = getRoomsMap_();
    const lowerName = cleanName.toLowerCase();
    const existingIds = Object.keys(roomsMap);
    for (let i = 0; i < existingIds.length; i++) {
      if (String(roomsMap[existingIds[i]].name || '').toLowerCase() === lowerName) {
        return { ok: false, error: 'มีชื่อห้อง "' + cleanName + '" อยู่แล้ว กรุณาใช้ชื่ออื่น' };
      }
    }

    // Generate clean room ID
    let slug = cleanName.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase().slice(0, 14);
    let roomId = slug && !roomsMap[slug] ? slug : ('r_' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3));
    while (roomsMap[roomId]) {
      roomId = 'r_' + Math.random().toString(36).slice(2, 8);
    }

    const hasPassword = password.length > 0;
    const passHash = hasPassword ? hashPassword_(password) : '';

    const roomObj = {
      id: roomId,
      name: cleanName,
      hasPassword: hasPassword,
      passHash: passHash,
      requireApproval: requireApproval,
      hostId: hostId,
      hostKeyHash: ownerKey ? hashHostKey_(ownerKey) : '',
      createdBy: createdBy,
      createdAt: Date.now()
    };

    roomsMap[roomId] = roomObj;
    saveRoomsMap_(roomsMap);

    const token = makeRoomToken_(roomId, passHash);
    return {
      ok: true,
      room: {
        id: roomObj.id,
        name: roomObj.name,
        hasPassword: roomObj.hasPassword,
        requireApproval: roomObj.requireApproval,
        onlineCount: 0
      },
      isHost: true,
      roomToken: token
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Join a voice room (verifies password and enforces creator approval if enabled).
 */
function joinRoom(roomId, clientId, userName, password, ownerKey) {
  const room = sanitizeRoomId_(roomId);
  const cid = sanitizeId_(clientId);
  const name = sanitizeName_(userName);
  const passStr = password !== undefined && password !== null ? String(password).trim() : '';
  const oKey = ownerKey !== undefined && ownerKey !== null ? String(ownerKey).trim() : '';

  const roomsMap = getRoomsMap_();
  const roomObj = roomsMap[room];
  if (!roomObj) {
    return { ok: false, error: 'ไม่พบห้องที่เลือก กรุณารีเฟรชรายชื่อห้อง' };
  }

  if (roomObj.hasPassword) {
    if (!passStr || hashPassword_(passStr) !== roomObj.passHash) {
      return { ok: false, error: 'รหัสห้องไม่ถูกต้อง' };
    }
  }

  const cache = CacheService.getScriptCache();
  const now = Date.now();

  let isHost = isRoomHost_(roomObj, cid, oKey);
  // Migrate legacy room (created before persistent ownerKey) so its creator can reclaim host once
  if (!isHost && !roomObj.hostKeyHash && oKey) {
    roomObj.hostKeyHash = hashHostKey_(oKey);
    roomObj.hostId = cid;
    saveRoomsMap_(roomsMap);
    isHost = true;
  } else if (isHost && roomObj.hostId !== cid) {
    roomObj.hostId = cid;
    saveRoomsMap_(roomsMap);
  }

  // Enforce creator approval on all rooms for non-host members
  if (!isHost && !isMemberApproved_(cache, room, cid)) {
    upsertPendingRequest_(cache, room, cid, name, 'pending', now);
    return {
      ok: true,
      pendingApproval: true,
      roomId: room,
      roomName: roomObj.name,
      hasPassword: !!roomObj.hasPassword,
      message: 'ส่งคำขอเข้าห้องแล้ว กรุณารอผู้สร้างห้องอนุมัติ...'
    };
  }

  const meta = getRoomMeta_(cache, room);
  const users = updateUserPresence_(cache, room, cid, name, false, now);
  const token = makeRoomToken_(room, roomObj.passHash || '');
  const pendingRequests = isHost ? getPendingList_(cache, room) : [];

  return {
    ok: true,
    pendingApproval: false,
    isHost: isHost,
    requireApproval: !!roomObj.requireApproval,
    roomId: room,
    roomName: roomObj.name,
    hasPassword: !!roomObj.hasPassword,
    roomToken: token,
    seq: meta.seq,
    users: users,
    pendingRequests: pendingRequests,
    serverTime: now
  };
}

/**
 * Waiting member polls this endpoint to see if the host approved or rejected them.
 */
function checkApproval(roomId, clientId, userName) {
  const room = sanitizeRoomId_(roomId);
  const cid = sanitizeId_(clientId);
  const name = sanitizeName_(userName);
  const roomsMap = getRoomsMap_();
  const roomObj = roomsMap[room];
  if (!roomObj) {
    return { ok: false, status: 'rejected', error: 'ไม่พบห้องนี้ในระบบ' };
  }

  const cache = CacheService.getScriptCache();
  const now = Date.now();

  if (isMemberApproved_(cache, room, cid) || (roomObj.hostId && roomObj.hostId === cid)) {
    const meta = getRoomMeta_(cache, room);
    const users = updateUserPresence_(cache, room, cid, name, false, now);
    const token = makeRoomToken_(room, roomObj.passHash || '');
    return {
      ok: true,
      status: 'approved',
      isHost: roomObj.hostId === cid,
      requireApproval: !!roomObj.requireApproval,
      roomId: room,
      roomName: roomObj.name,
      hasPassword: !!roomObj.hasPassword,
      roomToken: token,
      seq: meta.seq,
      users: users,
      serverTime: now
    };
  }

  const map = getPendingMap_(cache, room);
  const entry = map[cid];
  if (entry && entry.status === 'rejected') {
    return { ok: true, status: 'rejected', error: 'ผู้สร้างห้องปฏิเสธคำขอเข้าห้องของคุณ' };
  }

  // Refresh pending timestamp so request stays alive while waiting
  if (!entry) {
    upsertPendingRequest_(cache, room, cid, name, 'pending', now);
  }
  return { ok: true, status: 'pending' };
}

/**
 * Room creator approves or rejects a pending member request.
 */
function approveMember(payload) {
  const room = sanitizeRoomId_(payload && (payload.roomId || payload.room));
  const hostId = sanitizeId_(payload && (payload.hostId || payload.clientId));
  const ownerKey = payload && payload.ownerKey ? String(payload.ownerKey).trim() : '';
  const targetId = sanitizeId_(payload && payload.targetId);
  const approve = payload && (payload.approve === true || payload.approve === 'true' || payload.approve === '1');

  const roomsMap = getRoomsMap_();
  const roomObj = roomsMap[room];
  if (!roomObj) {
    return { ok: false, error: 'ไม่พบห้องนี้' };
  }
  if (!isRoomHost_(roomObj, hostId, ownerKey)) {
    return { ok: false, error: 'เฉพาะผู้สร้างห้องเท่านั้นที่สามารถอนุมัติสมาชิกได้' };
  }
  if (!verifyRoomToken_(room, payload && payload.roomToken)) {
    return { ok: false, error: 'Unauthorized' };
  }

  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();
  if (lock.tryLock(3000)) {
    try {
      const map = getPendingMap_(cache, room);
      if (approve) {
        markMemberApproved_(cache, room, targetId);
        if (map[targetId]) delete map[targetId];
      } else {
        if (map[targetId]) {
          map[targetId].status = 'rejected';
          map[targetId].updatedAt = Date.now();
        } else {
          map[targetId] = { id: targetId, name: '', status: 'rejected', updatedAt: Date.now() };
        }
      }
      cache.put(keyPending_(room), JSON.stringify(map), PENDING_TTL_SEC);
    } finally {
      lock.releaseLock();
    }
  }

  return { ok: true, pendingRequests: getPendingList_(cache, room) };
}

/**
 * Cancel a pending join request.
 */
function cancelJoin(roomId, clientId) {
  const room = sanitizeRoomId_(roomId);
  const cid = sanitizeId_(clientId);
  const cache = CacheService.getScriptCache();
  const map = getPendingMap_(cache, room);
  if (map[cid]) {
    delete map[cid];
    cache.put(keyPending_(room), JSON.stringify(map), PENDING_TTL_SEC);
  }
  return { ok: true };
}

/* ==================== Voice Relay & WebRTC Signaling ==================== */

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
  if (!verifyRoomToken_(room, payload.roomToken)) {
    return { ok: false, error: 'Unauthorized room access' };
  }

  const cid = sanitizeId_(payload.clientId);
  const name = sanitizeName_(payload.senderName);
  const sampleRate = Number(payload.sampleRate) || 8000;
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

    cache.put(keyChunk_(room, nextSeq), JSON.stringify(chunkObj), CHUNK_TTL_SEC);
    cache.put(keyMeta_(room), JSON.stringify({ seq: nextSeq, updatedAt: now }), META_TTL_SEC);
  } finally {
    lock.releaseLock();
  }

  // Only update presence cache on final chunk or when speaking state changes (saves ~100ms per chunk)
  if (isFinal || payload.firstChunk === true) {
    updateUserPresence_(cache, room, cid, name, speaking, now);
  }

  return {
    ok: true,
    seq: nextSeq,
    serverTime: now
  };
}

/**
 * Update a user's speaking indicator.
 */
function setSpeakingState(roomId, clientId, userName, speaking, roomToken) {
  const room = sanitizeRoomId_(roomId);
  if (!verifyRoomToken_(room, roomToken)) {
    return { ok: false, error: 'Unauthorized room access' };
  }

  const cid = sanitizeId_(clientId);
  const name = sanitizeName_(userName);
  const cache = CacheService.getScriptCache();
  const now = Date.now();

  const users = updateUserPresence_(cache, room, cid, name, !!speaking, now);
  return { ok: true, users: users, serverTime: now };
}

/**
 * Enqueue a WebRTC signaling message (offer, answer, ice) for a target peer.
 */
function sendSignal(payload) {
  if (!payload || !payload.toId || !payload.fromId || !payload.type) {
    return { ok: false, error: 'Invalid signal payload' };
  }
  const room = sanitizeRoomId_(payload.roomId || payload.room);
  if (!verifyRoomToken_(room, payload.roomToken)) {
    return { ok: false, error: 'Unauthorized room access' };
  }

  const fromId = sanitizeId_(payload.fromId);
  const toId = sanitizeId_(payload.toId);
  const sigKey = keySignal_(room, toId);
  const cache = CacheService.getScriptCache();
  const lock = LockService.getScriptLock();

  const msg = {
    fromId: fromId,
    type: String(payload.type).slice(0, 16),
    data: payload.data || null,
    ts: Date.now()
  };

  if (lock.tryLock(2000)) {
    try {
      let queue = [];
      const raw = cache.get(sigKey);
      if (raw) {
        try { queue = JSON.parse(raw) || []; } catch (e) { queue = []; }
      }
      queue.push(msg);
      if (queue.length > 30) {
        queue = queue.slice(queue.length - 30);
      }
      cache.put(sigKey, JSON.stringify(queue), SIGNAL_TTL_SEC);
    } finally {
      lock.releaseLock();
    }
  }
  return { ok: true };
}

/**
 * Poll for any new audio chunks after lastSeq, pending WebRTC signals, and room presence.
 */
function pollRoom(roomId, clientId, userName, lastSeq, shouldUpdatePresence, roomToken, ownerKey) {
  const room = sanitizeRoomId_(roomId);
  if (!verifyRoomToken_(room, roomToken)) {
    return { ok: false, error: 'Unauthorized room access' };
  }

  const cid = sanitizeId_(clientId);
  const name = sanitizeName_(userName);
  const oKey = ownerKey !== undefined && ownerKey !== null ? String(ownerKey).trim() : '';
  const prevSeq = Math.max(0, Number(lastSeq) || 0);
  const cache = CacheService.getScriptCache();
  const now = Date.now();

  const metaKey = keyMeta_(room);
  const usersKey = keyUsers_(room);
  const sigKey = keySignal_(room, cid);
  const pendingKey = keyPending_(room);

  const roomsMap = getRoomsMap_();
  const roomObj = roomsMap[room];
  const isHost = isRoomHost_(roomObj, cid, oKey);

  const batchKeys = isHost ? [metaKey, usersKey, sigKey, pendingKey] : [metaKey, usersKey, sigKey];
  const baseMap = cache.getAll(batchKeys);

  let currentSeq = 0;
  if (baseMap[metaKey]) {
    try {
      currentSeq = Number(JSON.parse(baseMap[metaKey]).seq) || 0;
    } catch (e) {}
  }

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
          } catch (err) {}
        }
      }
    }
  }

  let signals = [];
  if (baseMap[sigKey]) {
    try {
      signals = JSON.parse(baseMap[sigKey]) || [];
    } catch (e) {
      signals = [];
    }
    if (signals.length > 0) {
      cache.remove(sigKey);
    }
  }

  let users;
  if (shouldUpdatePresence) {
    users = updateUserPresenceFromRaw_(cache, usersKey, baseMap[usersKey], cid, name, null, now);
  } else {
    users = parseActiveUsersFromRaw_(baseMap[usersKey], now);
  }

  const pendingRequests = isHost ? parsePendingListFromRaw_(baseMap[pendingKey]) : [];

  return {
    ok: true,
    seq: currentSeq,
    chunks: chunks,
    signals: signals,
    users: users,
    pendingRequests: pendingRequests,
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
  } catch (err) {}
  return { ok: true };
}

/* ==================== Internal Helpers ==================== */

function getServerSecret_() {
  const props = PropertiesService.getScriptProperties();
  let secret = props.getProperty(PROP_SECRET_KEY);
  if (!secret) {
    secret = Utilities.getUuid() + '_' + Date.now();
    props.setProperty(PROP_SECRET_KEY, secret);
  }
  return secret;
}

function sha256Hex_(text) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(text), Utilities.Charset.UTF_8);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const v = (bytes[i] + 256) % 256;
    hex += (v < 16 ? '0' : '') + v.toString(16);
  }
  return hex;
}

function hashPassword_(password) {
  return sha256Hex_('servtalk_pw:' + String(password));
}

function hashHostKey_(ownerKey) {
  return sha256Hex_('servtalk_host:' + String(ownerKey));
}

function isRoomHost_(roomObj, cid, ownerKey) {
  if (!roomObj) return false;
  if (roomObj.hostKeyHash && ownerKey && hashHostKey_(ownerKey) === roomObj.hostKeyHash) {
    return true;
  }
  if (roomObj.hostId && roomObj.hostId === cid) {
    return true;
  }
  return false;
}

function makeRoomToken_(roomId, passHash) {
  return sha256Hex_(getServerSecret_() + ':' + roomId + ':' + (passHash || '')).slice(0, 32);
}

function verifyRoomToken_(roomId, token) {
  const roomsMap = getRoomsMap_();
  const roomObj = roomsMap[roomId];
  if (!roomObj) return false;
  if (!token) return false;
  return String(token) === makeRoomToken_(roomId, roomObj.passHash || '');
}

function getRoomsMap_() {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(PROP_ROOMS_KEY);
  let map = null;
  if (raw) {
    try { map = JSON.parse(raw); } catch (e) { map = null; }
  }
  if (!map || typeof map !== 'object') {
    map = {};
  }
  // Remove legacy default 'main' room if present
  if (Object.prototype.hasOwnProperty.call(map, 'main')) {
    delete map.main;
    props.setProperty(PROP_ROOMS_KEY, JSON.stringify(map));
  }
  return map;
}

function saveRoomsMap_(map) {
  PropertiesService.getScriptProperties().setProperty(PROP_ROOMS_KEY, JSON.stringify(map));
}

function keyMeta_(room) {
  return 'st:' + room + ':meta';
}

function keyChunk_(room, seq) {
  return 'st:' + room + ':c:' + seq;
}

function keyUsers_(room) {
  return 'st:' + room + ':users';
}

function keySignal_(room, clientId) {
  return 'st:' + room + ':sig:' + clientId;
}

function keyPending_(room) {
  return 'st:' + room + ':pending';
}

function keyApproved_(room) {
  return 'st:' + room + ':approved';
}

function getPendingMap_(cache, room) {
  const raw = cache.get(keyPending_(room));
  if (!raw) return {};
  try { return JSON.parse(raw) || {}; } catch (e) { return {}; }
}

function upsertPendingRequest_(cache, room, cid, name, status, now) {
  const lock = LockService.getScriptLock();
  if (lock.tryLock(2500)) {
    try {
      const map = getPendingMap_(cache, room);
      map[cid] = { id: cid, name: name, status: status, requestedAt: now };
      cache.put(keyPending_(room), JSON.stringify(map), PENDING_TTL_SEC);
    } finally {
      lock.releaseLock();
    }
  }
}

function parsePendingListFromRaw_(raw) {
  if (!raw) return [];
  try {
    const map = JSON.parse(raw) || {};
    const list = [];
    const ids = Object.keys(map);
    for (let i = 0; i < ids.length; i++) {
      const p = map[ids[i]];
      if (p && p.status === 'pending') {
        list.push({ id: p.id, name: p.name, requestedAt: p.requestedAt || 0 });
      }
    }
    return list;
  } catch (e) {
    return [];
  }
}

function getPendingList_(cache, room) {
  return parsePendingListFromRaw_(cache.get(keyPending_(room)));
}

function isMemberApproved_(cache, room, cid) {
  const raw = cache.get(keyApproved_(room));
  if (!raw) return false;
  try {
    const map = JSON.parse(raw) || {};
    return !!map[cid];
  } catch (e) {
    return false;
  }
}

function markMemberApproved_(cache, room, cid) {
  let map = {};
  const raw = cache.get(keyApproved_(room));
  if (raw) {
    try { map = JSON.parse(raw) || {}; } catch (e) { map = {}; }
  }
  map[cid] = Date.now();
  cache.put(keyApproved_(room), JSON.stringify(map), APPROVED_TTL_SEC);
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
  return updateUserPresenceFromRaw_(cache, usersKey, cache.get(usersKey), clientId, userName, speakingOrNull, now);
}

function updateUserPresenceFromRaw_(cache, usersKey, raw, clientId, userName, speakingOrNull, now) {
  let map = {};
  if (raw) {
    try { map = JSON.parse(raw) || {}; } catch (err) { map = {}; }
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

function parseActiveUsersFromRaw_(raw, now) {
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
