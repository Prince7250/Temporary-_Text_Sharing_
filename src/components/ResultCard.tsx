import { useEffect, useState } from 'react';
import { trackEvent } from '../lib/analytics';

interface ResultCardProps {
  id: string;
  expiresAt?: string | null;
  isProtected?: boolean;
  viewLimit?: number | null;
  onCreateAnother: () => void;
  onGenerateQr: () => void;
}

function expiryLabel(expiresAt: string | null | undefined, now: number): string {
  if (!expiresAt) return 'No expiry';
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end)) return 'Expiry unavailable';
  const seconds = Math.max(0, Math.ceil((end - now) / 1000));
  if (seconds === 0) return 'Expired';
  if (seconds >= 3600) return `Expires in ${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  return `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function ResultCard({ id, expiresAt, isProtected, viewLimit, onCreateAnother, onGenerateQr }: ResultCardProps) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const url = `${window.location.origin}/${id}`;

  useEffect(() => {
    if (!expiresAt) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      trackEvent('copy_link');
      setCopied(true);
      setCopyFailed(false);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyFailed(true);
    }
  };

  return (
    <section className="rounded-2xl border border-[#d5e4fc] bg-txtli-active px-5 py-[18px]" aria-label="Share link ready">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[15px] font-semibold text-txtli-ink">Your share link is ready</h2>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {isProtected && <span className="rounded-full bg-white px-2.5 py-1 text-[#1453c8]">Password protected</span>}
          {viewLimit === 1 && <span className="rounded-full bg-white px-2.5 py-1 text-[#1453c8]">Burn after reading</span>}
          {viewLimit !== null && viewLimit !== undefined && viewLimit > 1 && <span className="rounded-full bg-white px-2.5 py-1 text-[#1453c8]">{viewLimit} views maximum</span>}
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2.5">
        <div className="flex h-[42px] min-w-0 flex-[1_1_260px] items-center gap-2 rounded-[9px] border border-[#c9dcfa] bg-[#f7faff] px-3">
          <img src="/figma-ui/link.svg" alt="" className="h-[17px] w-[17px] shrink-0" />
          <input type="text" readOnly value={url} aria-label="Shareable paste link" onFocus={event => event.currentTarget.select()} className="min-w-0 flex-1 truncate bg-transparent font-['IBM_Plex_Mono'] text-sm font-medium text-txtli-ink outline-none" />
        </div>
        <button type="button" onClick={copy} className="pill-button h-10 gap-2 px-[15px]"><img src="/figma-ui/copy.svg" alt="" />{copied ? 'Copied!' : 'Copy Link'}</button>
        <button type="button" onClick={onGenerateQr} className="inline-flex h-10 items-center gap-2 rounded-full border border-[#bed3fa] bg-white px-[15px] text-sm font-semibold text-[#1453c8] hover:bg-[#f7faff]"><img src="/figma-ui/qr.svg" alt="" className="h-4 w-4" />Show QR</button>
        <span className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[#e9f8f1] px-3 text-xs font-semibold text-[#087a58]" aria-live="polite"><img src="/figma-ui/expiry-dot.svg" alt="" className="h-[7px] w-[7px]" />{expiryLabel(expiresAt, now)}</span>
        <button type="button" onClick={onCreateAnother} className="text-xs font-semibold text-[#1453c8] hover:underline">New Paste</button>
      </div>
      <p role={copyFailed ? 'alert' : 'status'} className={`mt-2 text-xs ${copyFailed ? 'text-red-700' : 'text-[#087a58]'}`}>
        {copyFailed ? 'Could not copy automatically. Select the link above and copy it manually.' : copied ? 'Link copied to clipboard.' : ''}
      </p>
    </section>
  );
}
