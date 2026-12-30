import type { CompressionMethod, EncryptedEnvelopePayload } from './types';

export const RAW_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB per chunk (safe well under 32 MiB HTTP body limit)
export const MAX_TEXT_BYTES = 100 * 1024 * 1024; // 100 MiB recommended target limit
export const MAX_HARD_PAYLOAD_BYTES = 150 * 1024 * 1024; // 150 MiB ceiling
export const INLINE_PREVIEW_THRESHOLD_BYTES = 256 * 1024; // 256 KiB inline preview
export const LARGE_PASTE_AUTO_STAGE_CHARS = 512 * 1024; // 512K chars auto-converted to Blob
export const CLIPBOARD_WARN_BYTES = 50 * 1024 * 1024; // Warn before pushing > 50 MiB to clipboard
export const PBKDF2_ITERATIONS = 210_000;
export const GCM_IV_BYTES = 12;
export const GCM_TAG_BYTES = 16;

const ROOM_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ROOM_ID_REGEX = /^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

function getSubtle(): SubtleCrypto {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    throw new Error('Web Crypto API is unavailable. Use HTTPS or localhost.');
  }
  return globalThis.crypto.subtle;
}

export function randomBytes(length: number): Uint8Array {
  const buf = new Uint8Array(length);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

export function generateRoomCode(): string {
  const bytes = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
    if (i === 3) out += '-';
  }
  return out;
}

export function normalizeRoomCode(raw: string): string {
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length === 8) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return raw.trim().toUpperCase();
}

export function isValidRoomCode(code: string): boolean {
  return ROOM_ID_REGEX.test(normalizeRoomCode(code));
}

export function generateMessageId(): string {
  const bytes = randomBytes(12);
  return bytesToHex(bytes);
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, i + step);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToBytes(input: string): Uint8Array {
  const trimmed = input.trim();
  const base64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (base64.length % 4)) % 4;
  const padded = base64 + '='.repeat(padLen);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function generateRoomKeyBytes(): Uint8Array {
  return randomBytes(32);
}

export async function importAesGcmKey(rawKeyBytes: Uint8Array): Promise<CryptoKey> {
  if (rawKeyBytes.length !== 32) {
    throw new Error('Encryption key must be exactly 32 bytes (256 bits).');
  }
  const subtle = getSubtle();
  return subtle.importKey(
    'raw',
    rawKeyBytes as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function deriveKeyMaterialFromPassphrase(
  passphrase: string,
  saltBytes: Uint8Array,
  iterations = PBKDF2_ITERATIONS,
): Promise<{ keyBytes: Uint8Array; aesKey: CryptoKey }> {
  const subtle = getSubtle();
  const baseKey = await subtle.importKey(
    'raw',
    textEncoder.encode(passphrase) as BufferSource,
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    256,
  );
  const keyBytes = new Uint8Array(bits);
  const aesKey = await importAesGcmKey(keyBytes);
  return { keyBytes, aesKey };
}

/**
 * Derives a room authentication token separate from the encryption key.
 * The server stores only SHA-256(authToken) and never sees the encryption key.
 */
export async function deriveAuthToken(keyBytes: Uint8Array): Promise<string> {
  const subtle = getSubtle();
  const prefix = textEncoder.encode('cipherdrop-room-auth-v1:');
  const material = new Uint8Array(prefix.length + keyBytes.length);
  material.set(prefix, 0);
  material.set(keyBytes, prefix.length);
  const digest = await subtle.digest('SHA-256', material as BufferSource);
  return bytesToBase64Url(new Uint8Array(digest));
}

export async function computeKeyFingerprint(keyBytes: Uint8Array): Promise<string> {
  const subtle = getSubtle();
  const prefix = textEncoder.encode('cipherdrop-fingerprint-v1:');
  const material = new Uint8Array(prefix.length + keyBytes.length);
  material.set(prefix, 0);
  material.set(keyBytes, prefix.length);
  const digest = await subtle.digest('SHA-256', material as BufferSource);
  const hex = bytesToHex(new Uint8Array(digest)).toUpperCase();
  return `${hex.slice(0, 4)} · ${hex.slice(4, 8)} · ${hex.slice(8, 12)}`;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = getSubtle();
  const digest = await subtle.digest('SHA-256', bytes as BufferSource);
  return bytesToHex(new Uint8Array(digest));
}

export async function computeRootHashHex(chunkHashesHex: string[]): Promise<string> {
  const joined = chunkHashesHex.join(':');
  return sha256Hex(textEncoder.encode(joined));
}

export async function encryptChunk(
  aesKey: CryptoKey,
  plaintext: Uint8Array,
  aadString: string,
): Promise<Uint8Array> {
  const subtle = getSubtle();
  const iv = randomBytes(GCM_IV_BYTES);
  const aad = textEncoder.encode(aadString);
  const encrypted = await subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
    aesKey,
    plaintext as BufferSource,
  );
  const out = new Uint8Array(GCM_IV_BYTES + encrypted.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(encrypted), GCM_IV_BYTES);
  return out;
}

export async function decryptChunk(
  aesKey: CryptoKey,
  encrypted: Uint8Array,
  aadString: string,
): Promise<Uint8Array> {
  if (encrypted.byteLength < GCM_IV_BYTES + GCM_TAG_BYTES) {
    throw new Error('Encrypted chunk is truncated or corrupted.');
  }
  const subtle = getSubtle();
  const iv = encrypted.subarray(0, GCM_IV_BYTES);
  const ciphertext = encrypted.subarray(GCM_IV_BYTES);
  const aad = textEncoder.encode(aadString);
  const plain = await subtle.decrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
    aesKey,
    ciphertext as BufferSource,
  );
  return new Uint8Array(plain);
}

