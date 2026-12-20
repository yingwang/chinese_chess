// Tests online protocol helpers, Quick Match ghost-room pruning, stale room reclamation,
// and database.rules.json compatibility. Run with: node tests/online.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  CODE_LENGTH,
  LEGACY_CODE_LENGTH,
  STALE_ROOM_MS,
  ABANDONED_PLAYING_MS,
  QUICK_MATCH_MAX_AGE_MS,
  generateCode,
  normalizeCode,
  isNumericCode,
  isLegacyCode,
  isValidCode,
  extractCode,
  buildInviteLink,
  isStaleRoomMeta,
  completeResult,
  OnlineManager,
} from '../js/online.js';

const here = dirname(fileURLToPath(import.meta.url));

// 1. 4-digit code generation & backward-compatible 6-char validation
assert.equal(CODE_LENGTH, 4);
assert.equal(LEGACY_CODE_LENGTH, 6);

for (let i = 0; i < 200; i++) {
  const code = generateCode();
  assert.equal(code.length, 4);
  assert.ok(isNumericCode(code), `expected numeric code: ${code}`);
  assert.ok(isValidCode(code), `expected valid code: ${code}`);
}

for (const valid of ['0000', '0482', '1099', '9999', 'ABCDEF', 'K7M9P2', '234567']) {
  assert.ok(isValidCode(valid), `should accept ${valid}`);
}
assert.ok(isNumericCode('0007'));
assert.ok(!isLegacyCode('0007'));
assert.ok(isLegacyCode('K7M9P2'));
assert.ok(!isNumericCode('K7M9P2'));

for (const invalid of ['', '123', '12345', '000000', '111111', 'ABCDE0', 'ABCDE1', 'ABCDEI', 'ABCDEL', 'ABCDEO', 'ABCDEFG', '12AB']) {
  assert.ok(!isValidCode(invalid), `should reject ${invalid}`);
}

assert.equal(normalizeCode(' 04-82 '), '0482');
assert.equal(normalizeCode(' k7m-9p2 '), 'K7M9P2');

// 2. Smart URL / clipboard / share-text extraction
assert.equal(extractCode('0482'), '0482');
assert.equal(extractCode(' 00-42 '), '0042');
assert.equal(extractCode('k7m9p2'), 'K7M9P2');
assert.equal(extractCode('https://yingwang.github.io/chinese_chess/?room=0482'), '0482');
assert.equal(extractCode('https://yingwang.github.io/chinese_chess/?lang=zh&room=k7m-9p2#top'), 'K7M9P2');
assert.equal(extractCode('来一局中国象棋！房间号 0482\nhttps://yingwang.github.io/chinese_chess/?room=0482'), '0482');
assert.equal(extractCode('来一局象棋！房间号：0009'), '0009');
assert.equal(extractCode('Play Chinese Chess with me! Room K7M9P2'), 'K7M9P2');
assert.equal(extractCode('https://example.com:8080/posts/2026/1024'), '');
assert.equal(extractCode('just some normal market words in english'), '');
assert.equal(extractCode('12345'), '');

assert.equal(
  buildInviteLink('0482', { protocol: 'https:', origin: 'https://yingwang.github.io', pathname: '/chinese_chess/' }),
  'https://yingwang.github.io/chinese_chess/?room=0482'
);

// 3. Stale room meta & result completion
const now = 1_700_000_000_000;
assert.equal(isStaleRoomMeta({ status: 'waiting', createdAt: now - 10_000 }, now), false);
assert.equal(isStaleRoomMeta({ status: 'waiting', createdAt: now - STALE_ROOM_MS - 1 }, now), true);
assert.equal(isStaleRoomMeta({ status: 'playing', createdAt: now - STALE_ROOM_MS - 1000 }, now), false);
assert.equal(isStaleRoomMeta({ status: 'playing', createdAt: now - ABANDONED_PLAYING_MS - 1 }, now), true);

assert.deepEqual(completeResult({ type: 'stalemate' }, 10), { type: 'stalemate', winner: 'black' });
assert.deepEqual(completeResult({ type: 'stalemate' }, 11), { type: 'stalemate', winner: 'red' });
assert.deepEqual(completeResult({ type: 'futureRule' }, 10), { type: 'unknown', winner: null });

// 4. database.rules.json syntax & regex rules check
const rulesText = readFileSync(join(here, '..', 'database.rules.json'), 'utf8');
const rulesJson = JSON.parse(rulesText);
assert.ok(rulesJson.rules?.games?.$code, 'missing games/$code rule');
assert.ok(rulesJson.rules?.matchmaking?.$code, 'missing matchmaking/$code rule');
assert.equal(rulesJson.rules.games.$code.players.$color.connected['.read'], 'auth != null');

// Firebase RTDB .matches() forbids curly-brace quantifiers {n}
for (const matchExpr of rulesText.matchAll(/\.matches\(\/([^/]+)\/\)/g)) {
  const pattern = matchExpr[1];
  assert.ok(!pattern.includes('{') && !pattern.includes('}'), `curly quantifier forbidden in RTDB rule regex: ${pattern}`);
  // Verify valid regex in JS engine too
  new RegExp(pattern);
}

