import { useClipboard } from '../hooks/useClipboard';

interface ResultCardProps {
  id: string;
  isProtected?: boolean;
  onCreateAnother: () => void;
}

export function ResultCard({ id, isProtected, onCreateAnother }: ResultCardProps) {
  const url = `${window.location.origin}/${id}`;
  const { copied, copy } = useClipboard();

  return (
    <div className="mt-8 pt-6 border-t border-gray-200 animate-in fade-in duration-300">
      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <h3 className="text-lg font-semibold text-gray-900">Your link is ready</h3>
        {isProtected && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700 ring-1 ring-inset ring-blue-700/10">
            <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor">
              <path fillRule="evenodd" d="M10 1a4.5 4.5 0 00-4.5 4.5V9H5a2 2 0 00-2 2v6a2 2 0 002 2h10a2 2 0 002-2v-6a2 2 0 00-2-2h-.5V5.5A4.5 4.5 0 0010 1zm3 8V5.5a3 3 0 10-6 0V9h6z" clipRule="evenodd" />
            </svg>
            Password Protected
          </span>
        )}
      </div>
      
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