export async function encryptEnvelope(
  aesKey: CryptoKey,
  envelope: EncryptedEnvelopePayload,
  roomId: string,
  msgId: string,
): Promise<string> {
  const jsonBytes = textEncoder.encode(JSON.stringify(envelope));
  const encrypted = await encryptChunk(aesKey, jsonBytes, `${roomId}:${msgId}:envelope`);
  return bytesToBase64Url(encrypted);
}

export async function decryptEnvelope(
  aesKey: CryptoKey,
  envelopeB64: string,
  roomId: string,
  msgId: string,
): Promise<EncryptedEnvelopePayload> {
  const encrypted = base64UrlToBytes(envelopeB64);
  const plainBytes = await decryptChunk(aesKey, encrypted, `${roomId}:${msgId}:envelope`);
  const parsed = JSON.parse(textDecoder.decode(plainBytes)) as EncryptedEnvelopePayload;
  return parsed;
}

export function canUseGzipStreams(): boolean {
  return typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
}

export async function compressChunkGzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (!canUseGzipStreams()) return bytes;
  const cs = new CompressionStream('gzip');
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(cs);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

export async function decompressChunkGzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (!canUseGzipStreams()) {
    throw new Error('Your browser does not support gzip decompression streams.');
  }
  const ds = new DecompressionStream('gzip');
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

export function chooseCompressionForChunk(
  rawBytes: Uint8Array,
  compressedBytes: Uint8Array,
): { payload: Uint8Array; method: CompressionMethod } {
  if (compressedBytes.byteLength < rawBytes.byteLength * 0.96) {
    return { payload: compressedBytes, method: 'gzip' };
  }
  return { payload: rawBytes, method: 'none' };
}

export function calculateChunkCount(totalBytes: number, chunkSize = RAW_CHUNK_SIZE): number {
  if (totalBytes <= 0) return 1;
  return Math.ceil(totalBytes / chunkSize);
}

export function buildRoomUrlHash(roomId: string, keyBase64?: string | null): string {
  const cleanId = encodeURIComponent(normalizeRoomCode(roomId));
  if (keyBase64) {
    return `#r=${cleanId}&k=${encodeURIComponent(keyBase64)}`;
  }
  return `#r=${cleanId}`;
}

export function parseRoomUrlHash(hash: string): { roomId: string | null; keyBase64: string | null } {
  const stripped = hash.replace(/^#/, '').trim();
  if (!stripped) return { roomId: null, keyBase64: null };
  const params = new URLSearchParams(stripped);
  const rawRoom = params.get('r');
  const rawKey = params.get('k');
  return {
    roomId: rawRoom ? normalizeRoomCode(rawRoom) : null,
    keyBase64: rawKey ? rawKey.trim() : null,
  };
}

export function extractRoomFromLinkInput(input: string): {
  roomId: string | null;
  keyBase64: string | null;
} {
  const trimmed = input.trim();
  if (!trimmed) return { roomId: null, keyBase64: null };

  // Full URL with #r=...&k=...
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    const parsed = parseRoomUrlHash(trimmed.slice(hashIdx));
    if (parsed.roomId) return parsed;
  }

  // Raw fragment string like r=ABCD-EFGH&k=...
  if (trimmed.includes('r=')) {
    const parsed = parseRoomUrlHash(trimmed);
    if (parsed.roomId) return parsed;
  }

  // Plain room code
  const normalized = normalizeRoomCode(trimmed);
  if (isValidRoomCode(normalized)) {
    return { roomId: normalized, keyBase64: null };
  }

  return { roomId: null, keyBase64: null };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx++;
  }
  const precision = unitIdx === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(precision)} ${units[unitIdx]}`;
}

export function estimateLinesFromSample(sampleText: string, sampleBytes: number, totalBytes: number): number | null {
  if (!sampleText || sampleBytes <= 0 || totalBytes <= 0) return null;
  let newlines = 0;
  for (let i = 0; i < sampleText.length; i++) {
    if (sampleText.charCodeAt(i) === 10) newlines++;
  }
  if (totalBytes <= sampleBytes) {
    return newlines + 1;
  }
  const ratio = totalBytes / sampleBytes;
  return Math.max(1, Math.round((newlines + 1) * ratio));
}

export function formatRelativeExpiry(expiresAt: number, now = Date.now()): string {
  const diff = expiresAt - now;
  if (diff <= 0) return 'Expired';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `${minutes}m left`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h left`;
  const days = Math.floor(hours / 24);
  return `${days}d left`;
}

export function detectDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Device';
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'PC';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Browser';
}

export function sanitizeFileName(name: string): string {
  const trimmed = name.trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_');
  if (!trimmed) return 'cipherdrop-text.txt';
  return trimmed.slice(0, 120);
}
