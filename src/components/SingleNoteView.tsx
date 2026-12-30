import { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Eye,
  QrCode,
  Trash2,
} from 'lucide-react';
import { QrModal } from './QrModal';
import { TextViewerModal } from './TextViewerModal';
import { ConfirmModal } from './ConfirmModal';
import {
  CLIPBOARD_WARN_BYTES,
  formatBytes,
  formatRelativeExpiry,
  sanitizeFileName,
} from '../lib/crypto';
import type { DecryptedMessageItem, TransferProgress } from '../lib/types';

export interface ActiveSingleDrop {
  kind: 'room' | 'file' | 'link';
  title: string;
  code: string | null;
  inviteUrl: string | null;
  fileKeyBase64: string | null;
  savedFileName: string | null;
  savedFileSize: number | null;
  expiresAt: number | null;
  oneTime: boolean;
  item: DecryptedMessageItem | null;
  directBlob: Blob | null;
  directText: string | null;
  originalSize: number;
  fileName: string | null;
  previewText: string;
}

interface SingleNoteViewProps {
  drop: ActiveSingleDrop;
  loadingProgress: TransferProgress | null;
  error: string | null;
  onLoadRoomMessage?: () => void;
  onCancelLoad?: () => void;
  onDeleteRoom?: () => Promise<void>;
  onReset: () => void;
}

