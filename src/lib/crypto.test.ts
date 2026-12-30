import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RAW_CHUNK_SIZE,
  base64UrlToBytes,
  buildRoomUrlHash,
  bytesToBase64Url,
  calculateChunkCount,
  chooseCompressionForChunk,
  compressChunkGzip,
  computeKeyFingerprint,
  computeRootHashHex,
  decompressChunkGzip,
  decryptChunk,
  decryptEnvelope,
  deriveAuthToken,
  deriveKeyMaterialFromPassphrase,
  encryptChunk,
  encryptEnvelope,
  extractRoomFromLinkInput,
  formatBytes,
  generateRoomCode,
  generateRoomKeyBytes,
  importAesGcmKey,
  isValidRoomCode,
  normalizeRoomCode,
  parseRoomUrlHash,
  sanitizeFileName,
  sha256Hex,
} from './crypto';
import type { EncryptedEnvelopePayload } from './types';

test('room code generation and validation use unambiguous format', () => {
  for (let i = 0; i < 20; i++) {
    const code = generateRoomCode();
    assert.equal(isValidRoomCode(code), true, `Expected valid code: ${code}`);
    assert.equal(/[01IO]/.test(code), false, `Ambiguous char in code: ${code}`);
  }
  assert.equal(normalizeRoomCode('k7m9p4x2'), 'K7M9-P4X2');
  assert.equal(isValidRoomCode('k7m9p4x2'), true);
  assert.equal(isValidRoomCode('../etc/p'), false);
  assert.equal(isValidRoomCode('1111-1111'), false);
});

test('100 MB payload chunk math stays within safe HTTP chunk counts', () => {
  const hundredMiB = 100 * 1024 * 1024;
  assert.equal(calculateChunkCount(hundredMiB, RAW_CHUNK_SIZE), 50);
  assert.equal(calculateChunkCount(0, RAW_CHUNK_SIZE), 1);
  assert.equal(calculateChunkCount(1024, RAW_CHUNK_SIZE), 1);
  assert.equal(calculateChunkCount(RAW_CHUNK_SIZE + 1, RAW_CHUNK_SIZE), 2);
});

test('AES-256-GCM chunk round-trip and AAD tamper protection', async () => {
  const rawKey = generateRoomKeyBytes();
  const aesKey = await importAesGcmKey(rawKey);
  const plaintext = new TextEncoder().encode('Confidential 100MB transfer sample line\n'.repeat(100));
  const aad = 'K7M9-P4X2:abcdef1234567890:chunk:0';

  const encrypted = await encryptChunk(aesKey, plaintext, aad);
  assert.notEqual(
    Buffer.from(encrypted).toString('utf8').includes('Confidential 100MB'),
    true,
  );

  const decrypted = await decryptChunk(aesKey, encrypted, aad);
  assert.deepEqual(decrypted, plaintext);

  // Wrong AAD (e.g. swapped chunk index) must fail authentication
  await assert.rejects(() =>
    decryptChunk(aesKey, encrypted, 'K7M9-P4X2:abcdef1234567890:chunk:1'),
  );

  // Single-bit flip in ciphertext must fail authentication
  const tampered = new Uint8Array(encrypted);
  tampered[tampered.length - 1] ^= 0x01;
  await assert.rejects(() => decryptChunk(aesKey, tampered, aad));
});

test('passphrase key derivation separates encryption key from server auth token', async () => {
  const salt = new Uint8Array(16).fill(7);
  const a = await deriveKeyMaterialFromPassphrase('correct horse battery staple', salt, 10_000);
  const b = await deriveKeyMaterialFromPassphrase('correct horse battery staple', salt, 10_000);
  const c = await deriveKeyMaterialFromPassphrase('wrong passphrase here', salt, 10_000);

  const authA = await deriveAuthToken(a.keyBytes);
  const authB = await deriveAuthToken(b.keyBytes);
  const authC = await deriveAuthToken(c.keyBytes);

  assert.equal(authA, authB);
  assert.notEqual(authA, authC);
  assert.notEqual(authA, bytesToBase64Url(a.keyBytes));

  const fpA = await computeKeyFingerprint(a.keyBytes);
  const fpB = await computeKeyFingerprint(b.keyBytes);
  assert.equal(fpA, fpB);
  assert.match(fpA, /^[A-F0-9]{4} · [A-F0-9]{4} · [A-F0-9]{4}$/);
});

test('envelope encryption hides filename, title, and preview text', async () => {
  const key = await importAesGcmKey(generateRoomKeyBytes());
  const sample = 'secret database dump payload';
  const hash = await sha256Hex(new TextEncoder().encode(sample));
  const root = await computeRootHashHex([hash]);
  const envelope: EncryptedEnvelopePayload = {
    title: 'Production Logs',
    fileName: 'prod-2026.log',
    mimeType: 'text/plain',
    deviceLabel: 'PC',
    originalSize: 1000,
    compressedSize: 250,
    compression: 'gzip',
    chunkCount: 1,
    chunkPlainSizes: [1000],
    chunkEncSizes: [279],
    chunkHashesHex: [hash],
    rootHashHex: root,
    previewText: sample,
    lineCountEstimate: 42,
    createdAt: Date.now(),
    isInlineText: true,
  };

  const encB64 = await encryptEnvelope(key, envelope, 'K7M9-P4X2', '0123456789abcdef');
  assert.equal(encB64.includes('Production'), false);
  assert.equal(encB64.includes('prod-2026'), false);

  const decoded = await decryptEnvelope(key, encB64, 'K7M9-P4X2', '0123456789abcdef');
  assert.deepEqual(decoded, envelope);
});

test('gzip stream compresses repetitive text dramatically and round-trips cleanly', async () => {
  const repeated = new TextEncoder().encode('INFO 2026-12-28 service=relay msg=ok\n'.repeat(2000));
  const compressed = await compressChunkGzip(repeated);
  const chosen = chooseCompressionForChunk(repeated, compressed);
  assert.equal(chosen.method, 'gzip');
  assert.ok(chosen.payload.byteLength < repeated.byteLength * 0.2);

  const restored = await decompressChunkGzip(chosen.payload);
  assert.deepEqual(restored, repeated);
});

test('URL fragment helpers preserve room key exclusively in hash', () => {
  const keyB64 = bytesToBase64Url(generateRoomKeyBytes());
  const hash = buildRoomUrlHash('K7M9-P4X2', keyB64);
  assert.equal(hash.startsWith('#r=K7M9-P4X2&k='), true);

  const parsed = parseRoomUrlHash(hash);
  assert.equal(parsed.roomId, 'K7M9-P4X2');
  assert.equal(parsed.keyBase64, keyB64);
  assert.equal(base64UrlToBytes(parsed.keyBase64!).length, 32);

  const fromFullUrl = extractRoomFromLinkInput(`https://example.com/${hash}`);
  assert.equal(fromFullUrl.roomId, 'K7M9-P4X2');
  assert.equal(fromFullUrl.keyBase64, keyB64);

  const fromCodeOnly = extractRoomFromLinkInput('k7m9 p4x2');
  assert.equal(fromCodeOnly.roomId, 'K7M9-P4X2');
  assert.equal(fromCodeOnly.keyBase64, null);
});

test('formatBytes and sanitizeFileName handle edge cases cleanly', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(1024 * 1024 * 100), '100 MB');
  assert.equal(sanitizeFileName('../../evil:name?.txt'), '.._.._evil_name_.txt');
  assert.equal(sanitizeFileName('   '), 'cipherdrop-text.txt');
});
