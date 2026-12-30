import {
  INLINE_PREVIEW_THRESHOLD_BYTES,
  PBKDF2_ITERATIONS,
  RAW_CHUNK_SIZE,
  base64UrlToBytes,
  bytesToBase64Url,
  canUseGzipStreams,
  chooseCompressionForChunk,
  compressChunkGzip,
  computeRootHashHex,
  decompressChunkGzip,
  decryptChunk,
  deriveKeyMaterialFromPassphrase,
  encryptChunk,
  estimateLinesFromSample,
  generateRoomKeyBytes,
  importAesGcmKey,
  randomBytes,
  sha256Hex,
} from './crypto';
import type { CompressionMethod, TransferProgress } from './types';

// Binary container magic header: "NOTE01"
const MAGIC = new Uint8Array([0x4e, 0x4f, 0x54, 0x45, 0x30, 0x31]);
const MAX_HEADER_BYTES = 64 * 1024;
const PREVIEW_SAMPLE_BYTES = 64 * 1024;
export const MAX_FRAGMENT_URL_CHARS = 32_000; // Safe cross-browser URL hash ceiling (~24 KB compressed)

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: false });

export interface StaticDropHeader {
  v: 1;
  mode: 'password' | 'key';
  saltB64: string | null;
  iterations: number;
  chunkCount: number;
  originalSize: number;
  createdAt: number;
}

export interface StaticDropMeta {
  title: string;
  fileName: string | null;
  mimeType: string;
  originalSize: number;
  compressedSize: number;
  compression: CompressionMethod;
  chunkCount: number;
  chunkHashesHex: string[];
  rootHashHex: string;
  previewText: string;
  lineCountEstimate: number | null;
  createdAt: number;
}

export interface PackedFragmentLink {
  hash: string;
  compressedBytes: number;
  hasPassword: boolean;
  keyBase64: string | null;
}

function uint32BE(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value >>> 0, false);
  return buf;
}

function readUint32BE(bytes: Uint8Array, offset = 0): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Checks whether a Blob starts with the NOTE01 binary container magic header.
 */
export async function isStaticNoteFile(blob: Blob): Promise<boolean> {
  if (blob.size < MAGIC.length + 4) return false;
  const head = new Uint8Array(await blob.slice(0, MAGIC.length).arrayBuffer());
  return equalBytes(head, MAGIC);
}

/**
 * Reads only the public header slice of a .note file (tiny, zero full-file read).
 */
export async function readStaticDropHeader(blob: Blob): Promise<{
  header: StaticDropHeader;
  bodyOffset: number;
}> {
  if (blob.size < MAGIC.length + 4) {
    throw new Error('Invalid file.');
  }
  const prefix = new Uint8Array(await blob.slice(0, MAGIC.length + 4).arrayBuffer());
  if (!equalBytes(prefix.subarray(0, MAGIC.length), MAGIC)) {
    throw new Error('Unsupported file format.');
  }
  const headerLen = readUint32BE(prefix, MAGIC.length);
  if (headerLen <= 0 || headerLen > MAX_HEADER_BYTES || MAGIC.length + 4 + headerLen > blob.size) {
    throw new Error('Corrupted file header.');
  }
  const headerBytes = new Uint8Array(
    await blob.slice(MAGIC.length + 4, MAGIC.length + 4 + headerLen).arrayBuffer(),
  );
  const header = JSON.parse(decoder.decode(headerBytes)) as StaticDropHeader;
  if (header.v !== 1 || !Number.isInteger(header.chunkCount) || header.chunkCount < 1) {
    throw new Error('Unsupported file version.');
  }
  return { header, bodyOffset: MAGIC.length + 4 + headerLen };
}

/**
 * Packs a single message or 100 MB+ file into a self-contained encrypted .note Blob.
 * Reads in 2 MB slices so peak memory stays bounded even for very large files.
 */
