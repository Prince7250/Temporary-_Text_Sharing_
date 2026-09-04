import { useState, useCallback, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { TextEditor } from '../components/TextEditor';
import { ExpirationSelector } from '../components/ExpirationSelector';
import { PasswordSelector } from '../components/PasswordSelector';
import { CreateButton } from '../components/CreateButton';
import { ResultCard } from '../components/ResultCard';
import { QrModal } from '../components/QrModal';
import { useCreatePaste } from '../hooks/useCreatePaste';
import { APP_CONFIG, DEFAULT_EXPIRATION } from '../config/app';
import type { ExpirationValue } from '../config/app';
import { formatCharacterCount, formatByteSize } from '../lib/format';
import { creatorStore } from '../lib/creatorStore';

export function HomePage() {
  const navigate = useNavigate();
  const location = useLocation();

  const isCreatorRoute = location.pathname !== '/';
  const activeState = isCreatorRoute ? creatorStore.get() : null;

  const [content, setContent] = useState(activeState?.content || '');
  const [expiration, setExpiration] = useState<ExpirationValue>(activeState?.expiration || DEFAULT_EXPIRATION);
  const [password, setPassword] = useState('');
  const [showQr, setShowQr] = useState(false);
  
  const { create, loading, error, reset } = useCreatePaste();

  useEffect(() => {
    if (location.pathname === '/') {
      creatorStore.set(null);
      setContent('');
      setExpiration(DEFAULT_EXPIRATION);
      setPassword('');
      setShowQr(false);
      reset();
    }
  }, [location.pathname, reset]);

  const byteSize = new TextEncoder().encode(content).length;
  const isEmpty = content.trim().length === 0;
  const isOverLimit = byteSize > APP_CONFIG.maxContentSize;
  const isPasswordInvalid = password.length > 0 && password.length < 8;

  const result = activeState ? { id: activeState.id, expiresAt: activeState.expiresAt } : null;
  const isCreated = !!result;

  const handleCreate = async () => {
    if (isEmpty || isOverLimit || isPasswordInvalid || loading) return;
    const data = await create(content, expiration, password);
    if (data) {
      creatorStore.set({
        id: data.id,
        content,
        expiration,
        expiresAt: data.expiresAt,
        isProtected: password.length > 0
      });
      navigate(`/${data.id}`, { replace: true });
    }
  };

  const handleCreateAnother = useCallback(() => {
    creatorStore.set(null);
    navigate('/', { replace: true });
  }, [navigate]);

  const handleContentChange = useCallback((value: string) => {
    setContent(value);
  }, []);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10">
      <div className="space-y-5">
        {/* Page heading */}
        <div>
          <h1 className="text-2xl font-bold text-gray-900">
            Share text instantly
          </h1>
          <p className="mt-1 text-sm text-gray-500">
            Paste or type your text, choose an expiration, and get a shareable link.
          </p>
        </div>

        {/* Editor */}
        <TextEditor value={content} onChange={handleContentChange} disabled={loading || isCreated} />

        {/* Editor info bar */}
        <div
          id="editor-info"
          className="flex items-center justify-between text-xs text-gray-400 px-1"
        >
          <span>{formatCharacterCount(content.length)}</span>
          <span className={isOverLimit ? 'text-red-600 font-medium' : ''}>
            {formatByteSize(byteSize)}
            {isOverLimit && ` — exceeds ${formatByteSize(APP_CONFIG.maxContentSize)} limit`}
          </span>
        </div>

        {/* Controls toolbar */}
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 pt-1">
          <div className="flex flex-col gap-3 w-full sm:max-w-sm">
            <ExpirationSelector
              value={expiration}
              onChange={setExpiration}
              disabled={loading || isCreated}
            />
            {!isCreated && (
              <PasswordSelector
                password={password}
                onChange={setPassword}
                disabled={loading}
              />
            )}
          </div>
          
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
            <CreateButton
              onClick={handleCreate}
              loading={loading}
              disabled={isEmpty || isOverLimit || isPasswordInvalid || isCreated}
            />
            <button
              type="button"
              disabled={!isCreated}
              onClick={() => setShowQr(true)}
              className="inline-flex items-center justify-center gap-2 rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 transition-colors"
              title={!isCreated ? 'Create a link first' : 'Generate QR Code'}
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v1m6 11h2m-6 0h-2v4m0-11v3m0 0h.01M12 12h4.01M16 20h4M4 12h4m12 0h.01M5 8h2a1 1 0 001-1V5a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1zm12 0h2a1 1 0 001-1V5a1 1 0 00-1-1h-2a1 1 0 00-1 1v2a1 1 0 001 1zM5 20h2a1 1 0 001-1v-2a1 1 0 00-1-1H5a1 1 0 00-1 1v2a1 1 0 001 1z" />
              </svg>
              Generate QR Code
            </button>
          </div>
        </div>

        {/* Error */}
        {error && (
          <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3" role="alert">
            <p className="text-sm text-red-700">{error}</p>
          </div>
        )}

        {/* Result Section */}
        {result && (
          <ResultCard
            id={result.id}
            isProtected={activeState?.isProtected}
            onCreateAnother={handleCreateAnother}
          />
        )}
      </div>

      {/* QR Modal */}
      {showQr && result && (
        <QrModal
          url={`${window.location.origin}/${result.id}`}
          pasteId={result.id}
          onClose={() => setShowQr(false)}
        />
      )}
    </div>
  );
}
