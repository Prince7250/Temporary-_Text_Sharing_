import { useState, useRef, useCallback, useEffect } from 'react';

export interface AudioRecordingResult {
  blob: Blob;
  durationSeconds: number;
}

export function useAudioRecorder() {
  const [isRecording, setIsRecording] = useState(false);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<any>(null);
  const startTimeRef = useRef<number>(0);
  const resolvePromiseRef = useRef<((value: AudioRecordingResult | null) => void) | null>(null);

  const cleanupStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(track => track.stop());
      streamRef.current = null;
    }
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const stopRecording = useCallback((): Promise<AudioRecordingResult | null> => {
    return new Promise((resolve) => {
      if (!mediaRecorderRef.current || mediaRecorderRef.current.state === 'inactive') {
        cleanupStream();
        setIsRecording(false);
        resolve(null);
        return;
      }

      resolvePromiseRef.current = resolve;
      mediaRecorderRef.current.stop();
      cleanupStream();
      setIsRecording(false);
    });
  }, [cleanupStream]);

  const startRecording = useCallback(async (): Promise<boolean> => {
    setError(null);
    chunksRef.current = [];
    setDurationSeconds(0);

    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Audio recording is not supported in this browser.');
      }

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : (MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '');

      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;

      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          chunksRef.current.push(e.data);
        }
      };

      recorder.onstop = () => {
        const finalDuration = Math.max(1, Math.round((Date.now() - startTimeRef.current) / 1000));
        const finalBlob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        chunksRef.current = [];

        if (resolvePromiseRef.current) {
          resolvePromiseRef.current({ blob: finalBlob, durationSeconds: Math.min(60, finalDuration) });
          resolvePromiseRef.current = null;
        }
      };

      recorder.start(250); // Slice every 250ms
      startTimeRef.current = Date.now();
      setIsRecording(true);

      // Start 60-second countdown / ticker
      timerRef.current = setInterval(() => {
        const elapsed = Math.round((Date.now() - startTimeRef.current) / 1000);
        setDurationSeconds(elapsed);

        if (elapsed >= 60) {
          // Hard 60-second ceiling reached: auto-stop
          stopRecording();
        }
      }, 500);

      return true;
    } catch (err: any) {
      cleanupStream();
      setIsRecording(false);
      const msg = err.name === 'NotAllowedError'
        ? 'Microphone permission denied.'
        : (err.message || 'Failed to start microphone.');
      setError(msg);
      return false;
    }
  }, [cleanupStream, stopRecording]);

  const cancelRecording = useCallback(() => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      resolvePromiseRef.current = null; // Do not resolve with result
      mediaRecorderRef.current.stop();
    }
    cleanupStream();
    setIsRecording(false);
    setDurationSeconds(0);
    chunksRef.current = [];
  }, [cleanupStream]);

  useEffect(() => {
    return () => {
      cleanupStream();
    };
  }, [cleanupStream]);

  return {
    isRecording,
    durationSeconds,
    error,
    startRecording,
    stopRecording,
    cancelRecording
  };
}
