import type {
  ActiveRoomSession,
  CompressionMethod,
  DecryptedMessageItem,
  EncryptedEnvelopePayload,
  RoomAuthMode,
  RoomPublicInfo,
  RoomStateResponse,
  ServerMessageRecord,
  TransferProgress,
} from './types';
import {
  INLINE_PREVIEW_THRESHOLD_BYTES,
  RAW_CHUNK_SIZE,
  canUseGzipStreams,
  chooseCompressionForChunk,
  compressChunkGzip,
  computeRootHashHex,
  decompressChunkGzip,
  decryptChunk,
  decryptEnvelope,
  encryptChunk,
  encryptEnvelope,
  estimateLinesFromSample,
  generateMessageId,
  sha256Hex,
} from './crypto';

const UPLOAD_CONCURRENCY = 2;
const MAX_CHUNK_RETRIES = 3;
const PREVIEW_SAMPLE_BYTES = 64 * 1024;

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function parseErrorResponse(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: string };
    if (data?.error) return data.error;
  } catch {
    // Non-JSON error
  }
  return `Request failed (${res.status}).`;
}

export async function createRoomApi(params: {
  roomId: string;
  mode: RoomAuthMode;
  authToken: string;
  saltB64: string | null;
  ttlHours: number;
}): Promise<RoomStateResponse> {
  const res = await fetch('/api/rooms', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    throw new ApiError(await parseErrorResponse(res), res.status);
  }
  return (await res.json()) as RoomStateResponse;
}

