import { useEffect, useRef, useCallback } from 'react';

interface EditConfirmDialogProps {
  onEditText: () => void;
  onKeepExisting: () => void;
}

export function EditConfirmDialog({ onEditText, onKeepExisting }: EditConfirmDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const primaryButtonRef = useRef<HTMLButtonElement>(null);

  // Focus management and keyboard accessibility
  useEffect(() => {
    primaryButtonRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onKeepExisting();
      }
      // Focus trap
      if (e.key === 'Tab' && dialogRef.current) {
        const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length > 0) {
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last?.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first?.focus();
          }
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = originalOverflow;
    };
  }, [onKeepExisting]);

  const handleBackdropClick = useCallback((e: React.MouseEvent) => {
    if (e.target === e.currentTarget) {
      onKeepExisting();
    }
  }, [onKeepExisting]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 animate-in fade-in duration-150"
      onClick={handleBackdropClick}
      role="dialog"
      aria-modal="true"
      aria-labelledby="edit-confirm-title"
      aria-describedby="edit-confirm-description"
    >
      <div
        ref={dialogRef}
        className="bg-white rounded-2xl shadow-xl w-full max-w-md overflow-hidden p-6 animate-in zoom-in-95 duration-150"
      >
        <div className="flex items-start gap-3">
          <div className="h-10 w-10 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
            <svg
              className="h-5 w-5"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
              />
            </svg>
          </div>
          <div className="flex-1">
            <h2
              id="edit-confirm-title"
              className="text-lg font-semibold text-gray-900"
            >
              Edit text or keep existing link?
            </h2>
            <p
              id="edit-confirm-description"
              className="mt-1.5 text-sm text-gray-600 leading-relaxed"
            >
              You previously created a link for this text. You can edit the text and create a brand new link, or keep your existing link.
            </p>
          </div>
        </div>

        <div className="mt-4 rounded-lg bg-slate-50 border border-slate-200/80 p-3 text-xs text-slate-500 leading-normal">
          <span className="font-semibold text-slate-700">Note: </span>
          Editing will create a new paste with its own unique link. Your original link will remain active and completely unchanged.
        </div>

        <div className="mt-6 flex flex-col-reverse sm:flex-row gap-2.5">
          <button
            type="button"
            onClick={onKeepExisting}
            className="btn-secondary w-full sm:flex-1 py-2.5 px-4 text-sm font-medium"
          >
            Keep existing link
          </button>
          <button
            ref={primaryButtonRef}
            type="button"
            onClick={onEditText}
            className="btn-primary w-full sm:flex-1 py-2.5 px-4 text-sm font-medium"
          >
            Edit text / Create new link
          </button>
        </div>
      </div>
    </div>
  );
}
