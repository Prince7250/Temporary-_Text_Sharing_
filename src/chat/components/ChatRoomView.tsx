import { useState, useRef, useEffect } from 'react';
import { useChatRoom } from '../hooks/useChatRoom';
import { useAudioRecorder } from '../hooks/useAudioRecorder';
import { VoiceNoteRecorder } from './VoiceNoteRecorder';
import { VoiceNotePlayer } from './VoiceNotePlayer';

interface ChatRoomViewProps {
  session: {
    roomId: string;
    participantId: string;
    sessionToken: string;
    role: 'CREATOR' | 'GUEST';
    displayName: string;
    roomKey: CryptoKey;
    keyEpoch?: number;
    previousKeys?: Record<number, CryptoKey>;
    ecdhPrivateKey?: CryptoKey;
    expiresAt?: string;
  };
  onLeave: () => void;
}

export function ChatRoomView({ session, onLeave }: ChatRoomViewProps) {
  const [inputText, setInputText] = useState('');
  const [showDrawer, setShowDrawer] = useState(false);
  const [countdownText, setCountdownText] = useState('');
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  const {
    connectionStatus, rotationPending, epochKeys,
    messages,
    participants,
    pendingRequests,
    error,
    sendMessage,
    sendVoiceNote,
    resolveJoinRequest,
    ejectParticipant,
    endRoom
  } = useChatRoom({
    roomId: session.roomId,
    participantId: session.participantId,
    sessionToken: session.sessionToken,
    role: session.role,
    initialRoomKey: session.roomKey, initialEpoch: session.keyEpoch, previousKeys: session.previousKeys,
    ecdhPrivateKey: session.ecdhPrivateKey,
    onRoomTerminated: onLeave
  });

  const {
    isRecording,
    durationSeconds,
    startRecording,
    stopRecording,
    cancelRecording
  } = useAudioRecorder();

  // Creator countdown timer (strictly for creator; hidden from guests)
  useEffect(() => {
    if (session.role !== 'CREATOR' || !session.expiresAt) return;

    const targetMs = new Date(session.expiresAt).getTime();
    const updateCountdown = () => {
      const remainingMs = targetMs - Date.now();
      if (remainingMs <= 0) {
        setCountdownText('Expired');
        return;
      }
      const totalSec = Math.floor(remainingMs / 1000);
      const mins = Math.floor(totalSec / 60);
      const secs = totalSec % 60;
      setCountdownText(`${mins}:${secs.toString().padStart(2, '0')}`);
    };

    updateCountdown();
    const interval = setInterval(updateCountdown, 1000);
    return () => clearInterval(interval);
  }, [session.role, session.expiresAt]);

  // Auto-scroll on new messages
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const handleSendText = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!inputText.trim()) return;

    const textToSend = inputText.trim();
    if (await sendMessage(textToSend)) setInputText('');
  };

  const handleStopAndSendAudio = async () => {
    const audioResult = await stopRecording();
    if (audioResult) {
      await sendVoiceNote(audioResult.blob, audioResult.durationSeconds);
    }
  };

  return (
    <div className="flex flex-col h-[calc(100vh-160px)] max-w-4xl mx-auto my-4 bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden relative">
      {/* Top Header */}
      <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 bg-slate-50">
        <div className="flex items-center gap-3">
          <div className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" />
          <div>
            <div className="flex items-center gap-2">
              <span className="font-bold text-sm text-slate-900 font-mono">#{session.roomId}</span>
              <span className="text-[10px] bg-slate-200 text-slate-700 px-2 py-0.5 rounded-full font-medium">
                {session.role}
              </span>
            </div>
            <div className="text-[11px] text-slate-500">
              {participants.length} online
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {/* Creator Countdown strictly visible to creator */}
          {session.role === 'CREATOR' && countdownText && (
            <div className="flex items-center gap-1.5 bg-amber-50 border border-amber-200 text-amber-800 px-2.5 py-1 rounded-md text-xs font-mono font-medium">
              <svg className="w-3.5 h-3.5 text-amber-600" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <span>{countdownText}</span>
            </div>
          )}

          <button
            type="button"
            onClick={() => setShowDrawer(!showDrawer)}
            className="p-1.5 text-slate-500 hover:text-slate-800 rounded hover:bg-slate-200 transition-colors"
            title="View participants"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.75} d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z" />
            </svg>
          </button>

          {session.role === 'CREATOR' ? (
            <button
              type="button"
              onClick={endRoom}
              className="text-xs bg-red-50 text-red-700 hover:bg-red-100 border border-red-200 px-2.5 py-1 rounded font-medium transition-colors"
            >
              End Room
            </button>
          ) : (
            <button
              type="button"
              onClick={onLeave}
              className="text-xs text-slate-500 hover:text-slate-800 px-2 py-1"
            >
              Leave
            </button>
          )}
        </div>
      </div>

      {/* Pending Approval Requests Banner (Creator Only) */}
      {session.role === 'CREATOR' && pendingRequests.length > 0 && (
        <div className="bg-blue-50 border-b border-blue-200 px-4 py-2 space-y-2">
          {pendingRequests.map(req => (
            <div key={req.requestId} className="flex items-center justify-between text-xs">
              <span className="text-blue-900 font-medium">
                Join request from <span className="font-bold">{req.displayName}</span>
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => resolveJoinRequest(req.requestId, 'APPROVE')}
                  className="bg-blue-600 hover:bg-blue-700 text-white px-2 py-0.5 rounded text-[11px]"
                >
                  Approve
                </button>
                <button
                  type="button"
                  onClick={() => resolveJoinRequest(req.requestId, 'REJECT')}
                  className="text-slate-600 hover:bg-slate-200 px-2 py-0.5 rounded text-[11px]"
                >
                  Reject
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Message Feed */}
      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        {messages.length === 0 ? (
          <div className="text-center text-slate-400 text-xs py-16">
            Room is active and encrypted. Say hello!
          </div>
        ) : (
          messages.map(msg => (
            <div
              key={msg.id || msg.seq}
              className={`flex flex-col ${msg.isSelf ? 'items-end' : 'items-start'}`}
            >
              <div className="flex items-center gap-1.5 mb-0.5 text-[11px] text-slate-400">
                <span className="font-semibold text-slate-700">{msg.displayName}</span>
                <span>&bull;</span>
                <span>{new Date(msg.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
              </div>

              {msg.isVoiceNote && msg.voiceNoteId ? (
                <VoiceNotePlayer
                  roomId={session.roomId}
                  voiceNoteId={msg.voiceNoteId}
                  durationSeconds={msg.durationSeconds}
                  sessionToken={session.sessionToken}
                  roomKey={epochKeys[msg.keyEpoch || 1]}
                />
              ) : (
                <div
                  className={`rounded-2xl px-4 py-2 text-sm max-w-[80%] break-words ${
                    msg.isSelf
                      ? 'bg-blue-600 text-white rounded-br-none'
                      : 'bg-slate-100 text-slate-900 rounded-bl-none'
                  }`}
                >
                  {msg.text}
                </div>
              )}
            </div>
          ))
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Error Bar */}
      {error && (
        <div className="bg-red-50 text-red-700 text-xs px-4 py-1.5 border-t border-red-200">
          {error}
        </div>
      )}

      {/* Bottom Input Area */}
      <div className="p-3 border-t border-slate-200 bg-white">
        <form onSubmit={handleSendText} className="flex items-center gap-2">
          {isRecording ? (
            <div className="flex-1">
              <VoiceNoteRecorder
                isRecording={isRecording}
                durationSeconds={durationSeconds}
                onStart={startRecording}
                onStop={handleStopAndSendAudio}
                onCancel={cancelRecording}
              />
            </div>
          ) : (
            <>
              <VoiceNoteRecorder
                isRecording={isRecording}
                durationSeconds={durationSeconds}
                onStart={startRecording}
                onStop={handleStopAndSendAudio}
                onCancel={cancelRecording}
                disabled={connectionStatus !== 'CONNECTED' || rotationPending}
              />

              <input
                type="text"
                value={inputText}
                onChange={(e) => setInputText(e.target.value)}
                placeholder="Type an encrypted message..."
                disabled={connectionStatus !== 'CONNECTED' || rotationPending}
                className="form-input flex-1 py-2 text-sm"
              />

              <button
                type="submit"
                disabled={!inputText.trim() || connectionStatus !== 'CONNECTED' || rotationPending}
                className="btn-primary px-4 py-2 text-xs font-semibold"
              >
                Send
              </button>
            </>
          )}
        </form>
      </div>

      {/* Participant Drawer Modal */}
      {showDrawer && (
        <div className="absolute inset-y-0 right-0 w-64 bg-white border-l border-slate-200 shadow-xl p-4 flex flex-col z-20">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100">
            <h4 className="font-bold text-xs text-slate-800 uppercase tracking-wider">
              Participants ({participants.length})
            </h4>
            <button
              type="button"
              onClick={() => setShowDrawer(false)}
              className="text-slate-400 hover:text-slate-600 text-sm"
            >
              &times;
            </button>
          </div>

          <div className="flex-1 overflow-y-auto py-3 space-y-2">
            {participants.map(p => (
              <div key={p.id} className="flex items-center justify-between text-xs py-1">
                <div className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full ${p.status === 'ACTIVE' ? 'bg-emerald-500' : 'bg-slate-300'}`} />
                  <span className="font-medium text-slate-800">{p.displayName}</span>
                  {p.role === 'CREATOR' && (
                    <span className="text-[10px] bg-slate-100 px-1.5 py-0.5 rounded text-slate-500">Creator</span>
                  )}
                </div>

                {session.role === 'CREATOR' && p.role === 'GUEST' && p.status === 'ACTIVE' && (
                  <button
                    type="button"
                    onClick={() => ejectParticipant(p.id)}
                    className="text-[11px] text-red-600 hover:underline"
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
