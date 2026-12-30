import { useState } from 'react';
import {
  Check,
  Copy,
  LogOut,
  QrCode,
  Trash2,
} from 'lucide-react';
import { formatBytes, formatRelativeExpiry } from '../lib/crypto';
import type { ActiveRoomSession } from '../lib/types';

interface RoomSidebarProps {
  session: ActiveRoomSession;
  expiresAt: number;
  usedBytes: number;
  maxBytes: number;
  messageCount: number;
  autoRefresh: boolean;
  onToggleAutoRefresh: () => void;
  inviteUrl: string;
  onOpenQr: () => void;
  onLeaveRoom: () => void;
  onRequestWipeRoom: () => void;
}

export function RoomSidebar({
  session,
  expiresAt,
  usedBytes,
  maxBytes,
  messageCount,
  autoRefresh,
  onToggleAutoRefresh,
  inviteUrl,
  onOpenQr,
  onLeaveRoom,
  onRequestWipeRoom,
}: RoomSidebarProps) {
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const usedPct = Math.min(100, Math.round((usedBytes / Math.max(1, maxBytes)) * 100));

  const copyText = async (value: string, setter: (v: boolean) => void) => {
    try {
      await navigator.clipboard.writeText(value);
      setter(true);
      setTimeout(() => setter(false), 1800);
    } catch {
      // Ignore clipboard failures
    }
  };

  return (
    <aside className="flex h-full w-full flex-col justify-between border-r border-line bg-surface p-5">
      <div className="space-y-6">
        <div>
          <p className="text-xs font-medium text-ink-muted">Code</p>
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <span className="font-mono text-xl font-semibold tracking-wider text-ink tabular-nums">
              {session.roomId}
            </span>
            <button
              type="button"
              onClick={() => void copyText(session.roomId, setCopiedCode)}
              aria-label="Copy code"
              className="rounded-lg p-2 text-ink-secondary hover:bg-subtle hover:text-ink transition-colors"
            >
              {copiedCode ? <Check className="h-4 w-4 text-ok" /> : <Copy className="h-4 w-4" />}
            </button>
          </div>
          <p className="mt-1 text-xs text-ink-secondary tabular-nums">
            {session.mode === 'passphrase' ? 'Password' : 'Link'}
            <span aria-hidden="true" className="mx-1.5">·</span>
            {formatRelativeExpiry(expiresAt)}
          </p>
        </div>

        <div className="flex flex-col gap-2 border-t border-line pt-5">
          <button
            type="button"
            onClick={() => void copyText(inviteUrl, setCopiedLink)}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white hover:bg-accent-hover transition-colors whitespace-nowrap"
          >
            {copiedLink ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            {copiedLink ? 'Copied' : 'Copy link'}
          </button>
          <button
            type="button"
            onClick={onOpenQr}
            className="flex w-full items-center justify-center gap-2 rounded-lg border border-line bg-surface px-4 py-2 text-sm font-medium text-ink hover:bg-subtle transition-colors whitespace-nowrap"
          >
            <QrCode className="h-4 w-4" />
            QR code
          </button>
        </div>

        <div className="border-t border-line pt-5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-ink-secondary">Storage</span>
            <span className="font-mono text-ink-muted tabular-nums">
              {messageCount}
            </span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-subtle">
            <div
              className="h-full rounded-full bg-accent transition-transform duration-200 origin-left"
              style={{ width: `${Math.max(usedBytes > 0 ? 2 : 0, usedPct)}%` }}
            />
          </div>
          <div className="mt-1.5 flex items-center justify-between font-mono text-xs text-ink-secondary tabular-nums">
            <span>{formatBytes(usedBytes)}</span>
            <span>{formatBytes(maxBytes)}</span>
          </div>
        </div>

        <div className="border-t border-line pt-5">
          <label className="flex cursor-pointer items-center justify-between gap-3">
            <span className="text-xs font-medium text-ink">Auto-refresh</span>
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={onToggleAutoRefresh}
              className="h-4 w-4 rounded border-line-strong accent-accent"
            />
          </label>
          <p className="mt-3 text-xs text-ink-muted">
            Name: <span className="font-medium text-ink-secondary">{session.deviceLabel}</span>
          </p>
        </div>
      </div>

      <div className="mt-6 flex flex-col gap-2 border-t border-line pt-4">
        <button
          type="button"
          onClick={onLeaveRoom}
          className="flex w-full items-center justify-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-sm font-medium text-ink-secondary hover:bg-subtle hover:text-ink transition-colors whitespace-nowrap"
        >
          <LogOut className="h-4 w-4" />
          Leave
        </button>
        <button
          type="button"
          onClick={onRequestWipeRoom}
          className="flex w-full items-center justify-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-danger hover:bg-danger-soft transition-colors whitespace-nowrap"
        >
          <Trash2 className="h-4 w-4" />
          Delete room
        </button>
      </div>
    </aside>
  );
}
