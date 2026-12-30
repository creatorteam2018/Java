import { useState, type FormEvent, type RefObject } from 'react';
import { ChevronDown } from 'lucide-react';
import { extractRoomFromLinkInput } from '../lib/crypto';
import type { RoomAuthMode } from '../lib/types';

interface LandingViewProps {
  createSectionRef: RefObject<HTMLFormElement | null>;
  initialJoinCode?: string | null;
  initialJoinError?: string | null;
  busyAction: 'create' | 'join' | null;
  onCreateRoom: (params: {
    mode: RoomAuthMode;
    passphrase: string;
    ttlHours: number;
    deviceLabel: string;
  }) => Promise<void>;
  onJoinRoom: (params: {
    roomInput: string;
    passphrase: string;
    deviceLabel: string;
  }) => Promise<void>;
  defaultDeviceLabel: string;
}

export function LandingView({
  createSectionRef,
  initialJoinCode,
  initialJoinError,
  busyAction,
  onCreateRoom,
  onJoinRoom,
  defaultDeviceLabel,
}: LandingViewProps) {
  const [mode, setMode] = useState<RoomAuthMode>('key');
  const [createPassphrase, setCreatePassphrase] = useState('');
  const [ttlHours, setTtlHours] = useState(24);
  const [deviceLabel, setDeviceLabel] = useState(defaultDeviceLabel);
  const [createError, setCreateError] = useState<string | null>(null);

  const [joinInput, setJoinInput] = useState(initialJoinCode || '');
  const [joinPassphrase, setJoinPassphrase] = useState('');
  const [joinError, setJoinError] = useState<string | null>(initialJoinError || null);

  const parsedJoin = extractRoomFromLinkInput(joinInput);
  const needsPassphraseField = Boolean(parsedJoin.roomId && !parsedJoin.keyBase64);

  const handleCreateSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    if (mode === 'passphrase' && createPassphrase.trim().length < 6) {
      setCreateError('Minimum 6 characters.');
      return;
    }
    try {
      await onCreateRoom({
        mode,
        passphrase: createPassphrase.trim(),
        ttlHours,
        deviceLabel: deviceLabel.trim() || defaultDeviceLabel,
      });
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : 'Could not create room.');
    }
  };

  const handleJoinSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setJoinError(null);
    if (!parsedJoin.roomId) {
      setJoinError('Enter a room code or link.');
      return;
    }
    try {
      await onJoinRoom({
        roomInput: joinInput.trim(),
        passphrase: joinPassphrase,
        deviceLabel: deviceLabel.trim() || defaultDeviceLabel,
      });
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : 'Could not open room.');
    }
  };

  return (
    <div id="top" className="flex min-h-screen flex-col bg-canvas text-ink">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex h-14 max-w-4xl items-center px-6">
          <span className="font-display text-base font-bold tracking-tight text-ink">
            Notes
          </span>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-4xl flex-1 items-center px-6 py-12">
        <div className="grid w-full grid-cols-1 gap-6 md:grid-cols-2 items-stretch">
          {/* New room */}
          <form
            ref={createSectionRef}
            onSubmit={handleCreateSubmit}
            className="flex flex-col justify-between rounded-xl border border-line bg-surface p-6"
          >
            <div className="space-y-4">
              <h1 className="text-lg font-semibold text-ink">New room</h1>

              <div className="grid grid-cols-2 gap-1 rounded-lg bg-subtle p-1" role="tablist" aria-label="Access mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'key'}
                  onClick={() => {
                    setMode('key');
                    setCreateError(null);
                  }}
                  className={`rounded-md px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap ${
                    mode === 'key'
                      ? 'bg-surface text-ink shadow-xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  Link
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'passphrase'}
                  onClick={() => {
                    setMode('passphrase');
                    setCreateError(null);
                  }}
                  className={`rounded-md px-3 py-2 text-sm font-medium transition-colors whitespace-nowrap ${
                    mode === 'passphrase'
                      ? 'bg-surface text-ink shadow-xs'
                      : 'text-ink-secondary hover:text-ink'
                  }`}
                >
                  Password
                </button>
              </div>

              {mode === 'passphrase' && (
                <div>
                  <label htmlFor="create-passphrase" className="block text-xs font-medium text-ink-secondary mb-1.5">
                    Password
                  </label>
                  <input
                    id="create-passphrase"
                    type="password"
                    value={createPassphrase}
                    onChange={(e) => setCreatePassphrase(e.target.value)}
                    placeholder="Password"
                    autoComplete="new-password"
                    className="w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                  />
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="room-ttl" className="block text-xs font-medium text-ink-secondary mb-1.5">
                    Expires
                  </label>
                  <div className="relative">
                    <select
                      id="room-ttl"
                      value={ttlHours}
                      onChange={(e) => setTtlHours(Number(e.target.value))}
                      className="w-full appearance-none rounded-lg border border-line bg-surface py-2.5 pl-3 pr-8 text-sm text-ink focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                    >
                      <option value={1}>1 hour</option>
                      <option value={6}>6 hours</option>
                      <option value={24}>24 hours</option>
                      <option value={168}>7 days</option>
                    </select>
                    <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-muted" />
                  </div>
                </div>
                <div>
                  <label htmlFor="device-label" className="block text-xs font-medium text-ink-secondary mb-1.5">
                    Name
                  </label>
                  <input
                    id="device-label"
                    type="text"
                    maxLength={24}
                    value={deviceLabel}
                    onChange={(e) => setDeviceLabel(e.target.value)}
                    placeholder="PC"
                    className="w-full rounded-lg border border-line bg-surface px-3 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                  />
                </div>
              </div>

              {createError && (
                <p role="alert" className="text-xs text-danger">
                  {createError}
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={busyAction !== null}
              className="mt-6 w-full rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60 transition-colors whitespace-nowrap"
            >
              {busyAction === 'create' ? 'Creating…' : 'Create'}
            </button>
          </form>

          {/* Open room */}
          <form
            onSubmit={handleJoinSubmit}
            className="flex flex-col justify-between rounded-xl border border-line bg-surface p-6"
          >
            <div className="space-y-4">
              <h2 className="text-lg font-semibold text-ink">Open room</h2>

              <div>
                <label htmlFor="join-input" className="block text-xs font-medium text-ink-secondary mb-1.5">
                  Code or link
                </label>
                <input
                  id="join-input"
                  type="text"
                  value={joinInput}
                  onChange={(e) => {
                    setJoinInput(e.target.value);
                    setJoinError(null);
                  }}
                  placeholder="XXXX-XXXX"
                  autoComplete="off"
                  className="w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 font-mono text-sm text-ink placeholder:font-mono placeholder:text-ink-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                />
              </div>

              {needsPassphraseField && (
                <div>
                  <label htmlFor="join-passphrase" className="block text-xs font-medium text-ink-secondary mb-1.5">
                    Password
                  </label>
                  <input
                    id="join-passphrase"
                    type="password"
                    value={joinPassphrase}
                    onChange={(e) => {
                      setJoinPassphrase(e.target.value);
                      setJoinError(null);
                    }}
                    placeholder="Password"
                    autoComplete="current-password"
                    className="w-full rounded-lg border border-line bg-surface px-3.5 py-2.5 text-sm text-ink placeholder:text-ink-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
                  />
                </div>
              )}

              {joinError && (
                <p role="alert" className="text-xs text-danger">
                  {joinError}
                </p>
              )}
            </div>

            <button
              type="submit"
              disabled={busyAction !== null}
              className="mt-6 w-full rounded-lg border border-line-strong bg-surface px-4 py-2.5 text-sm font-medium text-ink hover:bg-subtle disabled:opacity-60 transition-colors whitespace-nowrap"
            >
              {busyAction === 'join' ? 'Opening…' : 'Open'}
            </button>
          </form>
        </div>
      </main>
    </div>
  );
}
