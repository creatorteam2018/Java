import { useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent } from 'react';
import {
  ChevronDown,
  ClipboardPaste,
  FileText,
  Upload,
  X,
} from 'lucide-react';
import {
  LARGE_PASTE_AUTO_STAGE_CHARS,
  MAX_HARD_PAYLOAD_BYTES,
  extractRoomFromLinkInput,
  formatBytes,
} from '../lib/crypto';
import {
  isFragmentDropHash,
  isStaticNoteFile,
  peekFragmentMode,
  readStaticDropHeader,
} from '../lib/staticDrop';
import type { TransferProgress } from '../lib/types';

export type DropMode = 'room' | 'file' | 'link';

export interface CreateDropPayload {
  mode: DropMode;
  title: string;
  text: string;
  blob: Blob;
  fileName: string | null;
  mimeType: string;
  password: string;
  ttlHours: number;
  enableCompression: boolean;
  burnAfterDownload: boolean;
}

export interface OpenDropPayload {
  linkOrCode: string;
  file: File | null;
  password: string;
  keyBase64: string;
}

interface DropHomeViewProps {
  hasServer: boolean;
  initialLinkOrCode?: string | null;
  initialError?: string | null;
  busy: boolean;
  progress: TransferProgress | null;
  onCancelProgress: () => void;
  onCreateDrop: (payload: CreateDropPayload) => Promise<void>;
  onOpenDrop: (payload: OpenDropPayload) => Promise<void>;
}

