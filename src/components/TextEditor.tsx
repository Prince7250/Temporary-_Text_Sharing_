import { APP_CONFIG } from '../config/app';
import { formatCharacterCount, formatByteSize } from '../lib/format';

interface TextEditorProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}

export function TextEditor({ value, onChange, disabled }: TextEditorProps) {
  return (
    <textarea
      id="paste-editor"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
      placeholder="Write or paste your text here..."
      className="flex-1 w-full h-full resize-none bg-transparent px-4 py-4 sm:px-6 sm:py-6 font-mono text-base text-gray-900 placeholder:text-gray-400 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 leading-relaxed"
      autoFocus
      spellCheck={false}
      aria-label="Text content"
    />
  );
}
