import { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Eye,
  FileText,
  Trash2,
} from 'lucide-react';
import {
  INLINE_PREVIEW_THRESHOLD_BYTES,
  formatBytes,
} from '../lib/crypto';
import type { DecryptedMessageItem, TransferProgress } from '../lib/types';

interface MessageItemProps {
  item: DecryptedMessageItem;
  loadingProgress: TransferProgress | null;
  error: string | null;
  onDecryptLoad: (item: DecryptedMessageItem) => void;
  onCancelLoad: (msgId: string) => void;
  onPreview: (item: DecryptedMessageItem) => void;
  onCopy: (item: DecryptedMessageItem) => Promise<boolean>;
  onDownload: (item: DecryptedMessageItem) => void;
  onDelete: (item: DecryptedMessageItem) => void;
}

export function MessageItem({
  item,
  loadingProgress,
  error,
  onDecryptLoad,
  onCancelLoad,
  onPreview,
  onCopy,
  onDownload,
  onDelete,
}: MessageItemProps) {
  const [copied, setCopied] = useState(false);

  const env = item.envelope;
  const isSmallInline = env.originalSize <= INLINE_PREVIEW_THRESHOLD_BYTES;
  const isLoaded = item.decryptedBlob !== null;

  const formattedTime = new Date(item.createdAt).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const handleCopyClick = async () => {
    const ok = await onCopy(item);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const progressPct =
    loadingProgress && loadingProgress.bytesTotal > 0
      ? Math.min(100, Math.round((loadingProgress.bytesDone / loadingProgress.bytesTotal) * 100))
      : loadingProgress
        ? Math.min(100, Math.round((loadingProgress.currentChunk / Math.max(1, loadingProgress.totalChunks)) * 100))
        : 0;

  return (
    <article className="rounded-xl border border-line bg-surface p-5 transition-colors">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {!isSmallInline && (
              <FileText className="h-4 w-4 shrink-0 text-ink-muted" />
            )}
            <h3 className="truncate text-base font-semibold text-ink">
              {item.decryptionError ? 'Cannot open' : env.title || env.fileName || 'Note'}
            </h3>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-secondary tabular-nums">
            <span>{env.deviceLabel}</span>
            <span aria-hidden="true">·</span>
            <span>{formattedTime}</span>
            {!item.decryptionError && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono text-ink">{formatBytes(env.originalSize)}</span>
                {item.burnAfterDownload && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-warn font-medium">One-time</span>
                  </>
                )}
              </>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={() => onDelete(item)}
          aria-label={`Delete '${env.title || 'note'}'`}
          className="rounded-lg p-2 text-ink-muted hover:bg-danger-soft hover:text-danger transition-colors shrink-0"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>

      {item.decryptionError ? (
        <p className="mt-3 rounded-lg bg-danger-soft px-3.5 py-2.5 text-xs text-danger">
          Wrong key or password.
        </p>
      ) : (
        <>
          {(item.inlineText !== null || env.previewText) && (
            <div className="mt-4 rounded-lg border border-line bg-canvas p-3.5">
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-ink">
                {item.inlineText !== null ? item.inlineText : env.previewText}
              </pre>
              {!isSmallInline && env.originalSize > (env.previewText?.length ?? 0) && (
                <p className="mt-2 border-t border-line pt-2 text-xs text-ink-muted tabular-nums">
                  Preview
                  <span aria-hidden="true" className="mx-1.5">·</span>
                  {formatBytes(env.originalSize)}
                </p>
              )}
            </div>
          )}

          {loadingProgress && (
            <div className="mt-4 rounded-lg border border-line bg-canvas px-3.5 py-3">
              <div className="flex items-center justify-between gap-3 text-xs">
                <span className="font-medium text-ink tabular-nums">
                  {loadingProgress.currentChunk}/{loadingProgress.totalChunks}
                </span>
                <div className="flex items-center gap-3 font-mono text-ink-secondary tabular-nums">
                  <span>{progressPct}%</span>
                  {loadingProgress.bytesPerSecond > 0 && (
                    <span>{formatBytes(loadingProgress.bytesPerSecond)}/s</span>
                  )}
                  <button
                    type="button"
                    onClick={() => onCancelLoad(item.msgId)}
                    className="font-sans font-medium text-danger hover:underline"
                  >
                    Cancel
                  </button>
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

          <div className="mt-4 flex flex-wrap items-center gap-2">
            {!isLoaded && !loadingProgress && (
              <button
                type="button"
                onClick={() => onDecryptLoad(item)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-medium text-white hover:bg-accent-hover transition-colors whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5" />
                Load ({formatBytes(env.originalSize)})
              </button>
            )}

            {isLoaded && (
              <>
                <button
                  type="button"
                  onClick={() => void handleCopyClick()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-medium text-white hover:bg-accent-hover transition-colors whitespace-nowrap"
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
                <button
                  type="button"
                  onClick={() => onPreview(item)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3.5 py-2 text-xs font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap"
                >
                  <Eye className="h-3.5 w-3.5" />
                  View
                </button>
                <button
                  type="button"
                  onClick={() => onDownload(item)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3.5 py-2 text-xs font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap"
                >
                  <Download className="h-3.5 w-3.5" />
                  Download
                </button>
              </>
            )}
          </div>
        </>
      )}
    </article>
  );
}
