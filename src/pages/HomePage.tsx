import { useState, useCallback, useEffect, useRef, lazy, Suspense } from 'react';
import { useNavigate, useLocation, useNavigationType } from 'react-router-dom';
import { useSEO } from '../hooks/useSEO';
import { trackEvent } from '../lib/analytics';
import { TextEditor } from '../components/TextEditor';
import { ExpirationSelector } from '../components/ExpirationSelector';
import { ViewLimitSelector } from '../components/ViewLimitSelector';
import { PasswordSelector } from '../components/PasswordSelector';
import { ResultCard } from '../components/ResultCard';
import { EditConfirmDialog } from '../components/EditConfirmDialog';
import { useCreatePaste } from '../hooks/useCreatePaste';
import { APP_CONFIG, DEFAULT_EXPIRATION, DEFAULT_VIEW_LIMIT } from '../config/app';
import type { ExpirationValue, ViewLimitValue } from '../config/app';
import { formatCharacterCount, formatByteSize } from '../lib/format';
import { creatorStore } from '../lib/creatorStore';
import { useByteSize } from '../hooks/useByteSize';

const QrModal = lazy(() => import('../components/QrModal').then(m => ({ default: m.QrModal })));

export function HomePage() {
  useSEO({
    title: 'Temporary Text — Txtli',
    exactTitle: true,
    canonicalPath: '/app/text'
  });

  const navigate = useNavigate();
  const location = useLocation();
  const navType = useNavigationType();

  const isCreatorRoute = location.pathname !== '/app/text';
  const shouldRestoreDraft = location.pathname === '/app/text' && navType === 'POP';
  const activeState = (isCreatorRoute || shouldRestoreDraft) ? creatorStore.get() : null;

  // Track if the creator navigated back to the editor after creating a paste.
  const returningCreatedPasteId = (location.pathname === '/app/text' && navType === 'POP' && activeState?.id) ? activeState.id : null;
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
    if (location.pathname === '/app/text' && navType === 'POP' && activeState?.id) {
      setPendingReturnPasteId(activeState.id);
    } else if (location.pathname !== '/app/text') {
      setPendingReturnPasteId(null);
    }
  }, [location.pathname, navType, activeState?.id]);

  // Sync draft to store so it survives navigations to other pages (like /faq),
  // but only when not currently presenting a back-button confirmation for an existing paste
  useEffect(() => {
    if (!isCreated && location.pathname === '/app/text' && !pendingReturnPasteId) {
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
    if (location.pathname === '/app/text') {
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
    navigate('/app/text');
  }, [navigate]);

  const handleContentChange = useCallback((value: string) => {
    setContent(value);
  }, []);

  return (
    <div className="web-text-workspace space-y-[26px]">
      <header className="flex items-center gap-4">
        <span className="flex h-[62px] w-[62px] shrink-0 items-center justify-center rounded-2xl bg-txtli-active">
          <img src="/figma-ui/text-page.svg" alt="" className="h-[30px] w-[30px]" />
        </span>
        <div>
          <h1 className="text-[clamp(2rem,4vw,2.5rem)] font-bold leading-tight tracking-[-0.04em] text-txtli-ink">Temporary Text</h1>
          <p className="mt-1 text-[15px] leading-[23px] text-txtli-muted">Text is stored in the cloud until it expires or is deleted after reading. No account needed.</p>
        </div>
      </header>

      <section className="workspace-card p-5 sm:p-6" aria-label="Create a temporary text link">
        <label htmlFor="paste-editor" className="mb-2.5 block text-sm font-semibold text-txtli-ink">Message</label>
        <TextEditor
          value={content}
          onChange={handleContentChange}
          disabled={loading || isCreated || !!pendingReturnPasteId}
          onSubmit={handleCreate}
          onError={setEditorError}
        />
        <div id="editor-info" className="mt-2 flex items-center justify-between gap-3 text-xs text-[#546883]">
          <span>{formatCharacterCount(content.length)}</span>
          <span className={isOverLimit ? 'font-medium text-red-600' : ''}>{formatByteSize(byteSize)}{isOverLimit && ` — exceeds ${formatByteSize(APP_CONFIG.maxContentSize)} limit`}</span>
        </div>

        {!isCreated && (
          <>
            <div className="web-text-options mt-5 flex flex-wrap items-start gap-x-6 gap-y-4 xl:items-center">
              <ExpirationSelector value={expiration} onChange={setExpiration} disabled={loading} />
              <PasswordSelector
                password={password}
                onChange={setPassword}
                enabled={passwordEnabled}
                onEnabledChange={setPasswordEnabled}
                confirmation={confirmPassword}
                onConfirmationChange={setConfirmPassword}
                disabled={loading}
              />
              <label className="inline-flex min-h-[38px] cursor-pointer items-center gap-2 text-sm font-medium text-txtli-ink">
                <input type="checkbox" className="form-checkbox" checked={viewLimit === 1} onChange={event => setViewLimit(event.target.checked ? 1 : null)} disabled={loading} />
                <span>Burn after reading <span className="block text-xs font-normal text-txtli-muted">(One-time view)</span></span>
              </label>
              <button type="button" onClick={handleCreate} disabled={isEmpty || isOverLimit || isPasswordInvalid || loading} className="pill-button ml-auto disabled:cursor-not-allowed disabled:opacity-50">
                {loading ? 'Creating...' : 'Create Share Link'} <img src="/figma-ui/arrow-right.svg" alt="" />
              </button>
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-txtli-border pt-4">
              <ViewLimitSelector value={viewLimit} onChange={setViewLimit} disabled={loading} />
              <p className="text-xs text-txtli-muted">By creating a link, you agree to our <a href="/terms" className="inline-flex min-h-6 items-center font-medium text-txtli-blue hover:underline">Terms of Service</a>. <span className="hidden sm:inline">Ctrl+Enter to create.</span></p>
            </div>
          </>
        )}
      </section>

      {(error || isOverLimit || editorError) && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3" role="alert">
          <p className="text-sm text-red-700">
            {editorError || (isOverLimit ? "Text is too large. Maximum size is 1 MB." : error)}
          </p>
        </div>
      )}

      {result && (
        <div>
          <ResultCard
            id={result.id}
            expiresAt={result.expiresAt}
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
