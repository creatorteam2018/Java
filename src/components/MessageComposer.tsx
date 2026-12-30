import { useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent } from 'react';
import {
  ClipboardPaste,
  FileText,
  Send,
  Upload,
  X,
} from 'lucide-react';
import {
  LARGE_PASTE_AUTO_STAGE_CHARS,
  MAX_HARD_PAYLOAD_BYTES,
  RAW_CHUNK_SIZE,
  calculateChunkCount,
  formatBytes,
} from '../lib/crypto';
import type { TransferProgress } from '../lib/types';

export interface StagedPayload {
  blob: Blob;
  label: string;
  fileName: string | null;
  mimeType: string;
  source: 'paste' | 'file';
}

interface MessageComposerProps {
  disabled: boolean;
  progress: TransferProgress | null;
  onCancelTransfer: () => void;
  onSend: (params: {
    blob: Blob;
    title: string;
    fileName: string | null;
    mimeType: string;
    enableCompression: boolean;
    burnAfterDownload: boolean;
  }) => Promise<void>;
}

export function MessageComposer({
  disabled,
  progress,
  onCancelTransfer,
  onSend,
}: MessageComposerProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [staged, setStaged] = useState<StagedPayload | null>(null);
  const [enableCompression, setEnableCompression] = useState(true);
  const [burnAfterDownload, setBurnAfterDownload] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stageBlob = (payload: StagedPayload) => {
    setError(null);
    if (payload.blob.size === 0) {
      setError('Empty file.');
      return;
    }
    if (payload.blob.size > MAX_HARD_PAYLOAD_BYTES) {
      setError(`Max ${formatBytes(MAX_HARD_PAYLOAD_BYTES)}.`);
      return;
    }
    setStaged(payload);
    if (!title.trim() && payload.fileName) {
      setTitle(payload.fileName);
    }
  };

  const handleFileSelect = (file: File | undefined) => {
    if (!file) return;
    stageBlob({
      blob: file,
      label: file.name,
      fileName: file.name,
      mimeType: file.type || 'text/plain;charset=utf-8',
      source: 'file',
    });
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = e.clipboardData.getData('text/plain');
    if (pasted && pasted.length > LARGE_PASTE_AUTO_STAGE_CHARS) {
      e.preventDefault();
      const blob = new Blob([pasted], { type: 'text/plain;charset=utf-8' });
      stageBlob({
        blob,
        label: `Pasted text (${formatBytes(blob.size)})`,
        fileName: `text-${new Date().toISOString().slice(0, 10)}.txt`,
        mimeType: 'text/plain;charset=utf-8',
        source: 'paste',
      });
      setText('');
    }
  };

  const handleClipboardButton = async () => {
    setError(null);
    try {
      const clipText = await navigator.clipboard.readText();
      if (!clipText) {
        setError('Clipboard is empty.');
        return;
      }
      if (clipText.length > LARGE_PASTE_AUTO_STAGE_CHARS) {
        const blob = new Blob([clipText], { type: 'text/plain;charset=utf-8' });
        stageBlob({
          blob,
          label: `Pasted text (${formatBytes(blob.size)})`,
          fileName: `text-${new Date().toISOString().slice(0, 10)}.txt`,
          mimeType: 'text/plain;charset=utf-8',
          source: 'paste',
        });
      } else {
        setText((prev) => (prev ? `${prev}\n${clipText}` : clipText));
      }
    } catch {
      setError('Use Ctrl+V / Cmd+V.');
    }
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) handleFileSelect(file);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (staged) {
      try {
        await onSend({
          blob: staged.blob,
          title: title.trim() || staged.fileName || 'Text',
          fileName: staged.fileName,
          mimeType: staged.mimeType,
          enableCompression,
          burnAfterDownload,
        });
        setStaged(null);
        setTitle('');
        setText('');
        setBurnAfterDownload(false);
      } catch (err) {
        if ((err as DOMException)?.name !== 'AbortError') {
          setError(err instanceof Error ? err.message : 'Upload failed.');
        }
      }
      return;
    }

    if (!text.trim()) {
      setError('Enter text or attach a file.');
      return;
    }

    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    try {
      await onSend({
        blob,
        title: title.trim() || 'Note',
        fileName: null,
        mimeType: 'text/plain;charset=utf-8',
        enableCompression,
        burnAfterDownload,
      });
      setText('');
      setTitle('');
      setBurnAfterDownload(false);
    } catch (err) {
      if ((err as DOMException)?.name !== 'AbortError') {
        setError(err instanceof Error ? err.message : 'Send failed.');
      }
    }
  };

  const activeBytes = staged ? staged.blob.size : new Blob([text]).size;
  const activeChunks = calculateChunkCount(activeBytes, RAW_CHUNK_SIZE);
  const progressPct =
    progress && progress.bytesTotal > 0
      ? Math.min(100, Math.round((progress.bytesDone / progress.bytesTotal) * 100))
      : progress
        ? Math.min(100, Math.round((progress.currentChunk / Math.max(1, progress.totalChunks)) * 100))
        : 0;

  return (
    <form
      onSubmit={handleSubmit}
      className="px-4 py-3 sm:px-6 sm:py-4"
    >
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`rounded-xl border transition-colors ${
          isDragging
            ? 'border-accent bg-accent-soft'
            : 'border-line bg-canvas'
        }`}
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-line px-3.5 py-2">
          <input
            type="text"
            aria-label="Title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={100}
            disabled={disabled || progress !== null}
            placeholder="Title (optional)"
            className="min-w-[140px] flex-1 bg-transparent text-xs font-medium text-ink placeholder:text-ink-muted focus:outline-none"
          />
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={disabled || progress !== null}
              onClick={() => void handleClipboardButton()}
              className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium text-ink-secondary hover:bg-surface hover:text-ink disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              <ClipboardPaste className="h-3.5 w-3.5" />
              Paste
            </button>
            <button
              type="button"
              disabled={disabled || progress !== null}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium text-ink-secondary hover:bg-surface hover:text-ink disabled:opacity-40 transition-colors whitespace-nowrap"
            >
              <Upload className="h-3.5 w-3.5" />
              Attach file
            </button>
            <input
              ref={fileInputRef}
              type="file"
              aria-label="Attach file"
              accept=".txt,.log,.json,.csv,.md,.xml,.sql,.yaml,.yml,.env,.ini,.conf,.html,.js,.ts,.py,text/*"
              className="hidden"
              onChange={(e) => {
                handleFileSelect(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </div>
        </div>

        {staged ? (
          <div className="flex items-center justify-between gap-4 px-4 py-4">
            <div className="flex min-w-0 items-center gap-3">
              <FileText className="h-5 w-5 shrink-0 text-accent" />
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-ink">{staged.label}</div>
                <div className="mt-0.5 font-mono text-xs text-ink-secondary tabular-nums">
                  {formatBytes(staged.blob.size)}
                  {activeChunks > 1 ? (
                    <>
                      <span aria-hidden="true" className="mx-1.5">·</span>
                      {activeChunks} parts
                    </>
                  ) : null}
                </div>
              </div>
            </div>
            <button
              type="button"
              disabled={progress !== null}
              onClick={() => setStaged(null)}
              aria-label="Remove file"
              className="rounded-lg p-2 text-ink-muted hover:bg-subtle hover:text-ink disabled:opacity-40 transition-colors"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <textarea
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
            onPaste={handlePaste}
            disabled={disabled || progress !== null}
            rows={2}
            aria-label="Text"
            placeholder="Write or paste text…"
            className="w-full resize-y bg-transparent px-3.5 py-2.5 text-sm leading-relaxed text-ink placeholder:text-ink-muted focus:outline-none min-h-[60px] sm:min-h-[80px] max-h-[260px]"
          />
        )}

        {progress && (
          <div className="border-t border-line bg-surface px-3.5 py-3">
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="font-medium text-ink tabular-nums">
                {progress.currentChunk}/{progress.totalChunks}
              </span>
              <div className="flex items-center gap-3 shrink-0 font-mono text-ink-secondary tabular-nums">
                <span>{progressPct}%</span>
                {progress.bytesPerSecond > 0 && (
                  <span>{formatBytes(progress.bytesPerSecond)}/s</span>
                )}
                <button
                  type="button"
                  onClick={onCancelTransfer}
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

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-3.5 py-2.5">
          <div className="flex flex-wrap items-center gap-4 text-xs text-ink-secondary">
            <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap">
              <input
                type="checkbox"
                checked={enableCompression}
                disabled={progress !== null}
                onChange={(e) => setEnableCompression(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-line-strong accent-accent"
              />
              Compress
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap">
              <input
                type="checkbox"
                checked={burnAfterDownload}
                disabled={progress !== null}
                onChange={(e) => setBurnAfterDownload(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-line-strong accent-accent"
              />
              One-time
            </label>
            {activeBytes > 0 && (
              <span className="font-mono text-ink-muted tabular-nums whitespace-nowrap">
                {formatBytes(activeBytes)}
              </span>
            )}
          </div>

          <button
            type="submit"
            disabled={disabled || progress !== null}
            className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Send className="h-3.5 w-3.5" />
            {progress ? 'Sending…' : 'Send'}
          </button>
        </div>
      </div>

      {error && (
        <p role="alert" className="mt-2 text-xs text-danger">{error}</p>
      )}
    </form>
  );
}
