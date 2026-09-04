interface TextEditorProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

export function TextEditor({ value, onChange, disabled }: TextEditorProps) {
  return (
    <div>
      <label htmlFor="paste-editor" className="sr-only">
        Text content
      </label>
      <textarea
        id="paste-editor"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        placeholder="Write or paste your text here..."
        className="block w-full rounded-lg border border-gray-300 bg-white px-5 py-4 font-mono text-sm text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20 disabled:cursor-not-allowed disabled:bg-gray-50 disabled:opacity-60 transition-colors resize-y leading-relaxed min-h-[300px] sm:min-h-[360px] lg:min-h-[420px]"
        autoFocus
        spellCheck={false}
        aria-describedby="editor-info"
      />
    </div>
  );
}
