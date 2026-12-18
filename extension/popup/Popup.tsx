import { useState, useEffect, useCallback } from "react";
import { TextEditor } from "../../src/components/TextEditor";
import { ExpirationSelector } from "../../src/components/ExpirationSelector";
import { ViewLimitSelector } from "../../src/components/ViewLimitSelector";
import { PasswordSelector } from "../../src/components/PasswordSelector";
import { CreateButton } from "../../src/components/CreateButton";
import { useCreatePaste } from "../../src/hooks/useCreatePaste";
import { APP_CONFIG, DEFAULT_EXPIRATION, DEFAULT_VIEW_LIMIT, EXPIRATION_OPTIONS, VIEW_LIMIT_OPTIONS } from "../../src/config/app";
import type { ExpirationValue, ViewLimitValue } from "../../src/config/app";
import { formatCharacterCount, formatByteSize } from "../../src/lib/format";
import { useByteSize } from "../../src/hooks/useByteSize";

function isExpirationValue(value: unknown): value is ExpirationValue {
  return EXPIRATION_OPTIONS.some(option => option.value === value);
}

function isViewLimitValue(value: unknown): value is ViewLimitValue {
  return VIEW_LIMIT_OPTIONS.some(option => option.value === value);
}

const APP_URL = import.meta.env.VITE_EXTENSION_API_BASE_URL || "https://temporary--text-sharing.princeagrawal7250.workers.dev";

