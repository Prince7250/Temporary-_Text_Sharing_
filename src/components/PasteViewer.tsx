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
    <div className="mx-auto max-w-5xl space-y-5 py-8 sm:py-10">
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
            className="btn-primary gap-1.5 px-3.5 py-1.5 text-sm"
          >
            {copied ? 'Copied!' : 'Copy Text'}
          </button>
          <Link
            to="/app/text"
            className="btn-secondary px-3.5 py-1.5 text-sm"
          >
            New
          </Link>
        </div>
      </div>

      {/* SECURITY: Content rendered as plain text via React's auto-escaping.
          Never use dangerouslySetInnerHTML. HTML/script tags display as literal text. */}
      <div className="workspace-card p-5 sm:p-6">
        <pre className="whitespace-pre-wrap break-words font-mono text-sm text-gray-900 leading-relaxed">
          {content}
        </pre>
      </div>
    </div>
  );
}
