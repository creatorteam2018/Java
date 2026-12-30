import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  X,
} from 'lucide-react';
import { formatBytes } from '../lib/crypto';
import type { DecryptedMessageItem } from '../lib/types';

const WINDOW_BYTES = 128 * 1024; // 128 KiB window keeps 100 MB inspection instant

interface TextViewerModalProps {
  open: boolean;
  item: DecryptedMessageItem | null;
  onClose: () => void;
  onDownload: (item: DecryptedMessageItem) => void;
  onCopyAll: (item: DecryptedMessageItem) => void;
}

export function TextViewerModal({
  open,
  item,
  onClose,
  onDownload,
  onCopyAll,
}: TextViewerModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [offset, setOffset] = useState(0);
  const [windowText, setWindowText] = useState('');
  const [loadingSlice, setLoadingSlice] = useState(false);
  const [copiedSlice, setCopiedSlice] = useState(false);

  const totalSize = item?.decryptedBlob?.size ?? 0;
  const maxOffset = Math.max(0, totalSize - WINDOW_BYTES);
  const endOffset = Math.min(totalSize, offset + WINDOW_BYTES);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    setOffset(0);
  }, [item?.msgId, open]);

  useEffect(() => {
    if (!open || !item?.decryptedBlob) {
      setWindowText('');
      return;
    }
    let cancelled = false;
    setLoadingSlice(true);
    const slice = item.decryptedBlob.slice(offset, offset + WINDOW_BYTES);
    slice
      .text()
      .then((text) => {
        if (!cancelled) setWindowText(text);
      })
      .finally(() => {
        if (!cancelled) setLoadingSlice(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, item, offset]);

  const handleCopySlice = async () => {
    try {
      await navigator.clipboard.writeText(windowText);
      setCopiedSlice(true);
      setTimeout(() => setCopiedSlice(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  if (!open || !item || !item.decryptedBlob) return null;

  return (
    <dialog
      ref={dialogRef}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
      className="m-auto h-[88vh] w-[94vw] max-w-5xl rounded-xl border border-line bg-surface p-0 text-ink shadow-xl"
    >
      <div className="flex h-full flex-col">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line px-6 py-4">
          <div className="min-w-0">
            <h2 className="truncate text-base font-semibold text-ink">
              {item.envelope.title || item.envelope.fileName || 'Note'}
            </h2>
            <p className="mt-0.5 font-mono text-xs text-ink-secondary tabular-nums">
              {formatBytes(totalSize)}
              <span aria-hidden="true" className="mx-1.5">·</span>
              {formatBytes(offset)} – {formatBytes(endOffset)}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleCopySlice}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap"
            >
              {copiedSlice ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedSlice ? 'Copied slice' : 'Copy view'}
            </button>
            <button
              type="button"
              onClick={() => onCopyAll(item)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap"
            >
              <Copy className="h-3.5 w-3.5" />
              Copy all
            </button>
            <button
              type="button"
              onClick={() => onDownload(item)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white hover:bg-accent-hover transition-colors whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" />
              Download
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close text viewer"
              className="ml-1 rounded-lg p-1.5 text-ink-muted hover:bg-subtle hover:text-ink transition-colors"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-auto bg-canvas p-5">
          {loadingSlice ? (
            <div className="text-sm text-ink-muted">Reading slice…</div>
          ) : (
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-ink">
              {windowText || '(Empty text payload)'}
            </pre>
          )}
        </div>

        {totalSize > WINDOW_BYTES && (
          <div className="flex flex-wrap items-center justify-between gap-4 border-t border-line bg-surface px-6 py-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={offset <= 0}
                onClick={() => setOffset(0)}
                className="rounded-lg border border-line px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-subtle disabled:opacity-40 whitespace-nowrap"
              >
                Start
              </button>
              <button
                type="button"
                disabled={offset <= 0}
                onClick={() => setOffset(Math.max(0, offset - WINDOW_BYTES))}
                aria-label="Previous 128 KB slice"
                className="inline-flex items-center gap-1 rounded-lg border border-line px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-subtle disabled:opacity-40 whitespace-nowrap"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                Previous
              </button>
              <button
                type="button"
                disabled={offset >= maxOffset}
                onClick={() => setOffset(Math.min(maxOffset, offset + WINDOW_BYTES))}
                aria-label="Next 128 KB slice"
                className="inline-flex items-center gap-1 rounded-lg border border-line px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-subtle disabled:opacity-40 whitespace-nowrap"
              >
                Next
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={offset >= maxOffset}
                onClick={() => setOffset(maxOffset)}
                className="rounded-lg border border-line px-2.5 py-1.5 text-xs font-medium text-ink hover:bg-subtle disabled:opacity-40 whitespace-nowrap"
              >
                End
              </button>
            </div>

            <div className="flex min-w-[220px] flex-1 items-center gap-3 max-w-md">
              <label htmlFor="viewer-offset" className="text-xs text-ink-muted whitespace-nowrap">
                Position
              </label>
              <input
                id="viewer-offset"
                type="range"
                min={0}
                max={maxOffset}
                step={Math.max(1024, Math.floor(maxOffset / 200))}
                value={offset}
                onChange={(e) => setOffset(Number(e.target.value))}
                className="w-full accent-accent"
              />
              <span className="font-mono text-xs text-ink-secondary tabular-nums whitespace-nowrap">
                {Math.round((offset / Math.max(1, maxOffset)) * 100)}%
              </span>
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}
