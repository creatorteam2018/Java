import crypto from 'node:crypto';
import path from 'node:path';
import type { RoomAuthMode, ServerMessageRecord } from './types';

export const MAX_CHUNK_UPLOAD_BYTES = 6 * 1024 * 1024; // 6 MiB ceiling per encrypted chunk
export const DEFAULT_ROOM_MAX_BYTES = 250 * 1024 * 1024; // 250 MiB per room
export const MAX_TOTAL_STORAGE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB global cap
export const MAX_CHUNKS_PER_MESSAGE = 128; // Supports well over 150 MiB
export const ALLOWED_TTL_HOURS = [1, 6, 24, 168] as const;

const ROOM_ID_PATTERN = /^[23456789A-HJ-NP-Z]{4}-[23456789A-HJ-NP-Z]{4}$/;
const MSG_ID_PATTERN = /^[a-f0-9]{16,32}$/;

export interface RoomDiskManifest {
  roomId: string;
  mode: RoomAuthMode;
  saltB64: string | null;
  authTokenHashHex: string;
  createdAt: number;
  expiresAt: number;
  maxBytes: number;
  messages: ServerMessageRecord[];
}

export function validateRoomId(roomId: string): boolean {
  return ROOM_ID_PATTERN.test(roomId);
}

export function validateMessageId(msgId: string): boolean {
  return MSG_ID_PATTERN.test(msgId);
}

export function validateChunkIndex(index: number, totalChunks: number): boolean {
  return (
    Number.isInteger(index) &&
    Number.isInteger(totalChunks) &&
    totalChunks >= 1 &&
    totalChunks <= MAX_CHUNKS_PER_MESSAGE &&
    index >= 0 &&
    index < totalChunks
  );
}

export function resolveSafePath(baseDir: string, ...segments: string[]): string {
  const normalizedBase = path.resolve(baseDir);
  const resolved = path.resolve(normalizedBase, ...segments);
  if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Invalid path: escapes storage directory.');
  }
  return resolved;
}

export function hashAuthToken(authToken: string): string {
  return crypto.createHash('sha256').update(authToken, 'utf8').digest('hex');
}

export function verifyAuthToken(providedToken: string, storedHashHex: string): boolean {
  if (!providedToken || typeof providedToken !== 'string' || providedToken.length > 256) {
    return false;
  }
  const computed = hashAuthToken(providedToken);
  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(storedHashHex, 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

export function clampTtlHours(rawHours: unknown): number {
  const parsed = Number(rawHours);
  if (ALLOWED_TTL_HOURS.includes(parsed as (typeof ALLOWED_TTL_HOURS)[number])) {
    return parsed;
  }
  return 24;
}

export function isRoomExpired(manifest: Pick<RoomDiskManifest, 'expiresAt'>, now = Date.now()): boolean {
  return manifest.expiresAt <= now;
}

export function calculateCommittedBytes(messages: ServerMessageRecord[]): number {
  let total = 0;
  for (const msg of messages) {
    total += Math.max(0, msg.encryptedTotalBytes || 0);
  }
  return total;
}

export function canAcceptUpload(
  currentUsedBytes: number,
  incomingBytes: number,
  roomMaxBytes: number,
): boolean {
  if (incomingBytes < 0 || !Number.isFinite(incomingBytes)) return false;
  return currentUsedBytes + incomingBytes <= roomMaxBytes;
}
