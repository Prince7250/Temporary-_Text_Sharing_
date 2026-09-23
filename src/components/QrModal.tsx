import { useState, useEffect, useRef, useCallback } from 'react';
import QRCode from 'qrcode';
import { useClipboard } from '../hooks/useClipboard';

interface QrModalProps {
  url: string;
  pasteId: string;
  onClose: () => void;
}

export function QrModal({ url, pasteId, onClose }: QrModalProps) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const { copied, copy } = useClipboard();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  // Generate QR code with centered logo as data URL
  useEffect(() => {
    let isMounted = true;

    const generateCompositeQr = async () => {
      try {
        const canvas = document.createElement('canvas');
        await QRCode.toCanvas(canvas, url, {
          width: 280,
          margin: 2,
          color: { dark: '#000000', light: '#ffffff' },
          errorCorrectionLevel: 'H',
        });

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        // Load the official Txtli logo
        const img = new Image();
        img.src = '/logo.png';
        
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
        });

        if (!isMounted) return;

        const size = 280;
        const bgSize = 64; // ~23% of QR width, very safe for H-level error correction
        const logoSize = 44; // smaller than background for quiet zone

        const bgX = (size - bgSize) / 2;
        const bgY = (size - bgSize) / 2;
        const logoX = (size - logoSize) / 2;
        const logoY = (size - logoSize) / 2;
        
        // Draw white rounded background
        ctx.fillStyle = '#ffffff';
        const radius = 8;
        ctx.beginPath();
        ctx.moveTo(bgX + radius, bgY);
        ctx.lineTo(bgX + bgSize - radius, bgY);
        ctx.quadraticCurveTo(bgX + bgSize, bgY, bgX + bgSize, bgY + radius);
        ctx.lineTo(bgX + bgSize, bgY + bgSize - radius);
        ctx.quadraticCurveTo(bgX + bgSize, bgY + bgSize, bgX + bgSize - radius, bgY + bgSize);
        ctx.lineTo(bgX + radius, bgY + bgSize);
        ctx.quadraticCurveTo(bgX, bgY + bgSize, bgX, bgY + bgSize - radius);
        ctx.lineTo(bgX, bgY + radius);
        ctx.quadraticCurveTo(bgX, bgY, bgX + radius, bgY);
        ctx.closePath();
        ctx.fill();

        // Draw the logo centered on the background
        ctx.drawImage(img, logoX, logoY, logoSize, logoSize);

        setDataUrl(canvas.toDataURL('image/png'));
      } catch (err) {
        console.error('QR generation failed:', err);
      }
    };

    generateCompositeQr();

    return () => {
      isMounted = false;
    };
  }, [url]);

  // Focus trap and escape key
  useEffect(() => {
    closeButtonRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
      // Basic focus trap
      if (e.key === 'Tab' && dialogRef.current) {
        const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        );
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
    };

    document.addEventListener('keydown', handleKeyDown);
    document.body.style.overflow = 'hidden';

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = '';
    };
  }, [onClose]);

  const handleBackdropClick = useCallback((e: React.MouseEvent) => {
    if (e.target === e.currentTarget) onClose();
  }, [onClose]);

  const handleDownload = useCallback(() => {
    if (!dataUrl) return;
    const link = document.createElement('a');
    link.href = dataUrl;
    link.download = `txtli-qr-${pasteId}.png`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }, [dataUrl, pasteId]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={handleBackdropClick}
      role="dialog"
      aria-modal="true"
      aria-label="QR Code"
    >
      <div
        ref={dialogRef}
        className="bg-white rounded-xl shadow-xl w-full max-w-sm overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
          <h2 className="text-lg font-semibold text-gray-900">QR Code</h2>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-gray-400 hover:text-gray-600 hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors"
            aria-label="Close"
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Content */}
        <div className="px-5 py-6 flex flex-col items-center gap-4">
          {dataUrl ? (
            <img
              src={dataUrl}
              alt={`QR code linking to ${url}`}
              className="w-56 h-56 rounded border border-gray-100"
            />
          ) : (
            <div className="w-56 h-56 flex items-center justify-center bg-gray-50 rounded border border-gray-100">
              <svg className="h-8 w-8 animate-spin text-gray-400" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
            </div>
          )}

          <p className="text-sm text-gray-500 text-center">
            Scan this QR code to open the shared text.
          </p>

          <code className="text-xs text-gray-600 bg-gray-50 rounded-md px-3 py-1.5 max-w-full truncate block border border-gray-200" title={url}>
            {url}
          </code>
        </div>

        {/* Actions */}
        <div className="px-5 py-4 border-t border-gray-100 flex flex-col sm:flex-row gap-2">
          <button
            type="button"
            onClick={handleDownload}
            disabled={!dataUrl}
            className="btn-primary flex-1 gap-2 px-4 py-2 text-sm"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
            </svg>
            Download
          </button>
          <button
            type="button"
            onClick={() => copy(url)}
            className="btn-secondary flex-1 gap-2 px-4 py-2 text-sm"
          >
            {copied ? 'Copied!' : 'Copy Link'}
          </button>
        </div>
      </div>
    </div>
  );
}
