interface VoiceNoteRecorderProps {
  isRecording: boolean;
  durationSeconds: number;
  onStart: () => void;
  onStop: () => void;
  onCancel: () => void;
  disabled?: boolean;
}

export function VoiceNoteRecorder({
  isRecording,
  durationSeconds,
  onStart,
  onStop,
  onCancel,
  disabled
}: VoiceNoteRecorderProps) {
  const formatSeconds = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const remainder = Math.floor(sec % 60);
    return `${mins}:${remainder.toString().padStart(2, '0')}`;
  };

  if (isRecording) {
    return (
      <div className="flex items-center gap-3 bg-red-50 border border-red-200 rounded-full px-4 py-1.5 animate-pulse">
        <div className="w-2.5 h-2.5 rounded-full bg-red-600 animate-ping" />
        <span className="text-xs font-mono font-semibold text-red-700">
          Recording {formatSeconds(durationSeconds)} / 1:00
        </span>

        <button
          type="button"
          onClick={onCancel}
          className="text-slate-400 hover:text-slate-600 p-1 text-xs"
          title="Cancel recording"
        >
          Cancel
        </button>

        <button
          type="button"
          onClick={onStop}
          className="bg-red-600 hover:bg-red-700 text-white rounded-full p-1.5 transition-colors"
          title="Send voice note"
        >
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
          </svg>
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onStart}
      disabled={disabled}
      className="p-2 text-slate-500 hover:text-blue-600 hover:bg-slate-100 rounded-full transition-colors disabled:opacity-50"
      title="Record voice note (max 60s)"
      aria-label="Record voice note"
    >
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={1.75}
          d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
        />
      </svg>
    </button>
  );
}