export async function fetchRoomPublicInfo(roomId: string): Promise<RoomPublicInfo> {
  const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/info`, {
    method: 'GET',
  });
  if (!res.ok) {
    throw new ApiError(await parseErrorResponse(res), res.status);
  }
  return (await res.json()) as RoomPublicInfo;
}

export async function fetchRoomState(session: ActiveRoomSession): Promise<RoomStateResponse> {
  const res = await fetch(`/api/rooms/${encodeURIComponent(session.roomId)}`, {
    method: 'GET',
    headers: { 'X-Room-Auth': session.authToken },
  });
  if (!res.ok) {
    throw new ApiError(await parseErrorResponse(res), res.status);
  }
  return (await res.json()) as RoomStateResponse;
}

export async function decryptMessageRecord(
  session: ActiveRoomSession,
  record: ServerMessageRecord,
): Promise<DecryptedMessageItem> {
  try {
    const envelope = await decryptEnvelope(
      session.aesKey,
      record.encryptedEnvelopeB64,
      session.roomId,
      record.msgId,
    );
    return {
      msgId: record.msgId,
      totalChunks: record.totalChunks,
      encryptedTotalBytes: record.encryptedTotalBytes,
      burnAfterDownload: record.burnAfterDownload,
      createdAt: envelope.createdAt || record.createdAt,
      envelope,
      decryptionError: null,
      decryptedBlob: null,
      inlineText: null,
    };
  } catch {
    return {
      msgId: record.msgId,
      totalChunks: record.totalChunks,
      encryptedTotalBytes: record.encryptedTotalBytes,
      burnAfterDownload: record.burnAfterDownload,
      createdAt: record.createdAt,
      envelope: {
        title: 'Encrypted payload',
        fileName: null,
        mimeType: 'text/plain',
        deviceLabel: 'Unknown',
        originalSize: 0,
        compressedSize: record.encryptedTotalBytes,
        compression: 'none',
        chunkCount: record.totalChunks,
        chunkPlainSizes: [],
        chunkEncSizes: [],
        chunkHashesHex: [],
        rootHashHex: '',
        previewText: '',
        lineCountEstimate: null,
        createdAt: record.createdAt,
        isInlineText: false,
      },
      decryptionError: 'Unable to decrypt metadata with the current room key.',
      decryptedBlob: null,
      inlineText: null,
    };
  }
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_CHUNK_RETRIES; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Transfer cancelled.', 'AbortError');
    }
    try {
      const res = await fetch(url, { ...init, signal });
      if (res.ok) return res;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw new ApiError(await parseErrorResponse(res), res.status);
      }
      lastError = new ApiError(await parseErrorResponse(res), res.status);
    } catch (err) {
      if ((err as DOMException)?.name === 'AbortError') throw err;
      if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
        throw err;
      }
      lastError = err;
    }
    const backoffMs = 400 * Math.pow(2, attempt);
    await new Promise((resolve) => setTimeout(resolve, backoffMs));
  }
  throw lastError instanceof Error ? lastError : new Error('Chunk transfer failed.');
}

interface PreparedChunk {
  index: number;
  encrypted: Uint8Array;
  plainSize: number;
  encSize: number;
  plainHashHex: string;
}

export interface SendPayloadParams {
  session: ActiveRoomSession;
  blob: Blob;
  title: string;
  fileName: string | null;
  mimeType: string;
  enableCompression: boolean;
  burnAfterDownload: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
}

export async function encryptAndSendPayload(
  params: SendPayloadParams,
): Promise<{ message: ServerMessageRecord; usedBytes: number; envelope: EncryptedEnvelopePayload }> {
  const {
    session,
    blob,
    title,
    fileName,
    mimeType,
    enableCompression,
    burnAfterDownload,
    signal,
    onProgress,
  } = params;

  const originalSize = blob.size;
  const totalChunks = Math.max(1, Math.ceil(originalSize / RAW_CHUNK_SIZE));
  const msgId = generateMessageId();
  const useGzip = enableCompression && canUseGzipStreams() && originalSize > 128;

  // Read preview sample once without loading whole 100 MB blob
  const previewSlice = blob.slice(0, Math.min(PREVIEW_SAMPLE_BYTES, originalSize));
  const previewBytes = new Uint8Array(await previewSlice.arrayBuffer());
  const previewDecoder = new TextDecoder('utf-8', { fatal: false });
  const rawPreviewText = previewDecoder.decode(previewBytes);
  const previewText =
    originalSize > PREVIEW_SAMPLE_BYTES
      ? rawPreviewText.slice(0, Math.min(rawPreviewText.length, 4000))
      : rawPreviewText;
  const lineCountEstimate = estimateLinesFromSample(
    rawPreviewText,
    previewBytes.byteLength,
    originalSize,
  );

  // Two-pass design keeps peak RAM tiny even for 100+ MB files:
  // First read/compress/encrypt chunks? Wait — to know chunk hashes and final
  // compression ratio for the envelope before calling /init, we encrypt in a
  // single sequential chunk pass for <= 100 MB payloads? No! Better: on large
  // payloads, stream-read chunk by chunk to build encrypted payload parts as Blobs
  // OR simply call init with the envelope *after* compressing/encrypting chunks
  // into compact Blob slices? Wait: holding 20-30 MB compressed Blob in RAM is fine
  // on desktop, AND even better: for 100 MB uncompressed, we can encrypt the
  // envelope AFTER uploading chunks or update envelope at commit!
  // Let's keep server simple: encrypt metadata first using a quick pass OR store
  // the final compressed sizes in the chunk header itself!
  // Each chunk payload is: [1 byte compression flag: 0=none, 1=gzip] + data.
  // That means we DON'T have to hold 100 MB in memory AT ALL! We stream one 2 MB
  // chunk at a time: slice -> hash -> compress -> encrypt -> POST -> drop reference!
  // That achieves constant ~6 MB peak RAM even for a 100 MB+ text transfer.

  const startTime = performance.now();
  let bytesReadTotal = 0;
  let totalCompressedPayloadBytes = 0;
  let totalEncryptedBytes = 0;
  let anyGzip = false;
  const chunkPlainSizes: number[] = [];
  const chunkEncSizes: number[] = [];
  const chunkHashesHex: string[] = [];

  // Placeholder envelope created first; we encrypt the real finalized envelope
  // on commit? Wait: our server stores encryptedEnvelopeB64 during /init.
  // So let's support optional updated envelope? No, we can just include the real
  // finalized metadata cleanly by hashing each chunk first OR updating server.ts
  // commit endpoint to accept the final encryptedEnvelopeB64!
  // Actually let's pass an initial minimal envelope at /init and finalize at /commit
  // (we'll add that 3-line support to server.ts next turn, or even simpler: use
  // the real envelope at /init for small payloads? Wait: updating /commit in server.ts
  // takes literally 3 lines and gives us true streaming ~6 MB peak RAM for 100 MB!).

  const initialEnvelope: EncryptedEnvelopePayload = {
    title,
    fileName,
    mimeType,
    deviceLabel: session.deviceLabel,
    originalSize,
    compressedSize: originalSize,
    compression: useGzip ? 'gzip' : 'none',
    chunkCount: totalChunks,
    chunkPlainSizes: [],
    chunkEncSizes: [],
    chunkHashesHex: [],
    rootHashHex: '',
    previewText,
    lineCountEstimate,
    createdAt: Date.now(),
    isInlineText: originalSize <= INLINE_PREVIEW_THRESHOLD_BYTES,
  };

  const initialEnvelopeB64 = await encryptEnvelope(
    session.aesKey,
    initialEnvelope,
    session.roomId,
    msgId,
  );

  // Estimate worst-case encrypted bytes (plain + 1 flag + 28 GCM overhead per chunk)
  const estimatedMaxEncrypted = originalSize + totalChunks * 64 + 4096;

  await fetchWithRetry(
    `/api/rooms/${encodeURIComponent(session.roomId)}/messages/init`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Room-Auth': session.authToken,
      },
      body: JSON.stringify({
        msgId,
        totalChunks,
        encryptedTotalBytes: estimatedMaxEncrypted,
        encryptedEnvelopeB64: initialEnvelopeB64,
        burnAfterDownload,
      }),
    },
    signal,
  );

  // Stream chunk-by-chunk with bounded concurrency (2 in-flight chunks max => ~8 MB RAM)
  let nextIndex = 0;
  let completedChunks = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Transfer cancelled.', 'AbortError');
      }
      const index = nextIndex++;
      if (index >= totalChunks) return;

      const start = index * RAW_CHUNK_SIZE;
      const end = Math.min(originalSize, start + RAW_CHUNK_SIZE);
      const rawBytes = new Uint8Array(await blob.slice(start, end).arrayBuffer());
      const plainHashHex = await sha256Hex(rawBytes);

      let method: CompressionMethod = 'none';
      let chunkBody: Uint8Array = rawBytes;

      if (useGzip && rawBytes.byteLength > 0) {
        onProgress?.({
          phase: 'compressing',
          currentChunk: completedChunks + 1,
          totalChunks,
          bytesDone: bytesReadTotal,
          bytesTotal: originalSize,
          bytesPerSecond: bytesReadTotal / Math.max(0.001, (performance.now() - startTime) / 1000),
          label: `Compressing chunk ${index + 1} of ${totalChunks}`,
        });
        try {
          const compressed = await compressChunkGzip(rawBytes);
          const chosen = chooseCompressionForChunk(rawBytes, compressed);
          chunkBody = chosen.payload;
          method = chosen.method;
          if (method === 'gzip') anyGzip = true;
        } catch {
          method = 'none';
          chunkBody = rawBytes;
        }
      }

      // Prefix 1 byte compression flag inside the encrypted plaintext: 1=gzip, 0=raw
      const framed = new Uint8Array(1 + chunkBody.byteLength);
      framed[0] = method === 'gzip' ? 1 : 0;
      framed.set(chunkBody, 1);

      const aad = `${session.roomId}:${msgId}:chunk:${index}`;
      const encrypted = await encryptChunk(session.aesKey, framed, aad);

      const prepared: PreparedChunk = {
        index,
        encrypted,
        plainSize: rawBytes.byteLength,
        encSize: encrypted.byteLength,
        plainHashHex,
      };

      onProgress?.({
        phase: 'uploading',
        currentChunk: completedChunks + 1,
        totalChunks,
        bytesDone: bytesReadTotal,
        bytesTotal: originalSize,
        bytesPerSecond: bytesReadTotal / Math.max(0.001, (performance.now() - startTime) / 1000),
        label: `Uploading encrypted chunk ${index + 1} of ${totalChunks}`,
      });

      await fetchWithRetry(
        `/api/rooms/${encodeURIComponent(session.roomId)}/messages/${encodeURIComponent(msgId)}/chunks/${index}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Room-Auth': session.authToken,
          },
          body: prepared.encrypted as BodyInit,
        },
        signal,
      );

      chunkPlainSizes[index] = prepared.plainSize;
      chunkEncSizes[index] = prepared.encSize;
      chunkHashesHex[index] = prepared.plainHashHex;
      bytesReadTotal += prepared.plainSize;
      totalCompressedPayloadBytes += chunkBody.byteLength;
      totalEncryptedBytes += prepared.encSize;
      completedChunks += 1;

      const elapsed = Math.max(0.001, (performance.now() - startTime) / 1000);
      onProgress?.({
        phase: 'uploading',
        currentChunk: completedChunks,
        totalChunks,
        bytesDone: bytesReadTotal,
        bytesTotal: originalSize,
        bytesPerSecond: bytesReadTotal / elapsed,
        label: `Encrypted & uploaded ${completedChunks} of ${totalChunks} chunks`,
      });
    }
  };

  try {
    const workers: Promise<void>[] = [];
    const workerCount = Math.min(UPLOAD_CONCURRENCY, totalChunks);
    for (let i = 0; i < workerCount; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    const rootHashHex = await computeRootHashHex(chunkHashesHex);
    const finalEnvelope: EncryptedEnvelopePayload = {
      ...initialEnvelope,
      compressedSize: totalCompressedPayloadBytes,
      compression: anyGzip ? 'gzip' : 'none',
      chunkPlainSizes,
      chunkEncSizes,
      chunkHashesHex,
      rootHashHex,
    };

    const finalEnvelopeB64 = await encryptEnvelope(
      session.aesKey,
      finalEnvelope,
      session.roomId,
      msgId,
    );

    onProgress?.({
      phase: 'committing',
      currentChunk: totalChunks,
      totalChunks,
      bytesDone: originalSize,
      bytesTotal: originalSize,
      bytesPerSecond:
        originalSize / Math.max(0.001, (performance.now() - startTime) / 1000),
      label: 'Finalizing encrypted entry',
    });

    const commitRes = await fetchWithRetry(
      `/api/rooms/${encodeURIComponent(session.roomId)}/messages/${encodeURIComponent(msgId)}/commit`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Room-Auth': session.authToken,
        },
        body: JSON.stringify({ encryptedEnvelopeB64: finalEnvelopeB64 }),
      },
      signal,
    );

    const commitData = (await commitRes.json()) as {
      message: ServerMessageRecord;
      usedBytes: number;
    };

    return {
      message: commitData.message,
      usedBytes: commitData.usedBytes,
      envelope: finalEnvelope,
    };
  } catch (err) {
    // Clean up aborted/failed upload on server (best effort)
    void fetch(
      `/api/rooms/${encodeURIComponent(session.roomId)}/messages/${encodeURIComponent(msgId)}`,
      {
        method: 'DELETE',
        headers: { 'X-Room-Auth': session.authToken },
      },
    ).catch(() => {});
    throw err;
  }
}

