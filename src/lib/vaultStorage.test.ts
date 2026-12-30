import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  DEFAULT_ROOM_MAX_BYTES,
  calculateCommittedBytes,
  canAcceptUpload,
  clampTtlHours,
  hashAuthToken,
  isRoomExpired,
  resolveSafePath,
  validateChunkIndex,
  validateMessageId,
  validateRoomId,
  verifyAuthToken,
} from './vaultStorage';

test('resolveSafePath confines paths inside vault root and blocks traversal', () => {
  const base = path.resolve('/tmp/test-vault');
  assert.equal(
    resolveSafePath(base, 'K7M9-P4X2', 'manifest.json'),
    path.join(base, 'K7M9-P4X2', 'manifest.json'),
  );
  assert.throws(() => resolveSafePath(base, '..', 'etc', 'passwd'));
  assert.throws(() => resolveSafePath(base, 'K7M9-P4X2', '../../secret'));
  assert.throws(() => resolveSafePath(base, '/etc/passwd'));
});

test('validators strictly enforce room ID, message ID, and chunk index bounds', () => {
  assert.equal(validateRoomId('K7M9-P4X2'), true);
  assert.equal(validateRoomId('k7m9-p4x2'), false);
  assert.equal(validateRoomId('../K7M9'), false);

  assert.equal(validateMessageId('a1b2c3d4e5f67890aabbccdd'), true);
  assert.equal(validateMessageId('short'), false);
  assert.equal(validateMessageId('../../etc'), false);

  assert.equal(validateChunkIndex(0, 50), true);
  assert.equal(validateChunkIndex(49, 50), true);
  assert.equal(validateChunkIndex(50, 50), false);
  assert.equal(validateChunkIndex(-1, 50), false);
  assert.equal(validateChunkIndex(0, 200), false);
});

test('auth token hashing uses constant-time verification', () => {
  const token = 'derived_auth_token_base64url_value_12345';
  const stored = hashAuthToken(token);
  assert.notEqual(stored, token);
  assert.equal(verifyAuthToken(token, stored), true);
  assert.equal(verifyAuthToken('wrong_token', stored), false);
  assert.equal(verifyAuthToken('', stored), false);
});

test('quota, ttl clamping, and expiry helpers behave accurately', () => {
  assert.equal(clampTtlHours(1), 1);
  assert.equal(clampTtlHours(168), 168);
  assert.equal(clampTtlHours(9999), 24);
  assert.equal(clampTtlHours('invalid'), 24);

  assert.equal(isRoomExpired({ expiresAt: 1000 }, 1001), true);
  assert.equal(isRoomExpired({ expiresAt: 2000 }, 1001), false);

  const used = calculateCommittedBytes([
    {
      msgId: '0123456789abcdef',
      totalChunks: 1,
      encryptedTotalBytes: 100 * 1024 * 1024,
      encryptedEnvelopeB64: 'abc',
      createdAt: 1,
      committed: true,
      burnAfterDownload: false,
    },
  ]);
  assert.equal(used, 100 * 1024 * 1024);
  assert.equal(canAcceptUpload(used, 100 * 1024 * 1024, DEFAULT_ROOM_MAX_BYTES), true);
  assert.equal(canAcceptUpload(used, 200 * 1024 * 1024, DEFAULT_ROOM_MAX_BYTES), false);
});
