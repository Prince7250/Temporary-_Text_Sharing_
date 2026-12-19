import { useState, useRef, useEffect } from 'react';
import { decryptAudioBlob } from '../crypto/e2ee';

interface VoiceNotePlayerProps {
  roomId: string;
  voiceNoteId: string;
  durationSeconds?: number;
  sessionToken: string;
  roomKey: CryptoKey;
}

export function VoiceNotePlayer({
  roomId,
  voiceNoteId,
  durationSeconds = 0,
  sessionToken,
  roomKey
}: VoiceNotePlayerProps) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const objectUrlRef = useRef<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  // Load and decrypt audio on first play demand
  const handlePlayToggle = async () => {
    if (audioUrl && audioRef.current) {
      if (isPlaying) {
        audioRef.current.pause();
        setIsPlaying(false);
      } else {
        audioRef.current.play();
        setIsPlaying(true);
      }
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const res = await fetch(`/api/chat/rooms/${encodeURIComponent(roomId)}/voice/${encodeURIComponent(voiceNoteId)}`, {
        headers: {
          'Authorization': `Bearer ${sessionToken}`
        }
      });

      if (!res.ok) {
        throw new Error('Failed to load voice note.');
      }

      const nonce = res.headers.get('X-Audio-Nonce') || '';
      const encryptedBuffer = await res.arrayBuffer();

      const decryptedBuffer = await decryptAudioBlob(encryptedBuffer, nonce, roomKey);
      const audioBlob = new Blob([decryptedBuffer], { type: 'audio/webm' });
      const objectUrl = URL.createObjectURL(audioBlob);

      objectUrlRef.current = objectUrl;
      setAudioUrl(objectUrl);
      setIsLoading(false);

      const audio = new Audio(objectUrl);
      audioRef.current = audio;

      audio.ontimeupdate = () => {
        setCurrentTime(audio.currentTime);
      };

      audio.onended = () => {
        setIsPlaying(false);
        setCurrentTime(0);
      };

      await audio.play();
      setIsPlaying(true);
    } catch (err: any) {
      setIsLoading(false);
      setError(err.message || 'Decryption failed.');
    }
  };

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
      }
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
    };
  }, []);

  const formatSeconds = (sec: number) => {
    const mins = Math.floor(sec / 60);
    const remainder = Math.floor(sec % 60);
    return `${mins}:${remainder.toString().padStart(2, '0')}`;
  };

  return (
    <div className="flex w-full max-w-[280px] items-center gap-3 rounded-full bg-[#eff4f9] px-4 py-2 text-txtli-ink">
      <button
        type="button"
        onClick={handlePlayToggle}
        disabled={isLoading}
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-txtli-blue text-white transition-colors hover:bg-[#1453c8] disabled:opacity-50"
        aria-label={isPlaying ? 'Pause voice note' : 'Play voice note'}
      >
        {isLoading ? (
          <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        ) : isPlaying ? (
          <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
            <rect x="6" y="4" width="4" height="16" />
            <rect x="14" y="4" width="4" height="16" />
          </svg>
        ) : (
          <svg className="w-4 h-4 ml-0.5" fill="currentColor" viewBox="0 0 24 24">
            <polygon points="5,3 19,12 5,21" />
          </svg>
        )}
      </button>

      <div className="flex-1 flex flex-col justify-center">
        <div className="flex items-center justify-between text-[11px] text-slate-500 font-mono">
          <span>{formatSeconds(currentTime)}</span>
          <span>{formatSeconds(durationSeconds)}</span>
        </div>
        <div className="w-full bg-slate-200 h-1.5 rounded-full mt-1 overflow-hidden">
          <div
            className="bg-blue-600 h-full rounded-full transition-all duration-150"
            style={{ width: `${durationSeconds > 0 ? (currentTime / durationSeconds) * 100 : 0}%` }}
          />
        </div>
      </div>

      {error && <span className="text-[10px] text-red-500">{error}</span>}
    </div>
  );
}
