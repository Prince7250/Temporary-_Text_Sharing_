import { useState, useRef, useEffect, useCallback } from 'react';
import { APP_CONFIG } from '../config/app';

interface TextEditorProps {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  onSubmit?: () => void;
  onError?: (msg: string | null) => void;
}

export function TextEditor({ value, onChange, disabled, onSubmit, onError }: TextEditorProps) {
  const [localValue, setLocalValue] = useState(value);
  const [localByteSize, setLocalByteSize] = useState(() => new TextEncoder().encode(value).length);
  
  const lastPropValue = useRef(value);
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (value !== lastPropValue.current) {
      lastPropValue.current = value;
      setLocalValue(value);
      setLocalByteSize(new TextEncoder().encode(value).length);
    }
  }, [value]);

  const pushChange = useCallback((val: string) => {
    lastPropValue.current = val;
    onChange(val);
  }, [onChange]);

  const handleChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    
    const newByteSize = new TextEncoder().encode(val).length;

    if (newByteSize > APP_CONFIG.maxContentSize) {
      onError?.("Text is too large. Maximum size is 1 MB.");
      return;
    }
    
    if (newByteSize <= APP_CONFIG.maxContentSize) {
      onError?.(null);
    }

    setLocalByteSize(newByteSize);
    setLocalValue(val);

    if (newByteSize === APP_CONFIG.maxContentSize) {
      textareaRef.current?.blur();
    }

    if (debounceTimer.current) {
      clearTimeout(debounceTimer.current);
    }

    const delay = val.length > 100000 ? 500 : 50;
    debounceTimer.current = setTimeout(() => {
      pushChange(val);
    }, delay);
  };

  const flush = () => {
    if (debounceTimer.current) clearTimeout(debounceTimer.current);
    pushChange(localValue);
  };

  const handleBlur = () => flush();

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      flush();
      setTimeout(() => onSubmit?.(), 0);
      return;
    }

    if (localByteSize >= APP_CONFIG.maxContentSize) {
      if (e.key === 'Backspace' || e.key === 'Delete' || (e.ctrlKey && e.key === 'x')) {
        const target = e.target as HTMLTextAreaElement;
        target.readOnly = false;
        return;
      }

      const allowedKeys = [
        'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
        'Home', 'End', 'PageUp', 'PageDown', 'Shift', 'Control', 'Alt', 'Meta', 'Tab',
        'Escape', 'CapsLock', 'ContextMenu'
      ];
      if (allowedKeys.includes(e.key)) return;
      
      if (e.ctrlKey || e.metaKey) {
        const key = e.key.toLowerCase();
        if (key === 'a' || key === 'c' || key === 'z') return;
      }

      const target = e.target as HTMLTextAreaElement;
      if (target.selectionStart !== target.selectionEnd) {
         target.readOnly = false;
         return;
      }

      e.preventDefault();
      onError?.("Text is too large. Maximum size is 1 MB.");
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (e.clipboardData.files.length > 0) {
      e.preventDefault();
      onError?.('Txtli supports text only.');
      return;
    }

    const pastedText = e.clipboardData.getData('text');
    if (pastedText) {
      const target = e.target as HTMLTextAreaElement;
      
      let replacedBytes = 0;
      if (target.selectionStart !== target.selectionEnd) {
        const replacedText = localValue.substring(target.selectionStart, target.selectionEnd);
        replacedBytes = new TextEncoder().encode(replacedText).length;
      }

      const addedBytes = new TextEncoder().encode(pastedText).length;
      const resultingSize = localByteSize - replacedBytes + addedBytes;
      
      if (resultingSize > APP_CONFIG.maxContentSize) {
        e.preventDefault();
        onError?.('Text is too large. Maximum size is 1 MB.');
        return;
      }
      
      onError?.(null);
      target.readOnly = false;
      
      if (resultingSize === APP_CONFIG.maxContentSize) {
        setTimeout(() => target.blur(), 0);
      }
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLTextAreaElement>) => {
    const droppedText = e.dataTransfer.getData('text');
    if (droppedText) {
       const target = e.target as HTMLTextAreaElement;
       
       let replacedBytes = 0;
       if (target.selectionStart !== target.selectionEnd) {
         const replacedText = localValue.substring(target.selectionStart, target.selectionEnd);
         replacedBytes = new TextEncoder().encode(replacedText).length;
       }

       const addedBytes = new TextEncoder().encode(droppedText).length;
       const resultingSize = localByteSize - replacedBytes + addedBytes;

       if (resultingSize > APP_CONFIG.maxContentSize) {
         e.preventDefault();
         onError?.('Text is too large. Maximum size is 1 MB.');
       } else {
         onError?.(null);
         target.readOnly = false;
         
         if (resultingSize === APP_CONFIG.maxContentSize) {
           setTimeout(() => target.blur(), 0);
         }
       }
    } else {
       e.preventDefault();
       onError?.('Txtli supports text only.');
    }
  };

  return (
    <div>
      <label htmlFor="paste-editor" className="sr-only">
        Text content
      </label>
      <textarea
        ref={textareaRef}
        id="paste-editor"
        value={localValue}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
        onDrop={handleDrop}
        onBlur={handleBlur}
        disabled={disabled}
        readOnly={localByteSize >= APP_CONFIG.maxContentSize}
        placeholder="Paste or type your message, note, or code snippet here..."
        className="block w-full rounded-[6px] border border-[#d9dee7] bg-white pt-[18px] pb-[18px] px-[20px] font-mono text-[16px] leading-[1.6] text-gray-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:cursor-not-allowed disabled:bg-gray-50 transition-colors resize-y h-[320px] sm:h-[380px] align-top text-left"
        autoFocus
        spellCheck={false}
        aria-describedby="editor-info"
      />
    </div>
  );
}