export function Popup() {
  const [content, setContent] = useState("");
  const [expiration, setExpiration] = useState<ExpirationValue>(DEFAULT_EXPIRATION);
  const [viewLimit, setViewLimit] = useState<ViewLimitValue>(DEFAULT_VIEW_LIMIT);
  const [password, setPassword] = useState("");
  const [passwordEnabled, setPasswordEnabled] = useState(false);
  const [confirmPassword, setConfirmPassword] = useState("");
  const [copied, setCopied] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);

  const { create, loading, error, result, reset } = useCreatePaste();

  useEffect(() => {
    // Load saved preferences
    chrome.storage.local.get(["expiration", "viewLimit"]).then((res) => {
      if (isExpirationValue(res.expiration)) setExpiration(res.expiration);
      if (isViewLimitValue(res.viewLimit)) setViewLimit(res.viewLimit);
    });

    // Load any pending text from context menu
    chrome.storage.session.get(["pendingPasteText"]).then((res) => {
      if (typeof res.pendingPasteText === 'string' && res.pendingPasteText) {
        const text = res.pendingPasteText;
        chrome.storage.session.remove("pendingPasteText");
        if (text.length > APP_CONFIG.maxContentSize || new TextEncoder().encode(text).length > APP_CONFIG.maxContentSize) {
          alert("Text is too large. Maximum size is 1 MB.");
        } else {
          setContent(text);
        }
      }
    });
  }, []);

  const handleExpirationChange = (val: ExpirationValue) => {
    setExpiration(val);
    chrome.storage.local.set({ expiration: val });
  };

  const handleViewLimitChange = (val: ViewLimitValue) => {
    setViewLimit(val);
    chrome.storage.local.set({ viewLimit: val });
  };

  const byteSize = useByteSize(content);
  const isEmpty = content.trim().length === 0;
  const isOverLimit = content.length > APP_CONFIG.maxContentSize || byteSize > APP_CONFIG.maxContentSize;
  const isPasswordInvalid = passwordEnabled && (password.length < 8 || password !== confirmPassword);

  const handleCreate = useCallback(async () => {
    if (isEmpty || isOverLimit || isPasswordInvalid || loading) return;
    await create(content, expiration, passwordEnabled ? password : "", viewLimit);
  }, [isEmpty, isOverLimit, isPasswordInvalid, loading, content, expiration, passwordEnabled, password, viewLimit, create]);

  const handleCopy = async () => {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(`${APP_URL}/${result.id}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      try { console.error("Failed to copy link"); } catch { /* preserve popup state */ }
    }
  };

  const handleOpen = () => {
    if (result) chrome.tabs.create({ url: `${APP_URL}/${result.id}` });
  };

  const handleReset = () => {
    setContent("");
    setPassword("");
    setPasswordEnabled(false);
    setConfirmPassword("");
    setEditorError(null);
    reset();
  };

  if (result) {
    return (
      <div className="w-[380px] p-4 flex flex-col items-center">
        <div className="w-12 h-12 rounded-full bg-green-100 flex items-center justify-center mb-4">
          <svg className="w-6 h-6 text-green-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
        </div>
        <h2 className="text-lg font-bold text-gray-900 mb-1">Link created</h2>
        <p className="text-sm text-slate-500 mb-6 text-center">Your private text is ready to share.</p>

        <div className="w-full bg-gray-50 border border-gray-200 rounded-md p-3 mb-6 overflow-hidden">
          <a href={`${APP_URL}/${result.id}`} target="_blank" rel="noreferrer" className="text-blue-600 font-mono text-sm truncate block">
            {APP_URL}/{result.id}
          </a>
        </div>

        <div className="flex gap-3 w-full mb-6">
          <button onClick={handleCopy} className="flex-1 bg-white border border-gray-300 text-gray-700 py-2 rounded font-medium hover:bg-gray-50 transition-colors">
            {copied ? "Copied!" : "Copy Link"}
          </button>
          <button onClick={handleOpen} className="flex-1 bg-blue-600 text-white py-2 rounded font-medium hover:bg-blue-700 transition-colors">
            Open Link
          </button>
        </div>

        <div className="text-xs text-slate-400 space-y-1 text-center mb-4">
          <p>View limit: {viewLimit === null ? "Unlimited" : viewLimit === 1 ? "Burn after reading" : `${viewLimit} views`}</p>
          <p>Expires: {expiration}</p>
        </div>

        <button onClick={handleReset} className="text-sm text-blue-600 hover:underline">
          Create another
        </button>
      </div>
    );
  }

  return (
    <div className="w-[380px] flex flex-col p-4 pb-2 h-full min-h-[500px]">
      <div className="flex items-center gap-2 mb-4 border-b pb-3 border-gray-100">
        <svg className="w-5 h-5 text-blue-600" viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm-1 2.5L18.5 9H13V4.5zM6 20V4h5v6h6v10H6z"/></svg>
        <div>
          <h1 className="font-bold text-gray-900 leading-tight">Txtli</h1>
          <p className="text-xs text-slate-500 leading-tight">share text privately</p>
        </div>
      </div>

      <div className="flex-1 flex flex-col min-h-0">
        <div className="flex-1 min-h-[200px]">
          <TextEditor value={content} onChange={setContent} disabled={loading} onSubmit={handleCreate} onError={setEditorError} />
        </div>
        <div className="flex justify-between text-xs text-slate-400 mt-1 mb-4">
          <span>{formatCharacterCount(content.length)}</span>
          <span className={isOverLimit ? "text-red-500" : ""}>{formatByteSize(byteSize)}</span>
        </div>

        <div className="space-y-3">
          <div className="flex gap-2">
            <div className="flex-1 min-w-0">
              <ExpirationSelector value={expiration} onChange={handleExpirationChange} disabled={loading} />
            </div>
            <div className="flex-1 min-w-0">
              <ViewLimitSelector value={viewLimit} onChange={handleViewLimitChange} disabled={loading} />
            </div>
          </div>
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

        {(error || isOverLimit || editorError) && (
          <div className="text-xs text-red-600 bg-red-50 border border-red-100 p-2 rounded mt-3">
            {editorError || (isOverLimit ? "Text is too large. Maximum size is 1 MB." : error)}
          </div>
        )}

        <div className="mt-4 pb-2">
          <CreateButton onClick={handleCreate} disabled={isEmpty || isOverLimit || isPasswordInvalid} loading={loading} />
        </div>
      </div>
    </div>
  );
}