export async function packStaticDrop(params: {
  blob: Blob;
  title: string;
  fileName: string | null;
  mimeType: string;
  password?: string;
  enableCompression: boolean;
  iterations?: number;
  onProgress?: (p: TransferProgress) => void;
}): Promise<{ fileBlob: Blob; keyBase64: string | null; meta: StaticDropMeta }> {
  const {
    blob,
    title,
    fileName,
    mimeType,
    password,
    enableCompression,
    iterations = PBKDF2_ITERATIONS,
    onProgress,
  } = params;

  const originalSize = blob.size;
  const totalChunks = Math.max(1, Math.ceil(originalSize / RAW_CHUNK_SIZE));
  const useGzip = enableCompression && canUseGzipStreams() && originalSize > 128;
  const usePassword = Boolean(password && password.length > 0);

  let aesKey: CryptoKey;
  let saltB64: string | null = null;
  let keyBase64: string | null = null;

  if (usePassword) {
    const salt = randomBytes(16);
    saltB64 = bytesToBase64Url(salt);
    const derived = await deriveKeyMaterialFromPassphrase(password!, salt, iterations);
    aesKey = derived.aesKey;
  } else {
    const rawKey = generateRoomKeyBytes();
    keyBase64 = bytesToBase64Url(rawKey);
    aesKey = await importAesGcmKey(rawKey);
  }

  const createdAt = Date.now();
  const header: StaticDropHeader = {
    v: 1,
    mode: usePassword ? 'password' : 'key',
    saltB64,
    iterations: usePassword ? iterations : 0,
    chunkCount: totalChunks,
    originalSize,
    createdAt,
  };
  const headerBytes = encoder.encode(JSON.stringify(header));

  const parts: BlobPart[] = [
    MAGIC as BlobPart,
    uint32BE(headerBytes.byteLength) as BlobPart,
    headerBytes as BlobPart,
  ];

  // Small preview slice for UI
  const previewBytes = new Uint8Array(
    await blob.slice(0, Math.min(PREVIEW_SAMPLE_BYTES, originalSize)).arrayBuffer(),
  );
  const rawPreviewText = decoder.decode(previewBytes);
  const previewText =
    originalSize > PREVIEW_SAMPLE_BYTES
      ? rawPreviewText.slice(0, Math.min(rawPreviewText.length, 4000))
      : rawPreviewText;
  const lineCountEstimate = estimateLinesFromSample(
    rawPreviewText,
    previewBytes.byteLength,
    originalSize,
  );

  const startTime = performance.now();
  const chunkHashesHex: string[] = [];
  let bytesDone = 0;
  let compressedSize = 0;
  let anyGzip = false;

  for (let i = 0; i < totalChunks; i++) {
    const start = i * RAW_CHUNK_SIZE;
    const end = Math.min(originalSize, start + RAW_CHUNK_SIZE);
    const rawBytes = new Uint8Array(await blob.slice(start, end).arrayBuffer());
    const hashHex = await sha256Hex(rawBytes);
    chunkHashesHex.push(hashHex);

    let chunkBody: Uint8Array = rawBytes;
    let method: CompressionMethod = 'none';
    if (useGzip && rawBytes.byteLength > 0) {
      try {
        const gz = await compressChunkGzip(rawBytes);
        const chosen = chooseCompressionForChunk(rawBytes, gz);
        chunkBody = chosen.payload;
        method = chosen.method;
        if (method === 'gzip') anyGzip = true;
      } catch {
        chunkBody = rawBytes;
        method = 'none';
      }
    }

    const framed = new Uint8Array(1 + chunkBody.byteLength);
    framed[0] = method === 'gzip' ? 1 : 0;
    framed.set(chunkBody, 1);

    const enc = await encryptChunk(aesKey, framed, `static-note:v1:chunk:${i}`);
    parts.push(uint32BE(enc.byteLength) as BlobPart);
    parts.push(enc as BlobPart);

    bytesDone += rawBytes.byteLength;
    compressedSize += chunkBody.byteLength;
    const elapsed = Math.max(0.001, (performance.now() - startTime) / 1000);
    onProgress?.({
      phase: 'encrypting',
      currentChunk: i + 1,
      totalChunks,
      bytesDone,
      bytesTotal: originalSize,
      bytesPerSecond: bytesDone / elapsed,
      label: `${i + 1}/${totalChunks}`,
    });
  }

  const rootHashHex = await computeRootHashHex(chunkHashesHex);
  const meta: StaticDropMeta = {
    title,
    fileName,
    mimeType,
    originalSize,
    compressedSize,
    compression: anyGzip ? 'gzip' : 'none',
    chunkCount: totalChunks,
    chunkHashesHex,
    rootHashHex,
    previewText,
    lineCountEstimate,
    createdAt,
  };

  const metaEnc = await encryptChunk(
    aesKey,
    encoder.encode(JSON.stringify(meta)),
    `static-note:v1:meta:${totalChunks}`,
  );
  parts.push(uint32BE(metaEnc.byteLength) as BlobPart);
  parts.push(metaEnc as BlobPart);

  const fileBlob = new Blob(parts, { type: 'application/octet-stream' });
  return { fileBlob, keyBase64, meta };
}

/**
 * Unpacks and verifies a self-contained encrypted .note Blob back to plaintext Blob.
 */
