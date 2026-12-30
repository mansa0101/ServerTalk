/**
 * ServTalk - Google Apps Script Live Voice Push-to-Talk & User Auth Server
 *
 * - User Accounts (6-digit login PIN stored as salted SHA-256 + Master role): Google Sheets (auto-created 'ServTalk_Users_DB')
 * - 6-Digit Email Code Verification (Register & Reset Password): MailApp + CacheService
 * - Persistent Room Registry & Creator Approval: PropertiesService + CacheService
 * - Low-Latency Audio Relay, Presence & WebRTC Signaling: CacheService + LockService
 */

const CHUNK_TTL_SEC = 60;
const META_TTL_SEC = 3600;
const USERS_TTL_SEC = 300;
const SIGNAL_TTL_SEC = 45;
const PENDING_TTL_SEC = 300;
const APPROVED_TTL_SEC = 3600;
const PIN_TTL_SEC = 600;         // 6-digit PIN valid for 10 minutes
const MAX_PIN_FAILURES = 5;       // Wrong tries allowed per account before a pause
const PIN_LOCK_MS = 15 * 60 * 1000;
const USER_STALE_MS = 15000;
const MAX_CATCHUP_CHUNKS = 6;
const MAX_CHUNK_B64_LEN = 95000;

const PROP_ROOMS_KEY = 'SERVTALK_ROOMS_V1';
const PROP_SECRET_KEY = 'SERVTALK_SERVER_SECRET';
const USER_SPREADSHEET_ID = '1-rHHqXIEjYozAptXCrbaywLpiMnrGmZy6S_A0vStfkQ';
const USERS_SHEET_NAME = 'Users';

/**
 * Run this function ONCE in the Apps Script Editor to authorize Google Sheets & MailApp
 * and see the URL of your Users Google Sheet.
 */
function setupUserDatabase() {
  const sheet = getUsersSheet_();
  const ss = sheet.getParent();
  Logger.log('ServTalk Users Sheet URL: ' + ss.getUrl());
  return { ok: true, sheetUrl: ss.getUrl(), spreadsheetId: ss.getId() };
}

/**
 * Web App entry point (HTML launcher or JSON API when ?action=... is provided).
 */