export function SingleNoteView({
  drop,
  loadingProgress,
  error,
  onLoadRoomMessage,
  onCancelLoad,
  onDeleteRoom,
  onReset,
}: SingleNoteViewProps) {
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [confirmLargeCopyOpen, setConfirmLargeCopyOpen] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const activeBlob = drop.directBlob ?? drop.item?.decryptedBlob ?? null;
  const activeInlineText = drop.directText ?? drop.item?.inlineText ?? null;
  const isLoaded = activeBlob !== null;

  const flashStatus = (msg: string) => {
    setStatus(msg);
    setTimeout(() => setStatus((c) => (c === msg ? null : c)), 2200);
  };

  const copyValue = async (val: string, setter: (v: boolean) => void) => {
    try {
      await navigator.clipboard.writeText(val);
      setter(true);
      setTimeout(() => setter(false), 1800);
    } catch {
      flashStatus('Copy blocked.');
    }
  };

  const doCopyBlob = async () => {
    if (!activeBlob) return;
    try {
      const fullText = await activeBlob.text();
      await navigator.clipboard.writeText(fullText);
      setCopiedText(true);
      setTimeout(() => setCopiedText(false), 1800);
      flashStatus('Copied.');
    } catch {
      flashStatus('Use Download.');
    }
  };

  const handleCopyText = async () => {
    if (!activeBlob) return;
    if (activeBlob.size > CLIPBOARD_WARN_BYTES) {
      setConfirmLargeCopyOpen(true);
      return;
    }
    await doCopyBlob();
  };

  const handleDownload = () => {
    if (!activeBlob) return;
    const rawName = drop.fileName || `${drop.title || 'note'}.txt`;
    const fileName = sanitizeFileName(
      rawName.includes('.') ? rawName : `${rawName}.txt`,
    );
    const url = URL.createObjectURL(activeBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const viewerItem: DecryptedMessageItem | null =
    activeBlob
      ? {
          msgId: drop.item?.msgId || 'local',
          totalChunks: 1,
          encryptedTotalBytes: activeBlob.size,
          burnAfterDownload: drop.oneTime,
          createdAt: Date.now(),
          envelope: {
            title: drop.title,
            fileName: drop.fileName,
            mimeType: activeBlob.type || 'text/plain;charset=utf-8',
            deviceLabel: '',
            originalSize: activeBlob.size,
            compressedSize: activeBlob.size,
            compression: 'none',
            chunkCount: 1,
            chunkPlainSizes: [],
            chunkEncSizes: [],
            chunkHashesHex: [],
            rootHashHex: '',
            previewText: drop.previewText,
            lineCountEstimate: null,
            createdAt: Date.now(),
            isInlineText: false,
          },
          decryptionError: null,
          decryptedBlob: activeBlob,
          inlineText: activeInlineText,
        }
      : null;

  const progressPct =
    loadingProgress && loadingProgress.bytesTotal > 0
      ? Math.min(100, Math.round((loadingProgress.bytesDone / loadingProgress.bytesTotal) * 100))
      : 0;

  return (
    <div className="flex min-h-screen flex-col bg-canvas text-ink">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex h-14 max-w-4xl items-center justify-between gap-4 px-6">
          <div className="flex min-w-0 items-center gap-2 text-sm">
            <span className="font-display font-bold text-ink whitespace-nowrap">Notes</span>
            {drop.code && (
              <>
                <span aria-hidden="true" className="text-line-strong">/</span>
                <span className="truncate font-mono font-medium text-ink-secondary tabular-nums">
                  {drop.code}
                </span>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={onReset}
            className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap"
          >
            New
          </button>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-5 px-6 py-8">
        {/* Share / Key strip when relevant */}
        {(drop.inviteUrl || drop.fileKeyBase64 || drop.savedFileName) && (
          <section className="rounded-xl border border-line bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0">
                {drop.code && (
                  <div className="font-mono text-2xl font-semibold tracking-wider text-ink tabular-nums">
                    {drop.code}
                  </div>
                )}
                {drop.savedFileName && (
                  <div className="truncate text-sm font-medium text-ink">
                    {drop.savedFileName}
                  </div>
                )}
                <p className="mt-1 text-xs text-ink-secondary tabular-nums">
                  {drop.savedFileSize !== null ? formatBytes(drop.savedFileSize) : formatBytes(drop.originalSize)}
                  {drop.expiresAt ? (
                    <>
                      <span aria-hidden="true" className="mx-1.5">·</span>
                      {formatRelativeExpiry(drop.expiresAt)}
                    </>
                  ) : null}
                  {drop.oneTime ? (
                    <>
                      <span aria-hidden="true" className="mx-1.5">·</span>
                      One-time
                    </>
                  ) : null}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {drop.inviteUrl && (
                  <>
                    <button
                      type="button"
                      onClick={() => void copyValue(drop.inviteUrl!, setCopiedLink)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-medium text-white hover:bg-accent-hover transition-colors whitespace-nowrap"
                    >
                      {copiedLink ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedLink ? 'Copied' : 'Copy link'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setQrOpen(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3.5 py-2 text-xs font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap"
                    >
                      <QrCode className="h-3.5 w-3.5" />
                      QR code
                    </button>
                  </>
                )}
                {drop.fileKeyBase64 && (
                  <button
                    type="button"
                    onClick={() => void copyValue(drop.fileKeyBase64!, setCopiedKey)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-medium text-white hover:bg-accent-hover transition-colors whitespace-nowrap"
                  >
                    {copiedKey ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedKey ? 'Key copied' : 'Copy key'}
                  </button>
                )}
              </div>
            </div>

            {drop.fileKeyBase64 && (
              <div className="mt-4 rounded-lg border border-line bg-canvas px-3 py-2 font-mono text-xs text-ink break-all">
                {drop.fileKeyBase64}
              </div>
            )}
          </section>
        )}

        {/* Note Content Card */}
        <section className="rounded-xl border border-line bg-surface p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold text-ink">
                {drop.title || 'Note'}
              </h1>
              <p className="mt-0.5 font-mono text-xs text-ink-secondary tabular-nums">
                {formatBytes(drop.originalSize)}
              </p>
            </div>
            {drop.kind === 'room' && onDeleteRoom && (
              <button
                type="button"
                onClick={() => setConfirmDeleteOpen(true)}
                aria-label="Delete"
                className="rounded-lg p-2 text-ink-muted hover:bg-danger-soft hover:text-danger transition-colors"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>

          {(activeInlineText !== null || drop.previewText) && (
            <div className="mt-4 rounded-lg border border-line bg-canvas p-4">
              <pre className="max-h-[420px] overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-ink">
                {activeInlineText !== null ? activeInlineText : drop.previewText}
              </pre>
            </div>
          )}

          {loadingProgress && (
            <div className="mt-4 rounded-lg border border-line bg-canvas px-3.5 py-3">
              <div className="flex items-center justify-between gap-3 text-xs font-mono text-ink-secondary tabular-nums">
                <span>{loadingProgress.currentChunk}/{loadingProgress.totalChunks}</span>
                <div className="flex items-center gap-3">
                  <span>{progressPct}%</span>
                  {onCancelLoad && (
                    <button
                      type="button"
                      onClick={onCancelLoad}
                      className="font-sans font-medium text-danger hover:underline"
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
              <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-subtle">
                <div
                  className="h-full rounded-full bg-accent transition-[width] duration-150"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
          )}

          {error && (
            <p role="alert" className="mt-3 rounded-lg bg-danger-soft px-3.5 py-2 text-xs text-danger">
              {error}
            </p>
          )}

          <div className="mt-5 flex flex-wrap items-center gap-2">
            {!isLoaded && !loadingProgress && onLoadRoomMessage && (
              <button
                type="button"
                onClick={onLoadRoomMessage}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-medium text-white hover:bg-accent-hover transition-colors whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" />
                Load ({formatBytes(drop.originalSize)})
              </button>
            )}

            {isLoaded && (
              <>
                <button
                  type="button"
                  onClick={() => void handleCopyText()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-medium text-white hover:bg-accent-hover transition-colors whitespace-nowrap"
                >
                  {copiedText ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedText ? 'Copied' : 'Copy'}
                </button>
                <button
                  type="button"
                  onClick={() => setViewerOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-4 py-2 text-xs font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap"
                >
                  <Eye className="h-3.5 w-3.5" />
                  View
                </button>
                <button
                  type="button"
                  onClick={handleDownload}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-4 py-2 text-xs font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download
                </button>
              </>
            )}

            {status && (
              <span role="status" className="ml-auto text-xs font-medium text-ok">
                {status}
              </span>
            )}
          </div>
        </section>
      </main>

      {drop.inviteUrl && (
        <QrModal
          open={qrOpen}
          roomId={drop.code || drop.title}
          inviteUrl={drop.inviteUrl}
          onClose={() => setQrOpen(false)}
        />
      )}

      <TextViewerModal
        open={viewerOpen && viewerItem !== null}
        item={viewerItem}
        onClose={() => setViewerOpen(false)}
        onDownload={handleDownload}
        onCopyAll={() => void handleCopyText()}
      />

      <ConfirmModal
        open={confirmDeleteOpen}
        title="Delete?"
        description="This cannot be undone."
        confirmLabel="Delete"
        destructive
        onCancel={() => setConfirmDeleteOpen(false)}
        onConfirm={() => {
          setConfirmDeleteOpen(false);
          if (onDeleteRoom) void onDeleteRoom();
        }}
      />

      <ConfirmModal
        open={confirmLargeCopyOpen}
        title="Large copy"
        description="This text is over 50 MB. Download is faster."
        confirmLabel="Copy anyway"
        onCancel={() => setConfirmLargeCopyOpen(false)}
        onConfirm={() => {
          setConfirmLargeCopyOpen(false);
          void doCopyBlob();
        }}
      />
    </div>
  );
}
