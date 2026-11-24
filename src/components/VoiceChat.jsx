import { auth } from '../lib/firebase';
import React, { useState, useEffect, useCallback } from 'react';
import {
  LiveKitRoom,
  RoomAudioRenderer,
  useLocalParticipant,
  useParticipants,
  useIsSpeaking,
} from '@livekit/components-react';
import {
  Mic,
  MicOff,
  Volume2,
  VolumeX,
  Users,
  Radio,
  AlertCircle,
} from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

const VOICE_API_URL = (
  import.meta.env.VITE_VOICE_API_URL || ''
).replace(/\/+$/, '');

const VoiceParticipant = ({ participant }) => {
  const speaking = useIsSpeaking(participant);
  const muted = !participant.isMicrophoneEnabled;

  return (
    <div
      className={`flex items-center justify-between gap-2 rounded-lg px-3 py-2 border transition-colors ${
        speaking
          ? 'bg-emerald-500/10 border-emerald-500/40'
          : 'bg-white/[0.03] border-white/5'
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <div
          className={`w-2 h-2 rounded-full shrink-0 ${
            speaking ? 'bg-emerald-400 animate-pulse' : 'bg-gray-600'
          }`}
        />

        <span className="text-[10px] font-bold text-gray-200 truncate">
          {participant.name || participant.identity}
          {participant.isLocal ? ' (You)' : ''}
        </span>
      </div>

      <div className="shrink-0">
        {muted ? (
          <MicOff size={13} className="text-red-400" />
        ) : (
          <Mic
            size={13}
            className={speaking ? 'text-emerald-400' : 'text-gray-400'}
          />
        )}
      </div>
    </div>
  );
};

const VoiceRoomControls = ({ connected, connectionError }) => {
  const { localParticipant, isMicrophoneEnabled } =
    useLocalParticipant();

  const participants = useParticipants();

  const [speakerMuted, setSpeakerMuted] = useState(false);
  const [micBusy, setMicBusy] = useState(false);
  const [micError, setMicError] = useState('');

  const toggleMicrophone = useCallback(async () => {
    if (!localParticipant || micBusy) return;

    setMicBusy(true);
    setMicError('');

    try {
      await localParticipant.setMicrophoneEnabled(
        !isMicrophoneEnabled
      );
    } catch (error) {
      console.error('[voice] Microphone error:', error);
      setMicError(
        'Microphone unavailable. Check browser permissions.'
      );
    } finally {
      setMicBusy(false);
    }
  }, [localParticipant, isMicrophoneEnabled, micBusy]);

  return (
    <div className="w-full rounded-xl border border-white/10 bg-[#101012] p-3 space-y-3">
      <RoomAudioRenderer muted={speakerMuted} />

      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Radio size={15} className="text-emerald-400" />

          <span className="text-[10px] font-black uppercase tracking-wider text-white">
            Voice Chat
          </span>
        </div>

        <span
          className={`text-[8px] font-black uppercase tracking-widest ${
            connected ? 'text-emerald-400' : 'text-yellow-400'
          }`}
        >
          {connected ? 'Connected' : 'Connecting'}
        </span>
      </div>

      {connectionError && (
        <p role="alert" className="text-[9px] text-red-400">
          {connectionError}
        </p>
      )}

      <div className="flex items-center gap-2 text-gray-400">
        <Users size={13} />
        <span className="text-[9px] font-bold uppercase tracking-wider">
          {participants.length} Participants
        </span>
      </div>

      <div className="flex flex-col gap-1.5 max-h-32 overflow-y-auto">
        {participants.map((participant) => (
          <VoiceParticipant
            key={participant.identity}
            participant={participant}
          />
        ))}
      </div>

      <div className="flex items-center justify-center gap-3 border-t border-white/10 pt-3">
        <button
          type="button"
          onClick={toggleMicrophone}
          disabled={!connected || micBusy}
          aria-label={isMicrophoneEnabled ? 'Mute microphone' : 'Unmute microphone'}
          className={`w-11 h-11 rounded-full flex items-center justify-center transition-all disabled:opacity-40 ${
            isMicrophoneEnabled
              ? 'bg-emerald-500 text-white hover:bg-emerald-600'
              : 'bg-red-500/20 text-red-400 hover:bg-red-500/30'
          }`}
        >
          {isMicrophoneEnabled ? (
            <Mic size={17} />
          ) : (
            <MicOff size={17} />
          )}
        </button>

        <button
          type="button"
          onClick={() => setSpeakerMuted((value) => !value)}
          aria-label={speakerMuted ? 'Unmute speaker' : 'Mute speaker'}
          className={`w-11 h-11 rounded-full flex items-center justify-center transition-all ${
            speakerMuted
              ? 'bg-red-500/20 text-red-400 hover:bg-red-500/30'
              : 'bg-white/10 text-white hover:bg-white/20'
          }`}
        >
          {speakerMuted ? (
            <VolumeX size={17} />
          ) : (
            <Volume2 size={17} />
          )}
        </button>
      </div>

      {micError && (
        <p role="alert" className="text-center text-[9px] text-red-400">
          {micError}
        </p>
      )}

      <p className="text-center text-[8px] text-gray-500">
        Your microphone starts muted. Unmute when you're ready.
      </p>
    </div>
  );
};

const VoiceChat = ({
  roomId,
  auctionStatus,
  isSoloVsBots = false,
  isSpectator = false,
}) => {
  const { user } = useAuth();

  const [credentials, setCredentials] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [retryCount, setRetryCount] = useState(0);
  const [connected, setConnected] = useState(false);
  const [connectionError, setConnectionError] = useState('');

  const enabled = Boolean(
    roomId &&
    user?.uid &&
    ['active', 'paused'].includes(auctionStatus) &&
    !isSoloVsBots &&
    !isSpectator
  );

  useEffect(() => {
    let cancelled = false;

    setCredentials(null);
    setConnected(false);
    setConnectionError('');
    setError('');

    if (!enabled || !user) {
      setLoading(false);
      return undefined;
    }

    const getVoiceToken = async () => {
      setLoading(true);

      try {
  const firebaseUser = auth.currentUser;

  if (!firebaseUser) {
    throw new Error('Firebase user is not authenticated');
  }

  const idToken = await firebaseUser.getIdToken();

  const response = await fetch(
    `${VOICE_API_URL}/api/voice/token`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({ roomId }),
    }
  );

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      data.error || 'Unable to join voice chat.'
    );
  }

  if (!data.token || !data.serverUrl) {
    throw new Error('Invalid voice server response.');
  }

  if (!cancelled) {
    setCredentials(data);
  }
}catch (err) {
        console.error('[voice] Token request failed:', err);

        if (!cancelled) {
          setError(err.message || 'Voice chat is unavailable.');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    getVoiceToken();

    return () => {
      cancelled = true;
    };
  }, [enabled, roomId, user, retryCount]);

  if (!enabled) return null;

  if (loading) {
    return (
      <div className="rounded-xl border border-white/10 bg-[#101012] p-4 text-center">
        <Radio size={18} className="mx-auto mb-2 text-emerald-400 animate-pulse" />
        <p className="text-[9px] font-bold uppercase tracking-wider text-gray-400">
          Joining voice room...
        </p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-xl border border-red-500/20 bg-red-500/5 p-3 space-y-2">
        <div className="flex items-center gap-2 text-red-400">
          <AlertCircle size={14} />
          <span className="text-[10px] font-bold">
            Voice chat unavailable
          </span>
        </div>

        <p className="text-[9px] text-gray-400">{error}</p>

        <button
          type="button"
          onClick={() => setRetryCount((count) => count + 1)}
          className="text-[9px] font-black uppercase tracking-wider text-white underline"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!credentials) return null;

  return (
    <LiveKitRoom
      token={credentials.token}
      serverUrl={credentials.serverUrl}
      connect={true}
      audio={false}
      video={false}
      onConnected={() => setConnected(true)}
      onDisconnected={() => setConnected(false)}
      onError={(err) => {
        console.error('[voice] LiveKit error:', err);
        setConnectionError(err?.message || 'Voice connection failed.');
      }}
    >
      <VoiceRoomControls
        connected={connected}
        connectionError={connectionError}
      />
    </LiveKitRoom>
  );
};

export default VoiceChat;
