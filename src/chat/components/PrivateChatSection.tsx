import { useState, useEffect } from 'react';
import { CreateRoomModal } from './CreateRoomModal';

export function PrivateChatSection() {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/chat/capability', { signal: controller.signal, cache: 'no-store' })
      .then(async response => response.ok && (await response.json()).enabled === true)
      .then(value => { if (!controller.signal.aborted) setEnabled(value); })
      .catch(() => {});
    return () => controller.abort();
  }, []);
  if (!enabled) return null;

  return (
    <div className="mt-12 pt-8 border-t border-slate-200">
      <div className="bg-gradient-to-r from-slate-50 to-blue-50/40 border border-slate-200 rounded-xl p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-5">
        <div>
          <div className="flex items-center gap-2 mb-1.5">
            <span className="w-2 h-2 rounded-full bg-blue-600 animate-pulse" />
            <h3 className="text-base font-bold text-slate-900 tracking-tight">
              Temporary Private Chat
            </h3>
            <span className="badge bg-blue-50 text-blue-700 ring-blue-600/20 text-[10px]">
              E2EE & Voice
            </span>
          </div>
          <p className="text-xs text-slate-600 max-w-xl leading-relaxed">
            Create an ephemeral, password-locked chat room for real-time messaging and voice notes.
            Room access ends at expiry. Encrypted records are removed during cleanup.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setIsModalOpen(true)}
          className="btn-primary py-2 px-4 text-xs font-semibold whitespace-nowrap self-start sm:self-center shadow-sm"
        >
          Create Room
        </button>
      </div>

      <CreateRoomModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
      />
    </div>
  );
}
