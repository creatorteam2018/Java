import express, { type Request, type Response, type NextFunction } from 'express';
import fs from 'node:fs/promises';
import { existsSync, createReadStream } from 'node:fs';
import path from 'node:path';
import { createServer as createViteServer } from 'vite';
import type { RoomAuthMode, ServerMessageRecord } from './src/lib/types';
import {
  DEFAULT_ROOM_MAX_BYTES,
  MAX_CHUNK_UPLOAD_BYTES,
  MAX_CHUNKS_PER_MESSAGE,
  MAX_TOTAL_STORAGE_BYTES,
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
  type RoomDiskManifest,
} from './src/lib/vaultStorage';

const PORT = Number(process.env.PORT) || 3000;
const VAULT_ROOT = path.resolve(process.cwd(), 'data', 'vault');
const MAX_ENVELOPE_B64_CHARS = 160_000; // Covers ~120 KB encrypted metadata envelope
const PENDING_TTL_MS = 30 * 60 * 1000; // Abandon incomplete uploads after 30 min
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

interface PendingUploadRecord {
  msgId: string;
  totalChunks: number;
  encryptedEnvelopeB64: string;
  burnAfterDownload: boolean;
  createdAt: number;
}

const roomLocks = new Map<string, Promise<void>>();
function withRoomLock<T>(roomId: string, fn: () => Promise<T>): Promise<T> {
  const prev = roomLocks.get(roomId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  roomLocks.set(roomId, chained);

  return prev.then(fn).finally(() => {
    release();
    if (roomLocks.get(roomId) === chained) {
      roomLocks.delete(roomId);
    }
  });
}

// Simple in-memory rate limiter for room creation and failed auth attempts
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function checkRateLimit(bucketKey: string, maxRequests: number, windowMs: number): boolean {
  const now = Date.now();
  const entry = rateBuckets.get(bucketKey);
  if (!entry || entry.resetAt <= now) {
    rateBuckets.set(bucketKey, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= maxRequests) {
    return false;
  }
  entry.count += 1;
  return true;
}

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function roomDir(roomId: string): string {
  return resolveSafePath(VAULT_ROOT, roomId);
}

function manifestPath(roomId: string): string {
  return resolveSafePath(VAULT_ROOT, roomId, 'manifest.json');
}

function pendingDir(roomId: string): string {
  return resolveSafePath(VAULT_ROOT, roomId, 'pending');
}

function msgDir(roomId: string, msgId: string): string {
  return resolveSafePath(VAULT_ROOT, roomId, 'messages', msgId);
}

function chunkPath(roomId: string, msgId: string, index: number): string {
  return resolveSafePath(VAULT_ROOT, roomId, 'messages', msgId, `chunk-${index}.bin`);
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data), 'utf8');
  await fs.rename(tmpPath, filePath);
}

async function readManifest(roomId: string): Promise<RoomDiskManifest | null> {
  const file = manifestPath(roomId);
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as RoomDiskManifest;
    if (isRoomExpired(parsed)) {
      await removeRoomDir(roomId);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function removeRoomDir(roomId: string): Promise<void> {
  const dir = roomDir(roomId);
  await fs.rm(dir, { recursive: true, force: true });
}

async function getDirectorySize(dirPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = resolveSafePath(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await getDirectorySize(full);
      } else if (entry.isFile()) {
        const st = await fs.stat(full);
        total += st.size;
      }
    }
  } catch {
    return 0;
  }
  return total;
}