export function DropHomeView({
  hasServer,
  initialLinkOrCode,
  initialError,
  busy,
  progress,
  onCancelProgress,
  onCreateDrop,
  onOpenDrop,
}: DropHomeViewProps) {
  const attachRef = useRef<HTMLInputElement>(null);
  const openFileRef = useRef<HTMLInputElement>(null);

  const availableModes: DropMode[] = hasServer ? ['room', 'file', 'link'] : ['file', 'link'];
  const [mode, setMode] = useState<DropMode>(hasServer ? 'room' : 'file');

  // Create state
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [stagedBlob, setStagedBlob] = useState<{
    blob: Blob;
    label: string;
    fileName: string | null;
    mimeType: string;
  } | null>(null);
  const [password, setPassword] = useState('');
  const [ttlHours, setTtlHours] = useState(24);
  const [enableCompression, setEnableCompression] = useState(true);
  const [burnAfterDownload, setBurnAfterDownload] = useState(true);
  const [draggingCreate, setDraggingCreate] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Open state
  const [openInput, setOpenInput] = useState(initialLinkOrCode || '');
  const [openFile, setOpenFile] = useState<File | null>(null);
  const [openFileMode, setOpenFileMode] = useState<'password' | 'key' | null>(null);
  const [openPassword, setOpenPassword] = useState('');
  const [openKey, setOpenKey] = useState('');
  const [draggingOpen, setDraggingOpen] = useState(false);
  const [openError, setOpenError] = useState<string | null>(initialError || null);

  const fragmentMode = openInput ? peekFragmentMode(openInput) : null;
  const parsedRoom = extractRoomFromLinkInput(openInput);
  const needsRoomPassword =
    !openFile &&
    !fragmentMode &&
    Boolean(parsedRoom.roomId && !parsedRoom.keyBase64);
  const needsOpenPassword =
    openFileMode === 'password' || fragmentMode === 'password' || needsRoomPassword;
  const needsOpenKey = openFileMode === 'key';

  const stageFile = (file: File | undefined) => {
    if (!file) return;
    setCreateError(null);
    if (file.size === 0) {
      setCreateError('Empty file.');
      return;
    }
    if (file.size > MAX_HARD_PAYLOAD_BYTES) {
      setCreateError(`Max ${formatBytes(MAX_HARD_PAYLOAD_BYTES)}.`);
      return;
    }
    setStagedBlob({
      blob: file,
      label: file.name,
      fileName: file.name,
      mimeType: file.type || 'text/plain;charset=utf-8',
    });
    if (!title.trim()) setTitle(file.name);
    if (mode === 'link') setMode('file');
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = e.clipboardData.getData('text/plain');
    if (pasted && pasted.length > LARGE_PASTE_AUTO_STAGE_CHARS) {
      e.preventDefault();
      const blob = new Blob([pasted], { type: 'text/plain;charset=utf-8' });
      setStagedBlob({
        blob,
        label: `Text (${formatBytes(blob.size)})`,
        fileName: `note-${new Date().toISOString().slice(0, 10)}.txt`,
        mimeType: 'text/plain;charset=utf-8',
      });
      setText('');
      if (mode === 'link') setMode('file');
    }
  };

  const handleClipboardButton = async () => {
    setCreateError(null);
    try {
      const clip = await navigator.clipboard.readText();
      if (!clip) {
        setCreateError('Clipboard is empty.');
        return;
      }
      if (clip.length > LARGE_PASTE_AUTO_STAGE_CHARS) {
        const blob = new Blob([clip], { type: 'text/plain;charset=utf-8' });
        setStagedBlob({
          blob,
          label: `Text (${formatBytes(blob.size)})`,
          fileName: `note-${new Date().toISOString().slice(0, 10)}.txt`,
          mimeType: 'text/plain;charset=utf-8',
        });
        if (mode === 'link') setMode('file');
      } else {
        setText((prev) => (prev ? `${prev}\n${clip}` : clip));
      }
    } catch {
      setCreateError('Use Ctrl+V / Cmd+V.');
    }
  };

  const handleCreateSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setCreateError(null);

    const activeBlob = stagedBlob
      ? stagedBlob.blob
      : text.trim()
        ? new Blob([text], { type: 'text/plain;charset=utf-8' })
        : null;

    if (!activeBlob) {
      setCreateError('Enter text or attach a file.');
      return;
    }

    if (mode === 'room' && password.trim().length > 0 && password.trim().length < 6) {
      setCreateError('Minimum 6 characters.');
      return;
    }

    try {
      await onCreateDrop({
        mode,
        title: title.trim() || stagedBlob?.fileName || 'Note',
        text: stagedBlob ? '' : text,
        blob: activeBlob,
        fileName: stagedBlob?.fileName ?? null,
        mimeType: stagedBlob?.mimeType ?? 'text/plain;charset=utf-8',
        password: password.trim(),
        ttlHours,
        enableCompression,
        burnAfterDownload,
      });
    } catch (err) {
      if ((err as DOMException)?.name !== 'AbortError') {
        setCreateError(err instanceof Error ? err.message : 'Failed.');
      }
    }
  };

  const pickOpenFile = async (file: File | undefined) => {
    if (!file) return;
    setOpenError(null);
    setOpenFile(null);
    setOpenFileMode(null);
    setOpenPassword('');
    setOpenKey('');
    try {
      const ok = await isStaticNoteFile(file);
      if (!ok) {
        setOpenError('Unsupported file.');
        return;
      }
      const { header } = await readStaticDropHeader(file);
      setOpenFile(file);
      setOpenFileMode(header.mode);
      setOpenInput('');
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : 'Invalid file.');
    }
  };

  const handleOpenSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setOpenError(null);

    if (!openFile && !openInput.trim()) {
      setOpenError('Enter a code, link, or select a file.');
      return;
    }
    if (!openFile && !isFragmentDropHash(openInput) && !parsedRoom.roomId) {
      setOpenError('Invalid code or link.');
      return;
    }
    if (!openFile && !isFragmentDropHash(openInput) && !hasServer) {
      setOpenError('Room unavailable here.');
      return;
    }

    try {
      await onOpenDrop({
        linkOrCode: openInput.trim(),
        file: openFile,
        password: openPassword,
        keyBase64: openKey.trim(),
      });
    } catch (err) {
      setOpenError(err instanceof Error ? err.message : 'Could not open.');
    }
  };

  const progressPct =
    progress && progress.bytesTotal > 0
      ? Math.min(100, Math.round((progress.bytesDone / progress.bytesTotal) * 100))
      : progress
        ? Math.min(100, Math.round((progress.currentChunk / Math.max(1, progress.totalChunks)) * 100))
        : 0;

  const submitLabel =
    busy
      ? 'Working…'
      : mode === 'room'
        ? 'Drop'
        : mode === 'file'
          ? 'Save file'
          : 'Create link';

  return (
    <div id="top" className="flex min-h-screen flex-col bg-canvas text-ink">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex h-14 max-w-5xl items-center px-6">
          <span className="font-display text-base font-bold tracking-tight text-ink">
            Notes
          </span>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 items-center px-6 py-10">
        <div className="grid w-full grid-cols-1 gap-6 lg:grid-cols-12 items-stretch">
          {/* Drop single message */}
          <form
            onSubmit={handleCreateSubmit}
            className="flex flex-col justify-between rounded-xl border border-line bg-surface p-6 lg:col-span-7"
          >
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-4">
                <h1 className="text-lg font-semibold text-ink">New</h1>
                <div
                  className="inline-flex items-center gap-1 rounded-lg bg-subtle p-1"
                  role="tablist"
                  aria-label="Mode"
                >
                  {availableModes.map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="tab"
                      aria-selected={mode === m}
                      disabled={busy}
                      onClick={() => {
                        setMode(m);
                        setCreateError(null);
                      }}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium capitalize transition-colors whitespace-nowrap ${
                        mode === m
                          ? 'bg-surface text-ink shadow-xs'
                          : 'text-ink-secondary hover:text-ink'
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              <div
                onDragOver={(e: DragEvent<HTMLDivElement>) => {
                  e.preventDefault();
                  setDraggingCreate(true);
                }}
                onDragLeave={(e: DragEvent<HTMLDivElement>) => {
                  e.preventDefault();
                  setDraggingCreate(false);
                }}
                onDrop={(e: DragEvent<HTMLDivElement>) => {
                  e.preventDefault();
                  setDraggingCreate(false);
                  stageFile(e.dataTransfer.files?.[0]);
                }}
                className={`rounded-xl border transition-colors ${
                  draggingCreate ? 'border-accent bg-accent-soft' : 'border-line bg-canvas'
                }`}
              >
                <div className="flex flex-wrap items-center gap-2 border-b border-line px-3.5 py-2">
                  <input
                    type="text"
                    aria-label="Title"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    disabled={busy}
                    maxLength={100}
                    placeholder="Title (optional)"
                    className="min-w-[120px] flex-1 bg-transparent text-xs font-medium text-ink placeholder:text-ink-muted focus:outline-none"
                  />
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleClipboardButton()}
                      className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-ink-secondary hover:bg-surface hover:text-ink disabled:opacity-40 transition-colors whitespace-nowrap"
                    >
                      <ClipboardPaste className="h-3.5 w-3.5" />
                      Paste
                    </button>
                    {mode !== 'link' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => attachRef.current?.click()}
                        className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-ink-secondary hover:bg-surface hover:text-ink disabled:opacity-40 transition-colors whitespace-nowrap"
                      >
                        <Upload className="h-3.5 w-3.5" />
                        File
                      </button>
                    )}
                    <input
                      ref={attachRef}
                      type="file"
                      aria-label="Attach file"
                      className="hidden"
                      onChange={(e) => {
                        stageFile(e.target.files?.[0]);
                        e.target.value = '';
                      }}
                    />
                  </div>
                </div>

                {stagedBlob ? (
                  <div className="flex items-center justify-between gap-3 px-4 py-7">
                    <div className="flex min-w-0 items-center gap-3">
                      <FileText className="h-5 w-5 shrink-0 text-accent" />
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-ink">{stagedBlob.label}</div>
                        <div className="mt-0.5 font-mono text-xs text-ink-secondary tabular-nums">
                          {formatBytes(stagedBlob.blob.size)}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      aria-label="Remove file"
                      onClick={() => setStagedBlob(null)}
                      className="rounded-lg p-1.5 text-ink-muted hover:bg-subtle hover:text-ink disabled:opacity-40"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ) : (
                  <textarea
                    value={text}
                    onChange={(e) => {
                      setText(e.target.value);
                      setCreateError(null);
                    }}
                    onPaste={handlePaste}
                    disabled={busy}
                    rows={5}
                    aria-label="Text"
                    placeholder="Write or paste text…"
                    className="w-full resize-y bg-transparent px-3.5 py-3 text-sm leading-relaxed text-ink placeholder:text-ink-muted focus:outline-none min-h-[132px] max-h-[320px]"
                  />
                )}
              </div>

              {/* Options */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="drop-password" className="block text-xs font-medium text-ink-secondary mb-1.5">
                    Password (optional)
                  </label>
                  <input
                    id="drop-password"
                    type="password"
                    value={password}
                    disabled={busy}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="None"
                    autoComplete="new-password"
                    className="w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                  />
                </div>

                {mode === 'room' ? (
                  <div>
                    <label htmlFor="drop-ttl" className="block text-xs font-medium text-ink-secondary mb-1.5">
                      Expires
                    </label>
                    <div className="relative">
                      <select
                        id="drop-ttl"
                        value={ttlHours}
                        disabled={busy}
                        onChange={(e) => setTtlHours(Number(e.target.value))}
                        className="w-full appearance-none rounded-lg border border-line bg-surface py-2 pl-3 pr-8 text-sm text-ink focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                      >
                        <option value={1}>1 hour</option>
                        <option value={6}>6 hours</option>
                        <option value={24}>24 hours</option>
                        <option value={168}>7 days</option>
                      </select>
                      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-muted" />
                    </div>
                  </div>
                ) : (
                  <div className="flex items-end pb-2">
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-ink-secondary">
                      <input
                        type="checkbox"
                        checked={enableCompression}
                        disabled={busy || mode === 'link'}
                        onChange={(e) => setEnableCompression(e.target.checked)}
                        className="h-3.5 w-3.5 rounded border-line-strong accent-accent"
                      />
                      Compress
                    </label>
                  </div>
                )}
              </div>

              {mode === 'room' && (
                <div className="flex flex-wrap items-center gap-5 text-xs text-ink-secondary">
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={enableCompression}
                      disabled={busy}
                      onChange={(e) => setEnableCompression(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-line-strong accent-accent"
                    />
                    Compress
                  </label>
                  <label className="flex cursor-pointer items-center gap-2">
                    <input
                      type="checkbox"
                      checked={burnAfterDownload}
                      disabled={busy}
                      onChange={(e) => setBurnAfterDownload(e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-line-strong accent-accent"
                    />
                    One-time
                  </label>
                </div>
              )}

              {progress && (
                <div className="rounded-lg border border-line bg-canvas px-3.5 py-2.5">
                  <div className="flex items-center justify-between gap-3 text-xs font-mono text-ink-secondary tabular-nums">
                    <span>{progress.currentChunk}/{progress.totalChunks}</span>
                    <div className="flex items-center gap-3">
                      <span>{progressPct}%</span>
                      <button
                        type="button"
                        onClick={onCancelProgress}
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

              {createError && (
                <p role="alert" className="text-xs text-danger">
                  {createError}
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={busy}
              className="mt-6 w-full rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60 transition-colors whitespace-nowrap"
            >
              {submitLabel}
            </button>
          </form>

          {/* Open single message */}
          <form
            onSubmit={handleOpenSubmit}
            className="flex flex-col justify-between rounded-xl border border-line bg-surface p-6 lg:col-span-5"
          >
            <div className="space-y-4">
              <h2 className="text-lg font-semibold text-ink">Open</h2>

              <div>
                <label htmlFor="open-input" className="block text-xs font-medium text-ink-secondary mb-1.5">
                  {hasServer ? 'Code or link' : 'Link'}
                </label>
                <input
                  id="open-input"
                  type="text"
                  value={openInput}
                  disabled={busy}
                  onChange={(e) => {
                    setOpenInput(e.target.value);
                    setOpenFile(null);
                    setOpenFileMode(null);
                    setOpenError(null);
                  }}
                  placeholder={hasServer ? 'XXXX-XXXX or link' : 'Paste link'}
                  autoComplete="off"
                  className="w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 font-mono text-sm text-ink placeholder:font-sans placeholder:text-ink-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                />
              </div>

              <div
                onDragOver={(e: DragEvent<HTMLDivElement>) => {
                  e.preventDefault();
                  setDraggingOpen(true);
                }}
                onDragLeave={(e: DragEvent<HTMLDivElement>) => {
                  e.preventDefault();
                  setDraggingOpen(false);
                }}
                onDrop={(e: DragEvent<HTMLDivElement>) => {
                  e.preventDefault();
                  setDraggingOpen(false);
                  void pickOpenFile(e.dataTransfer.files?.[0]);
                }}
                className={`rounded-xl border border-dashed p-5 text-center transition-colors ${
                  draggingOpen ? 'border-accent bg-accent-soft' : 'border-line-strong bg-canvas'
                }`}
              >
                {openFile ? (
                  <div className="flex items-center justify-between gap-2 text-left">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <FileText className="h-5 w-5 shrink-0 text-accent" />
                      <div className="min-w-0">
                        <div className="truncate text-sm font-medium text-ink">{openFile.name}</div>
                        <div className="font-mono text-xs text-ink-secondary tabular-nums">
                          {formatBytes(openFile.size)}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label="Remove selected file"
                      onClick={() => {
                        setOpenFile(null);
                        setOpenFileMode(null);
                      }}
                      className="rounded-lg p-1.5 text-ink-muted hover:bg-subtle hover:text-ink"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => openFileRef.current?.click()}
                    className="inline-flex items-center gap-2 text-sm font-medium text-ink-secondary hover:text-ink transition-colors"
                  >
                    <Upload className="h-4 w-4" />
                    Select .note file
                  </button>
                )}
                <input
                  ref={openFileRef}
                  type="file"
                  aria-label="Select .note file"
                  accept=".note,application/octet-stream"
                  className="hidden"
                  onChange={(e) => {
                    void pickOpenFile(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
              </div>

              {needsOpenPassword && (
                <div>
                  <label htmlFor="open-password" className="block text-xs font-medium text-ink-secondary mb-1.5">
                    Password
                  </label>
                  <input
                    id="open-password"
                    type="password"
                    value={openPassword}
                    disabled={busy}
                    onChange={(e) => {
                      setOpenPassword(e.target.value);
                      setOpenError(null);
                    }}
                    placeholder="Password"
                    autoComplete="current-password"
                    className="w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                  />
                </div>
              )}

              {needsOpenKey && (
                <div>
                  <label htmlFor="open-key" className="block text-xs font-medium text-ink-secondary mb-1.5">
                    Key
                  </label>
                  <input
                    id="open-key"
                    type="text"
                    value={openKey}
                    disabled={busy}
                    onChange={(e) => {
                      setOpenKey(e.target.value);
                      setOpenError(null);
                    }}
                    placeholder="Key"
                    autoComplete="off"
                    className="w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 font-mono text-xs text-ink placeholder:font-sans placeholder:text-ink-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                  />
                </div>
              )}

              {openError && (
                <p role="alert" className="text-xs text-danger">
                  {openError}
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={busy}
              className="mt-6 w-full rounded-lg border border-line-strong bg-surface px-4 py-2.5 text-sm font-medium text-ink hover:bg-subtle disabled:opacity-60 transition-colors whitespace-nowrap"
            >
              {busy ? 'Opening…' : 'Open'}
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}
