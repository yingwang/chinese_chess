/**
 * Firebase online multiplayer for Chinese Chess.
 * Handles 4-digit room creation (with legacy 6-char compatibility), quick match,
 * joining, move sync, and presence.
 */
import { firebaseConfig } from './firebase-config.js';
import { Position, Move, PieceColor } from './model.js';

// New rooms use 4 numeric digits (0000-9999). Legacy 6-character alphanumeric codes
// (no I, L, O, 0 or 1) remain accepted for joining and deep links.
export const CODE_LENGTH = 4;
export const LEGACY_CODE_LENGTH = 6;
export const LEGACY_CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export const STALE_ROOM_MS = 3_600_000;          // 1 hour for non-playing rooms
export const ABANDONED_PLAYING_MS = 86_400_000;  // 24 hours for abandoned playing rooms
export const QUICK_MATCH_MAX_AGE_MS = 300_000;   // 5 minutes for open quick-match entries
export const SHARE_BASE_URL = 'https://yingwang.github.io/chinese_chess/';

export function generateCode() {
  const bytes = new Uint32Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += String(bytes[i] % 10);
  return code;
}

/** Trim and strip spaces/dashes, upper-casing ASCII letters for legacy codes. */
export function normalizeCode(input) {
  return String(input || '').trim().toUpperCase().replace(/[\s-]/g, '');
}

export function isNumericCode(code) {
  return typeof code === 'string' && /^[0-9]{4}$/.test(code);
}

export function isLegacyCode(code) {
  return typeof code === 'string' &&
    code.length === LEGACY_CODE_LENGTH &&
    [...code].every(c => LEGACY_CODE_CHARS.includes(c));
}

export function isValidCode(code) {
  return isNumericCode(code) || isLegacyCode(code);
}

/**
 * Extract a valid 4-digit or legacy 6-character room code from raw user input,
 * a full invite URL (?room=CODE), or a shared invite message. Returns '' if none found.
 */
