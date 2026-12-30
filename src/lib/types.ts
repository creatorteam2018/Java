export type RoomAuthMode = 'key' | 'passphrase';

export type CompressionMethod = 'gzip' | 'none';

export interface EncryptedEnvelopePayload {
  title: string;
  fileName: string | null;
  mimeType: string;
  deviceLabel: string;
  originalSize: number;
  compressedSize: number;
  compression: CompressionMethod;
  chunkCount: number;
  chunkPlainSizes: number[];
  chunkEncSizes: number[];
  chunkHashesHex: string[];
  rootHashHex: string;
  previewText: string;
  lineCountEstimate: number | null;
  createdAt: number;
  isInlineText: boolean;
}

export interface ServerMessageRecord {
  msgId: string;
  totalChunks: number;
  encryptedTotalBytes: number;
  encryptedEnvelopeB64: string;
  createdAt: number;
  committed: boolean;
  burnAfterDownload: boolean;
}

export interface DecryptedMessageItem {
  msgId: string;
  totalChunks: number;
  encryptedTotalBytes: number;
  burnAfterDownload: boolean;
  createdAt: number;
  envelope: EncryptedEnvelopePayload;
  decryptionError: string | null;
  /** Decrypted blob populated after user loads payload (or eagerly for small text). */
  decryptedBlob: Blob | null;
  /** Cached text when payload is small enough for direct inline display. */
  inlineText: string | null;
}

export interface RoomPublicInfo {
  roomId: string;
  mode: RoomAuthMode;
  saltB64: string | null;
  expiresAt: number;
}

export interface RoomStateResponse {
  roomId: string;
  mode: RoomAuthMode;
  saltB64: string | null;
  createdAt: number;
  expiresAt: number;
  usedBytes: number;
  maxBytes: number;
  messages: ServerMessageRecord[];
}

export interface ActiveRoomSession {
  roomId: string;
  mode: RoomAuthMode;
  keyBytes: Uint8Array;
  aesKey: CryptoKey;
  authToken: string;
  keyBase64: string | null;
  saltB64: string | null;
  fingerprint: string;
  deviceLabel: string;
}

export interface TransferProgress {
  phase: 'reading' | 'compressing' | 'encrypting' | 'uploading' | 'committing' | 'downloading' | 'decrypting' | 'decompressing' | 'verifying';
  currentChunk: number;
  totalChunks: number;
  bytesDone: number;
  bytesTotal: number;
  bytesPerSecond: number;
  label: string;
}
