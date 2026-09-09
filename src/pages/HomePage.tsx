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
    <div className="mx-auto pt-[32px] pb-[16px] w-[calc(100%-24px)] md:w-[calc(100%-40px)] lg:w-[calc(100%-56px)] max-w-[1150px]">
      {/* Editor Area */}
      <div>
        <TextEditor value={content} onChange={handleContentChange} disabled={loading || isCreated} onSubmit={handleCreate} />
        
        <div
          id="editor-info"
          className="flex items-center justify-between text-[13px] text-slate-400 px-1 mt-[6px]"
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
        <div className="mt-[20px]">
          {/* Options row */}
          <div className="flex flex-col lg:flex-row lg:items-start gap-4 lg:gap-6">
            <div className="flex items-center h-[38px]">
              <ExpirationSelector
                value={expiration}
                onChange={setExpiration}
                disabled={loading}
              />
            </div>
            <div className="flex items-center h-[38px]">
              <ViewLimitSelector
                value={viewLimit}
                onChange={setViewLimit}
                disabled={loading}
              />
            </div>
            <div className="lg:ml-2 mt-2 lg:mt-[9px]">
              <PasswordSelector
                password={password}
                onChange={setPassword}
                disabled={loading}
              />
            </div>
          </div>
          
          {/* Create Link + Terms */}
          <div className="flex flex-col sm:flex-row sm:items-center gap-4 mt-[22px]">
            <CreateButton
              onClick={handleCreate}
              loading={loading}
              disabled={isEmpty || isOverLimit || isPasswordInvalid}
            />
            <div className="flex flex-col gap-1">
              <p className="text-[14px] text-slate-500">
                By creating a link, you agree to our <a href="/terms" className="text-blue-600 hover:underline">Terms of Service</a>.
              </p>
              <p className="text-[12px] text-slate-400 hidden sm:block">
                <kbd className="font-sans">Ctrl</kbd>+<kbd className="font-sans">Enter</kbd> to create
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 mt-[20px]" role="alert">
          <p className="text-sm text-red-700">{error}</p>
        </div>
      )}

      {/* Result Section */}
      {result && (
        <div className="mt-[20px]">
          <ResultCard
            id={result.id}
            isProtected={activeState?.isProtected}
            viewLimit={activeState?.viewLimit}
            onCreateAnother={handleCreateAnother}
            onGenerateQr={() => setShowQr(true)}
          />
        </div>
      )}

      {/* Feature Section
      {!isCreated && (
        <div className="mt-[40px]">
          <hr className="border-[#d9dee7]" />
          <div className="mt-[24px] grid grid-cols-1 sm:grid-cols-3 gap-6 sm:gap-6">
            <div className="flex flex-col gap-2">
              <svg className="w-6 h-6 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
              </svg>
              <div>
                <h3 className="font-semibold text-gray-900 text-base">End-to-end private</h3>
                <p className="text-sm text-slate-500 mt-1">Your content is not indexed</p>
              </div>
            </div>
            
            <div className="flex flex-col gap-2">
              <svg className="w-6 h-6 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <div>
                <h3 className="font-semibold text-gray-900 text-base">Auto expires</h3>
                <p className="text-sm text-slate-500 mt-1">Set a time limit</p>
              </div>
            </div>
            
            <div className="flex flex-col gap-2">
              <svg className="w-6 h-6 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
              </svg>
              <div>
                <h3 className="font-semibold text-gray-900 text-base">Control access</h3>
                <p className="text-sm text-slate-500 mt-1">View limits and passwords</p>
              </div>
            </div>
          </div>
        </div>
      )} */}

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
