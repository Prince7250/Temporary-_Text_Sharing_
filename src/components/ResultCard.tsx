import { useState } from 'react';
import { trackEvent } from '../lib/analytics';

interface ResultCardProps {
  id: string;
  isProtected?: boolean;
  viewLimit?: number | null;
  onCreateAnother: () => void;
  onGenerateQr: () => void;
}

export function ResultCard({ id, isProtected, viewLimit, onCreateAnother, onGenerateQr }: ResultCardProps) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const url = `${window.location.origin}/${id}`;

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      trackEvent('copy_link');
      setCopied(true);
      setCopyFailed(false);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyFailed(true);
    }
  };

  return (
    <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 sm:p-6 animate-in fade-in slide-in-from-bottom-4 duration-300 mt-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <h2 className="text-lg font-medium text-gray-900">Your link is ready</h2>
        <div className="flex flex-wrap items-center gap-2">
          {viewLimit === 1 && (
            <span className="badge bg-orange-50 text-orange-700 ring-orange-700/10">
              🔥 Burn after reading
            </span>
          )}
          {viewLimit !== null && viewLimit !== undefined && viewLimit > 1 && (
            <span className="badge bg-gray-100 text-gray-700 ring-gray-700/10">
              {viewLimit} views remaining
            </span>
          )}
          {isProtected && (
            <span className="badge bg-blue-50 text-blue-700 ring-blue-700/10">
              <svg className="h-3 w-3" viewBox="0 0 20 20" fill="currentColor">
                <path fillRule="evenodd" d="M10 1a4.5 4.5 0 00-4.5 4.5V9H5a2 2 0 00-2 2v6a2 2 0 002 2h10a2 2 0 002-2v-6a2 2 0 00-2-2h-.5V5.5A4.5 4.5 0 0010 1zm3 8V5.5a3 3 0 10-6 0V9h6z" clipRule="evenodd" />
              </svg>
              Password Protected
            </span>
          )}
        </div>
      </div>
      
      <div className="mt-4 flex flex-col sm:flex-row items-start gap-3">
        <div className="flex w-full sm:flex-1 items-center gap-2 rounded-md border border-gray-300 bg-white p-1 shadow-sm h-10">
          <input type="text" readOnly value={url} aria-label="Shareable paste link"
            onFocus={(event) => event.currentTarget.select()}
            className="min-w-0 flex-1 truncate px-3 py-1 text-sm font-medium text-gray-900 bg-transparent outline-none focus-visible:ring-2 focus-visible:ring-blue-500" />
          <button
            type="button"
            onClick={() => copy(url)}
            className="btn-primary flex-shrink-0 px-4 py-1.5 text-sm h-full"
          >
            {copied ? 'Copied!' : 'Copy Link'}
          </button>
        </div>
        
        <div className="flex w-full sm:w-auto items-center gap-3">
          <button
            type="button"
            onClick={onGenerateQr}
            className="btn-secondary flex-1 sm:flex-none gap-2 px-4 h-10 text-sm"
          >
            <svg className="h-4 w-4 text-gray-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1zm12 0h2a1 1 0 001-1V5a1 1 0 00-1-1h-2a1 1 0 00-1 1v2a1 1 0 001 1zM5 20h2a1 1 0 001-1v-2a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z" />
            </svg>
            <span className="hidden sm:inline">QR Code</span>
            <span className="sm:hidden">Generate QR Code</span>
          </button>
          <button
            type="button"
            onClick={onCreateAnother}
            className="btn-secondary flex-1 sm:flex-none px-4 h-10 text-sm"
          >
            New Paste
          </button>
        </div>
      </div>
      <p role={copyFailed ? 'alert' : 'status'} className={`mt-2 text-xs ${copyFailed ? 'text-red-700' : 'text-green-700'}`}>
        {copyFailed ? 'Could not copy automatically. Select the link above and copy it manually.' : copied ? 'Link copied to clipboard.' : ''}
      </p>
    </div>
  );
}
