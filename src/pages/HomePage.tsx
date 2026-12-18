import { useState, useCallback, useEffect, useRef, lazy, Suspense } from 'react';
import { useNavigate, useLocation, useNavigationType } from 'react-router-dom';
import { useSEO } from '../hooks/useSEO';
import { trackEvent } from '../lib/analytics';
import { TextEditor } from '../components/TextEditor';
import { ExpirationSelector } from '../components/ExpirationSelector';
import { ViewLimitSelector } from '../components/ViewLimitSelector';
import { PasswordSelector } from '../components/PasswordSelector';
import { CreateButton } from '../components/CreateButton';
import { ResultCard } from '../components/ResultCard';
import { EditConfirmDialog } from '../components/EditConfirmDialog';
import { useCreatePaste } from '../hooks/useCreatePaste';
import { APP_CONFIG, DEFAULT_EXPIRATION, DEFAULT_VIEW_LIMIT } from '../config/app';
import type { ExpirationValue, ViewLimitValue } from '../config/app';
import { formatCharacterCount, formatByteSize } from '../lib/format';
import { creatorStore } from '../lib/creatorStore';
import { useByteSize } from '../hooks/useByteSize';
import { PrivateChatSection } from '../chat/components/PrivateChatSection';

const QrModal = lazy(() => import('../components/QrModal').then(m => ({ default: m.QrModal })));

