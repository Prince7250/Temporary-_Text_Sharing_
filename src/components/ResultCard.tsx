import { useClipboard } from '../hooks/useClipboard';
import { formatDateTime, formatRelativeTime } from '../lib/format';

interface ResultCardProps {
  id: string;
  expiresAt: string | null;
  onCreateAnother: () => void;
}

export function ResultCard({ id, expiresAt, onCreateAnother }: ResultCardProps) {
  const url = `${window.location.origin}/${id}`;
  const { copied, copy } = useClipboard();

  return (
    <div className="flex flex-col items-center text-center space-y-6 py-8 sm:py-12">
      <div>
        <h2 className="text-2xl font-semibold text-gray-900">Your text is ready</h2>
        <p className="mt-2 text-sm text-gray-500">
          Share this link with anyone to let them view your text.
        </p>
      </div>

      <div className="flex w-full max-w-md items-center gap-2 rounded border border-gray-300 bg-white p-1 shadow-sm">
        <code className="flex-1 truncate px-3 py-2 text-sm font-medium text-gray-900 text-left select-all" title={url}>
          {url}
        </code>
        <button
          type="button"
          onClick={() => copy(url)}
          className="inline-flex flex-shrink-0 items-center justify-center gap-2 rounded bg-blue-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors"
        >
          {copied ? 'Copied!' : 'Copy'}
        </button>
      </div>

      <div className="text-sm text-gray-500 space-y-1">
        {expiresAt ? (
          <p>Expires {formatRelativeTime(expiresAt)}</p>
        ) : (
          <p>This link does not expire.</p>
        )}
      </div>

      <div className="pt-2">
        <button
          type="button"
          onClick={onCreateAnother}
          className="text-sm font-medium text-blue-600 hover:text-blue-800 hover:underline focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 rounded px-2 py-1"
        >
          Create another text
        </button>
      </div>
    </div>
  );
}