async function sweepExpiredRooms(): Promise<void> {
  try {
    await fs.mkdir(VAULT_ROOT, { recursive: true });
    const entries = await fs.readdir(VAULT_ROOT, { withFileTypes: true });
    const now = Date.now();
    const rooms: Array<{ roomId: string; createdAt: number; size: number }> = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || !validateRoomId(entry.name)) continue;
      const roomId = entry.name;
      const manifest = await readManifest(roomId);
      if (!manifest) continue;

      // Clean stale pending uploads
      try {
        const pDir = pendingDir(roomId);
        const pendings = await fs.readdir(pDir);
        for (const pFile of pendings) {
          if (!pFile.endsWith('.json')) continue;
          const full = resolveSafePath(pDir, pFile);
          const raw = await fs.readFile(full, 'utf8');
          const pending = JSON.parse(raw) as PendingUploadRecord;
          if (now - pending.createdAt > PENDING_TTL_MS && validateMessageId(pending.msgId)) {
            await fs.rm(full, { force: true });
            await fs.rm(msgDir(roomId, pending.msgId), { recursive: true, force: true });
          }
        }
      } catch {
        // No pending directory yet
      }

      const size = await getDirectorySize(roomDir(roomId));
      rooms.push({ roomId, createdAt: manifest.createdAt, size });
    }

    // Enforce global storage ceiling by evicting oldest rooms first
    let totalBytes = rooms.reduce((sum, r) => sum + r.size, 0);
    if (totalBytes > MAX_TOTAL_STORAGE_BYTES) {
      rooms.sort((a, b) => a.createdAt - b.createdAt);
      for (const room of rooms) {
        if (totalBytes <= MAX_TOTAL_STORAGE_BYTES) break;
        await removeRoomDir(room.roomId);
        totalBytes -= room.size;
      }
    }

    // Prune expired rate-limit entries
    for (const [key, bucket] of rateBuckets) {
      if (bucket.resetAt <= now) rateBuckets.delete(key);
    }
  } catch (err) {
    console.error('[vault-sweep]', err);
  }
}

async function authenticateRoom(
  req: Request,
  res: Response,
): Promise<RoomDiskManifest | null> {
  const roomId = req.params.roomId;
  if (!roomId || !validateRoomId(roomId)) {
    res.status(400).json({ error: 'Invalid room code format.' });
    return null;
  }

  const ip = getClientIp(req);
  if (!checkRateLimit(`auth-fail:${ip}:${roomId}`, 60, 60_000)) {
    res.status(429).json({ error: 'Too many attempts. Please wait a minute.' });
    return null;
  }

  const manifest = await readManifest(roomId);
  if (!manifest) {
    res.status(404).json({ error: 'Room not found or has expired.' });
    return null;
  }

  const providedToken = req.header('X-Room-Auth') || '';
  if (!verifyAuthToken(providedToken, manifest.authTokenHashHex)) {
    res.status(403).json({ error: 'Invalid room key or passphrase.' });
    return null;
  }

  return manifest;
}

