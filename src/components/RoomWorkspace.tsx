import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Menu,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { RoomSidebar } from './RoomSidebar';
import { MessageComposer } from './MessageComposer';
import { MessageItem } from './MessageItem';
import { ConfirmModal } from './ConfirmModal';
import { QrModal } from './QrModal';
import { TextViewerModal } from './TextViewerModal';
import {
  deleteMessageApi,
  downloadAndDecryptMessage,
  encryptAndSendPayload,
  fetchRoomState,
  decryptMessageRecord,
  wipeRoomApi,
  ApiError,
} from '../lib/api';
import {
  CLIPBOARD_WARN_BYTES,
  INLINE_PREVIEW_THRESHOLD_BYTES,
  buildRoomUrlHash,
  sanitizeFileName,
} from '../lib/crypto';
import type {
  ActiveRoomSession,
  DecryptedMessageItem,
  RoomStateResponse,
  TransferProgress,
} from '../lib/types';

interface RoomWorkspaceProps {
  session: ActiveRoomSession;
  initialState: RoomStateResponse;
  onExit: (message?: string) => void;
}

export function RoomWorkspace({
  session,
  initialState,
  onExit,
}: RoomWorkspaceProps) {
  const [roomMeta, setRoomMeta] = useState({
    expiresAt: initialState.expiresAt,
    usedBytes: initialState.usedBytes,
    maxBytes: initialState.maxBytes,
  });
  const [messages, setMessages] = useState<DecryptedMessageItem[]>([]);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [copiedTopLink, setCopiedTopLink] = useState(false);
  const [roomBannerError, setRoomBannerError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const [uploadProgress, setUploadProgress] = useState<TransferProgress | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);

  const [itemProgress, setItemProgress] = useState<Record<string, TransferProgress>>({});
  const [itemErrors, setItemErrors] = useState<Record<string, string>>({});
  const itemAbortRefs = useRef<Map<string, AbortController>>(new Map());
  const loadedIdsRef = useRef<Set<string>>(new Set());

  const [viewerItem, setViewerItem] = useState<DecryptedMessageItem | null>(null);
  const [confirmWipeOpen, setConfirmWipeOpen] = useState(false);
  const [pendingDeleteItem, setPendingDeleteItem] = useState<DecryptedMessageItem | null>(null);
  const [pendingLargeCopyItem, setPendingLargeCopyItem] = useState<DecryptedMessageItem | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);

  const inviteUrl = useMemo(() => {
    const hash = buildRoomUrlHash(
      session.roomId,
      session.mode === 'key' ? session.keyBase64 : null,
    );
    return `${window.location.origin}${window.location.pathname}${hash}`;
  }, [session.roomId, session.mode, session.keyBase64]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 2600);
  }, []);

  const syncMessages = useCallback(
    async (isInitial = false) => {
      try {
        if (!isInitial) setRefreshing(true);
        const state = await fetchRoomState(session);
        setRoomMeta({
          expiresAt: state.expiresAt,
          usedBytes: state.usedBytes,
          maxBytes: state.maxBytes,
        });
        setRoomBannerError(null);

        const decrypted = await Promise.all(
          state.messages.map((rec) => decryptMessageRecord(session, rec)),
        );

        // Merge with already-loaded blobs so polling doesn't discard decrypted data
        setMessages((prev) => {
          const prevMap = new Map(prev.map((m) => [m.msgId, m]));
          return decrypted.map((item) => {
            const existing = prevMap.get(item.msgId);
            if (existing && existing.decryptedBlob) {
              return {
                ...item,
                decryptedBlob: existing.decryptedBlob,
                inlineText: existing.inlineText,
              };
            }
            return item;
          });
        });

        // Auto-decrypt tiny messages (< 256 KB) once on load without re-fetching on polls
        for (const item of decrypted) {
          if (
            !item.decryptionError &&
            item.envelope.originalSize <= INLINE_PREVIEW_THRESHOLD_BYTES &&
            !loadedIdsRef.current.has(item.msgId) &&
            !itemAbortRefs.current.has(item.msgId)
          ) {
            void loadItemPayload(item, true);
          }
        }
      } catch (err) {
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) {
          onExit('This room has expired, been wiped, or the key is no longer valid.');
          return;
        }
        setRoomBannerError(err instanceof Error ? err.message : 'Unable to refresh room.');
      } finally {
        if (isInitial) setLoadingInitial(false);
        setRefreshing(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [session, onExit],
  );

  const loadItemPayload = useCallback(
    async (item: DecryptedMessageItem, silent = false) => {
      if (itemAbortRefs.current.has(item.msgId)) return;
      const controller = new AbortController();
      itemAbortRefs.current.set(item.msgId, controller);
      setItemErrors((prev) => {
        const next = { ...prev };
        delete next[item.msgId];
        return next;
      });

      try {
        const result = await downloadAndDecryptMessage({
          session,
          item,
          signal: controller.signal,
          onProgress: silent
            ? undefined
            : (progress) => {
                setItemProgress((prev) => ({ ...prev, [item.msgId]: progress }));
              },
        });

        loadedIdsRef.current.add(item.msgId);
        setMessages((prev) =>
          prev.map((m) =>
            m.msgId === item.msgId
              ? { ...m, decryptedBlob: result.blob, inlineText: result.inlineText }
              : m,
          ),
        );

        if (!silent) {
          showToast('Loaded.');
        }

        // If marked one-time and loaded explicitly by user, delete from server
        if (!silent && item.burnAfterDownload) {
          try {
            const del = await deleteMessageApi(session, item.msgId);
            setRoomMeta((prev) => ({ ...prev, usedBytes: del.usedBytes }));
            showToast('Loaded and removed.');
          } catch {
            // Keep local blob available even if delete fails
          }
        }
      } catch (err) {
        if ((err as DOMException)?.name === 'AbortError') {
          setItemErrors((prev) => ({ ...prev, [item.msgId]: 'Download cancelled.' }));
        } else if (!silent) {
          setItemErrors((prev) => ({
            ...prev,
            [item.msgId]: err instanceof Error ? err.message : 'Decryption failed.',
          }));
        }
      } finally {
        itemAbortRefs.current.delete(item.msgId);
        setItemProgress((prev) => {
          const next = { ...prev };
          delete next[item.msgId];
          return next;
        });
      }
    },
    [session, showToast],
  );

  // Initial load
  useEffect(() => {
    void syncMessages(true);
    return () => {
      uploadAbortRef.current?.abort();
      for (const ctrl of itemAbortRefs.current.values()) ctrl.abort();
      itemAbortRefs.current.clear();
    };
  }, [syncMessages]);

  // Plain HTTPS polling every 5 seconds when tab is visible
  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void syncMessages(false);
      }
    }, 5000);
    return () => window.clearInterval(id);
  }, [autoRefresh, syncMessages]);

  const handleSend = async (params: {
    blob: Blob;
    title: string;
    fileName: string | null;
    mimeType: string;
    enableCompression: boolean;
    burnAfterDownload: boolean;
  }) => {
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    try {
      const result = await encryptAndSendPayload({
        session,
        blob: params.blob,
        title: params.title,
        fileName: params.fileName,
        mimeType: params.mimeType,
        enableCompression: params.enableCompression,
        burnAfterDownload: params.burnAfterDownload,
        signal: controller.signal,
        onProgress: setUploadProgress,
      });

      const inlineText =
        params.blob.size <= INLINE_PREVIEW_THRESHOLD_BYTES ? await params.blob.text() : null;

      const newItem: DecryptedMessageItem = {
        msgId: result.message.msgId,
        totalChunks: result.message.totalChunks,
        encryptedTotalBytes: result.message.encryptedTotalBytes,
        burnAfterDownload: result.message.burnAfterDownload,
        createdAt: result.envelope.createdAt,
        envelope: result.envelope,
        decryptionError: null,
        decryptedBlob: params.blob,
        inlineText,
      };

      loadedIdsRef.current.add(newItem.msgId);
      setMessages((prev) => [...prev, newItem]);
      setRoomMeta((prev) => ({ ...prev, usedBytes: result.usedBytes }));
      showToast('Sent.');
      setTimeout(() => messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
    } finally {
      uploadAbortRef.current = null;
      setUploadProgress(null);
    }
  };

  const executeCopyBlob = async (item: DecryptedMessageItem): Promise<boolean> => {
    if (!item.decryptedBlob) return false;
    try {
      const fullText = await item.decryptedBlob.text();
      await navigator.clipboard.writeText(fullText);
      showToast('Copied text to clipboard.');
      return true;
    } catch {
      showToast('Clipboard copy failed for this size. Use Download .txt instead.');
      return false;
    }
  };

  const handleCopyItem = async (item: DecryptedMessageItem): Promise<boolean> => {
    if (!item.decryptedBlob) return false;
    if (item.decryptedBlob.size > CLIPBOARD_WARN_BYTES) {
      setPendingLargeCopyItem(item);
      return false;
    }
    return executeCopyBlob(item);
  };

  const handleDownloadItem = (item: DecryptedMessageItem) => {
    if (!item.decryptedBlob) return;
    const rawName = item.envelope.fileName || `${item.envelope.title || 'cipherdrop'}.txt`;
    const fileName = sanitizeFileName(rawName.endsWith('.txt') || rawName.includes('.') ? rawName : `${rawName}.txt`);
    const url = URL.createObjectURL(item.decryptedBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast(`Downloading ${fileName}`);
  };

  const handleConfirmDelete = async () => {
    const target = pendingDeleteItem;
    setPendingDeleteItem(null);
    if (!target) return;
    try {
      const res = await deleteMessageApi(session, target.msgId);
      loadedIdsRef.current.delete(target.msgId);
      setMessages((prev) => prev.filter((m) => m.msgId !== target.msgId));
      setRoomMeta((prev) => ({ ...prev, usedBytes: res.usedBytes }));
      if (viewerItem?.msgId === target.msgId) setViewerItem(null);
      showToast('Deleted.');
    } catch (err) {
      setRoomBannerError(err instanceof Error ? err.message : 'Delete failed.');
    }
  };

  const handleConfirmWipe = async () => {
    setConfirmWipeOpen(false);
    try {
      await wipeRoomApi(session);
      onExit('Room deleted.');
    } catch (err) {
      setRoomBannerError(err instanceof Error ? err.message : 'Could not delete room.');
    }
  };

  const handleTopCopyLink = async () => {
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopiedTopLink(true);
      setTimeout(() => setCopiedTopLink(false), 1800);
    } catch {
      // Ignore
    }
  };

  const filteredMessages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter((m) => {
      const haystack = `${m.envelope.title} ${m.envelope.fileName || ''} ${m.envelope.deviceLabel} ${m.envelope.previewText}`.toLowerCase();
      return haystack.includes(q);
    });
  }, [messages, searchQuery]);

  return (
    <div className="flex h-screen overflow-hidden bg-canvas text-ink">
      {/* Desktop Sidebar */}
      <div className="hidden lg:block lg:w-[280px] lg:shrink-0">
        <RoomSidebar
          session={session}
          expiresAt={roomMeta.expiresAt}
          usedBytes={roomMeta.usedBytes}
          maxBytes={roomMeta.maxBytes}
          messageCount={messages.length}
          autoRefresh={autoRefresh}
          onToggleAutoRefresh={() => setAutoRefresh((v) => !v)}
          inviteUrl={inviteUrl}
          onOpenQr={() => setQrOpen(true)}
          onLeaveRoom={() => onExit()}
          onRequestWipeRoom={() => setConfirmWipeOpen(true)}
        />
      </div>

      {/* Mobile Drawer */}
      {mobileDrawerOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-ink/40"
            onClick={() => setMobileDrawerOpen(false)}
          />
          <div className="relative z-10 h-full w-[290px] max-w-[85vw] bg-surface shadow-xl">
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(false)}
              aria-label="Close room menu"
              className="absolute right-3 top-3 rounded-lg p-2 text-ink-muted hover:bg-subtle hover:text-ink"
            >
              <X className="h-5 w-5" />
            </button>
            <RoomSidebar
              session={session}
              expiresAt={roomMeta.expiresAt}
              usedBytes={roomMeta.usedBytes}
              maxBytes={roomMeta.maxBytes}
              messageCount={messages.length}
              autoRefresh={autoRefresh}
              onToggleAutoRefresh={() => setAutoRefresh((v) => !v)}
              inviteUrl={inviteUrl}
              onOpenQr={() => {
                setMobileDrawerOpen(false);
                setQrOpen(true);
              }}
              onLeaveRoom={() => onExit()}
              onRequestWipeRoom={() => {
                setMobileDrawerOpen(false);
                setConfirmWipeOpen(true);
              }}
            />
          </div>
        </div>
      )}

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Breadcrumb Bar */}
        <header className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-line bg-surface px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setMobileDrawerOpen(true)}
              aria-label="Open room details"
              className="rounded-lg p-2 text-ink-secondary hover:bg-subtle hover:text-ink lg:hidden shrink-0"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="flex min-w-0 items-center gap-2 text-sm">
              <span className="hidden sm:inline font-display font-bold text-ink whitespace-nowrap">Notes</span>
              <span aria-hidden="true" className="hidden sm:inline text-line-strong">/</span>
              <span className="truncate font-mono font-semibold sm:font-medium text-ink sm:text-ink-secondary tabular-nums">
                {session.roomId}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void syncMessages(false)}
              disabled={refreshing}
              aria-label="Refresh messages"
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-2 sm:px-3 text-xs font-medium text-ink hover:bg-subtle disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
            <button
              type="button"
              onClick={() => void handleTopCopyLink()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-2 text-xs font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap"
            >
              {copiedTopLink ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedTopLink ? 'Copied' : 'Copy link'}
            </button>
          </div>
        </header>

        {/* Search / Notice strip when populated */}
        {(messages.length > 0 || roomBannerError || toast) && (
          <div className="shrink-0 border-b border-line bg-surface/60 px-4 py-2.5 sm:px-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              {messages.length > 0 ? (
                <div className="relative flex min-w-[200px] flex-1 max-w-sm items-center">
                  <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-ink-muted" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    aria-label="Search"
                    placeholder="Search"
                    className="w-full rounded-lg border border-line bg-surface py-1.5 pl-8 pr-3 text-xs text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none"
                  />
                </div>
              ) : (
                <div />
              )}
              {toast && (
                <span role="status" className="text-xs font-medium text-ok">
                  {toast}
                </span>
              )}
            </div>
            {roomBannerError && (
              <p role="alert" className="mt-2 text-xs text-danger">
                {roomBannerError}
              </p>
            )}
          </div>
        )}

        {/* Messages Feed */}
        <main className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          <div className="mx-auto flex max-w-4xl flex-col gap-4">
            {loadingInitial ? (
              <div className="space-y-4">
                <div className="h-24 rounded-xl border border-line bg-surface/70 animate-pulse" />
              </div>
            ) : filteredMessages.length === 0 && messages.length === 0 ? (
              <div className="py-20 text-center">
                <p className="text-sm text-ink-muted">No notes yet.</p>
              </div>
            ) : filteredMessages.length === 0 ? (
              <div className="py-12 text-center">
                <p className="text-sm text-ink-secondary">
                  No matches for “{searchQuery}”.
                </p>
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="mt-2 text-xs font-medium text-accent hover:underline"
                >
                  Clear
                </button>
              </div>
            ) : (
              filteredMessages.map((item) => (
                <MessageItem
                  key={item.msgId}
                  item={item}
                  loadingProgress={itemProgress[item.msgId] || null}
                  error={itemErrors[item.msgId] || null}
                  onDecryptLoad={(m) => void loadItemPayload(m, false)}
                  onCancelLoad={(msgId) => itemAbortRefs.current.get(msgId)?.abort()}
                  onPreview={(m) => setViewerItem(m)}
                  onCopy={handleCopyItem}
                  onDownload={handleDownloadItem}
                  onDelete={(m) => setPendingDeleteItem(m)}
                />
              ))
            )}
            <div ref={messagesEndRef} />
          </div>
        </main>

        {/* Bottom Composer */}
        <div className="shrink-0 border-t border-line bg-surface">
          <div className="mx-auto max-w-4xl">
            <MessageComposer
              disabled={loadingInitial}
              progress={uploadProgress}
              onCancelTransfer={() => uploadAbortRef.current?.abort()}
              onSend={handleSend}
            />
          </div>
        </div>
      </div>

      {/* Modals */}
      <QrModal
        open={qrOpen}
        roomId={session.roomId}
        inviteUrl={inviteUrl}
        onClose={() => setQrOpen(false)}
      />

      <TextViewerModal
        open={viewerItem !== null}
        item={viewerItem}
        onClose={() => setViewerItem(null)}
        onDownload={handleDownloadItem}
        onCopyAll={(item) => void handleCopyItem(item)}
      />

      <ConfirmModal
        open={pendingDeleteItem !== null}
        title="Delete item?"
        description="This cannot be undone."
        confirmLabel="Delete"
        destructive
        onCancel={() => setPendingDeleteItem(null)}
        onConfirm={() => void handleConfirmDelete()}
      />

      <ConfirmModal
        open={confirmWipeOpen}
        title={`Delete room ${session.roomId}?`}
        description="All notes in this room will be removed."
        confirmLabel="Delete"
        destructive
        onCancel={() => setConfirmWipeOpen(false)}
        onConfirm={() => void handleConfirmWipe()}
      />

      <ConfirmModal
        open={pendingLargeCopyItem !== null}
        title="Large copy"
        description="This text is over 50 MB. Download is faster."
        confirmLabel="Copy anyway"
        cancelLabel="Cancel"
        onCancel={() => setPendingLargeCopyItem(null)}
        onConfirm={() => {
          const target = pendingLargeCopyItem;
          setPendingLargeCopyItem(null);
          if (target) void executeCopyBlob(target);
        }}
      />
    </div>
  );
}
