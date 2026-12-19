import { useState, useEffect, useRef, useCallback } from 'react';
import QRCode from 'qrcode';
import { useClipboard } from '../hooks/useClipboard';
import { trackEvent } from '../lib/analytics';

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
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Generate composite high-resolution QR code
  useEffect(() => {
    let isMounted = true;

    const generateCompositeQr = async () => {
      try {
        const size = 1024;
        const canvas = document.createElement('canvas');
        
        // Generate standard square modules (100% reliable) with generous quiet zone
        await QRCode.toCanvas(canvas, url, {
          width: size,
          margin: 4, 
          color: { dark: '#000000', light: '#ffffff' },
          errorCorrectionLevel: 'H',
        });

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const img = new Image();
        img.src = '/logo.png';
        
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
        });

        if (!isMounted) return;

        const center = size / 2;
        // 22% diameter for the background circle (safe for H level, well under 30%)
        const bgRadius = size * 0.11; 
        // 16% width for the logo (centered inside the background)
        const logoSize = size * 0.16; 

        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(center, center, bgRadius, 0, Math.PI * 2);
        ctx.fill();

        const logoPos = center - (logoSize / 2);
        ctx.drawImage(img, logoPos, logoPos, logoSize, logoSize);

        setDataUrl(canvas.toDataURL('image/png', 1.0));
        trackEvent('qr_generated');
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
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current();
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
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, []);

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
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#0b1f4d]/60 p-4"
      onClick={handleBackdropClick}
      role="dialog"
      aria-modal="true"
      aria-label="QR Code"
    >
      <div
        ref={dialogRef}
        className="bg-white rounded-2xl border border-txtli-border shadow-xl w-full max-w-sm overflow-hidden"
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
          <h2 className="text-lg font-semibold text-txtli-ink">Share with a QR code</h2>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            className="flex min-h-11 min-w-11 items-center justify-center rounded-md p-1 text-gray-400 hover:text-gray-600 hover:bg-gray-100 focus:outline-none focus:ring-2 focus:ring-blue-500 transition-colors"
            aria-label="Close"
          >
            <svg className="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="px-5 py-6 flex flex-col items-center gap-5">
          {dataUrl ? (
            <div className="bg-white p-3 rounded-2xl border border-gray-100 shadow-sm">
              <img
                src={dataUrl}
                alt={`QR code linking to ${url}`}
                className="w-52 h-52 object-contain"
              />
            </div>
          ) : (
            <div className="w-56 h-56 flex items-center justify-center bg-gray-50 rounded-2xl border border-gray-100">
              <svg className="h-8 w-8 animate-spin text-gray-400" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
            </div>
          )}

          <div className="flex flex-col items-center gap-2 w-full">
            <p className="text-[13px] font-medium text-gray-500">
              Scan to open this link
            </p>
            <code className="text-xs text-gray-600 bg-gray-50 rounded-md px-3 py-2 max-w-full truncate block border border-gray-200" title={url}>
              {url}
            </code>
          </div>
        </div>

        <div className="px-5 py-4 border-t border-gray-100 flex flex-col sm:flex-row gap-2">
          <button
            type="button"
            onClick={handleDownload}
            disabled={!dataUrl}
            className="btn-primary min-h-11 flex-1 gap-2 px-4 py-2 text-sm"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
            </svg>
            Download
          </button>
          <button
            type="button"
            onClick={() => copy(url)}
            className="btn-secondary min-h-11 flex-1 gap-2 px-4 py-2 text-sm"
          >
            {copied ? 'Copied!' : 'Copy Link'}
          </button>
        </div>
      </div>
    </div>
  );
}