async function bootstrap() {
  await fs.mkdir(VAULT_ROOT, { recursive: true });
  void sweepExpiredRooms();
  setInterval(() => {
    void sweepExpiredRooms();
  }, SWEEP_INTERVAL_MS).unref();

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Security headers for all API endpoints (plain HTTPS REST only)
  app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  const jsonParser = express.json({ limit: '256kb' });
  const rawChunkParser = express.raw({
    type: 'application/octet-stream',
    limit: MAX_CHUNK_UPLOAD_BYTES,
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // Create a new encrypted room
  app.post('/api/rooms', jsonParser, async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    if (!checkRateLimit(`create:${ip}`, 30, 60 * 60 * 1000)) {
      res.status(429).json({ error: 'Too many rooms created recently. Try again later.' });
      return;
    }

    const body = req.body as Record<string, unknown>;
    const roomId = typeof body?.roomId === 'string' ? body.roomId.trim().toUpperCase() : '';
    const mode: RoomAuthMode = body?.mode === 'passphrase' ? 'passphrase' : 'key';
    const authToken = typeof body?.authToken === 'string' ? body.authToken.trim() : '';
    const saltB64 =
      mode === 'passphrase' && typeof body?.saltB64 === 'string' && body.saltB64.length <= 128
        ? body.saltB64.trim()
        : null;
    const ttlHours = clampTtlHours(body?.ttlHours);

    if (!validateRoomId(roomId)) {
      res.status(400).json({ error: 'Invalid room code format.' });
      return;
    }
    if (!authToken || authToken.length < 20 || authToken.length > 256) {
      res.status(400).json({ error: 'Invalid authentication token.' });
      return;
    }
    if (mode === 'passphrase' && !saltB64) {
      res.status(400).json({ error: 'Passphrase rooms require a key derivation salt.' });
      return;
    }

    await withRoomLock(roomId, async () => {
      const existing = await readManifest(roomId);
      if (existing) {
        res.status(409).json({ error: 'That room code is already active. Please try another.' });
        return;
      }

      const now = Date.now();
      const manifest: RoomDiskManifest = {
        roomId,
        mode,
        saltB64,
        authTokenHashHex: hashAuthToken(authToken),
        createdAt: now,
        expiresAt: now + ttlHours * 60 * 60 * 1000,
        maxBytes: DEFAULT_ROOM_MAX_BYTES,
        messages: [],
      };

      const dir = roomDir(roomId);
      await fs.mkdir(resolveSafePath(dir, 'messages'), { recursive: true });
      await fs.mkdir(pendingDir(roomId), { recursive: true });
      await writeJsonAtomic(manifestPath(roomId), manifest);

      res.status(201).json({
        roomId: manifest.roomId,
        mode: manifest.mode,
        saltB64: manifest.saltB64,
        createdAt: manifest.createdAt,
        expiresAt: manifest.expiresAt,
        usedBytes: 0,
        maxBytes: manifest.maxBytes,
        messages: [],
      });
    });
  });

  // Public minimal room info needed for passphrase derivation before authentication
  app.get('/api/rooms/:roomId/info', async (req: Request, res: Response) => {
    const roomId = req.params.roomId;
    if (!validateRoomId(roomId)) {
      res.status(400).json({ error: 'Invalid room code format.' });
      return;
    }
    const manifest = await readManifest(roomId);
    if (!manifest) {
      res.status(404).json({ error: 'Room not found or has expired.' });
      return;
    }
    res.json({
      roomId: manifest.roomId,
      mode: manifest.mode,
      saltB64: manifest.saltB64,
      expiresAt: manifest.expiresAt,
    });
  });

  // List encrypted message envelopes for an authenticated room
  app.get('/api/rooms/:roomId', async (req: Request, res: Response) => {
    const manifest = await authenticateRoom(req, res);
    if (!manifest) return;

    res.json({
      roomId: manifest.roomId,
      mode: manifest.mode,
      saltB64: manifest.saltB64,
      createdAt: manifest.createdAt,
      expiresAt: manifest.expiresAt,
      usedBytes: calculateCommittedBytes(manifest.messages),
      maxBytes: manifest.maxBytes,
      messages: manifest.messages,
    });
  });

  // Initialize a chunked encrypted message upload
  app.post('/api/rooms/:roomId/messages/init', jsonParser, async (req: Request, res: Response) => {
    const manifest = await authenticateRoom(req, res);
    if (!manifest) return;

    const body = req.body as Record<string, unknown>;
    const msgId = typeof body?.msgId === 'string' ? body.msgId.trim().toLowerCase() : '';
    const totalChunks = Number(body?.totalChunks);
    const expectedBytes = Number(body?.encryptedTotalBytes);
    const encryptedEnvelopeB64 =
      typeof body?.encryptedEnvelopeB64 === 'string' ? body.encryptedEnvelopeB64 : '';
    const burnAfterDownload = body?.burnAfterDownload === true;

    if (!validateMessageId(msgId)) {
      res.status(400).json({ error: 'Invalid message identifier.' });
      return;
    }
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_CHUNKS_PER_MESSAGE) {
      res.status(400).json({ error: `Chunk count must be between 1 and ${MAX_CHUNKS_PER_MESSAGE}.` });
      return;
    }
    if (!encryptedEnvelopeB64 || encryptedEnvelopeB64.length > MAX_ENVELOPE_B64_CHARS) {
      res.status(400).json({ error: 'Invalid encrypted metadata envelope.' });
      return;
    }

    const usedBytes = calculateCommittedBytes(manifest.messages);
    if (!canAcceptUpload(usedBytes, expectedBytes, manifest.maxBytes)) {
      res.status(413).json({
        error: 'Room storage limit reached. Delete older messages to make space.',
      });
      return;
    }

    const roomId = manifest.roomId;
    await withRoomLock(roomId, async () => {
      const m = await readManifest(roomId);
      if (!m) {
        res.status(404).json({ error: 'Room not found or expired.' });
        return;
      }
      if (m.messages.some((item) => item.msgId === msgId)) {
        res.status(409).json({ error: 'Duplicate message identifier.' });
        return;
      }

      const pending: PendingUploadRecord = {
        msgId,
        totalChunks,
        encryptedEnvelopeB64,
        burnAfterDownload,
        createdAt: Date.now(),
      };

      await fs.mkdir(pendingDir(roomId), { recursive: true });
      await fs.mkdir(msgDir(roomId, msgId), { recursive: true });
      const pendingFile = resolveSafePath(pendingDir(roomId), `${msgId}.json`);
      await writeJsonAtomic(pendingFile, pending);

      res.status(201).json({ msgId, totalChunks });
    });
  });

  // Upload a single encrypted binary chunk
  app.post(
    '/api/rooms/:roomId/messages/:msgId/chunks/:index',
    rawChunkParser,
    async (req: Request, res: Response) => {
      const manifest = await authenticateRoom(req, res);
      if (!manifest) return;

      const msgId = req.params.msgId;
      const chunkIdx = Number(req.params.index);
      if (!validateMessageId(msgId) || !Number.isInteger(chunkIdx) || chunkIdx < 0) {
        res.status(400).json({ error: 'Invalid message ID or chunk index.' });
        return;
      }

      const pendingFile = resolveSafePath(pendingDir(manifest.roomId), `${msgId}.json`);
      let pending: PendingUploadRecord;
      try {
        pending = JSON.parse(await fs.readFile(pendingFile, 'utf8')) as PendingUploadRecord;
      } catch {
        res.status(404).json({ error: 'Upload session not found or expired.' });
        return;
      }

      if (!validateChunkIndex(chunkIdx, pending.totalChunks)) {
        res.status(400).json({ error: 'Chunk index out of bounds.' });
        return;
      }

      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        res.status(400).json({ error: 'Encrypted chunk body must be non-empty binary data.' });
        return;
      }

      const target = chunkPath(manifest.roomId, msgId, chunkIdx);
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await fs.mkdir(msgDir(manifest.roomId, msgId), { recursive: true });
      await fs.writeFile(tmp, req.body);
      await fs.rename(tmp, target);

      res.status(200).json({ ok: true, index: chunkIdx, bytes: req.body.length });
    },
  );

  // Commit uploaded chunks atomically so the message becomes visible to other devices
  app.post('/api/rooms/:roomId/messages/:msgId/commit', jsonParser, async (req: Request, res: Response) => {
    const manifest = await authenticateRoom(req, res);
    if (!manifest) return;

    const msgId = req.params.msgId;
    if (!validateMessageId(msgId)) {
      res.status(400).json({ error: 'Invalid message ID.' });
      return;
    }

    const roomId = manifest.roomId;
    await withRoomLock(roomId, async () => {
      const m = await readManifest(roomId);
      if (!m) {
        res.status(404).json({ error: 'Room not found or expired.' });
        return;
      }

      const pendingFile = resolveSafePath(pendingDir(roomId), `${msgId}.json`);
      let pending: PendingUploadRecord;
      try {
        pending = JSON.parse(await fs.readFile(pendingFile, 'utf8')) as PendingUploadRecord;
      } catch {
        res.status(404).json({ error: 'Upload session not found or already committed.' });
        return;
      }

      let actualTotalBytes = 0;
      for (let i = 0; i < pending.totalChunks; i++) {
        const file = chunkPath(roomId, msgId, i);
        try {
          const st = await fs.stat(file);
          if (!st.isFile() || st.size <= 0) {
            res.status(400).json({ error: `Missing or empty chunk ${i}.` });
            return;
          }
          actualTotalBytes += st.size;
        } catch {
          res.status(400).json({ error: `Missing encrypted chunk ${i}.` });
          return;
        }
      }

      const usedBytes = calculateCommittedBytes(m.messages);
      if (!canAcceptUpload(usedBytes, actualTotalBytes, m.maxBytes)) {
        await fs.rm(pendingFile, { force: true });
        await fs.rm(msgDir(roomId, msgId), { recursive: true, force: true });
        res.status(413).json({
          error: 'Room storage limit reached. Delete older messages to make space.',
        });
        return;
      }

      const body = (req.body || {}) as Record<string, unknown>;
      const finalEnvelopeB64 =
        typeof body.encryptedEnvelopeB64 === 'string' &&
        body.encryptedEnvelopeB64.length > 0 &&
        body.encryptedEnvelopeB64.length <= MAX_ENVELOPE_B64_CHARS
          ? body.encryptedEnvelopeB64
          : pending.encryptedEnvelopeB64;

      const record: ServerMessageRecord = {
        msgId: pending.msgId,
        totalChunks: pending.totalChunks,
        encryptedTotalBytes: actualTotalBytes,
        encryptedEnvelopeB64: finalEnvelopeB64,
        createdAt: Date.now(),
        committed: true,
        burnAfterDownload: pending.burnAfterDownload,
      };

      m.messages.push(record);
      await writeJsonAtomic(manifestPath(roomId), m);
      await fs.rm(pendingFile, { force: true });

      res.status(200).json({
        message: record,
        usedBytes: calculateCommittedBytes(m.messages),
      });
    });
  });

  // Stream a single encrypted chunk back to the browser
  app.get('/api/rooms/:roomId/messages/:msgId/chunks/:index', async (req: Request, res: Response) => {
    const manifest = await authenticateRoom(req, res);
    if (!manifest) return;

    const msgId = req.params.msgId;
    const chunkIdx = Number(req.params.index);
    if (!validateMessageId(msgId) || !Number.isInteger(chunkIdx) || chunkIdx < 0) {
      res.status(400).json({ error: 'Invalid message ID or chunk index.' });
      return;
    }

    const message = manifest.messages.find((item) => item.msgId === msgId && item.committed);
    if (!message || !validateChunkIndex(chunkIdx, message.totalChunks)) {
      res.status(404).json({ error: 'Encrypted chunk not found.' });
      return;
    }

    const file = chunkPath(manifest.roomId, msgId, chunkIdx);
    try {
      const st = await fs.stat(file);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(st.size));
      createReadStream(file).pipe(res);
    } catch {
      res.status(404).json({ error: 'Encrypted chunk file missing.' });
    }
  });

  // Delete a specific encrypted message and its chunks
  app.delete('/api/rooms/:roomId/messages/:msgId', async (req: Request, res: Response) => {
    const manifest = await authenticateRoom(req, res);
    if (!manifest) return;

    const msgId = req.params.msgId;
    if (!validateMessageId(msgId)) {
      res.status(400).json({ error: 'Invalid message ID.' });
      return;
    }

    const roomId = manifest.roomId;
    await withRoomLock(roomId, async () => {
      const m = await readManifest(roomId);
      if (!m) {
        res.status(404).json({ error: 'Room not found or expired.' });
        return;
      }
      m.messages = m.messages.filter((item) => item.msgId !== msgId);
      await writeJsonAtomic(manifestPath(roomId), m);
      await fs.rm(msgDir(roomId, msgId), { recursive: true, force: true });
      await fs.rm(resolveSafePath(pendingDir(roomId), `${msgId}.json`), { force: true });

      res.json({ ok: true, usedBytes: calculateCommittedBytes(m.messages) });
    });
  });

  // Wipe the entire room immediately
  app.delete('/api/rooms/:roomId', async (req: Request, res: Response) => {
    const manifest = await authenticateRoom(req, res);
    if (!manifest) return;

    const roomId = manifest.roomId;
    await withRoomLock(roomId, async () => {
      await removeRoomDir(roomId);
      res.json({ ok: true });
    });
  });

  // Body parser / unexpected error handler for /api
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const e = err as { status?: number; type?: string; message?: string };
    if (e?.type === 'entity.too.large' || e?.status === 413) {
      res.status(413).json({ error: 'Request chunk exceeded size limit.' });
      return;
    }
    if (e?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Malformed request body.' });
      return;
    }
    console.error('[api-error]', e?.message || err);
    res.status(500).json({ error: 'Unexpected server error.' });
  });

  // Unknown API route returns JSON 404
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Frontend serving (Vite middleware in dev, static dist in production)
  const distDir = path.resolve(process.cwd(), 'dist');
  const isProd = process.env.NODE_ENV === 'production' && existsSync(distDir);

  if (isProd) {
    app.use(express.static(distDir));
    app.get(/.*/, (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CipherDrop HTTPS REST server listening on http://0.0.0.0:${PORT}`);
  });
}

bootstrap().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
