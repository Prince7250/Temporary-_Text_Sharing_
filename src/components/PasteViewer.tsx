import { useClipboard } from '../hooks/useClipboard';
import { formatDateTime, formatRelativeTime } from '../lib/format';
import { APP_CONFIG } from '../config/app';
import { Link } from 'react-router-dom';

interface PasteViewerProps {
  content: string;
  createdAt: string;
  expiresAt: string | null;
}

export function PasteViewer({ content, createdAt, expiresAt }: PasteViewerProps) {
  const { copied, copy } = useClipboard();

  return (
    <>
      <div className="flex-1 flex flex-col relative overflow-auto">
        <pre className="flex-1 w-full bg-transparent px-4 py-4 sm:px-6 sm:py-6 font-mono text-base text-gray-900 leading-relaxed whitespace-pre-wrap break-words outline-none">
          {content}
        </pre>
      </div>

      <div className="flex-shrink-0 border-t border-gray-200 bg-gray-50 px-4 py-3 sm:px-6 flex flex-col sm:flex-row justify-between items-center gap-4">
        <div className="flex items-center text-sm text-gray-500 w-full sm:w-auto justify-between sm:justify-start gap-4">
          <span>
            Created {formatDateTime(createdAt)}
          </span>
          <span className="hidden sm:inline">·</span>
          <span>
            {expiresAt ? `Expires ${formatRelativeTime(expiresAt)}` : 'Never expires'}
          </span>
        </div>
        
        <div className="flex items-center gap-3 w-full sm:w-auto justify-between sm:justify-end">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded bg-white border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors"
          >
            New
          </Link>
          <button
            type="button"
            onClick={() => copy(content)}
            className="inline-flex items-center justify-center gap-2 rounded bg-blue-600 px-4 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors"
          >
            {copied ? 'Copied!' : 'Copy Text'}
          </button>
        </div>
      </div>
    </>
  );
}