export async function unpackStaticDrop(params: {
  fileBlob: Blob;
  password?: string;
  keyBase64?: string;
  onProgress?: (p: TransferProgress) => void;
}): Promise<{ blob: Blob; inlineText: string | null; meta: StaticDropMeta }> {
  const { fileBlob, password, keyBase64, onProgress } = params;
  const { header, bodyOffset } = await readStaticDropHeader(fileBlob);

  let aesKey: CryptoKey;
  if (header.mode === 'password') {
    if (!password) throw new Error('Enter password.');
    if (!header.saltB64) throw new Error('Corrupted file header.');
    const salt = base64UrlToBytes(header.saltB64);
    const derived = await deriveKeyMaterialFromPassphrase(
      password,
      salt,
      header.iterations || PBKDF2_ITERATIONS,
    );
    aesKey = derived.aesKey;
  } else {
    if (!keyBase64) throw new Error('Enter key.');
    const rawKey = base64UrlToBytes(keyBase64.trim());
    aesKey = await importAesGcmKey(rawKey);
  }

  let cursor = bodyOffset;
  const plainParts: BlobPart[] = [];
  const computedHashes: string[] = [];
  let bytesDone = 0;
  const startTime = performance.now();

  for (let i = 0; i < header.chunkCount; i++) {
    if (cursor + 4 > fileBlob.size) throw new Error('File is truncated.');
    const lenBytes = new Uint8Array(await fileBlob.slice(cursor, cursor + 4).arrayBuffer());
    const encLen = readUint32BE(lenBytes, 0);
    cursor += 4;
    if (encLen <= 0 || cursor + encLen > fileBlob.size) throw new Error('File is truncated.');

    const encChunk = new Uint8Array(await fileBlob.slice(cursor, cursor + encLen).arrayBuffer());
    cursor += encLen;

    let framed: Uint8Array;
    try {
      framed = await decryptChunk(aesKey, encChunk, `static-note:v1:chunk:${i}`);
    } catch {
      throw new Error(header.mode === 'password' ? 'Wrong password.' : 'Wrong key.');
    }

    if (framed.byteLength < 1) throw new Error('Corrupted file chunk.');
    const flag = framed[0];
    const body = framed.subarray(1);
    const plain = flag === 1 ? await decompressChunkGzip(body) : body;
    const hashHex = await sha256Hex(plain);
    computedHashes.push(hashHex);
    plainParts.push(plain as BlobPart);
    bytesDone += plain.byteLength;

    const elapsed = Math.max(0.001, (performance.now() - startTime) / 1000);
    onProgress?.({
      phase: 'decrypting',
      currentChunk: i + 1,
      totalChunks: header.chunkCount,
      bytesDone,
      bytesTotal: header.originalSize || bytesDone,
      bytesPerSecond: bytesDone / elapsed,
      label: `${i + 1}/${header.chunkCount}`,
    });
  }

  // Read trailing encrypted metadata envelope
  if (cursor + 4 > fileBlob.size) throw new Error('File metadata is missing.');
  const metaLenBytes = new Uint8Array(await fileBlob.slice(cursor, cursor + 4).arrayBuffer());
  const metaLen = readUint32BE(metaLenBytes, 0);
  cursor += 4;
  if (metaLen <= 0 || cursor + metaLen > fileBlob.size) throw new Error('File metadata is corrupted.');

  const metaEnc = new Uint8Array(await fileBlob.slice(cursor, cursor + metaLen).arrayBuffer());
  const metaPlain = await decryptChunk(
    aesKey,
    metaEnc,
    `static-note:v1:meta:${header.chunkCount}`,
  );
  const meta = JSON.parse(decoder.decode(metaPlain)) as StaticDropMeta;

  const rootHash = await computeRootHashHex(computedHashes);
  if (meta.rootHashHex && rootHash !== meta.rootHashHex) {
    throw new Error('Integrity check failed.');
  }

  const blob = new Blob(plainParts, { type: meta.mimeType || 'text/plain;charset=utf-8' });
  const inlineText = blob.size <= INLINE_PREVIEW_THRESHOLD_BYTES ? await blob.text() : null;
  return { blob, inlineText, meta };
}

/**
 * Packs a short/medium text note directly into a URL hash fragment (#d=...).
 * Works 100% statically on GitHub Pages with zero backend server!
 */