export function extractCode(input) {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';

  const paramMatch = trimmed.match(/[?&]room=([A-Za-z0-9-]+)/i);
  if (paramMatch) {
    const fromParam = normalizeCode(paramMatch[1]);
    if (isValidCode(fromParam)) return fromParam;
  }

  const whole = normalizeCode(trimmed);
  if (isValidCode(whole)) return whole;

  // Strip URLs before scanning free-form text so port numbers or years in unrelated URLs
  // are never mistaken for a 4-digit room code.
  const stripped = trimmed.replace(/https?:\/\/\S+/gi, ' ');
  const m4 = stripped.match(/(?<![A-Za-z0-9])[0-9]{4}(?![A-Za-z0-9])/);
  if (m4 && isNumericCode(m4[0])) return m4[0];

  const m6 = stripped.match(/(?<![A-Za-z0-9])[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{6}(?![A-Za-z0-9])/);
  if (m6 && isLegacyCode(m6[0])) return m6[0];

  return '';
}

export function buildInviteLink(code, loc = (typeof location !== 'undefined' ? location : null)) {
  const clean = normalizeCode(code);
  if (loc && (loc.protocol === 'http:' || loc.protocol === 'https:')) {
    return `${loc.origin}${loc.pathname}?room=${encodeURIComponent(clean)}`;
  }
  return `${SHARE_BASE_URL}?room=${encodeURIComponent(clean)}`;
}

export function isStaleRoomMeta(meta, serverNow) {
  if (!meta || typeof meta.createdAt !== 'number') return false;
  const age = serverNow - meta.createdAt;
  if (meta.status !== 'playing' && age > STALE_ROOM_MS) return true;
  if (age > ABANDONED_PLAYING_MS) return true;
  return false;
}

function isPermissionDenied(e) {
  return /permission/i.test((e && (e.code || e.message)) || '');
}

/** The result types this page writes and understands; the app (OnlineProtocol.ResultType) has the same. */
export const RESULT_TYPES = ['checkmate', 'stalemate', 'perpetualCheck', 'perpetualChase', 'repetition', 'resign'];

/**
 * A result as read from the room, made whole. Mirrors OnlineProtocol.completeResult in the app.
 */
export function completeResult(result, moveCount) {
  if (!result) return result;
  if (!RESULT_TYPES.includes(result.type)) return { type: 'unknown', winner: null };
  if (result.type !== 'stalemate' || result.winner) return result;
  return { ...result, winner: moveCount % 2 === 0 ? 'black' : 'red' };
}

const START_GRACE_MS = 8000;
const MAX_CODE_ATTEMPTS = 20;

export class OnlineManager {
  constructor() {
    this.db = null;
    this.auth = null;
    this.uid = null;
    this.gameCode = null;
    this.myColor = null; // 'red' or 'black'
    this.gameRef = null;
    this.matchRef = null;
    this.presenceListener = null;
    this.appliedMoveCount = 0;
    this._onRemoteMove = null;
    this._onOpponentJoined = null;
    this._onOpponentConnection = null;
    this._onGameResult = null;
    this._listening = false;
    this._opponentJoined = false;
    this.startedAt = null;
    this.moveTimes = [];
    this.serverOffset = 0;
    this.endedAt = null;
    this._offsetListener = null;
    this._opponentConnected = null;
    this._startTimer = null;
  }

  async initialize() {
    if (this.db) return;
    if (typeof firebase === 'undefined') throw new Error('Firebase SDK not loaded');
    if (!firebase.apps.length) firebase.initializeApp(firebaseConfig);
    this.auth = firebase.auth();
    this.db = firebase.database();
    const result = await this.auth.signInAnonymously();
    this.uid = result.user.uid;
    this._offsetListener = this.db.ref('.info/serverTimeOffset').on('value', (snap) => {
      this.serverOffset = snap.val() || 0;
    });
  }

  serverNow() { return Date.now() + this.serverOffset; }

  async _allocateRoomCode() {
    let staleCandidate = null;
    for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
      const candidate = generateCode();
      const snap = await this.db.ref(`games/${candidate}/meta`).once('value');
      if (!snap.exists()) return candidate;
      if (isStaleRoomMeta(snap.val(), this.serverNow())) {
        if (!staleCandidate) staleCandidate = candidate;
        if (attempt >= 8) return staleCandidate;
      }
    }
    if (staleCandidate) return staleCandidate;
    throw new Error('NO_AVAILABLE_ROOM');
  }

  async createGame(playerColor = 'red', { quickMatch = false } = {}) {
    await this.initialize();
    this.cleanup();

    const code = await this._allocateRoomCode();

    this.gameCode = code;
    this.myColor = playerColor;
    this.appliedMoveCount = 0;
    this.gameRef = this.db.ref(`games/${code}`);

    await this.gameRef.set({
      meta: {
        createdAt: firebase.database.ServerValue.TIMESTAMP,
        status: 'waiting',
        gameCode: code,
        hostColor: playerColor,
      },
      players: {
        [playerColor]: { uid: this.uid, connected: true }
      }
    });

    if (quickMatch) {
      this.matchRef = this.db.ref(`matchmaking/${code}`);
      await this.matchRef.set({
        code,
        uid: this.uid,
        hostColor: playerColor,
        createdAt: firebase.database.ServerValue.TIMESTAMP,
      });
    }

    this._setupPresence();

    const opponentColor = playerColor === 'red' ? 'black' : 'red';
    this._opponentJoined = false;
    this.gameRef.child(`players/${opponentColor}/uid`).on('value', (snap) => {
      if (snap.exists() && snap.val() && !this._opponentJoined) {
        this._opponentJoined = true;
        this._clearMatchmakingEntry();
        if (typeof sessionStorage !== 'undefined') {
          sessionStorage.setItem('xiangqi_online', JSON.stringify({ code, color: playerColor }));
        }
        this.gameRef.child('meta/status').set('playing').catch(() => {});
        this._startIfStalled(this.gameRef);
        this._setupOpponentPresence(opponentColor);
        if (this._onOpponentJoined) this._onOpponentJoined();
      }
    });

    if (!quickMatch && typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem('xiangqi_online', JSON.stringify({ code, color: playerColor }));
    }
    return { gameCode: code, color: playerColor };
  }

  async joinGame(rawCode) {
    await this.initialize();
    this.cleanup();

    const code = extractCode(rawCode) || normalizeCode(rawCode);
    if (!isValidCode(code)) throw new Error('INVALID_CODE');

    this.gameRef = this.db.ref(`games/${code}`);

    const metaSnap = await this.gameRef.child('meta').once('value');
    if (!metaSnap.exists()) { this.gameRef = null; throw new Error('INVALID_CODE'); }
    const meta = metaSnap.val();
    if (meta.status === 'finished') { this.gameRef = null; throw new Error('GAME_FINISHED'); }
    if (meta.status !== 'waiting') { this.gameRef = null; throw new Error('GAME_FULL'); }
    if (typeof meta.createdAt === 'number' && this.serverNow() - meta.createdAt > STALE_ROOM_MS) {
      this.gameRef = null;
      throw new Error('INVALID_CODE');
    }

    const myColor = meta.hostColor === 'black' ? 'red' : 'black';

    this.gameCode = code;
    this.myColor = myColor;
    this.appliedMoveCount = 0;

    try {
      await this.gameRef.child(`players/${myColor}`).set({
        uid: this.uid, connected: true
      });
    } catch (e) {
      this.gameRef = null;
      this.gameCode = null;
      this.myColor = null;
      throw new Error(isPermissionDenied(e) ? 'GAME_FULL' : e.message);
    }

    this._opponentJoined = true;
    this.db.ref(`matchmaking/${code}`).remove().catch(() => {});

    try {
      await this.gameRef.child('meta').update({
        status: 'playing',
        startedAt: firebase.database.ServerValue.TIMESTAMP,
      });
    } catch (e) {
      if (!isPermissionDenied(e)) throw e;
      const now = (await this.gameRef.child('meta').once('value')).val() || {};
      if (now.status !== 'playing' || typeof now.startedAt !== 'number') throw e;
    }

    this._setupPresence();
    const opponentColor = myColor === 'red' ? 'black' : 'red';
    this._setupOpponentPresence(opponentColor);

    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem('xiangqi_online', JSON.stringify({ code, color: myColor }));
    }
    return { gameCode: code, color: myColor };
  }

  /**
   * Zero-code Quick Match: joins the oldest live waiting quick-match room (skipping and cleaning
   * up disconnected/expired ghost entries), or creates a new waiting entry if none is open.
   */
  async quickMatch() {
    await this.initialize();
    this.cleanup();

    const snap = await this.db.ref('matchmaking').once('value');
    const raw = snap.val() || {};
    const now = this.serverNow();

    const entries = Object.entries(raw).sort(
      (a, b) => ((a[1] && a[1].createdAt) || 0) - ((b[1] && b[1].createdAt) || 0)
    );

    for (const [rawKey, entry] of entries) {
      const code = normalizeCode(rawKey);
      if (!entry || entry.uid === this.uid) continue;

      const tooOld = typeof entry.createdAt === 'number' && (now - entry.createdAt > QUICK_MATCH_MAX_AGE_MS);
      if (!isValidCode(code) || tooOld) {
        this.db.ref(`matchmaking/${rawKey}`).remove().catch(() => {});
        continue;
      }

      const metaSnap = await this.db.ref(`games/${code}/meta`).once('value');
      const meta = metaSnap.val();
      if (!meta || meta.status !== 'waiting' ||
          (typeof meta.createdAt === 'number' && now - meta.createdAt > QUICK_MATCH_MAX_AGE_MS)) {
        this.db.ref(`matchmaking/${rawKey}`).remove().catch(() => {});
        continue;
      }

      const hostColor = meta.hostColor === 'black' ? 'black' : 'red';
      const connSnap = await this.db.ref(`games/${code}/players/${hostColor}/connected`).once('value');
      if (connSnap.val() !== true) {
        // Host disconnected without tearing down room — ignore and prune ghost entry.
        this.db.ref(`matchmaking/${rawKey}`).remove().catch(() => {});
        continue;
      }

      try {
        const joined = await this.joinGame(code);
        this.db.ref(`matchmaking/${rawKey}`).remove().catch(() => {});
        return { ...joined, matched: true };
      } catch (e) {
        if (e.message === 'GAME_FULL' || e.message === 'INVALID_CODE' || e.message === 'GAME_FINISHED') {
          this.db.ref(`matchmaking/${rawKey}`).remove().catch(() => {});
          continue;
        }
        throw e;
      }
    }

    const randomByte = new Uint8Array(1);
    crypto.getRandomValues(randomByte);
    const hostColor = (randomByte[0] & 1) === 0 ? 'red' : 'black';
    const created = await this.createGame(hostColor, { quickMatch: true });
    return { ...created, matched: false };
  }

  startListening() {
    if (this._listening || !this.gameRef) return;
    this._listening = true;
    this.appliedMoveCount = 0;

    this.gameRef.child('moves').on('value', (snap) => {
      const moves = snap.val();
      if (!moves) return;

      const keys = Object.keys(moves).map(Number).sort((a, b) => a - b);
      this.moveTimes = keys.map(k => (moves[k] && typeof moves[k].t === 'number') ? moves[k].t : null);

      for (const idx of keys) {
        if (idx < this.appliedMoveCount) continue;

        const moveColor = idx % 2 === 0 ? 'red' : 'black';
        if (moveColor === this.myColor) {
          this.appliedMoveCount = idx + 1;
          continue;
        }

        const data = moves[idx];
        if (!data) continue;

        const from = new Position(data.fromRow, data.fromCol);
        const to = new Position(data.toRow, data.toCol);
        const move = new Move(from, to, null, null);

        this.appliedMoveCount = idx + 1;
        if (this._onRemoteMove) this._onRemoteMove(move);
      }
    });

    this.gameRef.child('result').on('value', (snap) => {
      if (!snap.exists()) return;
      if (typeof snap.val().t === 'number') this.endedAt = snap.val().t;
      if (this._onGameResult) this._onGameResult(snap.val());
    });

    this.gameRef.child('meta/startedAt').on('value', (snap) => {
      this.startedAt = typeof snap.val() === 'number' ? snap.val() : null;
    });
  }

  getClocks(gameOver) {
    let red = 0, black = 0;
    let since = this.startedAt;
    const charge = (index, until) => {
      if (since == null || until == null) return;
      const spent = Math.max(0, until - since);
      if (index % 2 === 0) red += spent; else black += spent;
    };
    this.moveTimes.forEach((t, i) => { charge(i, t); since = t; });
    charge(this.moveTimes.length, gameOver ? this.endedAt : this.serverNow());
    return { red, black };
  }

  _startIfStalled(ref) {
    clearTimeout(this._startTimer);
    this._startTimer = setTimeout(async () => {
      this._startTimer = null;
      if (this.gameRef !== ref) return;
      try {
        const meta = (await ref.child('meta').once('value')).val();
        if (!meta || typeof meta.startedAt === 'number' || meta.status === 'finished') return;
        await ref.child('meta').update({
          status: 'playing',
          startedAt: firebase.database.ServerValue.TIMESTAMP,
        });
      } catch (e) {
        console.warn('Start of the game not written:', e.message);
      }
    }, START_GRACE_MS);
  }

  sendMove(move) {
    if (!this.gameRef) return;
    const idx = this.appliedMoveCount;
    const data = {
      fromRow: move.from.row, fromCol: move.from.col,
      toRow: move.to.row, toCol: move.to.col,
      t: firebase.database.ServerValue.TIMESTAMP,
    };
    this.gameRef.child(`moves/${idx}`).set(data).catch((e) => console.error('Move refused:', e));
    this.appliedMoveCount = idx + 1;
  }

  onRemoteMove(callback) { this._onRemoteMove = callback; }
  onOpponentJoined(callback) { this._onOpponentJoined = callback; }
  onOpponentConnection(callback) { this._onOpponentConnection = callback; }
  onGameResult(callback) { this._onGameResult = callback; }

  sendGameResult(result) {
    if (!this.gameRef) return;
    const data = { type: result.type };
    if (result.winner) data.winner = result.winner;
    if (result.type === 'resign') data.t = firebase.database.ServerValue.TIMESTAMP;
    this.gameRef.update({ result: data, 'meta/status': 'finished' })
      .catch((e) => console.warn('Result not written:', e.message));
  }

  resign() {
    if (!this.gameRef || !this.myColor) return;
    this.endedAt = this.serverNow();
    this.sendGameResult({ type: 'resign', winner: this.myColor === 'red' ? 'black' : 'red' });
  }

  _clearMatchmakingEntry() {
    const matchRef = this.matchRef;
    this.matchRef = null;
    if (matchRef) {
      matchRef.onDisconnect().cancel()
        .then(() => matchRef.remove())
        .catch(() => { matchRef.remove().catch(() => {}); });
    }
  }

  leave(finished) {
    this._clearMatchmakingEntry();
    if (!this.gameRef || !this.myColor) { this.cleanup(); return; }
    const ref = this.gameRef;
    const seat = ref.child(`players/${this.myColor}`);
    const remove = !this._opponentJoined || (finished && this._opponentConnected !== true);
    this.cleanup();
    seat.onDisconnect().cancel()
      .then(() => remove ? ref.remove() : seat.update({ connected: false }))
      .catch((e) => console.warn('Leaving room:', e.message));
  }

  getGameCode() { return this.gameCode; }
  getMyColor() { return this.myColor; }
  getMyPieceColor() { return this.myColor === 'red' ? PieceColor.RED : PieceColor.BLACK; }
  isOnline() { return this.gameRef !== null; }

  cleanup() {
    this._clearMatchmakingEntry();
    if (this.gameRef) {
      this.gameRef.child('moves').off();
      this.gameRef.child('result').off();
      this.gameRef.child('meta/startedAt').off();
      this.gameRef.child('players').off();
      const opp = this.myColor === 'red' ? 'black' : 'red';
      this.gameRef.child(`players/${opp}/uid`).off();
      this.gameRef.child(`players/${opp}/connected`).off();
    }
    if (this.presenceListener) {
      this.db?.ref('.info/connected').off('value', this.presenceListener);
      this.presenceListener = null;
    }
    clearTimeout(this._startTimer);
    this._startTimer = null;
    this.gameRef = null;
    this.gameCode = null;
    this.myColor = null;
    this.appliedMoveCount = 0;
    this._listening = false;
    this._opponentJoined = false;
    this._opponentConnected = null;
    this.startedAt = null;
    this.moveTimes = [];
    this.endedAt = null;
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem('xiangqi_online');
    }
  }

  _setupPresence() {
    const connRef = this.db.ref('.info/connected');
    const playerRef = this.gameRef.child(`players/${this.myColor}`);
    this.presenceListener = connRef.on('value', (snap) => {
      if (snap.val() === true) {
        playerRef.onDisconnect().update({ connected: false });
        playerRef.update({ connected: true }).catch(() => {});
        if (this.matchRef && !this._opponentJoined) {
          this.matchRef.onDisconnect().remove();
        }
      }
    });
  }

  _setupOpponentPresence(opponentColor) {
    this.gameRef.child(`players/${opponentColor}/connected`).on('value', (snap) => {
      this._opponentConnected = snap.val() === true;
      if (this._onOpponentConnection) this._onOpponentConnection(snap.val() === true);
    });
  }
}