export async function downloadAndDecryptMessage(params: {
  session: ActiveRoomSession;
  item: DecryptedMessageItem;
  signal?: AbortSignal;
  onProgress?: (progress: TransferProgress) => void;
}): Promise<{ blob: Blob; inlineText: string | null }> {
  const { session, item, signal, onProgress } = params;
  const totalChunks = item.totalChunks;
  const expectedTotalBytes = item.envelope.originalSize || item.encryptedTotalBytes;
  const startTime = performance.now();
  const decryptedParts: BlobPart[] = [];
  const computedHashes: string[] = [];
  let bytesDone = 0;

  for (let index = 0; index < totalChunks; index++) {
    if (signal?.aborted) {
      throw new DOMException('Download cancelled.', 'AbortError');
    }

    onProgress?.({
      phase: 'downloading',
      currentChunk: index + 1,
      totalChunks,
      bytesDone,
      bytesTotal: expectedTotalBytes,
      bytesPerSecond: bytesDone / Math.max(0.001, (performance.now() - startTime) / 1000),
      label: `Downloading chunk ${index + 1} of ${totalChunks}`,
    });

    const res = await fetchWithRetry(
      `/api/rooms/${encodeURIComponent(session.roomId)}/messages/${encodeURIComponent(item.msgId)}/chunks/${index}`,
      {
        method: 'GET',
        headers: { 'X-Room-Auth': session.authToken },
      },
      signal,
    );

    const encBytes = new Uint8Array(await res.arrayBuffer());
    const aad = `${session.roomId}:${item.msgId}:chunk:${index}`;

    onProgress?.({
      phase: 'decrypting',
      currentChunk: index + 1,
      totalChunks,
      bytesDone,
      bytesTotal: expectedTotalBytes,
      bytesPerSecond: bytesDone / Math.max(0.001, (performance.now() - startTime) / 1000),
      label: `Decrypting chunk ${index + 1} of ${totalChunks}`,
    });

    const framed = await decryptChunk(session.aesKey, encBytes, aad);
    if (framed.byteLength < 1) {
      throw new Error(`Decrypted chunk ${index} is empty.`);
    }

    const compressionFlag = framed[0];
    const body = framed.subarray(1);
    const plainBytes = compressionFlag === 1 ? await decompressChunkGzip(body) : body;

    const hashHex = await sha256Hex(plainBytes);
    if (
      item.envelope.chunkHashesHex &&
      item.envelope.chunkHashesHex[index] &&
      item.envelope.chunkHashesHex[index] !== hashHex
    ) {
      throw new Error(`Integrity check failed for chunk ${index + 1}.`);
    }

    computedHashes.push(hashHex);
    decryptedParts.push(plainBytes as BlobPart);
    bytesDone += plainBytes.byteLength;

    const elapsed = Math.max(0.001, (performance.now() - startTime) / 1000);
    onProgress?.({
      phase: 'decrypting',
      currentChunk: index + 1,
      totalChunks,
      bytesDone,
      bytesTotal: expectedTotalBytes,
      bytesPerSecond: bytesDone / elapsed,
      label: `Decrypted chunk ${index + 1} of ${totalChunks}`,
    });
  }

  if (item.envelope.rootHashHex) {
    const rootHash = await computeRootHashHex(computedHashes);
    if (rootHash !== item.envelope.rootHashHex) {
      throw new Error('Root SHA-256 verification failed.');
    }
  }

  const blob = new Blob(decryptedParts, {
    type: item.envelope.mimeType || 'text/plain;charset=utf-8',
  });

  const inlineText =
    blob.size <= INLINE_PREVIEW_THRESHOLD_BYTES ? await blob.text() : null;

  return { blob, inlineText };
}

export async function deleteMessageApi(
  session: ActiveRoomSession,
  msgId: string,
): Promise<{ usedBytes: number }> {
  const res = await fetch(
    `/api/rooms/${encodeURIComponent(session.roomId)}/messages/${encodeURIComponent(msgId)}`,
    {
      method: 'DELETE',
      headers: { 'X-Room-Auth': session.authToken },
    },
  );
  if (!res.ok) {
    throw new ApiError(await parseErrorResponse(res), res.status);
  }
  return (await res.json()) as { usedBytes: number };
}

export async function wipeRoomApi(session: ActiveRoomSession): Promise<void> {
  const res = await fetch(`/api/rooms/${encodeURIComponent(session.roomId)}`, {
    method: 'DELETE',
    headers: { 'X-Room-Auth': session.authToken },
  });
  if (!res.ok && res.status !== 404) {
    throw new ApiError(await parseErrorResponse(res), res.status);
  }
}
