import { useState, useCallback, useEffect, lazy, Suspense } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { TextEditor } from '../components/TextEditor';
import { ExpirationSelector } from '../components/ExpirationSelector';
import { ViewLimitSelector } from '../components/ViewLimitSelector';
import { PasswordSelector } from '../components/PasswordSelector';
import { CreateButton } from '../components/CreateButton';
import { ResultCard } from '../components/ResultCard';
import { useCreatePaste } from '../hooks/useCreatePaste';
import { APP_CONFIG, DEFAULT_EXPIRATION, DEFAULT_VIEW_LIMIT } from '../config/app';
import type { ExpirationValue, ViewLimitValue } from '../config/app';
import { formatCharacterCount, formatByteSize } from '../lib/format';
import { creatorStore } from '../lib/creatorStore';

const QrModal = lazy(() => import('../components/QrModal').then(m => ({ default: m.QrModal })));

export function HomePage() {
  const navigate = useNavigate();
  const location = useLocation();

  const isCreatorRoute = location.pathname !== '/';
  const activeState = isCreatorRoute ? creatorStore.get() : null;

  const [content, setContent] = useState(activeState?.content || '');
  const [expiration, setExpiration] = useState<ExpirationValue>(activeState?.expiration || DEFAULT_EXPIRATION);
  const [viewLimit, setViewLimit] = useState<ViewLimitValue>(activeState?.viewLimit !== undefined ? activeState.viewLimit : DEFAULT_VIEW_LIMIT);
  const [password, setPassword] = useState('');
  const [showQr, setShowQr] = useState(false);
  
  const { create, loading, error, reset } = useCreatePaste();

  useEffect(() => {
    if (location.pathname === '/') {
      creatorStore.set(null);
      setContent('');
      setExpiration(DEFAULT_EXPIRATION);
      setViewLimit(DEFAULT_VIEW_LIMIT);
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

  const handleCreate = useCallback(async () => {
    if (isEmpty || isOverLimit || isPasswordInvalid || loading) return;
    const data = await create(content, expiration, password, viewLimit);
    if (data) {
      creatorStore.set({
        id: data.id,
        content,
        expiration,
        expiresAt: data.expiresAt,
        isProtected: password.length > 0,
        viewLimit
      });
      navigate(`/${data.id}`, { replace: true });
    }
  }, [isEmpty, isOverLimit, isPasswordInvalid, loading, content, expiration, password, viewLimit, create, navigate]);

  const handleCreateAnother = useCallback(() => {
    creatorStore.set(null);
    navigate('/');
  }, [navigate]);

  const handleContentChange = useCallback((value: string) => {
    setContent(value);
  }, []);

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8 sm:py-10">
      <div className="space-y-6">
        {/* Page heading */}
        <div className="text-center sm:text-left">
          <h1 className="text-2xl font-semibold text-gray-900 tracking-tight">
            Share text instantly
          </h1>
          <p className="mt-1.5 text-sm text-gray-500">
            Paste or type your text, choose an expiration, and get a shareable link.
          </p>
        </div>

        {/* Editor Area */}
        <div className="space-y-2">
          <TextEditor value={content} onChange={handleContentChange} disabled={loading || isCreated} />
          
          <div
            id="editor-info"
            className="flex items-center justify-between text-xs text-gray-400 px-1"
          >
            <span>{formatCharacterCount(content.length)}</span>
            <span className={isOverLimit ? 'text-red-600 font-medium' : ''}>
              {formatByteSize(byteSize)}
              {isOverLimit && ` - exceeds ${formatByteSize(APP_CONFIG.maxContentSize)} limit`}
            </span>
          </div>
        </div>

        {/* Controls toolbar */}
        {!isCreated && (
          <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-2 border-t border-gray-100">
            <div className="flex flex-col sm:flex-row items-center gap-4 sm:gap-6 w-full sm:w-auto">
              <ExpirationSelector
                value={expiration}
                onChange={setExpiration}
                disabled={loading}
              />
              <div className="h-4 w-px bg-gray-200 hidden sm:block"></div>
              <ViewLimitSelector
                value={viewLimit}
                onChange={setViewLimit}
                disabled={loading}
              />
              <div className="h-4 w-px bg-gray-200 hidden sm:block"></div>
              <PasswordSelector
                password={password}
                onChange={setPassword}
                disabled={loading}
              />
            </div>
            
            <div className="w-full sm:w-auto">
              <CreateButton
                onClick={handleCreate}
                loading={loading}
                disabled={isEmpty || isOverLimit || isPasswordInvalid}
              />
            </div>
          </div>
        )}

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
            viewLimit={activeState?.viewLimit}
            onCreateAnother={handleCreateAnother}
            onGenerateQr={() => setShowQr(true)}
          />
        )}
      </div>

      {/* QR Modal */}
      {showQr && result && (
        <Suspense fallback={null}>
          <QrModal
            url={`${window.location.origin}/${result.id}`}
            pasteId={result.id}
            onClose={() => setShowQr(false)}
          />
        </Suspense>
      )}
    </div>
  );
}
