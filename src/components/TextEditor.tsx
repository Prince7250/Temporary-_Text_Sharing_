interface TextEditorProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  onSubmit?: () => void;
}

export function TextEditor({ value, onChange, disabled, onSubmit }: TextEditorProps) {
  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      onSubmit?.();
    }
  };

  return (
    <div>
      <label htmlFor="paste-editor" className="sr-only">
        Text content
      </label>
      <textarea
        id="paste-editor"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        disabled={disabled}
        placeholder="Paste your text here..."
        className="block w-full rounded-[6px] border border-[#d9dee7] bg-white pt-[18px] pb-[18px] px-[20px] font-mono text-[16px] leading-[1.6] text-gray-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:cursor-not-allowed disabled:bg-gray-50 transition-colors resize-y h-[320px] sm:h-[380px] align-top text-left"
        autoFocus
        spellCheck={false}
        aria-describedby="editor-info"
      />
    </div>
  );
}

