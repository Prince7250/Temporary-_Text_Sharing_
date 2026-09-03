import { useState } from 'react';
import { TextEditor } from '../components/TextEditor';
import { ExpirationSelector } from '../components/ExpirationSelector';
import { CreateButton } from '../components/CreateButton';
import { ResultCard } from '../components/ResultCard';
import { useCreatePaste } from '../hooks/useCreatePaste';
import { APP_CONFIG, DEFAULT_EXPIRATION } from '../config/app';
import type { ExpirationValue } from '../config/app';
import { formatCharacterCount, formatByteSize } from '../lib/format';

export function HomePage() {
  const [content, setContent] = useState('');
  const [expiration, setExpiration] = useState<ExpirationValue>(DEFAULT_EXPIRATION);
  const { create, loading, error, result, reset } = useCreatePaste();

  const byteSize = new TextEncoder().encode(content).length;
  const isEmpty = content.trim().length === 0;
  const isOverLimit = byteSize > APP_CONFIG.maxContentSize;

  const handleCreate = async () => {
    if (isEmpty || isOverLimit || loading) return;
    await create(content, expiration);
  };

  const handleCreateAnother = () => {
    setContent('');
    setExpiration(DEFAULT_EXPIRATION);
    reset();
  };

  if (result) {
    return (
      <div className="flex-1 overflow-auto bg-white flex items-center justify-center p-4">
        <div className="w-full max-w-xl">
          <ResultCard
            id={result.id}
            expiresAt={result.expiresAt}
            onCreateAnother={handleCreateAnother}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 w-full bg-white overflow-hidden">
      {error && (
        <div className="flex-shrink-0 bg-red-50 px-4 py-2 text-sm text-red-600 text-center border-b border-red-100">
          {error}
        </div>
      )}

      <div className="flex-1 flex flex-col relative overflow-hidden">
        <TextEditor value={content} onChange={setContent} disabled={loading} />
      </div>

      <div className="flex-shrink-0 border-t border-gray-200 bg-gray-50 px-4 py-3 sm:px-6 flex flex-col sm:flex-row justify-between items-center gap-4">
        <div className="flex items-center text-sm text-gray-500 w-full sm:w-auto justify-between sm:justify-start gap-4">
          <span className={isOverLimit ? 'text-red-600 font-medium' : ''}>
            {formatCharacterCount(content.length)} · {formatByteSize(byteSize)}
          </span>
          {isOverLimit && <span className="text-xs text-red-600 font-medium">Over limit!</span>}
        </div>
        
        <div className="flex items-center gap-4 w-full sm:w-auto justify-between sm:justify-end">
          <ExpirationSelector
            value={expiration}
            onChange={setExpiration}
            disabled={loading}
          />
          <CreateButton
            onClick={handleCreate}
            loading={loading}
            disabled={isEmpty || isOverLimit}
          />
        </div>
      </div>
    </div>
  );
}
