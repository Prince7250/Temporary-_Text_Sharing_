import { useClipboard } from '../hooks/useClipboard';
import { formatDateTime, formatRelativeTime } from '../lib/format';
import { Link } from 'react-router-dom';

interface PasteViewerProps {
  content: string;
  createdAt: string;
  expiresAt: string | null;
}

export function PasteViewer({ content, createdAt, expiresAt }: PasteViewerProps) {
  const { copied, copy } = useClipboard();

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10 space-y-5">
      {/* Meta bar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="text-sm text-gray-500 space-y-0.5">
          <p>Created {formatDateTime(createdAt)}</p>
          {expiresAt ? (
            <p>Expires {formatRelativeTime(expiresAt)} ({formatDateTime(expiresAt)})</p>
          ) : (
            <p>This text does not expire</p>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => copy(content)}
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors"
          >
            {copied ? 'Copied!' : 'Copy Text'}
          </button>
          <Link
            to="/"
            className="inline-flex items-center rounded-md border border-gray-300 bg-white px-3.5 py-1.5 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors"
          >
            New
          </Link>
        </div>
      </div>

      {/* SECURITY: Content rendered as plain text via React's auto-escaping.
          Never use dangerouslySetInnerHTML. HTML/script tags display as literal text. */}
      <div className="rounded-lg border border-gray-200 bg-white p-5 sm:p-6 shadow-sm">
        <pre className="whitespace-pre-wrap break-words font-mono text-sm text-gray-900 leading-relaxed">
          {content}
        </pre>
      </div>
    </div>
  );
}
