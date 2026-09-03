import { useState } from 'react';
import { useClipboard } from '../hooks/useClipboard';
import { formatRelativeTime } from '../lib/format';
import { QrModal } from './QrModal';

interface ResultCardProps {
  id: string;
  expiresAt: string | null;
  onCreateAnother: () => void;
}

export function ResultCard({ id, expiresAt, onCreateAnother }: ResultCardProps) {
  const url = `${window.location.origin}/${id}`;
  const { copied, copy } = useClipboard();
  const [showQr, setShowQr] = useState(false);

  return (
    <>
      <div className="rounded-lg border border-gray-200 bg-white p-6 sm:p-8 shadow-sm space-y-5">
        <div>
          <h2 className="text-xl font-semibold text-gray-900">Link created successfully</h2>
          <p className="mt-1 text-sm text-gray-500">
            Share this link with anyone to let them view your text.
          </p>
        </div>

        {/* URL bar */}
        <div className="flex items-center gap-2 rounded-md border border-gray-300 bg-gray-50 p-1.5">
          <code className="flex-1 truncate px-3 py-1.5 text-sm font-medium text-gray-900 select-all" title={url}>
            {url}
          </code>
          <button
            type="button"
            onClick={() => copy(url)}
            className="flex-shrink-0 inline-flex items-center rounded-md bg-blue-600 px-3.5 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors"
          >
            {copied ? 'Copied!' : 'Copy'}
          </button>
        </div>

        {/* Expiry info */}
        <p className="text-sm text-gray-500">
          {expiresAt ? `Expires ${formatRelativeTime(expiresAt)}` : 'This link does not expire.'}
        </p>

        {/* Actions */}
        <div className="flex flex-col sm:flex-row gap-3 pt-1">
          <button
            type="button"
            onClick={() => setShowQr(true)}
            className="inline-flex items-center justify-center gap-2 rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1zm12 0h2a1 1 0 001-1V5a1 1 0 00-1-1h-2a1 1 0 00-1 1v2a1 1 0 001 1zM5 20h2a1 1 0 001-1v-2a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z" />
            </svg>
            Generate QR Code
          </button>
          <button
            type="button"
            onClick={onCreateAnother}
            className="inline-flex items-center justify-center rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors"
          >
            Create another
          </button>
        </div>
      </div>

      {showQr && (
        <QrModal url={url} pasteId={id} onClose={() => setShowQr(false)} />
      )}
    </>
  );
}