export function HomePage() {
  useSEO({
    title: 'Txtli — Share Text Privately, in Seconds',
    exactTitle: true,
    canonicalPath: '/'
  });

  const navigate = useNavigate();
  const location = useLocation();
  const navType = useNavigationType();

  const isCreatorRoute = location.pathname !== '/';
  const shouldRestoreDraft = location.pathname === '/' && navType === 'POP';
  const activeState = (isCreatorRoute || shouldRestoreDraft) ? creatorStore.get() : null;

  // Track if user navigated back to '/' after creating a paste, requiring confirmation
  const returningCreatedPasteId = (location.pathname === '/' && navType === 'POP' && activeState?.id) ? activeState.id : null;
  const [pendingReturnPasteId, setPendingReturnPasteId] = useState<string | null>(returningCreatedPasteId);

  const [content, setContent] = useState(activeState?.content || '');
  const [expiration, setExpiration] = useState<ExpirationValue>(activeState?.expiration || DEFAULT_EXPIRATION);
  const [viewLimit, setViewLimit] = useState<ViewLimitValue>(activeState?.viewLimit !== undefined ? activeState.viewLimit : DEFAULT_VIEW_LIMIT);
  const [password, setPassword] = useState('');
  const [passwordEnabled, setPasswordEnabled] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showQr, setShowQr] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  
  const { create, loading, error, reset } = useCreatePaste();
  const isSubmittingRef = useRef(false);

  const result = (isCreatorRoute && activeState && activeState.id) ? { id: activeState.id, expiresAt: activeState.expiresAt } : null;
  const isCreated = !!result;

  // Synchronize pending confirmation state if navigation or activeState changes
  useEffect(() => {
    if (location.pathname === '/' && navType === 'POP' && activeState?.id) {
      setPendingReturnPasteId(activeState.id);
    } else if (location.pathname !== '/') {
      setPendingReturnPasteId(null);
    }
  }, [location.pathname, navType, activeState?.id]);

  // Sync draft to store so it survives navigations to other pages (like /faq),
  // but only when not currently presenting a back-button confirmation for an existing paste
  useEffect(() => {
    if (!isCreated && location.pathname === '/' && !pendingReturnPasteId) {
      creatorStore.set({
        id: '', // Empty ID signifies a draft
        content,
        expiration,
        expiresAt: null,
        isProtected: password.length > 0,
        viewLimit
      });
    }
  }, [content, expiration, password, viewLimit, isCreated, location.pathname, pendingReturnPasteId]);

  // Handle clearing state when navigating to home via PUSH (e.g. clicking logo)
  useEffect(() => {
    if (location.pathname === '/') {
      if (navType !== 'POP') {
        creatorStore.set(null);
        setContent('');
        setExpiration(DEFAULT_EXPIRATION);
        setViewLimit(DEFAULT_VIEW_LIMIT);
        setPassword('');
        setPasswordEnabled(false);
        setConfirmPassword('');
        setShowQr(false);
        setEditorError(null);
        setPendingReturnPasteId(null);
        reset();
      }
    }
  }, [location.pathname, navType, reset]);

  const byteSize = useByteSize(content);
  const isEmpty = content.trim().length === 0;
  const isOverLimit = content.length > APP_CONFIG.maxContentSize || byteSize > APP_CONFIG.maxContentSize;
  const isPasswordInvalid = passwordEnabled && (password.length < 8 || password !== confirmPassword);

  const handleCreate = useCallback(async () => {
    if (isEmpty || isOverLimit || isPasswordInvalid || loading || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    try {
      const data = await create(content, expiration, password, viewLimit);
      if (data) {
        trackEvent('paste_created', { expiration, has_password: password.length > 0, has_view_limit: viewLimit !== null });
        creatorStore.set({
          id: data.id,
          content,
          expiration,
          expiresAt: data.expiresAt,
          isProtected: password.length > 0,
          viewLimit
        });
        navigate(`/${data.id}`);
      }
    } finally {
      isSubmittingRef.current = false;
    }
  }, [isEmpty, isOverLimit, isPasswordInvalid, loading, content, expiration, password, viewLimit, create, navigate]);

  const handleEditText = useCallback(() => {
    if (activeState) {
      creatorStore.set({
        ...activeState,
        id: '' // Clears the created paste ID, converting it to an editable draft
      });
    }
    setPendingReturnPasteId(null);
  }, [activeState]);

  const handleKeepExisting = useCallback(() => {
    if (pendingReturnPasteId) {
      navigate(`/${pendingReturnPasteId}`);
    }
  }, [pendingReturnPasteId, navigate]);

  const handleCreateAnother = useCallback(() => {
    creatorStore.set(null);
    navigate('/');
  }, [navigate]);

  const handleContentChange = useCallback((value: string) => {
    setContent(value);
  }, []);

  return (
    <div className="mx-auto pt-[32px] pb-[16px] w-[calc(100%-24px)] md:w-[calc(100%-40px)] lg:w-[calc(100%-56px)] max-w-[1150px]">
      <h1 className="sr-only">Txtli — Temporary Text Sharing</h1>
      
      <div>
        <TextEditor 
          value={content} 
          onChange={handleContentChange} 
          disabled={loading || isCreated || !!pendingReturnPasteId} 
          onSubmit={handleCreate} 
          onError={setEditorError}
        />
        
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

      {!isCreated && (
        <div className="mt-[20px]">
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
                enabled={passwordEnabled}
                onEnabledChange={setPasswordEnabled}
                confirmation={confirmPassword}
                onConfirmationChange={setConfirmPassword}
                disabled={loading}
              />
            </div>
          </div>
          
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

      {(error || isOverLimit || editorError) && (
        <div className="rounded-md border border-red-200 bg-red-50 px-4 py-3 mt-[20px]" role="alert">
          <p className="text-sm text-red-700">
            {editorError || (isOverLimit ? "Text is too large. Maximum size is 1 MB." : error)}
          </p>
        </div>
      )}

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

      {showQr && result && (
        <Suspense fallback={null}>
          <QrModal
            url={`${window.location.origin}/${result.id}`}
            pasteId={result.id}
            onClose={() => setShowQr(false)}
          />
        </Suspense>
      )}

      {pendingReturnPasteId && (
        <EditConfirmDialog
          onEditText={handleEditText}
          onKeepExisting={handleKeepExisting}
        />
      )}

      <PrivateChatSection />

      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify({
        "@context": "https://schema.org",
        "@type": "WebSite",
        "name": "Txtli",
        "url": "https://txtli.in/",
        "description": "Share text instantly with a simple temporary link. No signup required."
      }) }} />
    </div>
  );
}
