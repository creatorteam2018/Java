import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DropHomeView,
  type CreateDropPayload,
  type OpenDropPayload,
} from './components/DropHomeView';
import {
  SingleNoteView,
  type ActiveSingleDrop,
} from './components/SingleNoteView';
import {
  createRoomApi,
  decryptMessageRecord,
  deleteMessageApi,
  downloadAndDecryptMessage,
  encryptAndSendPayload,
  fetchRoomPublicInfo,
  fetchRoomState,
  wipeRoomApi,
} from './lib/api';
import {
  INLINE_PREVIEW_THRESHOLD_BYTES,
  base64UrlToBytes,
  buildRoomUrlHash,
  bytesToBase64Url,
  computeKeyFingerprint,
  deriveAuthToken,
  deriveKeyMaterialFromPassphrase,
  detectDeviceLabel,
  extractRoomFromLinkInput,
  generateRoomCode,
  generateRoomKeyBytes,
  importAesGcmKey,
  parseRoomUrlHash,
  randomBytes,
  sanitizeFileName,
} from './lib/crypto';
import {
  isFragmentDropHash,
  packFragmentDrop,
  packStaticDrop,
  peekFragmentMode,
  unpackFragmentDrop,
  unpackStaticDrop,
} from './lib/staticDrop';
import type { ActiveRoomSession, TransferProgress } from './lib/types';

