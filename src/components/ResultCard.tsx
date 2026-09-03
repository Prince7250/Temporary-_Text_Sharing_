import { useClipboard } from '../hooks/useClipboard';

interface ResultCardProps {
  id: string;
  onCreateAnother: () => void;
}

export function ResultCard({ id, onCreateAnother }: ResultCardProps) {
  const url = `${window.location.origin}/${id}`;
  const { copied, copy } = useClipboard();

  return (
    <div className="mt-8 pt-6 border-t border-gray-200 animate-in fade-in duration-300">
      <h3 className="text-lg font-semibold text-gray-900">Your link is ready</h3>
      
      <div className="mt-4 flex flex-col sm:flex-row items-start sm:items-center gap-3">
        <div className="flex w-full sm:max-w-md items-center gap-2 rounded-md border border-gray-300 bg-gray-50 p-1 shadow-sm">
          <code className="flex-1 truncate px-3 py-1.5 text-sm font-medium text-gray-900 select-all" title={url}>
            {url}
          </code>
          <button
            type="button"
            onClick={() => copy(url)}
            className="flex-shrink-0 inline-flex items-center rounded bg-blue-600 px-4 py-1.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors"
          >
            {copied ? 'Copied!' : 'Copy Link'}
          </button>
        </div>
        <button
          type="button"
          onClick={onCreateAnother}
          className="inline-flex items-center justify-center rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 transition-colors"
        >
          New Paste
        </button>
      </div>
    </div>
  );
}
