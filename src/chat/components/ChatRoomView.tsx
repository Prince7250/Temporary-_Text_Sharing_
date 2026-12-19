import { useState, useRef, useEffect, lazy, Suspense, useCallback } from 'react';
import { useChatRoom } from '../hooks/useChatRoom';
import { useAudioRecorder } from '../hooks/useAudioRecorder';
import { VoiceNoteRecorder } from './VoiceNoteRecorder';
import { VoiceNotePlayer } from './VoiceNotePlayer';
import { useFocusTrap } from '../../hooks/useFocusTrap';

const ChatQrModal = lazy(() => import('../../components/QrModal').then(module => ({ default: module.QrModal })));

interface ChatRoomViewProps {
  session: {
    roomId: string; participantId: string; sessionToken: string; role: 'CREATOR' | 'GUEST';
    displayName: string; roomKey: CryptoKey; keyEpoch?: number;
    previousKeys?: Record<number, CryptoKey>; ecdhPrivateKey?: CryptoKey; expiresAt?: string;
  };
  onLeave: () => void;
}

const asset = '/figma-ui/';

export function ChatRoomView({ session, onLeave }: ChatRoomViewProps) {
  const [inputText, setInputText] = useState('');
  const [showParticipants, setShowParticipants] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [inviteFeedback, setInviteFeedback] = useState('');
  const [countdownText, setCountdownText] = useState('');
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const participantsRef = useRef<HTMLElement>(null);
  useFocusTrap(showParticipants, participantsRef, () => setShowParticipants(false));
  const closeQr = useCallback(() => setShowQr(false), []);
  const {
    connectionStatus, rotationPending, epochKeys, messages, participants, pendingRequests, error,
    sendMessage, sendVoiceNote, resolveJoinRequest, ejectParticipant, endRoom
  } = useChatRoom({
    roomId: session.roomId, participantId: session.participantId,
    sessionToken: session.sessionToken, role: session.role,
    initialRoomKey: session.roomKey, initialEpoch: session.keyEpoch,
    previousKeys: session.previousKeys, ecdhPrivateKey: session.ecdhPrivateKey,
    onRoomTerminated: onLeave
  });
  const { isRecording, durationSeconds, startRecording, stopRecording, cancelRecording } = useAudioRecorder();
  const connected = connectionStatus === 'CONNECTED';
  const inviteUrl = `${window.location.origin}/chat/${encodeURIComponent(session.roomId)}`;

  useEffect(() => {
    if (session.role !== 'CREATOR' || !session.expiresAt) return;
    const targetMs = new Date(session.expiresAt).getTime();
    const updateCountdown = () => {
      const remainingMs = targetMs - Date.now();
      if (remainingMs <= 0) { setCountdownText('Expired'); return; }
      const totalSec = Math.floor(remainingMs / 1000);
      setCountdownText(`${Math.floor(totalSec / 60)}:${(totalSec % 60).toString().padStart(2, '0')}`);
    };
    updateCountdown();
    const interval = setInterval(updateCountdown, 1000);
    return () => clearInterval(interval);
  }, [session.role, session.expiresAt]);
  useEffect(() => { messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages]);

  const handleSendText = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!inputText.trim()) return;
    if (await sendMessage(inputText.trim())) setInputText('');
  };
  const handleStopAndSendAudio = async () => {
    const audioResult = await stopRecording();
    if (audioResult) await sendVoiceNote(audioResult.blob, audioResult.durationSeconds);
  };
  const copyInvite = async () => {
    try { await navigator.clipboard.writeText(inviteUrl); setInviteFeedback('Invite link copied'); }
    catch { setInviteFeedback('Could not copy. Use QR Code to share the invite.'); }
  };

  const participantPanel = (
    <div className="flex h-full min-h-0 flex-col bg-white px-5 py-6 xl:px-7">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[22px] font-bold tracking-[-0.025em] text-txtli-ink">Participants ({participants.length})</h2>
        <button type="button" onClick={() => setShowParticipants(false)} data-dialog-initial-focus className="min-h-11 min-w-11 rounded-lg px-2 py-1 text-xl text-txtli-muted xl:hidden" aria-label="Close participants">×</button>
      </div>
      <ul className="mt-4 space-y-3" aria-label="Room participants">
        {participants.map(participant => (
          <li key={participant.id} className="flex min-h-10 items-center gap-3 text-sm">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-txtli-active"><img src={`${asset}chat-user.svg`} alt="" className="h-4 w-4" /></span>
            <span className="min-w-0 flex-1 truncate font-semibold text-txtli-ink">{participant.id === session.participantId ? 'You' : participant.displayName}{participant.role === 'CREATOR' && ' (Host)'}</span>
            <span className={`inline-flex items-center gap-1.5 text-xs ${participant.status === 'ACTIVE' ? 'text-[#087a58]' : 'text-txtli-muted'}`}>
              <span className={`h-1.5 w-1.5 rounded-full ${participant.status === 'ACTIVE' ? 'bg-[#0aaf82]' : 'bg-slate-300'}`} />
              {participant.status === 'ACTIVE' ? 'Online' : participant.status.toLowerCase()}
            </span>
            {session.role === 'CREATOR' && participant.role === 'GUEST' && participant.status === 'ACTIVE' &&
              <button type="button" onClick={() => ejectParticipant(participant.id)} className="rounded px-1 text-xs font-semibold text-red-700 hover:underline" aria-label={`Remove ${participant.displayName}`}>Remove</button>}
          </li>
        ))}
      </ul>
      <div className="mt-7 border-t border-txtli-border pt-5">
        <h2 className="text-[21px] font-bold text-txtli-ink">Room Controls</h2>
        <p className="mt-1 text-xs text-txtli-muted">Room closes automatically when empty or expired.</p>
        <div className="mt-4 rounded-xl border border-txtli-border bg-txtli-canvas px-3 py-3 text-sm text-txtli-ink">
          <span className="inline-flex items-center gap-2"><img src={`${asset}chat-lock.svg`} alt="" className="h-4 w-4" />End-to-end encrypted</span>
        </div>
        {session.role === 'CREATOR' && countdownText && <p className="mt-4 text-xs font-medium text-txtli-muted">Time remaining: <span className="font-mono text-txtli-ink">{countdownText}</span></p>}
        {session.role === 'CREATOR' && <button type="button" onClick={endRoom} className="mt-4 rounded-full border border-red-200 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50">End Room for Everyone</button>}
      </div>
    </div>
  );

  return (
    <section className="chat-room-view flex min-h-0 flex-col bg-txtli-canvas" aria-label="Private room chat">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-txtli-border bg-white px-5 py-4 xl:min-h-[92px] xl:px-8">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="min-w-0 break-all text-[clamp(1.4rem,3vw,1.95rem)] font-bold tracking-[-0.035em] text-txtli-ink">Room #{session.roomId}</h1>
          <span className="inline-flex items-center gap-1.5 rounded-full bg-[#e4f5ee] px-3 py-1.5 text-[11px] font-semibold text-[#087a58]"><img src={`${asset}chat-status.svg`} alt="" className="h-1.5 w-1.5" />End-to-End Encrypted</span>
          <span role="status" className={`text-xs font-medium ${connected ? 'text-[#087a58]' : 'text-amber-700'}`}>{rotationPending ? 'Updating room key' : connected ? 'Connected' : connectionStatus === 'CONNECTING' ? 'Connecting…' : connectionStatus === 'CLOSED' ? 'Disconnected' : 'Reconnecting…'}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={copyInvite} className="pill-button h-10 px-4"><img src={`${asset}copy.svg`} alt="" />Copy Invite Link</button>
          <button type="button" onClick={() => setShowQr(true)} className="inline-flex h-10 items-center gap-2 rounded-full border border-[#bdd2ff] bg-white px-4 text-sm font-semibold text-txtli-blue hover:bg-txtli-active"><img src={`${asset}qr.svg`} alt="" className="h-4 w-4" />QR Code</button>
          <button type="button" onClick={() => setShowParticipants(true)} className="inline-flex h-10 items-center rounded-full border border-txtli-border bg-white px-4 text-sm font-semibold text-txtli-ink xl:hidden">Participants ({participants.length})</button>
          <button type="button" onClick={session.role === 'CREATOR' ? endRoom : onLeave} className="inline-flex h-10 items-center gap-2 rounded-full border border-[#f2bac4] bg-white px-4 text-sm font-semibold text-[#b82039] hover:bg-red-50"><img src={`${asset}chat-leave.svg`} alt="" className="h-4 w-4" />{session.role === 'CREATOR' ? 'End Room' : 'Leave Room'}</button>
        </div>
        {inviteFeedback && <p role="status" className="w-full text-xs text-txtli-muted">{inviteFeedback}</p>}
      </header>
      <div className="flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex-1 space-y-4 overflow-y-auto px-5 py-5 sm:px-8">
            <p className="mx-auto flex w-fit max-w-full items-center gap-2 rounded-full border border-[#e1ebf6] bg-[#eef3fa] px-3 py-2 text-center text-xs text-txtli-muted"><img src={`${asset}chat-lock.svg`} alt="" className="h-3.5 w-3.5" />Private messages expire with this room.</p>
            {session.role === 'CREATOR' && pendingRequests.length > 0 && <div className="space-y-2" aria-label="Pending join requests">
              {pendingRequests.map(request => <div key={request.requestId} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#bdd2ff] bg-txtli-active px-4 py-3 text-sm">
                <span className="font-medium text-txtli-ink">Join request from <strong>{request.displayName}</strong></span>
                <span className="flex gap-2"><button type="button" onClick={() => resolveJoinRequest(request.requestId, 'APPROVE')} className="pill-button h-9 px-4">Approve</button><button type="button" onClick={() => resolveJoinRequest(request.requestId, 'REJECT')} className="rounded-full border border-txtli-border bg-white px-4 text-sm font-semibold text-txtli-ink">Reject</button></span>
              </div>)}
            </div>}
            {messages.length === 0 ? <p className="py-12 text-center text-sm text-txtli-muted">Room is active and encrypted. Say hello!</p> : messages.map(message => (
              <div key={message.id || message.seq} className={`flex ${message.isSelf ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-[min(80%,34rem)] break-words rounded-2xl border px-4 py-3 text-sm shadow-sm ${message.isSelf ? 'rounded-br-sm border-txtli-blue bg-txtli-blue text-white' : 'rounded-bl-sm border-txtli-border bg-white text-txtli-ink'}`}>
                  {!message.isSelf && <p className="mb-1 text-xs font-bold">{message.displayName}</p>}
                  {message.isVoiceNote && message.voiceNoteId
                    ? <VoiceNotePlayer roomId={session.roomId} voiceNoteId={message.voiceNoteId} durationSeconds={message.durationSeconds} sessionToken={session.sessionToken} roomKey={epochKeys[message.keyEpoch || 1]} />
                    : <p className="whitespace-pre-wrap">{message.text}</p>}
                  <p className={`mt-1 text-right text-[11px] ${message.isSelf ? 'text-white/80' : 'text-txtli-muted'}`}>{new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</p>
                </div>
              </div>
            ))}
            <div ref={messagesEndRef} />
          </div>
          {error && <div role="alert" className="border-t border-red-200 bg-red-50 px-5 py-2 text-sm text-red-700">{error}</div>}
          <div className="border-t border-txtli-border bg-txtli-canvas px-4 py-4 sm:px-8">
            <form onSubmit={handleSendText} className="flex min-h-[64px] items-center gap-2 rounded-2xl border border-txtli-border bg-white p-2 shadow-[0_3px_5px_#0f21400f]">
              {isRecording ? <div className="flex-1"><VoiceNoteRecorder isRecording={isRecording} durationSeconds={durationSeconds} onStart={startRecording} onStop={handleStopAndSendAudio} onCancel={cancelRecording} /></div> : <>
                <VoiceNoteRecorder isRecording={isRecording} durationSeconds={durationSeconds} onStart={startRecording} onStop={handleStopAndSendAudio} onCancel={cancelRecording} disabled={!connected || rotationPending} />
                <input type="text" value={inputText} onChange={event => setInputText(event.target.value)} placeholder="Type a private message..." aria-label="Private message" disabled={!connected || rotationPending} className="min-w-0 flex-1 bg-transparent px-1 text-sm text-txtli-ink outline-none placeholder:text-txtli-muted disabled:opacity-50" />
                <button type="submit" disabled={!inputText.trim() || !connected || rotationPending} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-txtli-blue text-white hover:bg-[#1453c8] disabled:opacity-50" aria-label="Send message"><img src={`${asset}chat-send.svg`} alt="" className="h-5 w-5" /></button>
              </>}
            </form>
          </div>
        </div>
        <aside className="hidden w-[min(30%,360px)] shrink-0 border-l border-txtli-border xl:block" aria-label="Participants and room controls">{participantPanel}</aside>
      </div>
      {showParticipants && <div className="fixed inset-0 z-50 xl:hidden"><button type="button" onClick={() => setShowParticipants(false)} className="absolute inset-0 bg-txtli-ink/45" aria-label="Close participants" /><aside ref={participantsRef} role="dialog" aria-modal="true" className="absolute inset-y-0 right-0 w-[min(360px,92vw)] shadow-xl" aria-label="Participants and room controls">{participantPanel}</aside></div>}
      {showQr && <Suspense fallback={null}><ChatQrModal url={inviteUrl} pasteId={session.roomId} onClose={closeQr} /></Suspense>}
    </section>
  );
}