async function detectBackendServer(): Promise<boolean> {
  // Avoid noisy 404 probe on static GitHub Pages hosts
  if (window.location.hostname.endsWith('.github.io')) {
    return false;
  }
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 1800);
  try {
    const res = await fetch('/api/health', { signal: ctrl.signal });
    if (!res.ok) return false;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return false;
    const data = (await res.json()) as { ok?: boolean };
    return data.ok === true;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

export default function App() {
  const [hasServer, setHasServer] = useState<boolean>(false);
  const [bootstrapping, setBootstrapping] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<TransferProgress | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [initialLinkOrCode, setInitialLinkOrCode] = useState<string | null>(null);
  const [initialError, setInitialError] = useState<string | null>(null);

  const [activeDrop, setActiveDrop] = useState<ActiveSingleDrop | null>(null);
  const [activeSession, setActiveSession] = useState<ActiveRoomSession | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const basePageUrl = () => `${window.location.origin}${window.location.pathname}`;

  const openRoomWithSession = useCallback(
    async (session: ActiveRoomSession) => {
      const state = await fetchRoomState(session);
      if (state.messages.length === 0) {
        throw new Error('Room is empty.');
      }
      const record = state.messages[state.messages.length - 1];
      const item = await decryptMessageRecord(session, record);
      if (item.decryptionError) {
        throw new Error('Wrong key or password.');
      }

      const hash = buildRoomUrlHash(
        session.roomId,
        session.mode === 'key' ? session.keyBase64 : null,
      );
      window.history.replaceState(null, '', hash);

      const inviteUrl = `${basePageUrl()}${hash}`;
      let loadedItem = item;

      // Auto-load small inline notes immediately
      if (item.envelope.originalSize <= INLINE_PREVIEW_THRESHOLD_BYTES) {
        const res = await downloadAndDecryptMessage({ session, item });
        loadedItem = { ...item, decryptedBlob: res.blob, inlineText: res.inlineText };
        if (item.burnAfterDownload) {
          void deleteMessageApi(session, item.msgId).catch(() => {});
        }
      }

      setActiveSession(session);
      setActiveDrop({
        kind: 'room',
        title: loadedItem.envelope.title || loadedItem.envelope.fileName || 'Note',
        code: session.roomId,
        inviteUrl,
        fileKeyBase64: null,
        savedFileName: null,
        savedFileSize: null,
        expiresAt: state.expiresAt,
        oneTime: loadedItem.burnAfterDownload,
        item: loadedItem,
        directBlob: loadedItem.decryptedBlob,
        directText: loadedItem.inlineText,
        originalSize: loadedItem.envelope.originalSize,
        fileName: loadedItem.envelope.fileName,
        previewText: loadedItem.envelope.previewText,
      });
      setLoadError(null);
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const serverAvailable = await detectBackendServer();
      if (cancelled) return;
      setHasServer(serverAvailable);

      const hash = window.location.hash;
      if (isFragmentDropHash(hash)) {
        const fMode = peekFragmentMode(hash);
        if (fMode === 'key') {
          try {
            const unpacked = await unpackFragmentDrop(hash);
            if (cancelled) return;
            const blob = new Blob([unpacked.text], { type: 'text/plain;charset=utf-8' });
            setActiveDrop({
              kind: 'link',
              title: unpacked.title,
              code: null,
              inviteUrl: `${basePageUrl()}${hash}`,
              fileKeyBase64: null,
              savedFileName: null,
              savedFileSize: null,
              expiresAt: null,
              oneTime: false,
              item: null,
              directBlob: blob,
              directText: unpacked.text,
              originalSize: blob.size,
              fileName: null,
              previewText: unpacked.text.slice(0, 4000),
            });
          } catch (err) {
            if (!cancelled) {
              setInitialError(err instanceof Error ? err.message : 'Invalid link.');
            }
          }
        } else {
          setInitialLinkOrCode(`${basePageUrl()}${hash}`);
        }
        setBootstrapping(false);
        return;
      }

      const parsed = parseRoomUrlHash(hash);
      if (parsed.roomId) {
        if (!serverAvailable) {
          setInitialLinkOrCode(parsed.roomId);
          setInitialError('Room unavailable here.');
          setBootstrapping(false);
          return;
        }
        if (!parsed.keyBase64) {
          setInitialLinkOrCode(parsed.roomId);
          setBootstrapping(false);
          return;
        }
        try {
          const keyBytes = base64UrlToBytes(parsed.keyBase64);
          const aesKey = await importAesGcmKey(keyBytes);
          const [authToken, fingerprint] = await Promise.all([
            deriveAuthToken(keyBytes),
            computeKeyFingerprint(keyBytes),
          ]);
          const session: ActiveRoomSession = {
            roomId: parsed.roomId,
            mode: 'key',
            keyBytes,
            aesKey,
            authToken,
            keyBase64: parsed.keyBase64,
            saltB64: null,
            fingerprint,
            deviceLabel: detectDeviceLabel(),
          };
          if (!cancelled) await openRoomWithSession(session);
        } catch (err) {
          if (!cancelled) {
            setInitialLinkOrCode(parsed.roomId);
            setInitialError(err instanceof Error ? err.message : 'Room not found.');
          }
        }
      }

      if (!cancelled) setBootstrapping(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [openRoomWithSession]);

  const handleCreateDrop = async (payload: CreateDropPayload) => {
    setBusy(true);
    setProgress(null);
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    try {
      // 1) Zero-server URL fragment link (works on GitHub Pages)
      if (payload.mode === 'link') {
        const sourceText = payload.text || (await payload.blob.text());
        const packed = await packFragmentDrop({
          text: sourceText,
          title: payload.title,
          password: payload.password || undefined,
        });
        const inviteUrl = `${basePageUrl()}${packed.hash}`;
        window.history.replaceState(null, '', packed.hash);
        const blob = new Blob([sourceText], { type: 'text/plain;charset=utf-8' });
        setActiveDrop({
          kind: 'link',
          title: payload.title,
          code: null,
          inviteUrl,
          fileKeyBase64: null,
          savedFileName: null,
          savedFileSize: null,
          expiresAt: null,
          oneTime: false,
          item: null,
          directBlob: blob,
          directText: sourceText,
          originalSize: blob.size,
          fileName: null,
          previewText: sourceText.slice(0, 4000),
        });
        return;
      }

      // 2) Self-contained encrypted .note file (works on GitHub Pages for 100 MB+)
      if (payload.mode === 'file') {
        const packed = await packStaticDrop({
          blob: payload.blob,
          title: payload.title,
          fileName: payload.fileName,
          mimeType: payload.mimeType,
          password: payload.password || undefined,
          enableCompression: payload.enableCompression,
          onProgress: setProgress,
        });

        const baseName = sanitizeFileName(
          (payload.fileName || payload.title || 'note').replace(/\.[^.]+$/, ''),
        );
        const outName = `${baseName}.note`;

        // Trigger download immediately
        const url = URL.createObjectURL(packed.fileBlob);
        const a = document.createElement('a');
        a.href = url;
        a.download = outName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 5000);

        const inlineText =
          payload.blob.size <= INLINE_PREVIEW_THRESHOLD_BYTES
            ? await payload.blob.text()
            : null;

        setActiveDrop({
          kind: 'file',
          title: payload.title,
          code: null,
          inviteUrl: null,
          fileKeyBase64: packed.keyBase64,
          savedFileName: outName,
          savedFileSize: packed.fileBlob.size,
          expiresAt: null,
          oneTime: false,
          item: null,
          directBlob: payload.blob,
          directText: inlineText,
          originalSize: payload.blob.size,
          fileName: payload.fileName,
          previewText: packed.meta.previewText,
        });
        return;
      }

      // 3) Server-backed single-message Room
      const roomId = generateRoomCode();
      const usePassword = payload.password.length > 0;
      let keyBytes: Uint8Array;
      let aesKey: CryptoKey;
      let keyBase64: string | null = null;
      let saltB64: string | null = null;

      if (usePassword) {
        const salt = randomBytes(16);
        saltB64 = bytesToBase64Url(salt);
        const derived = await deriveKeyMaterialFromPassphrase(payload.password, salt);
        keyBytes = derived.keyBytes;
        aesKey = derived.aesKey;
      } else {
        keyBytes = generateRoomKeyBytes();
        keyBase64 = bytesToBase64Url(keyBytes);
        aesKey = await importAesGcmKey(keyBytes);
      }

      const [authToken, fingerprint] = await Promise.all([
        deriveAuthToken(keyBytes),
        computeKeyFingerprint(keyBytes),
      ]);

      const roomState = await createRoomApi({
        roomId,
        mode: usePassword ? 'passphrase' : 'key',
        authToken,
        saltB64,
        ttlHours: payload.ttlHours,
      });

      const session: ActiveRoomSession = {
        roomId: roomState.roomId,
        mode: roomState.mode,
        keyBytes,
        aesKey,
        authToken,
        keyBase64,
        saltB64: roomState.saltB64,
        fingerprint,
        deviceLabel: detectDeviceLabel(),
      };

      const sent = await encryptAndSendPayload({
        session,
        blob: payload.blob,
        title: payload.title,
        fileName: payload.fileName,
        mimeType: payload.mimeType,
        enableCompression: payload.enableCompression,
        burnAfterDownload: payload.burnAfterDownload,
        signal: ctrl.signal,
        onProgress: setProgress,
      });

      const inlineText =
        payload.blob.size <= INLINE_PREVIEW_THRESHOLD_BYTES
          ? await payload.blob.text()
          : null;

      const hash = buildRoomUrlHash(
        session.roomId,
        session.mode === 'key' ? keyBase64 : null,
      );
      window.history.replaceState(null, '', hash);

      setActiveSession(session);
      setActiveDrop({
        kind: 'room',
        title: payload.title,
        code: session.roomId,
        inviteUrl: `${basePageUrl()}${hash}`,
        fileKeyBase64: null,
        savedFileName: null,
        savedFileSize: null,
        expiresAt: roomState.expiresAt,
        oneTime: payload.burnAfterDownload,
        item: {
          msgId: sent.message.msgId,
          totalChunks: sent.message.totalChunks,
          encryptedTotalBytes: sent.message.encryptedTotalBytes,
          burnAfterDownload: sent.message.burnAfterDownload,
          createdAt: sent.envelope.createdAt,
          envelope: sent.envelope,
          decryptionError: null,
          decryptedBlob: payload.blob,
          inlineText,
        },
        directBlob: payload.blob,
        directText: inlineText,
        originalSize: payload.blob.size,
        fileName: payload.fileName,
        previewText: sent.envelope.previewText,
      });
    } finally {
      abortRef.current = null;
      setProgress(null);
      setBusy(false);
    }
  };

  const handleOpenDrop = async (payload: OpenDropPayload) => {
    setBusy(true);
    setProgress(null);
    try {
      // 1) Open .note encrypted file
      if (payload.file) {
        const unpacked = await unpackStaticDrop({
          fileBlob: payload.file,
          password: payload.password || undefined,
          keyBase64: payload.keyBase64 || undefined,
          onProgress: setProgress,
        });
        setActiveDrop({
          kind: 'file',
          title: unpacked.meta.title || unpacked.meta.fileName || 'Note',
          code: null,
          inviteUrl: null,
          fileKeyBase64: null,
          savedFileName: null,
          savedFileSize: null,
          expiresAt: null,
          oneTime: false,
          item: null,
          directBlob: unpacked.blob,
          directText: unpacked.inlineText,
          originalSize: unpacked.blob.size,
          fileName: unpacked.meta.fileName,
          previewText: unpacked.meta.previewText,
        });
        return;
      }

      // 2) Open zero-server URL fragment link (#d=...)
      if (isFragmentDropHash(payload.linkOrCode)) {
        const unpacked = await unpackFragmentDrop(
          payload.linkOrCode,
          payload.password || undefined,
        );
        const blob = new Blob([unpacked.text], { type: 'text/plain;charset=utf-8' });
        const hashIdx = payload.linkOrCode.indexOf('#');
        const hash = hashIdx >= 0 ? payload.linkOrCode.slice(hashIdx) : `#${payload.linkOrCode}`;
        window.history.replaceState(null, '', hash);
        setActiveDrop({
          kind: 'link',
          title: unpacked.title,
          code: null,
          inviteUrl: `${basePageUrl()}${hash}`,
          fileKeyBase64: null,
          savedFileName: null,
          savedFileSize: null,
          expiresAt: null,
          oneTime: false,
          item: null,
          directBlob: blob,
          directText: unpacked.text,
          originalSize: blob.size,
          fileName: null,
          previewText: unpacked.text.slice(0, 4000),
        });
        return;
      }

      // 3) Open server-backed Room
      const parsed = extractRoomFromLinkInput(payload.linkOrCode);
      if (!parsed.roomId) throw new Error('Invalid code or link.');

      if (parsed.keyBase64) {
        const keyBytes = base64UrlToBytes(parsed.keyBase64);
        const aesKey = await importAesGcmKey(keyBytes);
        const [authToken, fingerprint] = await Promise.all([
          deriveAuthToken(keyBytes),
          computeKeyFingerprint(keyBytes),
        ]);
        await openRoomWithSession({
          roomId: parsed.roomId,
          mode: 'key',
          keyBytes,
          aesKey,
          authToken,
          keyBase64: parsed.keyBase64,
          saltB64: null,
          fingerprint,
          deviceLabel: detectDeviceLabel(),
        });
        return;
      }

      const info = await fetchRoomPublicInfo(parsed.roomId);
      if (info.mode === 'key') {
        throw new Error('Use the full link.');
      }
      if (!payload.password.trim()) {
        throw new Error('Enter password.');
      }
      if (!info.saltB64) {
        throw new Error('Room unavailable.');
      }
      const salt = base64UrlToBytes(info.saltB64);
      const derived = await deriveKeyMaterialFromPassphrase(payload.password.trim(), salt);
      const [authToken, fingerprint] = await Promise.all([
        deriveAuthToken(derived.keyBytes),
        computeKeyFingerprint(derived.keyBytes),
      ]);
      await openRoomWithSession({
        roomId: info.roomId,
        mode: 'passphrase',
        keyBytes: derived.keyBytes,
        aesKey: derived.aesKey,
        authToken,
        keyBase64: null,
        saltB64: info.saltB64,
        fingerprint,
        deviceLabel: detectDeviceLabel(),
      });
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const handleLoadRoomMessage = async () => {
    if (!activeSession || !activeDrop?.item) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoadError(null);
    try {
      const res = await downloadAndDecryptMessage({
        session: activeSession,
        item: activeDrop.item,
        signal: ctrl.signal,
        onProgress: setProgress,
      });
      setActiveDrop((prev) =>
        prev
          ? {
              ...prev,
              directBlob: res.blob,
              directText: res.inlineText,
              item: prev.item
                ? { ...prev.item, decryptedBlob: res.blob, inlineText: res.inlineText }
                : null,
            }
          : null,
      );
      if (activeDrop.oneTime && activeDrop.item) {
        void deleteMessageApi(activeSession, activeDrop.item.msgId).catch(() => {});
      }
    } catch (err) {
      if ((err as DOMException)?.name !== 'AbortError') {
        setLoadError(err instanceof Error ? err.message : 'Load failed.');
      }
    } finally {
      abortRef.current = null;
      setProgress(null);
    }
  };

  const handleDeleteRoom = async () => {
    if (!activeSession) return;
    await wipeRoomApi(activeSession);
    handleReset('Deleted.');
  };

  const handleReset = (msg?: string) => {
    abortRef.current?.abort();
    setActiveDrop(null);
    setActiveSession(null);
    setProgress(null);
    setLoadError(null);
    setInitialLinkOrCode(null);
    setInitialError(msg || null);
    window.history.replaceState(null, '', window.location.pathname);
  };

  if (bootstrapping) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas text-sm text-ink-secondary">
        Loading…
      </div>
    );
  }

  if (activeDrop) {
    return (
      <SingleNoteView
        drop={activeDrop}
        loadingProgress={progress}
        error={loadError}
        onLoadRoomMessage={activeDrop.kind === 'room' ? () => void handleLoadRoomMessage() : undefined}
        onCancelLoad={() => abortRef.current?.abort()}
        onDeleteRoom={activeDrop.kind === 'room' ? handleDeleteRoom : undefined}
        onReset={() => handleReset()}
      />
    );
  }

  return (
    <DropHomeView
      hasServer={hasServer}
      initialLinkOrCode={initialLinkOrCode}
      initialError={initialError}
      busy={busy}
      progress={progress}
      onCancelProgress={() => abortRef.current?.abort()}
      onCreateDrop={handleCreateDrop}
      onOpenDrop={handleOpenDrop}
    />
  );
}
