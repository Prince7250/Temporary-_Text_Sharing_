interface CreateButtonProps {
  onClick: () => void;
  loading: boolean;
  disabled: boolean;
}

export function CreateButton({ onClick, loading, disabled }: CreateButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || loading}
      className="inline-flex w-full sm:w-[160px] h-[48px] items-center justify-center gap-2 rounded-[6px] bg-[#2563eb] px-4 text-[16px] font-bold text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50 transition-colors"
    >
      {loading ? (
        <>
          <svg
            className="h-4 w-4 animate-spin"
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          Creating...
        </>
      ) : (
        <>
          <span>Create Link</span>
          <svg className="w-[24px] h-[24px] shrink-0 ml-1 opacity-80" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="9 10 4 15 9 20" />
            <path d="M20 4v7a4 4 0 01-4 4H4" />
          </svg>
        </>
      )}
    </button>
  );
}