// 5. Quick Match ghost pruning & live join behavior against an in-memory mock RTDB
function createMockFirebase(initialState, serverNowMs) {
  const store = structuredClone(initialState);
  const resolveValue = (v) => (v && v.__sv === 'timestamp' ? serverNowMs : v);
  const deepResolve = (obj) => {
    if (obj === null || typeof obj !== 'object') return resolveValue(obj);
    if (obj.__sv === 'timestamp') return serverNowMs;
    const out = Array.isArray(obj) ? [] : {};
    for (const [k, v] of Object.entries(obj)) out[k] = deepResolve(v);
    return out;
  };
  const getAt = (path) => {
    const parts = path.split('/').filter(Boolean);
    let cur = store;
    for (const p of parts) {
      if (cur == null || typeof cur !== 'object') return null;
      cur = cur[p];
    }
    return cur ?? null;
  };
  const setAt = (path, val) => {
    const parts = path.split('/').filter(Boolean);
    if (!parts.length) return;
    let cur = store;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    const last = parts[parts.length - 1];
    if (val === null) delete cur[last];
    else cur[last] = deepResolve(val);
  };
  const makeRef = (path) => ({
    path,
    child: (sub) => makeRef(`${path}/${sub}`),
    once: async () => {
      const val = path === '.info/connected' ? true : path === '.info/serverTimeOffset' ? 0 : getAt(path);
      return { exists: () => val !== null && val !== undefined, val: () => structuredClone(val) };
    },
    set: async (val) => { setAt(path, val); },
    update: async (patch) => {
      for (const [k, v] of Object.entries(patch)) setAt(`${path}/${k}`, v);
    },
    remove: async () => { setAt(path, null); },
    on: (_ev, cb) => {
      if (path === '.info/connected') cb({ val: () => true });
      return cb;
    },
    off: () => {},
    onDisconnect: () => ({
      update: async () => {},
      remove: async () => {},
      cancel: async () => {},
    }),
  });
  return { store, db: { ref: (p) => makeRef(p) }, TIMESTAMP: { __sv: 'timestamp' } };
}

globalThis.firebase = { database: { ServerValue: { TIMESTAMP: { __sv: 'timestamp' } } } };

{
  const t0 = Date.now();
  const mock = createMockFirebase({
    games: {
      // Disconnected ghost host — must be skipped and cleaned from matchmaking
      '1111': {
        meta: { createdAt: t0 - 5000, status: 'waiting', gameCode: '1111', hostColor: 'red' },
        players: { red: { uid: 'ghost-uid', connected: false } },
      },
      // Expired waiting entry — must be skipped and cleaned
      '2222': {
        meta: { createdAt: t0 - QUICK_MATCH_MAX_AGE_MS - 10_000, status: 'waiting', gameCode: '2222', hostColor: 'red' },
        players: { red: { uid: 'old-uid', connected: true } },
      },
      // Live connected waiting host — must be joined!
      '3333': {
        meta: { createdAt: t0 - 2000, status: 'waiting', gameCode: '3333', hostColor: 'black' },
        players: { black: { uid: 'live-host', connected: true } },
      },
    },
    matchmaking: {
      '1111': { code: '1111', uid: 'ghost-uid', createdAt: t0 - 5000 },
      '2222': { code: '2222', uid: 'old-uid', createdAt: t0 - QUICK_MATCH_MAX_AGE_MS - 10_000 },
      '3333': { code: '3333', uid: 'live-host', createdAt: t0 - 2000 },
    },
  }, t0);

  const mgr = new OnlineManager();
  mgr.db = mock.db;
  mgr.uid = 'joiner-uid';

  const res = await mgr.quickMatch();
  assert.deepEqual(res, { gameCode: '3333', color: 'red', matched: true });
  assert.equal(mock.store.matchmaking['1111'], undefined, 'ghost matchmaking entry pruned');
  assert.equal(mock.store.matchmaking['2222'], undefined, 'expired matchmaking entry pruned');
  assert.equal(mock.store.matchmaking['3333'], undefined, 'joined matchmaking entry removed');
  assert.equal(mock.store.games['3333'].meta.status, 'playing');
  assert.equal(mock.store.games['3333'].players.red.uid, 'joiner-uid');
}

{
  // When queue is empty, quickMatch creates a new 4-digit waiting room and registers matchmaking/{code}
  const t0 = Date.now();
  const mock = createMockFirebase({ games: {}, matchmaking: {} }, t0);
  const mgr = new OnlineManager();
  mgr.db = mock.db;
  mgr.uid = 'solo-uid';

  const res = await mgr.quickMatch();
  assert.equal(res.matched, false);
  assert.ok(isNumericCode(res.gameCode));
  assert.ok(res.color === 'red' || res.color === 'black');
  assert.equal(mock.store.matchmaking[res.gameCode]?.uid, 'solo-uid');
  assert.equal(mock.store.games[res.gameCode]?.meta?.status, 'waiting');

  // Cancelling/leaving removes both matchmaking entry and unjoined room
  mgr.leave(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mock.store.matchmaking[res.gameCode], undefined);
  assert.equal(mock.store.games[res.gameCode], undefined);
}

console.log('online.test.mjs: all assertions passed');