export async function packFragmentDrop(params: {
  text: string;
  title: string;
  password?: string;
  iterations?: number;
}): Promise<PackedFragmentLink> {
  const { text, title, password, iterations = PBKDF2_ITERATIONS } = params;
  const payloadBytes = encoder.encode(
    JSON.stringify({
      t: title || 'Note',
      b: text,
      c: Date.now(),
    }),
  );

  let bodyBytes: Uint8Array = payloadBytes;
  let flag = 0;
  if (canUseGzipStreams()) {
    try {
      const gz = await compressChunkGzip(payloadBytes);
      if (gz.byteLength < payloadBytes.byteLength * 0.96) {
        bodyBytes = gz;
        flag = 1;
      }
    } catch {
      bodyBytes = payloadBytes;
    }
  }

  const framed = new Uint8Array(1 + bodyBytes.byteLength);
  framed[0] = flag;
  framed.set(bodyBytes, 1);

  const hasPassword = Boolean(password && password.length > 0);
  if (hasPassword) {
    const salt = randomBytes(16);
    const derived = await deriveKeyMaterialFromPassphrase(password!, salt, iterations);
    const enc = await encryptChunk(derived.aesKey, framed, 'static-fragment:v1:p');
    const hash = `#d=p.${iterations}.${bytesToBase64Url(salt)}.${bytesToBase64Url(enc)}`;
    if (hash.length > MAX_FRAGMENT_URL_CHARS) {
      throw new Error('Too large for a link. Use File mode instead.');
    }
    return { hash, compressedBytes: enc.byteLength, hasPassword: true, keyBase64: null };
  }

  const rawKey = generateRoomKeyBytes();
  const keyBase64 = bytesToBase64Url(rawKey);
  const aesKey = await importAesGcmKey(rawKey);
  const enc = await encryptChunk(aesKey, framed, 'static-fragment:v1:k');
  const hash = `#d=k.${keyBase64}.${bytesToBase64Url(enc)}`;
  if (hash.length > MAX_FRAGMENT_URL_CHARS) {
    throw new Error('Too large for a link. Use File mode instead.');
  }
  return { hash, compressedBytes: enc.byteLength, hasPassword: false, keyBase64 };
}

export function isFragmentDropHash(input: string): boolean {
  const hashIdx = input.indexOf('#');
  const hash = (hashIdx >= 0 ? input.slice(hashIdx) : input).trim();
  return hash.startsWith('#d=k.') || hash.startsWith('#d=p.') || hash.startsWith('d=k.') || hash.startsWith('d=p.');
}

export function peekFragmentMode(input: string): 'key' | 'password' | null {
  const hashIdx = input.indexOf('#');
  const raw = (hashIdx >= 0 ? input.slice(hashIdx + 1) : input).trim();
  if (raw.startsWith('d=k.')) return 'key';
  if (raw.startsWith('d=p.')) return 'password';
  return null;
}

export async function unpackFragmentDrop(
  input: string,
  password?: string,
): Promise<{ title: string; text: string; createdAt: number }> {
  const hashIdx = input.indexOf('#');
  const raw = (hashIdx >= 0 ? input.slice(hashIdx + 1) : input).trim();
  const value = raw.startsWith('d=') ? raw.slice(2) : '';
  const parts = value.split('.');

  let aesKey: CryptoKey;
  let enc: Uint8Array;
  let aad: string;

  if (parts[0] === 'k' && parts.length === 3) {
    const rawKey = base64UrlToBytes(parts[1]);
    aesKey = await importAesGcmKey(rawKey);
    enc = base64UrlToBytes(parts[2]);
    aad = 'static-fragment:v1:k';
  } else if (parts[0] === 'p' && parts.length === 4) {
    if (!password) throw new Error('Enter password.');
    const iterations = Number(parts[1]);
    if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 2_000_000) {
      throw new Error('Invalid link.');
    }
    const salt = base64UrlToBytes(parts[2]);
    const derived = await deriveKeyMaterialFromPassphrase(password, salt, iterations);
    aesKey = derived.aesKey;
    enc = base64UrlToBytes(parts[3]);
    aad = 'static-fragment:v1:p';
  } else {
    throw new Error('Invalid link.');
  }

  let framed: Uint8Array;
  try {
    framed = await decryptChunk(aesKey, enc, aad);
  } catch {
    throw new Error(parts[0] === 'p' ? 'Wrong password.' : 'Invalid link.');
  }

  const flag = framed[0];
  const body = framed.subarray(1);
  const plain = flag === 1 ? await decompressChunkGzip(body) : body;
  const parsed = JSON.parse(decoder.decode(plain)) as { t?: string; b?: string; c?: number };
  return {
    title: parsed.t || 'Note',
    text: parsed.b ?? '',
    createdAt: parsed.c || Date.now(),
  };
}