function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};

  if (params.action) {
    return jsonResponse_(handleApiAction_(params.action, params));
  }

  const template = HtmlService.createTemplateFromFile('Index');
  template.initialRoom = '';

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
  try {
    switch (String(action)) {
      // Account Auth
      case 'requestRegisterPin':
        return requestRegisterPin(data);
      case 'confirmRegister':
        return confirmRegister(data);
      case 'loginUser':
        return loginUser(data);
      case 'verifySession':
        return verifySession(data);
      case 'requestResetPin':
        return requestResetPin(data);
      case 'confirmResetPassword':
        return confirmResetPassword(data);

      // Master Admin (User & Group Management)
      case 'listUsers':
        return listUsersAdmin(data);
      case 'approveUser':
        return approveUserAccount(data);
      case 'updateUserRole':
        return updateUserRole(data);
      case 'deleteUser':
        return deleteUserAccount(data);

      // Room Management
      case 'rooms':
        return listRooms();
      case 'createRoom':
        return createRoom(data);
      case 'deleteRoom':
        return deleteRoom(data);
      case 'join':
        return joinRoom(data.roomId || data.room, data.clientId, data.userName, data.password, data.ownerKey, data.authToken);
      case 'checkApproval':
        return checkApproval(data.roomId || data.room, data.clientId, data.userName);
      case 'approveMember':
        return approveMember(data);
      case 'cancelJoin':
        return cancelJoin(data.roomId || data.room, data.clientId);

      // Voice Relay & WebRTC Signaling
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
          data.ownerKey,
          data.authToken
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
  } catch (err) {
    return { ok: false, error: 'Server error: ' + (err && err.message ? err.message : String(err)) };
  }
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ==================== User Auth (Google Sheets + 6-Digit Email PIN) ==================== */

function getUsersSheet_() {
  const ss = SpreadsheetApp.openById(USER_SPREADSHEET_ID);
  let sheet = ss.getSheetByName(USERS_SHEET_NAME);
  if (!sheet) {
    const first = ss.getSheets()[0];
    if (first && first.getLastRow() === 0) {
      first.setName(USERS_SHEET_NAME);
      sheet = first;
    } else {
      sheet = ss.insertSheet(USERS_SHEET_NAME);
    }
  }

  if (sheet.getLastRow() === 0) {
    sheet.appendRow(['username', 'email', 'passwordHash', 'salt', 'role', 'status', 'createdAt', 'updatedAt']);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function findUserRow_(sheet, username) {
  const target = normalizeUsername_(username);
  if (!target) return null;
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  const values = sheet.getRange(2, 1, lastRow - 1, 8).getValues();
  for (let i = 0; i < values.length; i++) {
    const rowUser = normalizeUsername_(values[i][0]);
    if (rowUser === target) {
      const rawStatus = String(values[i][5] || '').trim().toLowerCase();
      const status = (rawStatus === 'true' || rawStatus === 'approved') ? 'approved' : (rawStatus || 'pending');
      return {
        rowIndex: i + 2,
        username: String(values[i][0]).trim(),
        email: String(values[i][1]).trim(),
        passwordHash: String(values[i][2]).trim(),
        salt: String(values[i][3]).trim(),
        role: String(values[i][4] || 'User').trim(),
        status: status,
        createdAt: String(values[i][6] || '')
      };
    }
  }
  return null;
}

function findUserByEmail_(sheet, email) {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return null;
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  const values = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
  for (let i = 0; i < values.length; i++) {
    if (String(values[i][1] || '').trim().toLowerCase() === target) {
      return String(values[i][0]).trim();
    }
  }
  return null;
}

/**
 * Register Step 1: Validate username/email/password and send 6-digit PIN to email.
 */
function requestRegisterPin(payload) {
  const username = sanitizeUsername_(payload && payload.username);
  const email = String((payload && payload.email) || '').trim().toLowerCase();
  const password = String((payload && payload.password) || '');

  if (username.length < 3) {
    return { ok: false, error: 'ชื่อผู้ใช้ (Username) ต้องมีอย่างน้อย 3 ตัวอักษร (a-z, 0-9, _, -)' };
  }
  if (!isValidEmail_(email)) {
    return { ok: false, error: 'รูปแบบอีเมลไม่ถูกต้อง' };
  }
  const pinError = loginPinError_(password);
  if (pinError) return { ok: false, error: pinError };

  const sheet = getUsersSheet_();
  if (findUserRow_(sheet, username)) {
    return { ok: false, error: 'ชื่อผู้ใช้ "' + username + '" ถูกใช้งานแล้ว' };
  }
  if (findUserByEmail_(sheet, email)) {
    return { ok: false, error: 'อีเมลนี้ถูกลงทะเบียนไว้แล้ว' };
  }

  const pin = generate6DigitPin_();
  const salt = generateSalt_();
  const passwordHash = hashUserPassword_(password, salt);

  const cache = CacheService.getScriptCache();
  cache.put(
    keyRegPin_(username),
    JSON.stringify({
      username: username,
      email: email,
      passwordHash: passwordHash,
      salt: salt,
      pin: pin,
      createdAt: Date.now()
    }),
    PIN_TTL_SEC
  );

  sendPinEmail_(
    email,
    'ServTalk - รหัสยืนยัน 6 หลักสำหรับการสมัครสมาชิก',
    'สวัสดีคุณ ' + username + ',\n\n' +
    'รหัสยืนยัน 6 หลักสำหรับการสมัครสมาชิก ServTalk ของคุณคือ:\n\n' +
    '    ' + pin + '\n\n' +
    'รหัสนี้มีอายุ 10 นาที หากคุณไม่ได้ทำรายการ กรุณาละเว้นอีเมลนี้'
  );

  return {
    ok: true,
    username: username,
    maskedEmail: maskEmail_(email),
    message: 'ส่งรหัสยืนยัน 6 หลักไปที่ ' + maskEmail_(email) + ' แล้ว'
  };
}

/**
 * Register Step 2: Verify 6-digit PIN and save encrypted user to Google Sheet.
 */
function confirmRegister(payload) {
  const username = sanitizeUsername_(payload && payload.username);
  const pin = String((payload && payload.pin) || '').trim();

  if (!username || !/^\d{6}$/.test(pin)) {
    return { ok: false, error: 'กรุณากรอกรหัสยืนยัน 6 หลักจากอีเมล' };
  }

  const cache = CacheService.getScriptCache();
  const key = keyRegPin_(username);
  const raw = cache.get(key);
  if (!raw) {
    return { ok: false, error: 'รหัสยืนยันหมดอายุหรือไม่พบคำขอ กรุณากดส่งรหัสใหม่' };
  }

  const limitError = countPinAttempt_('reg', username);
  if (limitError) return { ok: false, error: limitError };

  const pending = JSON.parse(raw);
  if (pending.pin !== pin) {
    return { ok: false, error: 'รหัสยืนยันจากอีเมลไม่ถูกต้อง' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return { ok: false, error: 'เซิร์ฟเวอร์กำลังยุ่ง กรุณาลองใหม่' };
  }

  try {
    const sheet = getUsersSheet_();
    if (findUserRow_(sheet, username)) {
      return { ok: false, error: 'ชื่อผู้ใช้นี้ถูกสมัครไปแล้ว' };
    }

    // First user in the entire system becomes approved Master; all subsequent users wait for Master approval
    const isFirstUser = (sheet.getLastRow() < 2);
    const role = isFirstUser ? 'Master' : 'User';
    const status = isFirstUser ? 'approved' : 'pending';
    const nowIso = new Date().toISOString();
    sheet.appendRow([
      pending.username,
      pending.email,
      pending.passwordHash,
      pending.salt,
      role,
      status,
      nowIso,
      nowIso
    ]);

    cache.remove(key);
    clearPinAttempts_('reg', username);

    if (status !== 'approved') {
      return {
        ok: true,
        pendingMasterApproval: true,
        message: 'ยืนยันอีเมลสำเร็จแล้ว! บัญชีของคุณกำลังรอผู้ดูแล (Master) อนุมัติก่อนเข้าใช้งาน'
      };
    }

    const authToken = makeUserAuthToken_(pending.username, pending.passwordHash);
    return {
      ok: true,
      pendingMasterApproval: false,
      user: {
        username: pending.username,
        email: pending.email,
        role: role,
        status: status
      },
      authToken: authToken
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Login with Username + PIN verified against encrypted hash in Google Sheet.
 * Accounts created before PINs still log in here with their old password.
 */
function loginUser(payload) {
  const username = sanitizeUsername_(payload && payload.username);
  const password = String((payload && payload.password) || '');

  if (!username || !password) {
    return { ok: false, error: 'กรุณากรอกชื่อผู้ใช้และ PIN' };
  }

  const sheet = getUsersSheet_();
  const user = findUserRow_(sheet, username);
  if (!user) {
    return { ok: false, error: 'ไม่พบชื่อผู้ใช้นี้ในระบบ' };
  }

  const limitError = countPinAttempt_('login', user.username);
  if (limitError) return { ok: false, error: limitError };

  const computedHash = hashUserPassword_(password, user.salt);
  if (computedHash !== user.passwordHash) {
    return { ok: false, error: 'PIN หรือรหัสผ่านไม่ถูกต้อง' };
  }
  clearPinAttempts_('login', user.username);
  if (user.status !== 'approved') {
    return { ok: false, error: 'บัญชีของคุณกำลังรอผู้ดูแล (Master) อนุมัติการใช้งาน' };
  }

  const authToken = makeUserAuthToken_(user.username, user.passwordHash);
  return {
    ok: true,
    user: {
      username: user.username,
      email: user.email,
      role: user.role || 'User',
      status: user.status
    },
    authToken: authToken
  };
}

/**
 * Verify an existing authToken (returns fresh role/status from Google Sheet).
 */
function verifySession(payload) {
  const username = sanitizeUsername_(payload && payload.username);
  const authToken = String((payload && payload.authToken) || '').trim();
  const user = getAuthenticatedUser_(username, authToken);
  if (!user || user.status !== 'approved') {
    return { ok: false, error: 'Session หมดอายุ หรือบัญชียังไม่ได้รับอนุมัติ' };
  }
  return {
    ok: true,
    user: {
      username: user.username,
      email: user.email,
      role: user.role,
      status: user.status
    }
  };
}

/* ==================== Master Admin APIs ==================== */

function requireMaster_(payload) {
  const username = sanitizeUsername_(payload && payload.username);
  const authToken = String((payload && payload.authToken) || '').trim();
  const user = getAuthenticatedUser_(username, authToken);
  if (!user || user.status !== 'approved' || String(user.role).toLowerCase() !== 'master') {
    return null;
  }
  return user;
}

function listUsersAdmin(payload) {
  const master = requireMaster_(payload);
  if (!master) {
    return { ok: false, error: 'เฉพาะผู้ใช้ระดับ Master เท่านั้น' };
  }

  const sheet = getUsersSheet_();
  const lastRow = sheet.getLastRow();
  const users = [];
  if (lastRow >= 2) {
    const values = sheet.getRange(2, 1, lastRow - 1, 8).getValues();
    for (let i = 0; i < values.length; i++) {
      const uname = String(values[i][0] || '').trim();
      if (!uname) continue;
      const rawStatus = String(values[i][5] || '').trim().toLowerCase();
      const status = (rawStatus === 'true' || rawStatus === 'approved') ? 'approved' : (rawStatus || 'pending');
      users.push({
        username: uname,
        email: String(values[i][1] || '').trim(),
        role: String(values[i][4] || 'User').trim(),
        status: status,
        createdAt: String(values[i][6] || '')
      });
    }
  }
  return { ok: true, users: users };
}

function approveUserAccount(payload) {
  const master = requireMaster_(payload);
  if (!master) {
    return { ok: false, error: 'เฉพาะผู้ใช้ระดับ Master เท่านั้น' };
  }

  const targetUsername = sanitizeUsername_(payload && payload.targetUsername);
  const approve = payload && (payload.approve === true || payload.approve === 'true' || payload.approve === '1');
  const assignRole = (payload && String(payload.role || '').toLowerCase() === 'master') ? 'Master' : 'User';

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(4000)) return { ok: false, error: 'เซิร์ฟเวอร์กำลังยุ่ง กรุณาลองใหม่' };

  try {
    const sheet = getUsersSheet_();
    const target = findUserRow_(sheet, targetUsername);
    if (!target) return { ok: false, error: 'ไม่พบผู้ใช้ "' + targetUsername + '"' };

    if (approve) {
      sheet.getRange(target.rowIndex, 5).setValue(assignRole);
      sheet.getRange(target.rowIndex, 6).setValue('approved');
      sheet.getRange(target.rowIndex, 8).setValue(new Date().toISOString());
    } else {
      sheet.deleteRow(target.rowIndex);
    }
    return listUsersAdmin(payload);
  } finally {
    lock.releaseLock();
  }
}

function updateUserRole(payload) {
  const master = requireMaster_(payload);
  if (!master) {
    return { ok: false, error: 'เฉพาะผู้ใช้ระดับ Master เท่านั้น' };
  }

  const targetUsername = sanitizeUsername_(payload && payload.targetUsername);
  const newRole = String(payload && payload.newRole || '').toLowerCase() === 'master' ? 'Master' : 'User';

  if (normalizeUsername_(targetUsername) === normalizeUsername_(master.username) && newRole !== 'Master') {
    return { ok: false, error: 'ไม่สามารถลดสิทธิ์ Master ของบัญชีตัวเองได้' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(4000)) return { ok: false, error: 'เซิร์ฟเวอร์กำลังยุ่ง กรุณาลองใหม่' };

  try {
    const sheet = getUsersSheet_();
    const target = findUserRow_(sheet, targetUsername);
    if (!target) return { ok: false, error: 'ไม่พบผู้ใช้ "' + targetUsername + '"' };

    sheet.getRange(target.rowIndex, 5).setValue(newRole);
    sheet.getRange(target.rowIndex, 8).setValue(new Date().toISOString());
    return listUsersAdmin(payload);
  } finally {
    lock.releaseLock();
  }
}

function deleteUserAccount(payload) {
  const master = requireMaster_(payload);
  if (!master) {
    return { ok: false, error: 'เฉพาะผู้ใช้ระดับ Master เท่านั้น' };
  }

  const targetUsername = sanitizeUsername_(payload && payload.targetUsername);
  if (normalizeUsername_(targetUsername) === normalizeUsername_(master.username)) {
    return { ok: false, error: 'ไม่สามารถลบบัญชีของตัวเองได้' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(4000)) return { ok: false, error: 'เซิร์ฟเวอร์กำลังยุ่ง กรุณาลองใหม่' };

  try {
    const sheet = getUsersSheet_();
    const target = findUserRow_(sheet, targetUsername);
    if (!target) return { ok: false, error: 'ไม่พบผู้ใช้ "' + targetUsername + '"' };

    sheet.deleteRow(target.rowIndex);
    return listUsersAdmin(payload);
  } finally {
    lock.releaseLock();
  }
}

/**
 * Reset Password Step 1: Enter username + new password -> send 6-digit PIN to registered email.
 */
function requestResetPin(payload) {
  const username = sanitizeUsername_(payload && payload.username);
  const newPassword = String((payload && payload.newPassword) || '');

  if (!username) {
    return { ok: false, error: 'กรุณากรอกชื่อผู้ใช้ (Username)' };
  }
  const pinError = loginPinError_(newPassword);
  if (pinError) return { ok: false, error: pinError };

  const sheet = getUsersSheet_();
  const user = findUserRow_(sheet, username);
  if (!user) {
    return { ok: false, error: 'ไม่พบชื่อผู้ใช้ "' + username + '" ในระบบ' };
  }
  if (!isValidEmail_(user.email)) {
    return { ok: false, error: 'บัญชีนี้ยังไม่มีอีเมลสำหรับรับรหัสยืนยัน' };
  }

  const pin = generate6DigitPin_();
  const newSalt = generateSalt_();
  const newHash = hashUserPassword_(newPassword, newSalt);

  const cache = CacheService.getScriptCache();
  cache.put(
    keyResetPin_(user.username),
    JSON.stringify({
      username: user.username,
      newHash: newHash,
      newSalt: newSalt,
      pin: pin,
      createdAt: Date.now()
    }),
    PIN_TTL_SEC
  );

  sendPinEmail_(
    user.email,
    'ServTalk - รหัสยืนยัน 6 หลักสำหรับการเปลี่ยน PIN เข้าสู่ระบบ',
    'สวัสดีคุณ ' + user.username + ',\n\n' +
    'มีคำขอเปลี่ยน PIN เข้าสู่ระบบของบัญชี ServTalk ของคุณ\n' +
    'รหัสยืนยัน 6 หลักคือ:\n\n' +
    '    ' + pin + '\n\n' +
    'รหัสนี้มีอายุ 10 นาที หากคุณไม่ได้ทำรายการ กรุณาละเว้นอีเมลนี้'
  );

  return {
    ok: true,
    username: user.username,
    maskedEmail: maskEmail_(user.email),
    message: 'ส่งรหัสยืนยัน 6 หลักไปที่ ' + maskEmail_(user.email) + ' แล้ว'
  };
}

/**
 * Reset Password Step 2: Verify 6-digit PIN and update encrypted password in Google Sheet.
 */
function confirmResetPassword(payload) {
  const username = sanitizeUsername_(payload && payload.username);
  const pin = String((payload && payload.pin) || '').trim();

  if (!username || !/^\d{6}$/.test(pin)) {
    return { ok: false, error: 'กรุณากรอกรหัสยืนยัน 6 หลักจากอีเมล' };
  }

  const cache = CacheService.getScriptCache();
  const key = keyResetPin_(username);
  const raw = cache.get(key);
  if (!raw) {
    return { ok: false, error: 'รหัสยืนยันหมดอายุหรือไม่พบคำขอ กรุณากดส่งรหัสใหม่' };
  }

  const limitError = countPinAttempt_('reset', username);
  if (limitError) return { ok: false, error: limitError };

  const pending = JSON.parse(raw);
  if (pending.pin !== pin) {
    return { ok: false, error: 'รหัสยืนยันจากอีเมลไม่ถูกต้อง' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return { ok: false, error: 'เซิร์ฟเวอร์กำลังยุ่ง กรุณาลองใหม่' };
  }

  try {
    const sheet = getUsersSheet_();
    const user = findUserRow_(sheet, pending.username);
    if (!user) {
      return { ok: false, error: 'ไม่พบบัญชีผู้ใช้นี้' };
    }

    // Update passwordHash (col 3), salt (col 4), updatedAt (col 8)
    sheet.getRange(user.rowIndex, 3).setValue(pending.newHash);
    sheet.getRange(user.rowIndex, 4).setValue(pending.newSalt);
    sheet.getRange(user.rowIndex, 8).setValue(new Date().toISOString());

    cache.remove(key);
    clearPinAttempts_('reset', username);
    clearPinAttempts_('login', username);

    if (user.status !== 'approved') {
      return { ok: true, message: 'เปลี่ยน PIN เรียบร้อยแล้ว บัญชีของคุณกำลังรอผู้ดูแล (Master) อนุมัติการใช้งาน' };
    }
    return {
      ok: true,
      message: 'เปลี่ยน PIN เรียบร้อยแล้ว',
      user: {
        username: user.username,
        email: user.email,
        role: user.role || 'User',
        status: user.status
      },
      authToken: makeUserAuthToken_(user.username, pending.newHash)
    };
  } finally {
    lock.releaseLock();
  }
}

/* ==================== Room Management & Approval ==================== */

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
      requireApproval: true,
      createdBy: r.createdBy || '',
      onlineCount: activeUsers.length,
      createdAt: r.createdAt || 0
    };
  });

  rooms.sort(function (a, b) {
    return (b.createdAt || 0) - (a.createdAt || 0);
  });

  return { ok: true, rooms: rooms, serverTime: now };
}

function createRoom(payload) {
  const rawName = payload && payload.roomName ? String(payload.roomName).trim() : '';
  const password = payload && payload.password !== undefined ? String(payload.password).trim() : '';
  const createdBy = sanitizeName_(payload && payload.userName ? payload.userName : 'User');
  const hostId = sanitizeId_(payload && payload.clientId ? payload.clientId : 'host');
  const ownerKey = payload && payload.ownerKey ? String(payload.ownerKey).trim() : '';
  const hostUsername = sanitizeUsername_(payload && payload.username ? payload.username : createdBy);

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
      requireApproval: true,
      hostId: hostId,
      hostUsername: hostUsername,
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
        requireApproval: true,
        createdBy: roomObj.createdBy,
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
 * Delete a room (Master only).
 */
function deleteRoom(payload) {
  const room = sanitizeRoomId_(payload && (payload.roomId || payload.room));
  const master = requireMaster_(payload);
  if (!master) {
    return { ok: false, error: 'เฉพาะผู้ใช้ระดับ Master เท่านั้นที่สามารถลบกลุ่มได้' };
  }

  const roomsMap = getRoomsMap_();
  const roomObj = roomsMap[room];
  if (!roomObj) {
    return { ok: false, error: 'ไม่พบห้องที่ต้องการลบ' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(4000)) {
    return { ok: false, error: 'เซิร์ฟเวอร์กำลังยุ่ง กรุณาลองใหม่' };
  }

  try {
    const freshMap = getRoomsMap_();
    if (freshMap[room]) {
      delete freshMap[room];
      saveRoomsMap_(freshMap);
    }
    const cache = CacheService.getScriptCache();
    cache.removeAll([keyMeta_(room), keyUsers_(room), keyPending_(room), keyApproved_(room)]);
    return { ok: true, deletedRoomId: room };
  } finally {
    lock.releaseLock();
  }
}

function joinRoom(roomId, clientId, userName, password, ownerKey, authToken) {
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

  const authUser = getAuthenticatedUser_(name, authToken);
  const authedUsername = authUser ? authUser.username : '';

  const cache = CacheService.getScriptCache();
  const now = Date.now();

  let isHost = isRoomHost_(roomObj, cid, oKey, authedUsername);
  if (!isHost && !roomObj.hostKeyHash && !roomObj.hostUsername && oKey) {
    roomObj.hostKeyHash = hashHostKey_(oKey);
    roomObj.hostId = cid;
    if (authedUsername) roomObj.hostUsername = authedUsername;
    saveRoomsMap_(roomsMap);
    isHost = true;
  } else if (isHost && roomObj.hostId !== cid) {
    roomObj.hostId = cid;
    saveRoomsMap_(roomsMap);
  }

  // Enforce creator approval on all rooms for non-host members (first time only — remembered permanently)
  const alreadyApproved = isMemberPermanentlyApproved_(roomObj, cid, oKey, authedUsername) || isMemberApproved_(cache, room, cid);
  if (!isHost && !alreadyApproved) {
    upsertPendingRequest_(cache, room, cid, name, 'pending', now, authedUsername, oKey ? hashHostKey_(oKey) : '');
    return {
      ok: true,
      pendingApproval: true,
      roomId: room,
      roomName: roomObj.name,
      hasPassword: !!roomObj.hasPassword,
      message: 'ส่งคำขอเข้าห้องแล้ว กรุณารอผู้สร้างห้องอนุมัติ (อนุมัติเพียงครั้งแรกครั้งเดียว)...'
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
    requireApproval: true,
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

function checkApproval(roomId, clientId, userName) {
  const room = sanitizeRoomId_(roomId);
  const cid = sanitizeId_(clientId);
  const name = sanitizeName_(userName);
  const roomsMap = getRoomsMap_();
  const roomObj = roomsMap[room];
  if (!roomObj) {
    return { ok: false, status: 'rejected', error: 'ห้องนี้ถูกลบหรือไม่พบในระบบ' };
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
      requireApproval: true,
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

  if (!entry) {
    upsertPendingRequest_(cache, room, cid, name, 'pending', now);
  }
  return { ok: true, status: 'pending' };
}

function approveMember(payload) {
  const room = sanitizeRoomId_(payload && (payload.roomId || payload.room));
  const hostId = sanitizeId_(payload && (payload.hostId || payload.clientId));
  const ownerKey = payload && payload.ownerKey ? String(payload.ownerKey).trim() : '';
  const username = sanitizeUsername_(payload && payload.username);
  const authToken = String((payload && payload.authToken) || '').trim();
  const targetId = sanitizeId_(payload && payload.targetId);
  const approve = payload && (payload.approve === true || payload.approve === 'true' || payload.approve === '1');

  const roomsMap = getRoomsMap_();
  const roomObj = roomsMap[room];
  if (!roomObj) {
    return { ok: false, error: 'ไม่พบห้องนี้' };
  }
  const authUser = getAuthenticatedUser_(username, authToken);
  if (!isRoomHost_(roomObj, hostId, ownerKey, authUser ? authUser.username : '')) {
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
      const pendingEntry = map[targetId];
      if (approve) {
        markMemberApproved_(cache, room, targetId);
        // Save permanent approval in PropertiesService so member never needs approval again for this room
        const freshRooms = getRoomsMap_();
        const freshRoom = freshRooms[room];
        if (freshRoom) {
          if (!freshRoom.approvedUsers || typeof freshRoom.approvedUsers !== 'object') freshRoom.approvedUsers = {};
          if (!freshRoom.approvedOwners || typeof freshRoom.approvedOwners !== 'object') freshRoom.approvedOwners = {};
          const uKey = normalizeUsername_((pendingEntry && (pendingEntry.username || pendingEntry.name)) || '');
          if (uKey) freshRoom.approvedUsers[uKey] = Date.now();
          if (pendingEntry && pendingEntry.ownerKeyHash) freshRoom.approvedOwners[pendingEntry.ownerKeyHash] = Date.now();
          saveRoomsMap_(freshRooms);
        }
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

  if (isFinal || payload.firstChunk === true) {
    updateUserPresence_(cache, room, cid, name, speaking, now);
  }

  return { ok: true, seq: nextSeq, serverTime: now };
}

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
      if (queue.length > 30) queue = queue.slice(queue.length - 30);
      cache.put(sigKey, JSON.stringify(queue), SIGNAL_TTL_SEC);
    } finally {
      lock.releaseLock();
    }
  }
  return { ok: true };
}

function pollRoom(roomId, clientId, userName, lastSeq, shouldUpdatePresence, roomToken, ownerKey, authToken) {
  const room = sanitizeRoomId_(roomId);
  const roomsMap = getRoomsMap_();
  const roomObj = roomsMap[room];
  if (!roomObj) {
    return { ok: false, roomDeleted: true, error: 'ห้องนี้ถูกลบแล้ว' };
  }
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

  const isHost = isRoomHost_(roomObj, cid, oKey, normalizeUsername_(name));
  const batchKeys = isHost ? [metaKey, usersKey, sigKey, pendingKey] : [metaKey, usersKey, sigKey];
  const baseMap = cache.getAll(batchKeys);

  let currentSeq = 0;
  if (baseMap[metaKey]) {
    try { currentSeq = Number(JSON.parse(baseMap[metaKey]).seq) || 0; } catch (e) {}
  }

  const chunks = [];
  if (currentSeq > prevSeq) {
    const startSeq = Math.max(prevSeq + 1, currentSeq - MAX_CATCHUP_CHUNKS + 1);
    const keys = [];
    for (let s = startSeq; s <= currentSeq; s++) keys.push(keyChunk_(room, s));
    if (keys.length > 0) {
      const rawMap = cache.getAll(keys);
      for (let s = startSeq; s <= currentSeq; s++) {
        const raw = rawMap[keyChunk_(room, s)];
        if (raw) {
          try { chunks.push(JSON.parse(raw)); } catch (err) {}
        }
      }
    }
  }

  let signals = [];
  if (baseMap[sigKey]) {
    try { signals = JSON.parse(baseMap[sigKey]) || []; } catch (e) { signals = []; }
    if (signals.length > 0) cache.remove(sigKey);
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

function loginPinError_(pin) {
  if (!/^\d{6}$/.test(pin)) return 'PIN เข้าสู่ระบบต้องเป็นตัวเลข 6 หลัก';
  if (/^(\d)\1{5}$/.test(pin) || '01234567890'.indexOf(pin) !== -1 || '09876543210'.indexOf(pin) !== -1) {
    return 'PIN นี้เดาง่ายเกินไป กรุณาอย่าใช้เลขซ้ำทั้งหมดหรือเลขเรียงกัน';
  }
  return '';
}

/**
 * Counts one try before the PIN is checked, so parallel requests cannot get extra guesses.
 * Returns an error message once the account is paused, or '' when the try may go ahead.
 */
function countPinAttempt_(kind, username) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return 'เซิร์ฟเวอร์กำลังยุ่ง กรุณาลองใหม่';
  try {
    const props = PropertiesService.getScriptProperties();
    const key = keyPinAttempts_(kind, username);
    const now = Date.now();
    let state = JSON.parse(props.getProperty(key) || '{"count":0,"until":0}');
    if (now >= state.until) state = { count: 0, until: 0 };
    if (state.count >= MAX_PIN_FAILURES) {
      return 'ใส่รหัสผิดหลายครั้งเกินไป กรุณารออีก ' + Math.ceil((state.until - now) / 60000) + ' นาทีแล้วลองใหม่';
    }
    props.setProperty(key, JSON.stringify({ count: state.count + 1, until: now + PIN_LOCK_MS }));
    return '';
  } finally {
    lock.releaseLock();
  }
}

function clearPinAttempts_(kind, username) {
  PropertiesService.getScriptProperties().deleteProperty(keyPinAttempts_(kind, username));
}

function keyPinAttempts_(kind, username) {
  return 'SERVTALK_TRIES_' + kind + '_' + normalizeUsername_(username);
}

function generateSalt_() {
  return sha256Hex_(Utilities.getUuid() + ':' + Date.now() + ':' + Math.random()).slice(0, 24);
}

function generate6DigitPin_() {
  return String(Math.floor(100000 + Math.random() * 900000));
}

function hashUserPassword_(password, salt) {
  return sha256Hex_('st_user_pw:' + String(salt) + ':' + String(password) + ':' + getServerSecret_());
}

function makeUserAuthToken_(username, passwordHash) {
  return sha256Hex_('st_auth:' + normalizeUsername_(username) + ':' + String(passwordHash) + ':' + getServerSecret_()).slice(0, 40);
}

function getAuthenticatedUser_(username, authToken) {
  if (!username || !authToken) return null;
  try {
    const sheet = getUsersSheet_();
    const user = findUserRow_(sheet, username);
    if (!user) return null;
    const expected = makeUserAuthToken_(user.username, user.passwordHash);
    if (String(authToken) !== expected) return null;
    return user;
  } catch (e) {
    return null;
  }
}

function sendPinEmail_(toEmail, subject, body) {
  MailApp.sendEmail({
    to: toEmail,
    subject: subject,
    body: body,
    name: 'ServTalk Security'
  });
}

function maskEmail_(email) {
  const parts = String(email || '').split('@');
  if (parts.length !== 2) return email;
  const local = parts[0];
  const masked = local.length <= 2 ? (local[0] + '*') : (local.slice(0, 2) + '***');
  return masked + '@' + parts[1];
}

function isValidEmail_(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function hashPassword_(password) {
  return sha256Hex_('servtalk_pw:' + String(password));
}

function hashHostKey_(ownerKey) {
  return sha256Hex_('servtalk_host:' + String(ownerKey));
}

function isRoomHost_(roomObj, cid, ownerKey, authedUsername) {
  if (!roomObj) return false;
  if (roomObj.hostUsername && authedUsername && normalizeUsername_(roomObj.hostUsername) === normalizeUsername_(authedUsername)) {
    return true;
  }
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
  if (Object.prototype.hasOwnProperty.call(map, 'main')) {
    delete map.main;
    props.setProperty(PROP_ROOMS_KEY, JSON.stringify(map));
  }
  return map;
}

function saveRoomsMap_(map) {
  PropertiesService.getScriptProperties().setProperty(PROP_ROOMS_KEY, JSON.stringify(map));
}

function keyMeta_(room) { return 'st:' + room + ':meta'; }
function keyChunk_(room, seq) { return 'st:' + room + ':c:' + seq; }
function keyUsers_(room) { return 'st:' + room + ':users'; }
function keySignal_(room, clientId) { return 'st:' + room + ':sig:' + clientId; }
function keyPending_(room) { return 'st:' + room + ':pending'; }
function keyApproved_(room) { return 'st:' + room + ':approved'; }
function keyRegPin_(username) { return 'st:regpin:' + normalizeUsername_(username); }
function keyResetPin_(username) { return 'st:resetpin:' + normalizeUsername_(username); }

function getRoomMeta_(cache, room) {
  const raw = cache.get(keyMeta_(room));
  if (!raw) return { seq: 0, updatedAt: 0 };
  try {
    const parsed = JSON.parse(raw);
    return { seq: Number(parsed.seq) || 0, updatedAt: Number(parsed.updatedAt) || 0 };
  } catch (err) {
    return { seq: 0, updatedAt: 0 };
  }
}

function getPendingMap_(cache, room) {
  const raw = cache.get(keyPending_(room));
  if (!raw) return {};
  try { return JSON.parse(raw) || {}; } catch (e) { return {}; }
}

function upsertPendingRequest_(cache, room, cid, name, status, now, username, ownerKeyHash) {
  const lock = LockService.getScriptLock();
  if (lock.tryLock(2500)) {
    try {
      const map = getPendingMap_(cache, room);
      map[cid] = {
        id: cid,
        name: name,
        username: username || '',
        ownerKeyHash: ownerKeyHash || '',
        status: status,
        requestedAt: now
      };
      cache.put(keyPending_(room), JSON.stringify(map), PENDING_TTL_SEC);
    } finally {
      lock.releaseLock();
    }
  }
}

function isMemberPermanentlyApproved_(roomObj, cid, ownerKey, authedUsername) {
  if (!roomObj) return false;
  const uKey = normalizeUsername_(authedUsername);
  if (uKey && roomObj.approvedUsers && roomObj.approvedUsers[uKey]) {
    return true;
  }
  if (ownerKey && roomObj.approvedOwners && roomObj.approvedOwners[hashHostKey_(ownerKey)]) {
    return true;
  }
  return false;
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
  try { return !!(JSON.parse(raw) || {})[cid]; } catch (e) { return false; }
}

function markMemberApproved_(cache, room, cid) {
  let map = {};
  const raw = cache.get(keyApproved_(room));
  if (raw) { try { map = JSON.parse(raw) || {}; } catch (e) { map = {}; } }
  map[cid] = Date.now();
  cache.put(keyApproved_(room), JSON.stringify(map), APPROVED_TTL_SEC);
}

function updateUserPresence_(cache, room, clientId, userName, speakingOrNull, now) {
  const usersKey = keyUsers_(room);
  return updateUserPresenceFromRaw_(cache, usersKey, cache.get(usersKey), clientId, userName, speakingOrNull, now);
}

function updateUserPresenceFromRaw_(cache, usersKey, raw, clientId, userName, speakingOrNull, now) {
  let map = {};
  if (raw) { try { map = JSON.parse(raw) || {}; } catch (err) { map = {}; } }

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
      if (u.speaking && (now - (u.speakingAt || 0) > 6000)) u.speaking = false;
      pruned[id] = u;
      list.push({ id: u.id, name: u.name, speaking: !!u.speaking });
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

function normalizeUsername_(val) {
  return String(val || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 24);
}

function sanitizeUsername_(val) {
  return String(val || '').trim().replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 24);
}

function sanitizeRoomId_(val) {
  const cleaned = String(val || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24);
  return cleaned;
}

function sanitizeId_(val) {
  const cleaned = String(val || 'anon').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  return cleaned || 'anon';
}

function sanitizeName_(val) {
  const cleaned = String(val || 'User').trim().replace(/[<>]/g, '').slice(0, 24);
  return cleaned || 'User';
}
