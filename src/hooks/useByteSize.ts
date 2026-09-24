import { useState, useEffect } from 'react';

export function useByteSize(content: string): number {
  const [byteSize, setByteSize] = useState(() => new TextEncoder().encode(content).length);

  useEffect(() => {
    // For small text, update immediately to keep UI highly responsive
    if (content.length < 50000) {
      setByteSize(new TextEncoder().encode(content).length);
      return;
    }

    // For large text, debounce the expensive UTF-8 conversion
    const timer = setTimeout(() => {
      setByteSize(new TextEncoder().encode(content).length);
    }, 250);

    return () => clearTimeout(timer);
  }, [content]);

  return byteSize;
}
