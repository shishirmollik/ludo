import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bell,
  BellOff,
  Camera,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  Ghost,
  GraduationCap,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  Mic,
  RefreshCw,
  Reply,
  Send,
  Settings,
  Shield,
  Smartphone,
  Timer,
  Trash2,
  UserMinus,
  Users,
  Vibrate,
  Video,
  X,
  Zap,
} from 'lucide-react';
import { ChatMember, ChatMessage, ChatReplyRef } from '../types';
import { SnapchatCamera } from './SnapchatCamera';
import {
  isChatPinRequired,
  isVersityModeEnabled,
  PIN_HASH_KEY,
  PinLockModal,
  setChatPinRequired,
  setVersityModeEnabled,
} from './PinLockModal';
import {
  getNativeNotificationStatus,
  getNotificationPermission,
  isNativeAndroid,
  requestNativePermissions,
  saveMediaBlobToDevice,
  showLocalBackgroundNotification,
  subscribeToBackgroundPush,
  syncNativeNotificationConfig,
  triggerTestPush,
  unsubscribeFromBackgroundPush,
  updateNativeForegroundChatState,
  updatePushPreferences,
} from '../utils/notifications';
import { soundFX } from '../utils/sound';
import { getApiUrl, getServerBaseUrl, getWsUrl, resolveMediaUrl } from '../utils/network';
import {
  checkCloudChannelCapacity,
  clearCloudMessages,
  deleteCloudMessages,
  deleteSingleCloudMedia,
  hasCachedCloudMedia,
  isFirestoreMediaUrl,
  joinCloudChannel,
  kickCloudChannelMember,
  leaveCloudChannel,
  markCloudMessagesSeen,
  MAX_CHANNEL_MEMBERS,
  normalizeChannelCode,
  normalizePlayableMimeType,
  resolveCloudMediaUrl,
  sanitizeDeviceGuestId,
  saveCloudMessage,
  subscribeToChannelRealtime,
  updateCloudMemberPresence,
  updateCloudMemberTyping,
  updateCloudVanishConfig,
  uploadMediaToCloud,
} from '../utils/cloudChat';
import { formatFirestoreErrorMessage, isQuotaExceededError } from '../firebase';
import { compressImageBlob, compressVideoBlobIfNeeded } from '../utils/mediaCompress';

const CHAT_PROFILE_KEY = 'ludostar_secret_guest_v1';

const SENDER_ACCENTS = [
  { name: 'text-sky-300', border: 'border-sky-400/30' },
  { name: 'text-emerald-300', border: 'border-emerald-400/30' },
  { name: 'text-amber-300', border: 'border-amber-400/30' },
];

function getSenderAccent(senderId: string) {
  let hash = 0;
  for (let i = 0; i < senderId.length; i++) {
    hash = (hash * 31 + senderId.charCodeAt(i)) >>> 0;
  }
  return SENDER_ACCENTS[hash % SENDER_ACCENTS.length];
}

function useResolvedMediaSrc(rawUrl?: string, mimeType?: string, enabled = true) {
  const [state, setState] = useState<{ src: string | undefined; loading: boolean; error: boolean }>(() => {
    if (!rawUrl || !enabled) return { src: undefined, loading: false, error: false };
    if (!isFirestoreMediaUrl(rawUrl)) return { src: resolveMediaUrl(rawUrl), loading: false, error: false };
    return { src: undefined, loading: true, error: false };
  });

  useEffect(() => {
    if (!rawUrl || !enabled) {
      setState({ src: undefined, loading: false, error: false });
      return;
    }
    if (!isFirestoreMediaUrl(rawUrl)) {
      setState({ src: resolveMediaUrl(rawUrl), loading: false, error: false });
      return;
    }

    let cancelled = false;
    setState({ src: undefined, loading: true, error: false });
    resolveCloudMediaUrl(rawUrl, mimeType)
      .then((blobUrl) => {
        if (!cancelled) setState({ src: blobUrl, loading: false, error: false });
      })
      .catch(() => {
        if (!cancelled) setState({ src: undefined, loading: false, error: true });
      });

    return () => {
      cancelled = true;
    };
  }, [rawUrl, mimeType, enabled]);

  return state;
}

const CloudPhoto: React.FC<{
  mediaUrl?: string;
  mimeType?: string;
  alt: string;
  className: string;
}> = ({ mediaUrl, mimeType, alt, className }) => {
  const { src, loading, error } = useResolvedMediaSrc(mediaUrl, mimeType);
  if (loading) {
    return (
      <div className="min-h-[140px] min-w-[180px] bg-white/[0.06] backdrop-blur-md flex items-center justify-center">
        <Loader2 className="w-5 h-5 text-sky-300 animate-spin" />
      </div>
    );
  }
  if (error || !src) {
    return (
      <div className="min-h-[120px] min-w-[160px] bg-white/[0.05] backdrop-blur-md flex items-center justify-center px-3 text-xs text-slate-300">
        Photo unavailable
      </div>
    );
  }
  return <img src={src} alt={alt} className={className} />;
};

const CloudVideo: React.FC<{
  mediaUrl?: string;
  mimeType?: string;
  className: string;
  autoPlay?: boolean;
  controls?: boolean;
  muted?: boolean;
  preload?: 'none' | 'metadata' | 'auto';
  lazyIfUncached?: boolean;
}> = ({
  mediaUrl,
  mimeType,
  className,
  autoPlay,
  controls,
  muted,
  preload = 'metadata',
  lazyIfUncached = false,
}) => {
  const needsCacheCheck = lazyIfUncached && isFirestoreMediaUrl(mediaUrl);
  const [cacheChecked, setCacheChecked] = useState(!needsCacheCheck);
  const [allowFetch, setAllowFetch] = useState(!needsCacheCheck);

  useEffect(() => {
    if (!needsCacheCheck) {
      setCacheChecked(true);
      setAllowFetch(true);
      return;
    }
    let cancelled = false;
    void hasCachedCloudMedia(mediaUrl).then((cached) => {
      if (cancelled) return;
      setCacheChecked(true);
      setAllowFetch(cached);
    });
    return () => {
      cancelled = true;
    };
  }, [mediaUrl, needsCacheCheck]);

  const { src, loading, error } = useResolvedMediaSrc(mediaUrl, mimeType, allowFetch);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [dataFallbackUrl, setDataFallbackUrl] = useState<string | undefined>(undefined);
  const [videoError, setVideoError] = useState(false);

  useEffect(() => {
    setDataFallbackUrl(undefined);
    setVideoError(false);
  }, [src]);

  const activeSrc = dataFallbackUrl || src;

  const handleVideoError = () => {
    if (src && src.startsWith('blob:') && !dataFallbackUrl) {
      fetch(src)
        .then((res) => res.blob())
        .then((rawBlob) => {
          const normalizedBlob = new Blob([rawBlob], {
            type: normalizePlayableMimeType(mimeType || rawBlob.type || 'video/mp4'),
          });
          const reader = new FileReader();
          reader.onloadend = () => {
            if (typeof reader.result === 'string') {
              setDataFallbackUrl(reader.result);
            } else {
              setVideoError(true);
            }
          };
          reader.onerror = () => setVideoError(true);
          reader.readAsDataURL(normalizedBlob);
        })
        .catch(() => setVideoError(true));
      return;
    }
    setVideoError(true);
  };

  if (needsCacheCheck && (!cacheChecked || !allowFetch)) {
    return (
      <div className="min-h-[136px] min-w-[210px] w-full bg-gradient-to-br from-slate-900/90 via-sky-950/45 to-indigo-950/65 flex items-center justify-center" />
    );
  }

  if (loading) {
    return (
      <div className="min-h-[140px] min-w-[180px] bg-white/[0.06] backdrop-blur-md flex items-center justify-center">
        <Loader2 className="w-5 h-5 text-sky-300 animate-spin" />
      </div>
    );
  }
  if (error || videoError || !activeSrc) {
    return (
      <div className="min-h-[120px] min-w-[180px] bg-white/[0.05] backdrop-blur-md flex flex-col items-center justify-center gap-1 px-3 text-xs text-slate-300 text-center">
        <Video className="w-5 h-5 text-slate-400" />
        <span>Video unavailable on this device</span>
      </div>
    );
  }
  return (
    <video
      ref={videoRef}
      src={activeSrc}
      autoPlay={autoPlay}
      controls={controls}
      playsInline
      muted={muted}
      preload={preload}
      onLoadedMetadata={(e) => {
        const el = e.currentTarget;
        if (autoPlay) {
          el.play().catch(() => {
            el.muted = true;
            void el.play().catch(() => {});
          });
        } else if (muted && !controls && el.currentTime === 0) {
          try {
            el.currentTime = Math.min(0.1, (el.duration || 1) * 0.05);
          } catch {
            // ignore seek restrictions before buffer
          }
        }
      }}
      onError={handleVideoError}
      className={className}
    />
  );
};

const CloudAudio: React.FC<{
  mediaUrl?: string;
  mimeType?: string;
  className: string;
  autoPlay?: boolean;
}> = ({ mediaUrl, mimeType, className, autoPlay }) => {
  const { src, loading, error } = useResolvedMediaSrc(mediaUrl, mimeType);
  if (loading) {
    return (
      <div className="h-8 flex items-center gap-2 text-[11px] text-slate-200">
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
        <span>Loading audio...</span>
      </div>
    );
  }
  if (error || !src) {
    return <span className="text-[11px] text-slate-300">Audio unavailable</span>;
  }
  return <audio src={src} autoPlay={autoPlay} controls preload="metadata" className={className} />;
};

interface PrivateChatRoomProps {
  guestId: string;
  onExitToLudo: () => void;
}

function formatVanishTimer(sec: number): string {
  if (sec <= 0) return 'On Exit';
  if (sec >= 3600) return `${Math.round(sec / 3600)}hr`;
  if (sec >= 60) return `${Math.round(sec / 60)}m`;
  return `${sec}s`;
}

function formatTime(ts: number | null): string {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

function buildReplyRef(msg: ChatMessage): ChatReplyRef {
  return {
    id: msg.id,
    senderId: msg.senderId,
    senderName: msg.senderName,
    type: msg.type,
    ...(msg.text ? { text: msg.text.slice(0, 300) } : {}),
    ...(msg.caption ? { caption: msg.caption.slice(0, 200) } : {}),
  };
}

function formatReplyPreview(ref: Pick<ChatReplyRef, 'type' | 'text' | 'caption'>): string {
  if (ref.type === 'text') return ref.text || 'Message';
  if (ref.type === 'photo') return ref.caption ? `Photo: ${ref.caption}` : 'Photo';
  if (ref.type === 'video') return ref.caption ? `Video: ${ref.caption}` : 'Video';
  return 'Voice message';
}

function getDownloadFileName(msg: ChatMessage, mimeType: string): string {
  const cleanMime = mimeType.split(';')[0].trim().toLowerCase();
  const extMap: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/3gpp': '3gp',
    'video/quicktime': 'mov',
    'audio/mp4': 'm4a',
    'audio/webm': 'webm',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
  };
  const fallbackExt = msg.type === 'video' ? 'mp4' : msg.type === 'voice' ? 'm4a' : 'jpg';
  const ext = extMap[cleanMime] || fallbackExt;
  const ts = Math.floor((msg.createdAt || Date.now()) / 1000);
  return `ludostar-${msg.type}-${ts}.${ext}`;
}

export const PrivateChatRoom: React.FC<PrivateChatRoomProps> = ({
  guestId,
  onExitToLudo,
}) => {
  const effectiveGuestId = sanitizeDeviceGuestId(guestId);

  const saved = (() => {
    try {
      return JSON.parse(localStorage.getItem(CHAT_PROFILE_KEY) || '{}');
    } catch {
      return {};
    }
  })();

  const initialChannels: string[] = (() => {
    const list: string[] = Array.isArray(saved.savedChannels)
      ? saved.savedChannels
          .map((c: unknown) => normalizeChannelCode(String(c || '')))
          .filter((c: string) => c.length >= 2)
      : [];
    if (saved.roomCode) {
      const active = normalizeChannelCode(String(saved.roomCode));
      if (active.length >= 2 && !list.includes(active)) {
        list.unshift(active);
      }
    }
    return Array.from(new Set(list));
  })();

  const initialSavedRoom = saved.roomCode ? normalizeChannelCode(String(saved.roomCode)) : '';
  const initialSavedName =
    typeof saved.guestName === 'string' ? saved.guestName.trim().slice(0, 24) : '';

  const [guestName, setGuestName] = useState<string>(initialSavedName);
  const [joinNickname, setJoinNickname] = useState<string>(initialSavedName);
  const [roomCode, setRoomCode] = useState<string>('');
  const [roomCodeInput, setRoomCodeInput] = useState<string>(initialSavedRoom);
  const [savedChannels, setSavedChannels] = useState<string[]>(initialChannels);
  const [channelCounts, setChannelCounts] = useState<
    Record<string, { memberCount: number; maxMembers: number; isFull: boolean }>
  >({});
  const [joinedRoom, setJoinedRoom] = useState<boolean>(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [joiningChannel, setJoiningChannel] = useState<boolean>(false);
  const [restoringChannel, setRestoringChannel] = useState<boolean>(() =>
    Boolean(saved.roomCode && normalizeChannelCode(String(saved.roomCode)).length >= 2)
  );

  // Real-time cloud room state
  const [connected, setConnected] = useState(false);
  const [vanishMode, setVanishMode] = useState(false);
  const [vanishTimerSec, setVanishTimerSec] = useState<number>(saved.vanishTimerSec ?? 10);
  const [members, setMembers] = useState<ChatMember[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [typingUsers, setTypingUsers] = useState<Record<string, string>>({});
  const [textInput, setTextInput] = useState('');
  const [replyingTo, setReplyingTo] = useState<ChatMessage | null>(null);
  const [swipeOffset, setSwipeOffset] = useState<{ id: string; x: number } | null>(null);
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);

  // Camera & Snap viewer + media download state
  const [showCamera, setShowCamera] = useState(false);
  const [activeSnap, setActiveSnap] = useState<ChatMessage | null>(null);
  const [downloadingMediaId, setDownloadingMediaId] = useState<string | null>(null);
  const [downloadNotice, setDownloadNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const downloadNoticeTimerRef = useRef<number | null>(null);

  // Modals & Notification controls
  const [showVanishModal, setShowVanishModal] = useState(false);
  const [showNotifModal, setShowNotifModal] = useState(false);
  const [showClearModal, setShowClearModal] = useState(false);
  const [showLeaveModal, setShowLeaveModal] = useState(false);
  const [kickTarget, setKickTarget] = useState<ChatMember | null>(null);
  const [kickingMember, setKickingMember] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [nicknameInput, setNicknameInput] = useState(initialSavedName);
  const [nicknameSavedMsg, setNicknameSavedMsg] = useState<string | null>(null);
  const [showPinSettingsModal, setShowPinSettingsModal] = useState(false);
  const [pinActionMode, setPinActionMode] = useState<'create' | 'change' | null>(null);
  const [pinRequired, setPinRequired] = useState<boolean>(() => isChatPinRequired());
  const [versityMode, setVersityMode] = useState<boolean>(() => isVersityModeEnabled());
  const [pinNotice, setPinNotice] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [refreshingCounts, setRefreshingCounts] = useState(false);
  const [actionTargetMsg, setActionTargetMsg] = useState<ChatMessage | null>(null);
  const [deletingMsgId, setDeletingMsgId] = useState<string | null>(null);

  const toggleVersityMode = () => {
    const next = !versityMode;
    setVersityModeEnabled(next);
    setVersityMode(next);
  };

  const guestNameRef = useRef(guestName);
  useEffect(() => {
    guestNameRef.current = guestName;
  }, [guestName]);

  const messagesRef = useRef(messages);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  const vanishModeRef = useRef(vanishMode);
  useEffect(() => {
    vanishModeRef.current = vanishMode;
  }, [vanishMode]);

  const [notifEnabled, setNotifEnabled] = useState<boolean>(() => {
    if (isNativeAndroid() && !localStorage.getItem('ludostar_notif_v3_migrated')) {
      return true;
    }
    return saved.notifEnabled !== undefined ? Boolean(saved.notifEnabled) : isNativeAndroid();
  });
  const [alwaysOn247, setAlwaysOn247] = useState<boolean>(saved.alwaysOn247 !== false);
  const [panelNotification, setPanelNotification] = useState<boolean>(
    saved.panelNotification !== false
  );
  const [vibrationEnabled, setVibrationEnabled] = useState<boolean>(
    saved.vibration !== false
  );
  const [discreetMode, setDiscreetMode] = useState<boolean>(Boolean(saved.discreetMode));
  const [chatPreview, setChatPreview] = useState<boolean>(saved.chatPreview !== false);
  const [notifyOnline, setNotifyOnline] = useState<boolean>(saved.notifyOnline !== false);
  const [notifStatusMsg, setNotifStatusMsg] = useState<string | null>(null);
  const [nativePermStatus, setNativePermStatus] = useState(() => getNativeNotificationStatus());

  const notifPrefsRef = useRef({
    notifEnabled,
    alwaysOn247,
    panelNotification,
    vibrationEnabled,
    discreetMode,
    chatPreview,
    notifyOnline,
  });
  useEffect(() => {
    notifPrefsRef.current = {
      notifEnabled,
      alwaysOn247,
      panelNotification,
      vibrationEnabled,
      discreetMode,
      chatPreview,
      notifyOnline,
    };
  }, [
    notifEnabled,
    alwaysOn247,
    panelNotification,
    vibrationEnabled,
    discreetMode,
    chatPreview,
    notifyOnline,
  ]);

  const wsRef = useRef<WebSocket | null>(null);
  const chatContainerRef = useRef<HTMLDivElement | null>(null);
  const messagesScrollRef = useRef<HTMLElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const messageInputRef = useRef<HTMLInputElement | null>(null);
  const typingTimeoutRef = useRef<number | null>(null);
  const lastCloudTypingSentAtRef = useRef<number>(0);
  const cloudTypingActiveRef = useRef<boolean>(false);
  const partnerTypingTimersRef = useRef<Record<string, number>>({});
  const cloudTypingTimersRef = useRef<Record<string, number>>({});
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const replyingToRef = useRef<ChatMessage | null>(null);
  useEffect(() => {
    replyingToRef.current = replyingTo;
  }, [replyingTo]);

  const swipeTrackerRef = useRef<{
    id: string;
    msg: ChatMessage;
    pointerId: number;
    startX: number;
    startY: number;
    currentX: number;
    lockedAxis: 'none' | 'x' | 'y';
    triggeredHaptic: boolean;
  } | null>(null);
  const suppressClickUntilRef = useRef<number>(0);
  const highlightTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);

  // Gallery upload & Voice recording state
  const [uploadingMedia, setUploadingMedia] = useState(false);
  const [uploadingStatusText, setUploadingStatusText] = useState<string | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [voiceSeconds, setVoiceSeconds] = useState(0);
  const voiceRecorderRef = useRef<MediaRecorder | null>(null);
  const voiceChunksRef = useRef<Blob[]>([]);
  const voiceStreamRef = useRef<MediaStream | null>(null);
  const voiceTimerRef = useRef<number | null>(null);
  const voiceDiscardedRef = useRef(false);
  const voiceSecondsRef = useRef(0);

  // Persist nickname, joined channel & preferences locally across app closes (never wipe roomCode during startup restore)
  useEffect(() => {
    const persistedRoom =
      roomCode || (restoringChannel ? initialSavedRoom : '') || (joinedRoom ? roomCode : '');
    localStorage.setItem(
      CHAT_PROFILE_KEY,
      JSON.stringify({
        guestName,
        roomCode: persistedRoom,
        savedChannels,
        vanishTimerSec,
        notifEnabled,
        alwaysOn247,
        panelNotification,
        vibration: vibrationEnabled,
        discreetMode,
        chatPreview,
        notifyOnline,
      })
    );
    window.dispatchEvent(new CustomEvent('ludostar-chat-prefs-changed'));
  }, [
    guestName,
    roomCode,
    restoringChannel,
    initialSavedRoom,
    joinedRoom,
    savedChannels,
    vanishTimerSec,
    notifEnabled,
    alwaysOn247,
    panelNotification,
    vibrationEnabled,
    discreetMode,
    chatPreview,
    notifyOnline,
  ]);

  // Sync native Android 24/7 notification service configuration & refresh permission status on focus
  useEffect(() => {
    if (!isNativeAndroid()) return;
    const maxMsgMs = messagesRef.current.reduce(
      (max, m) => (m.createdAt > max ? m.createdAt : max),
      0
    );
    const recentMsgIds = messagesRef.current.slice(-30).map((m) => m.id);
    const activeBgRoom = joinedRoom
      ? roomCode
      : roomCode || initialSavedRoom || savedChannels[0] || '';
    syncNativeNotificationConfig({
      enabled: notifEnabled,
      alwaysOn247,
      panelNotification,
      chatPreview,
      discreetMode,
      vibration: vibrationEnabled,
      notifyOnline,
      roomCode: activeBgRoom,
      guestId: effectiveGuestId,
      guestName: guestName.trim() || 'Guest',
      inActiveChat: joinedRoom && document.visibilityState === 'visible',
      lastSeenMsgMs: maxMsgMs,
      recentMsgIds,
    });
    setNativePermStatus(getNativeNotificationStatus());

    const refreshPerm = () => setNativePermStatus(getNativeNotificationStatus());
    window.addEventListener('focus', refreshPerm);
    document.addEventListener('visibilitychange', refreshPerm);
    return () => {
      window.removeEventListener('focus', refreshPerm);
      document.removeEventListener('visibilitychange', refreshPerm);
    };
  }, [
    notifEnabled,
    alwaysOn247,
    panelNotification,
    chatPreview,
    discreetMode,
    vibrationEnabled,
    notifyOnline,
    roomCode,
    savedChannels,
    joinedRoom,
    guestName,
    effectiveGuestId,
  ]);

  // Automatically ask for notification + unrestricted background permission once when entering a chat on APK
  useEffect(() => {
    if (!isNativeAndroid() || !joinedRoom || !notifEnabled || !alwaysOn247) return;
    const status = getNativeNotificationStatus();
    if (status.hasPermission && status.batteryIgnored && status.exactAlarmAllowed) return;
    const promptedFlag = localStorage.getItem('ludostar_battery_prompted_v2');
    if (!status.hasPermission || !promptedFlag) {
      localStorage.setItem('ludostar_battery_prompted_v2', '1');
      requestNativePermissions(
        (!status.batteryIgnored || !status.exactAlarmAllowed) && !promptedFlag
      );
    }
  }, [joinedRoom, notifEnabled, alwaysOn247]);

  // Auto-restore last joined channel on app reopen (no login required)
  useEffect(() => {
    const savedCode = saved.roomCode ? normalizeChannelCode(String(saved.roomCode)) : '';
    if (savedCode.length < 2) {
      setRestoringChannel(false);
      return;
    }

    let cancelled = false;
    const restoreName =
      initialSavedName || `Guest ${effectiveGuestId.slice(-3).toUpperCase()}`;

    const boot = async () => {
      try {
        const cap = await checkCloudChannelCapacity(savedCode, effectiveGuestId);
        if (cancelled) return;
        if (!cap.alreadyMember) {
          setRoomCode('');
          setJoinedRoom(false);
          setSavedChannels((prev) => prev.filter((c) => c !== savedCode));
          setJoinError(`You were removed from channel ${savedCode}.`);
          return;
        }
        const joined = await joinCloudChannel({
          guestId: effectiveGuestId,
          displayName: restoreName,
          channelCode: savedCode,
          vanishTimerSec: Number(saved.vanishTimerSec ?? 10),
        });
        if (cancelled) return;
        setGuestName(restoreName);
        setJoinNickname(restoreName);
        guestNameRef.current = restoreName;
        setRoomCode(joined.channelCode);
        setRoomCodeInput(joined.channelCode);
        setVanishMode(joined.vanishMode);
        setVanishTimerSec(joined.vanishTimerSec);
        setSavedChannels((prev) =>
          prev.includes(joined.channelCode) ? prev : [joined.channelCode, ...prev]
        );
        setJoinedRoom(true);
      } catch (err) {
        if (cancelled) return;
        setRoomCode('');
        setJoinedRoom(false);
        if (isQuotaExceededError(err)) {
          setJoinError(formatFirestoreErrorMessage(err));
        } else if (err instanceof Error && err.message.includes('is full')) {
          setJoinError(err.message);
        } else {
          setJoinError('Could not reconnect automatically. Tap Open on your saved channel.');
        }
      } finally {
        if (!cancelled) {
          setRestoringChannel(false);
        }
      }
    };

    void boot();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Manual channel slot refresh so Join screen doesn't burn Firestore read units automatically on every open
  const refreshSavedChannelCounts = useCallback(async () => {
    if (savedChannels.length === 0 || refreshingCounts) return;
    setRefreshingCounts(true);
    try {
      const entries = await Promise.all(
        savedChannels.slice(0, 3).map(async (code) => {
          try {
            const info = await checkCloudChannelCapacity(code, effectiveGuestId, true);
            return [
              code,
              {
                memberCount: info.memberCount,
                maxMembers: info.maxMembers,
                isFull: info.isFull,
              },
            ] as const;
          } catch {
            return null;
          }
        })
      );
      const next: Record<string, { memberCount: number; maxMembers: number; isFull: boolean }> = {};
      for (const item of entries) {
        if (item) next[item[0]] = item[1];
      }
      setChannelCounts(next);
    } finally {
      setRefreshingCounts(false);
    }
  }, [savedChannels, refreshingCounts, effectiveGuestId]);

  // Lock chat shell height to visualViewport so mobile keyboard & scrolling never push header/online status or composer off-screen
  useEffect(() => {
    if (!joinedRoom) return;
    const container = chatContainerRef.current;
    if (!container) return;

    const syncViewport = () => {
      const isMobile = window.innerWidth < 768;
      const vv = window.visualViewport;
      if (isMobile && vv) {
        container.style.height = `${Math.round(vv.height)}px`;
        container.style.top = `${Math.round(vv.offsetTop)}px`;
        if (window.scrollY !== 0 || window.scrollX !== 0) {
          window.scrollTo(0, 0);
        }
        if (document.activeElement === messageInputRef.current) {
          requestAnimationFrame(() => {
            const scroller = messagesScrollRef.current;
            if (scroller) scroller.scrollTop = scroller.scrollHeight;
          });
        }
      } else {
        container.style.height = '';
        container.style.top = '';
      }
    };

    syncViewport();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', syncViewport);
    vv?.addEventListener('scroll', syncViewport);
    window.addEventListener('resize', syncViewport);

    return () => {
      vv?.removeEventListener('resize', syncViewport);
      vv?.removeEventListener('scroll', syncViewport);
      window.removeEventListener('resize', syncViewport);
      container.style.height = '';
      container.style.top = '';
    };
  }, [joinedRoom]);

  // Auto-scroll to bottom inside the message container without nudging outer keyboard viewport
  useEffect(() => {
    const scroller = messagesScrollRef.current;
    if (!scroller) return;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
  }, [messages, typingUsers, replyingTo]);

  // Authoritative Cloud Firestore Real-time Sync + Best-Effort Typing/Push WS
  useEffect(() => {
    if (!joinedRoom || !roomCode) return;

    let initialMessagesLoaded = false;
    const knownMessageIds = new Set<string>();
    const prevOnlineByMember = new Map<string, boolean>();
    const prevTypingUntilByMember = new Map<string, number>();
    let initialMembersLoaded = false;
    let sawSelfInChannel = false;

    setConnected(typeof navigator === 'undefined' ? true : navigator.onLine);
    const handleOnlineStatus = () => setConnected(navigator.onLine);
    window.addEventListener('online', handleOnlineStatus);
    window.addEventListener('offline', handleOnlineStatus);

    const activeName = guestNameRef.current.trim() || 'Guest';
    void updateCloudMemberPresence({
      channelCode: roomCode,
      guestId: effectiveGuestId,
      guestName: activeName,
      online: document.visibilityState === 'visible',
    });

    const unsubFirestore = subscribeToChannelRealtime(roomCode, {
      onChannelConfig: (cfg) => {
        setConnected(true);
        setVanishMode(cfg.vanishMode);
        setVanishTimerSec(cfg.vanishTimerSec);
        const isStillMember = cfg.memberIds.includes(effectiveGuestId);
        if (isStillMember) {
          sawSelfInChannel = true;
        } else if (sawSelfInChannel) {
          setJoinedRoom(false);
          setRoomCode('');
          setRoomCodeInput('');
          setMembers([]);
          setMessages([]);
          setTypingUsers({});
          setActiveSnap(null);
          setReplyingTo(null);
          setShowVanishModal(false);
          setShowNotifModal(false);
          setShowClearModal(false);
          setShowLeaveModal(false);
          setShowSettingsModal(false);
          setShowPinSettingsModal(false);
          setKickTarget(null);
          setSavedChannels((prev) => prev.filter((c) => c !== roomCode));
          setJoinError(`You were removed from channel ${roomCode}.`);
        }
      },
      onMembers: (list) => {
        setConnected(true);
        const prefs = notifPrefsRef.current;
        if (initialMembersLoaded && prefs.notifEnabled && prefs.notifyOnline) {
          for (const m of list) {
            if (m.guestId === effectiveGuestId) continue;
            const wasOnline = prevOnlineByMember.get(m.guestId);
            if ((wasOnline === false || wasOnline === undefined) && m.online) {
              soundFX.playMessageChime(true);
              if (prefs.vibrationEnabled && typeof navigator !== 'undefined' && navigator.vibrate) {
                navigator.vibrate([120, 60, 120]);
              }
              if (prefs.panelNotification && document.visibilityState === 'hidden') {
                void showLocalBackgroundNotification(
                  prefs.discreetMode ? 'Ludo Star' : m.guestName,
                  prefs.discreetMode ? 'Your match room is ready!' : 'Joined the chat online',
                  prefs.vibrationEnabled
                );
              } else if (document.visibilityState === 'visible') {
                showTimedDownloadNotice(
                  prefs.discreetMode ? 'Friend is online' : `${m.guestName} is online now`
                );
              }
            }
          }
        }
        prevOnlineByMember.clear();
        for (const m of list) {
          prevOnlineByMember.set(m.guestId, m.online);
        }
        const wasMembersInitialized = initialMembersLoaded;
        initialMembersLoaded = true;
        setMembers(list);

        // Sync real-time Firestore typing state (clock-skew safe across APK & Web)
        const now = Date.now();
        for (const m of list) {
          if (m.guestId === effectiveGuestId) continue;
          const nextUntil = m.typingUntilMs || 0;
          const prevUntil = prevTypingUntilByMember.get(m.guestId) ?? 0;
          prevTypingUntilByMember.set(m.guestId, nextUntil);

          const isFreshHeartbeat = wasMembersInitialized && nextUntil > 0 && nextUntil !== prevUntil;
          const remaining = isFreshHeartbeat ? 5200 : nextUntil - now;
          const displayName = m.guestName?.trim() || 'Friend';

          if (nextUntil === 0 || (!isFreshHeartbeat && remaining <= 0)) {
            if (cloudTypingTimersRef.current[m.guestId]) {
              clearTimeout(cloudTypingTimersRef.current[m.guestId]);
              delete cloudTypingTimersRef.current[m.guestId];
            }
            if (!partnerTypingTimersRef.current[m.guestId]) {
              setTypingUsers((prev) => {
                if (!prev[m.guestId]) return prev;
                const next = { ...prev };
                delete next[m.guestId];
                return next;
              });
            }
          } else if (isFreshHeartbeat || !cloudTypingTimersRef.current[m.guestId]) {
            if (cloudTypingTimersRef.current[m.guestId]) {
              clearTimeout(cloudTypingTimersRef.current[m.guestId]);
            }
            setTypingUsers((prev) =>
              prev[m.guestId] === displayName ? prev : { ...prev, [m.guestId]: displayName }
            );
            cloudTypingTimersRef.current[m.guestId] = window.setTimeout(() => {
              delete cloudTypingTimersRef.current[m.guestId];
              setTypingUsers((prev) => {
                if (!prev[m.guestId]) return prev;
                const next = { ...prev };
                delete next[m.guestId];
                return next;
              });
            }, Math.max(2000, Math.min(remaining, 6000)));
          }
        }
      },
      onMessages: (list) => {
        setConnected(true);
        if (!initialMessagesLoaded) {
          for (const m of list) knownMessageIds.add(m.id);
          initialMessagesLoaded = true;
          setMessages(list);
          return;
        }

        const prefs = notifPrefsRef.current;
        for (const incoming of list) {
          if (knownMessageIds.has(incoming.id)) continue;
          knownMessageIds.add(incoming.id);

          if (incoming.senderId !== effectiveGuestId) {
            setTypingUsers((prev) => {
              if (!prev[incoming.senderId]) return prev;
              const next = { ...prev };
              delete next[incoming.senderId];
              return next;
            });

            if (prefs.notifEnabled) {
              soundFX.playMessageChime(true);
              if (prefs.vibrationEnabled && typeof navigator !== 'undefined' && navigator.vibrate) {
                navigator.vibrate([120, 60, 120]);
              }
              if (prefs.panelNotification && document.visibilityState === 'hidden') {
                void showLocalBackgroundNotification(
                  prefs.discreetMode ? 'Ludo Star' : incoming.senderName,
                  prefs.discreetMode
                    ? 'Your bonus turn is ready!'
                    : !prefs.chatPreview
                    ? incoming.type === 'text'
                      ? 'New message (preview hidden)'
                      : incoming.type === 'voice'
                      ? 'Sent a voice message'
                      : `Sent a ${incoming.type} snap`
                    : incoming.type === 'text'
                    ? incoming.text || 'New message'
                    : incoming.type === 'voice'
                    ? incoming.durationSec
                      ? `Voice message (${incoming.durationSec}s)`
                      : 'Sent a voice message'
                    : incoming.type === 'photo'
                    ? incoming.caption
                      ? `Photo: ${incoming.caption}`
                      : 'Sent a photo'
                    : incoming.caption
                    ? `Video: ${incoming.caption}`
                    : 'Sent a video',
                  prefs.vibrationEnabled
                );
              }
            }
          }
        }
        setMessages(list);
      },
      onError: (err) => {
        if (isQuotaExceededError(err)) {
          setMediaError(formatFirestoreErrorMessage(err));
        }
      },
    });

    // Optional best-effort WebSocket ONLY for live typing indicator (stops retrying if static host has no WS)
    let closedByUnmount = false;
    let wsOpenedOnce = false;
    let reconnectTimer: number | null = null;

    const connectOptionalWs = () => {
      try {
        const ws = new WebSocket(getWsUrl('/ws'));
        wsRef.current = ws;

        ws.onopen = () => {
          wsOpenedOnce = true;
          ws.send(
            JSON.stringify({
              type: 'chat:join',
              roomCode,
              guestId: effectiveGuestId,
              guestName: guestNameRef.current.trim() || 'Guest',
              tabVisible: document.visibilityState === 'visible',
              inChat: true,
            })
          );
        };

        ws.onmessage = (ev) => {
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(ev.data);
          } catch {
            return;
          }
          if (String(data.type || '') === 'chat:typing') {
            const typerId = String(data.guestId || '');
            if (typerId && typerId !== effectiveGuestId) {
              const typerName = String(data.guestName || 'Member');
              const isTypingNow = Boolean(data.isTyping);
              if (partnerTypingTimersRef.current[typerId]) {
                clearTimeout(partnerTypingTimersRef.current[typerId]);
                delete partnerTypingTimersRef.current[typerId];
              }
              if (isTypingNow) {
                setTypingUsers((prev) => ({ ...prev, [typerId]: typerName }));
                partnerTypingTimersRef.current[typerId] = window.setTimeout(() => {
                  setTypingUsers((prev) => {
                    if (!prev[typerId]) return prev;
                    const next = { ...prev };
                    delete next[typerId];
                    return next;
                  });
                }, 4000);
              } else {
                setTypingUsers((prev) => {
                  if (!prev[typerId]) return prev;
                  const next = { ...prev };
                  delete next[typerId];
                  return next;
                });
              }
            }
          }
        };

        ws.onclose = () => {
          if (!closedByUnmount && wsOpenedOnce) {
            reconnectTimer = window.setTimeout(connectOptionalWs, 2500);
          }
        };
      } catch {
        // Static hosting or offline APK without WS server
      }
    };

    connectOptionalWs();

    const handleVisibility = () => {
      const visible = document.visibilityState === 'visible';
      const latestMs = messagesRef.current.reduce(
        (max, m) => (m.createdAt > max ? m.createdAt : max),
        0
      );
      const recentIds = messagesRef.current.slice(-30).map((m) => m.id);
      updateNativeForegroundChatState(visible, latestMs, recentIds);
      void updateCloudMemberPresence({
        channelCode: roomCode,
        guestId: effectiveGuestId,
        guestName: guestNameRef.current.trim() || 'Guest',
        online: visible,
      });
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            type: 'chat:visibility',
            tabVisible: visible,
            inChat: true,
          })
        );
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      closedByUnmount = true;
      const latestMs = messagesRef.current.reduce(
        (max, m) => (m.createdAt > max ? m.createdAt : max),
        0
      );
      const recentIds = messagesRef.current.slice(-30).map((m) => m.id);
      updateNativeForegroundChatState(false, latestMs, recentIds);
      window.removeEventListener('online', handleOnlineStatus);
      window.removeEventListener('offline', handleOnlineStatus);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      Object.values(partnerTypingTimersRef.current).forEach((timerId) => clearTimeout(timerId));
      partnerTypingTimersRef.current = {};
      Object.values(cloudTypingTimersRef.current).forEach((timerId) => clearTimeout(timerId));
      cloudTypingTimersRef.current = {};
      if (typingTimeoutRef.current !== null) {
        clearTimeout(typingTimeoutRef.current);
        typingTimeoutRef.current = null;
      }
      cloudTypingActiveRef.current = false;

      unsubFirestore();
      void updateCloudMemberPresence({
        channelCode: roomCode,
        guestId: effectiveGuestId,
        guestName: guestNameRef.current.trim() || 'Guest',
        online: false,
      });

      if (vanishModeRef.current) {
        const seenVanished = messagesRef.current
          .filter((m) => m.vanish && m.seenBy.length > 1)
          .map((m) => m.id);
        if (seenVanished.length > 0) {
          void deleteCloudMessages(roomCode, seenVanished);
        }
      }

      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [joinedRoom, roomCode, effectiveGuestId]);

  // Mark incoming messages as seen & auto-vanish seen vanish-mode texts after configured timer
  useEffect(() => {
    if (!joinedRoom || !roomCode) return;
    const latestMs = messages.reduce((max, m) => (m.createdAt > max ? m.createdAt : max), 0);
    const recentIds = messages.slice(-30).map((m) => m.id);
    updateNativeForegroundChatState(document.visibilityState === 'visible', latestMs, recentIds);
    if (document.visibilityState !== 'visible') return;
    const unseen = messages.filter(
      (m) => m.senderId !== effectiveGuestId && !m.seenBy.includes(effectiveGuestId)
    );
    if (unseen.length > 0) {
      void markCloudMessagesSeen(roomCode, unseen, effectiveGuestId);
    }

    const seenVanishTexts = messages.filter(
      (m) => m.vanish && m.type === 'text' && m.seenBy.length > 1
    );
    if (seenVanishTexts.length > 0 && vanishTimerSec > 0) {
      const t = window.setTimeout(() => {
        void deleteCloudMessages(
          roomCode,
          seenVanishTexts.map((m) => m.id)
        );
      }, vanishTimerSec * 1000);
      return () => clearTimeout(t);
    }
  }, [messages, joinedRoom, roomCode, effectiveGuestId, vanishTimerSec]);

  const sendTextMessage = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const trimmed = textInput.trim();
    if (!trimmed || !roomCode) {
      messageInputRef.current?.focus({ preventScroll: true });
      return;
    }

    const msgId = crypto.randomUUID();
    const replyRef = replyingToRef.current ? buildReplyRef(replyingToRef.current) : undefined;
    setTextInput('');
    setReplyingTo(null);
    replyingToRef.current = null;
    messageInputRef.current?.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      messageInputRef.current?.focus({ preventScroll: true });
    });
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'chat:typing', isTyping: false }));
    }
    if (typingTimeoutRef.current !== null) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }
    if (cloudTypingActiveRef.current) {
      cloudTypingActiveRef.current = false;
      void updateCloudMemberTyping({
        channelCode: roomCode,
        guestId: effectiveGuestId,
        isTyping: false,
      });
    }

    const msg: ChatMessage = {
      id: msgId,
      roomCode,
      senderId: effectiveGuestId,
      senderName: guestNameRef.current.trim() || 'Guest',
      type: 'text',
      text: trimmed,
      ...(replyRef ? { replyTo: replyRef } : {}),
      vanish: vanishMode,
      createdAt: Date.now(),
      seenBy: [effectiveGuestId],
    };

    setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));

    try {
      await saveCloudMessage({ channelCode: roomCode, message: msg });
    } catch (err) {
      setMediaError(formatFirestoreErrorMessage(err, 'Could not save message to cloud.'));
    }

    // Best-effort server push trigger (ignored cleanly if backend isn't running)
    void fetch(getApiUrl('/api/chat/message'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        roomCode,
        senderId: effectiveGuestId,
        senderName: msg.senderName,
        id: msgId,
        kind: 'text',
        text: trimmed,
        ...(replyRef ? { replyTo: replyRef } : {}),
        vanish: vanishMode,
      }),
    }).catch(() => {});
  };

  const handleTyping = (val: string) => {
    setTextInput(val);
    const active = val.trim().length > 0;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'chat:typing', isTyping: active }));
    }

    if (typingTimeoutRef.current !== null) {
      clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = null;
    }

    if (active && roomCode) {
      const now = Date.now();
      if (!cloudTypingActiveRef.current || now - lastCloudTypingSentAtRef.current >= 1600) {
        lastCloudTypingSentAtRef.current = now;
        cloudTypingActiveRef.current = true;
        void updateCloudMemberTyping({
          channelCode: roomCode,
          guestId: effectiveGuestId,
          isTyping: true,
        });
      }
      typingTimeoutRef.current = window.setTimeout(() => {
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'chat:typing', isTyping: false }));
        }
        if (cloudTypingActiveRef.current) {
          cloudTypingActiveRef.current = false;
          void updateCloudMemberTyping({
            channelCode: roomCode,
            guestId: effectiveGuestId,
            isTyping: false,
          });
        }
      }, 2400);
    } else if (!active && roomCode && cloudTypingActiveRef.current) {
      cloudTypingActiveRef.current = false;
      void updateCloudMemberTyping({
        channelCode: roomCode,
        guestId: effectiveGuestId,
        isTyping: false,
      });
    }
  };

  const handleSendCameraMedia = useCallback(
    async (payload: {
      kind: 'photo' | 'video' | 'voice';
      blob?: Blob;
      dataUrl?: string;
      mimeType: string;
      caption: string;
      vanish: boolean;
      durationSec?: number;
    }) => {
      if (!roomCode) throw new Error('Join a channel first.');
      const cleanMime = normalizePlayableMimeType(payload.mimeType || 'application/octet-stream');

      let uploadBlob = payload.blob;
      if (!uploadBlob && payload.dataUrl) {
        const fetched = await fetch(payload.dataUrl);
        uploadBlob = await fetched.blob();
      }
      if (!uploadBlob || uploadBlob.size === 0) {
        throw new Error('Captured media was empty.');
      }

      let uploaded: { mediaId: string; mediaUrl: string; mimeType: string } | null = null;
      let cloudError: unknown = null;

      // Prefer portable Cloud Firestore chunked media (<=10MB) so Web & APK both play seamlessly
      if (uploadBlob.size <= 10 * 1024 * 1024) {
        try {
          uploaded = await uploadMediaToCloud({
            channelCode: roomCode,
            senderId: effectiveGuestId,
            blob: uploadBlob,
            mimeType: cleanMime,
          });
        } catch (err) {
          cloudError = err;
        }
      }

      // Express binary upload fallback (for >10MB files when backend is reachable)
      if (!uploaded) {
        try {
          const res = await fetch(
            getApiUrl(
              `/api/chat/media-bin?roomCode=${encodeURIComponent(
                roomCode
              )}&mimeType=${encodeURIComponent(cleanMime)}`
            ),
            {
              method: 'POST',
              headers: {
                'Content-Type': cleanMime,
                'X-Room-Code': roomCode,
                'X-Mime-Type': cleanMime,
              },
              body: uploadBlob,
            }
          );
          const contentType = res.headers.get('content-type') || '';
          if (res.ok && contentType.includes('application/json')) {
            const json = (await res.json()) as {
              mediaId?: string;
              mediaUrl?: string;
              mimeType?: string;
            };
            if (json.mediaId && json.mediaUrl) {
              let resolvedUrl = json.mediaUrl;
              if (resolvedUrl.startsWith('/')) {
                const remoteBase = getServerBaseUrl();
                if (remoteBase) {
                  resolvedUrl = `${remoteBase}${resolvedUrl}`;
                } else if (
                  typeof window !== 'undefined' &&
                  window.location.hostname !== 'localhost' &&
                  window.location.hostname !== '127.0.0.1'
                ) {
                  resolvedUrl = `${window.location.origin}${resolvedUrl}`;
                }
              }
              uploaded = {
                mediaId: json.mediaId,
                mediaUrl: resolvedUrl,
                mimeType: normalizePlayableMimeType(json.mimeType || cleanMime),
              };
            }
          }
        } catch {
          // Handled below
        }
      }

      if (!uploaded) {
        if (uploadBlob.size > 10 * 1024 * 1024) {
          throw new Error('Video is over 10 MB. Send a shorter clip under 10 MB so it plays on both Web and APK.');
        }
        if (cloudError) {
          throw new Error(
            formatFirestoreErrorMessage(cloudError, 'Could not upload media to cloud. Check your connection.')
          );
        }
        throw new Error('Could not upload media to cloud. Check your connection.');
      }

      const msgId = crypto.randomUUID();
      const replyRef = replyingToRef.current ? buildReplyRef(replyingToRef.current) : undefined;
      setReplyingTo(null);
      replyingToRef.current = null;
      const chatMsg: ChatMessage = {
        id: msgId,
        roomCode,
        senderId: effectiveGuestId,
        senderName: guestNameRef.current.trim() || 'Guest',
        type: payload.kind,
        mediaId: uploaded.mediaId,
        mediaUrl: uploaded.mediaUrl,
        mimeType: uploaded.mimeType,
        caption: payload.caption || undefined,
        durationSec: payload.durationSec,
        ...(replyRef ? { replyTo: replyRef } : {}),
        vanish: payload.vanish,
        createdAt: Date.now(),
        seenBy: [effectiveGuestId],
      };

      setMessages((prev) => (prev.some((m) => m.id === chatMsg.id) ? prev : [...prev, chatMsg]));
      await saveCloudMessage({ channelCode: roomCode, message: chatMsg });

      // Best-effort push notification trigger
      void fetch(getApiUrl('/api/chat/message'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomCode,
          senderId: effectiveGuestId,
          senderName: chatMsg.senderName,
          id: msgId,
          kind: payload.kind,
          mediaId: uploaded.mediaId,
          mediaUrl: uploaded.mediaUrl,
          mimeType: uploaded.mimeType,
          caption: payload.caption,
          durationSec: payload.durationSec,
          vanish: payload.vanish,
        }),
      }).catch(() => {});
    },
    [roomCode, effectiveGuestId]
  );

  const openGalleryPicker = () => {
    setMediaError(null);
    const win = window as Window & { __ludostarPickingMedia?: boolean };
    win.__ludostarPickingMedia = true;
    const clearFlagOnFocus = () => {
      window.setTimeout(() => {
        win.__ludostarPickingMedia = false;
      }, 3000);
      window.removeEventListener('focus', clearFlagOnFocus);
    };
    window.addEventListener('focus', clearFlagOnFocus);
    fileInputRef.current?.click();
  };

  const handleGalleryFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const win = window as Window & { __ludostarPickingMedia?: boolean };
    win.__ludostarPickingMedia = false;
    const inputEl = e.currentTarget;
    const file = inputEl.files?.[0];
    if (!file) {
      inputEl.value = '';
      return;
    }

    const lowerName = file.name.toLowerCase();
    const isImage =
      file.type.startsWith('image/') || /\.(jpg|jpeg|png|webp|gif|heic|heif)$/i.test(lowerName);
    const isVideo =
      file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v|3gp|mkv)$/i.test(lowerName);
    if (!isImage && !isVideo) {
      inputEl.value = '';
      setMediaError('Please select a photo or video file.');
      return;
    }
    if (file.size > 44 * 1024 * 1024) {
      inputEl.value = '';
      setMediaError('File is too large (max 44 MB).');
      return;
    }

    const fallbackMime = isVideo ? 'video/mp4' : 'image/jpeg';
    const normalizedMime = normalizePlayableMimeType(file.type || fallbackMime);
    setMediaError(null);
    setUploadingMedia(true);
    setUploadingStatusText(isVideo ? 'Preparing video...' : 'Preparing photo...');
    try {
      // Materialize Android content:// URI bytes into memory BEFORE clearing the <input>
      const fileBytes = await file.arrayBuffer();
      inputEl.value = '';
      const safeSourceBlob = new Blob([fileBytes], { type: normalizedMime });
      if (safeSourceBlob.size === 0) {
        throw new Error('Selected file could not be read. Please try again.');
      }

      setUploadingStatusText(isVideo ? 'Compressing video...' : 'Compressing photo...');
      let finalBlob: Blob = safeSourceBlob;
      let finalMime = normalizedMime;
      let finalDurationSec: number | undefined;

      if (isImage) {
        let compressed = await compressImageBlob(safeSourceBlob, 960, 0.72);
        if (compressed.blob.size > 4 * 1024 * 1024) {
          compressed = await compressImageBlob(compressed.blob, 720, 0.6);
        }
        finalBlob = compressed.blob;
        finalMime = compressed.mimeType;
      } else if (isVideo) {
        const compressed = await compressVideoBlobIfNeeded(safeSourceBlob, normalizedMime, {
          maxLongSide: 540,
          videoBitsPerSecond: 480_000,
          minBytesToCompress: 1_200_000,
        });
        finalBlob = compressed.blob;
        finalMime = compressed.mimeType;
        finalDurationSec = compressed.durationSec;
      }

      setUploadingStatusText('Sending...');
      await handleSendCameraMedia({
        kind: isVideo ? 'video' : 'photo',
        blob: finalBlob,
        mimeType: finalMime,
        caption: '',
        vanish: vanishMode,
        durationSec: finalDurationSec,
      });
    } catch (err) {
      inputEl.value = '';
      setMediaError(err instanceof Error ? err.message : 'Failed to send media.');
    } finally {
      setUploadingMedia(false);
      setUploadingStatusText(null);
    }
  };

  const cleanupVoiceStream = () => {
    if (voiceTimerRef.current !== null) {
      clearInterval(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
    if (voiceStreamRef.current) {
      voiceStreamRef.current.getTracks().forEach((t) => t.stop());
      voiceStreamRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      voiceDiscardedRef.current = true;
      if (voiceRecorderRef.current && voiceRecorderRef.current.state !== 'inactive') {
        try {
          voiceRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      cleanupVoiceStream();
    };
  }, []);

  const startVoiceRecording = async () => {
    setMediaError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      voiceStreamRef.current = stream;

      const candidates = [
        'audio/mp4',
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/ogg;codecs=opus',
      ];
      const mimeType = candidates.find((c) => MediaRecorder.isTypeSupported(c)) || '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      voiceChunksRef.current = [];
      voiceDiscardedRef.current = false;
      voiceSecondsRef.current = 0;
      setVoiceSeconds(0);
      setIsRecordingVoice(true);

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          voiceChunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = async () => {
        cleanupVoiceStream();
        const discarded = voiceDiscardedRef.current;
        const duration = Math.max(1, voiceSecondsRef.current);
        const recMime = (recorder.mimeType || mimeType || 'audio/webm').split(';')[0].trim();
        const chunks = voiceChunksRef.current;
        voiceChunksRef.current = [];
        setIsRecordingVoice(false);

        if (discarded || chunks.length === 0) return;

        const blob = new Blob(chunks, { type: recMime });
        setUploadingMedia(true);
        try {
          await handleSendCameraMedia({
            kind: 'voice',
            blob,
            mimeType: recMime,
            caption: '',
            vanish: vanishMode,
            durationSec: duration,
          });
        } catch (err) {
          setMediaError(err instanceof Error ? err.message : 'Failed to send voice.');
        } finally {
          setUploadingMedia(false);
        }
      };

      voiceRecorderRef.current = recorder;
      recorder.start(250);
      voiceTimerRef.current = window.setInterval(() => {
        voiceSecondsRef.current += 1;
        setVoiceSeconds(voiceSecondsRef.current);
      }, 1000);
    } catch {
      setMediaError('Microphone access denied or unavailable.');
    }
  };

  const stopVoiceRecording = (send: boolean) => {
    voiceDiscardedRef.current = !send;
    if (voiceRecorderRef.current && voiceRecorderRef.current.state !== 'inactive') {
      voiceRecorderRef.current.stop();
    } else {
      cleanupVoiceStream();
      setIsRecordingVoice(false);
    }
  };

  const handleOpenSnap = (msg: ChatMessage) => {
    if (Date.now() < suppressClickUntilRef.current) return;
    setActiveSnap(msg);
  };

  const showTimedDownloadNotice = (text: string, isError = false) => {
    if (downloadNoticeTimerRef.current !== null) {
      clearTimeout(downloadNoticeTimerRef.current);
    }
    setDownloadNotice({ text, isError });
    downloadNoticeTimerRef.current = window.setTimeout(() => {
      setDownloadNotice(null);
    }, 3000);
  };

  const handleDownloadMedia = async (msg: ChatMessage, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!msg.mediaUrl || downloadingMediaId === msg.id) return;

    setDownloadingMediaId(msg.id);
    try {
      const resolvedUrl = isFirestoreMediaUrl(msg.mediaUrl)
        ? await resolveCloudMediaUrl(msg.mediaUrl, msg.mimeType)
        : resolveMediaUrl(msg.mediaUrl);
      if (!resolvedUrl) {
        throw new Error('Media file URL is unavailable.');
      }

      const response = await fetch(resolvedUrl);
      if (!response.ok) {
        throw new Error('Could not fetch media for download.');
      }
      const rawBlob = await response.blob();
      if (!rawBlob || rawBlob.size === 0) {
        throw new Error('Media file is empty.');
      }

      const finalMime = normalizePlayableMimeType(
        msg.mimeType || rawBlob.type || (msg.type === 'video' ? 'video/mp4' : 'image/jpeg')
      );
      const normalizedBlob = new Blob([rawBlob], { type: finalMime });
      const fileName = getDownloadFileName(msg, finalMime);
      const savedRes = await saveMediaBlobToDevice(normalizedBlob, fileName, finalMime);

      if (savedRes.ok) {
        const label = msg.type === 'video' ? 'Video' : msg.type === 'voice' ? 'Audio' : 'Photo';
        showTimedDownloadNotice(`${label} saved to ${savedRes.location}`);
      } else {
        showTimedDownloadNotice(savedRes.error || 'Could not save file.', true);
      }
    } catch (err) {
      showTimedDownloadNotice(
        err instanceof Error ? err.message : 'Download failed. Try again.',
        true
      );
    } finally {
      setDownloadingMediaId(null);
    }
  };

  const scrollToMessage = (targetId: string) => {
    const container = messagesScrollRef.current;
    if (!container) return;
    const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(targetId) : targetId;
    const targetEl = container.querySelector<HTMLElement>(`[data-msg-id="${escaped}"]`);
    if (!targetEl) return;
    targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedMsgId(targetId);
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedMsgId(null);
    }, 1500);
  };

  const handleCloseSnap = () => {
    const closing = activeSnap;
    setActiveSnap(null);
    if (closing && closing.vanish && closing.senderId !== effectiveGuestId && roomCode) {
      setMessages((prev) => prev.filter((m) => m.id !== closing.id));
      void deleteCloudMessages(roomCode, [closing.id]);
      if (closing.mediaId && isFirestoreMediaUrl(closing.mediaUrl)) {
        void deleteSingleCloudMedia(roomCode, closing.mediaId);
      }
    }
  };

  const applyVanishSettings = (enabled: boolean, timerSec: number) => {
    setVanishMode(enabled);
    setVanishTimerSec(timerSec);
    if (!roomCode) return;
    void updateCloudVanishConfig({
      channelCode: roomCode,
      vanishMode: enabled,
      vanishTimerSec: timerSec,
    });
    if (!enabled) {
      const seenVanishIds = messages
        .filter((m) => m.vanish && m.seenBy.length > 1)
        .map((m) => m.id);
      if (seenVanishIds.length > 0) {
        void deleteCloudMessages(roomCode, seenVanishIds);
      }
    }
  };

  const handleDeleteAllChat = async () => {
    setShowClearModal(false);
    const snapshotMsgs = messagesRef.current;
    setMessages([]);
    setActiveSnap(null);
    setReplyingTo(null);
    if (!roomCode) return;

    // Clean up any Firestore-hosted media chunks associated with deleted messages
    await Promise.all(
      snapshotMsgs
        .filter((m) => m.mediaId && isFirestoreMediaUrl(m.mediaUrl))
        .map((m) => deleteSingleCloudMedia(roomCode, m.mediaId!))
    );
    await clearCloudMessages(roomCode).catch(() => {});
  };

  const handleDeleteSingleMessage = async (msg: ChatMessage) => {
    if (!roomCode || deletingMsgId) return;
    setActionTargetMsg(null);
    setDeletingMsgId(msg.id);
    setMessages((prev) => prev.filter((m) => m.id !== msg.id));
    if (activeSnap?.id === msg.id) setActiveSnap(null);
    if (replyingTo?.id === msg.id) setReplyingTo(null);
    try {
      await deleteCloudMessages(roomCode, [msg.id]);
      if (msg.mediaId && isFirestoreMediaUrl(msg.mediaUrl)) {
        void deleteSingleCloudMedia(roomCode, msg.mediaId);
      }
      showTimedDownloadNotice(msg.senderId === effectiveGuestId ? 'Message unsent' : 'Message deleted');
    } catch (err) {
      setMediaError(formatFirestoreErrorMessage(err, 'Could not delete message.'));
    } finally {
      setDeletingMsgId(null);
    }
  };

  const handleSaveNickname = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = nicknameInput.trim().slice(0, 24);
    if (!cleaned) return;
    setGuestName(cleaned);
    setJoinNickname(cleaned);
    guestNameRef.current = cleaned;
    if (roomCode) {
      await updateCloudMemberPresence({
        channelCode: roomCode,
        guestId: effectiveGuestId,
        guestName: cleaned,
        online: true,
      });
    }
    setNicknameSavedMsg('Nickname updated!');
    setTimeout(() => setNicknameSavedMsg(null), 2000);
  };

  const handleToggleNotifications = async () => {
    if (notifEnabled) {
      await unsubscribeFromBackgroundPush(effectiveGuestId);
      setNotifEnabled(false);
      setNotifStatusMsg('Notifications turned off.');
      return;
    }

    const res = await subscribeToBackgroundPush({
      guestId: effectiveGuestId,
      guestName: guestName || 'Guest',
      roomCode: roomCode || '',
      discreetMode,
      chatPreview,
      notifyOnline,
      panelNotification,
      vibration: vibrationEnabled,
      alwaysOn247,
    });
    if (res.ok) {
      setNotifEnabled(true);
      setNativePermStatus(getNativeNotificationStatus());
      setNotifStatusMsg(
        isNativeAndroid()
          ? alwaysOn247
            ? '24/7 Alerts Active! Messages will pop up with text even when app is closed.'
            : 'Alerts enabled! Turn on 24/7 mode below to receive alerts when closed.'
          : res.pushSupported
          ? 'Enabled! Push alerts will arrive even when the app is closed or in background.'
          : 'Browser notifications enabled! Keep app installed/open in background for alerts.'
      );
    } else {
      const perm = await getNotificationPermission();
      setNotifStatusMsg(
        perm === 'denied'
          ? 'Blocked in browser settings. Please allow Notifications for this site.'
          : res.error || 'Could not enable notifications.'
      );
    }
  };

  const handleToggleAlwaysOn247 = async () => {
    const next = !alwaysOn247;
    setAlwaysOn247(next);
    if (next) {
      if (!notifEnabled) {
        await subscribeToBackgroundPush({
          guestId: effectiveGuestId,
          guestName: guestName || 'Guest',
          roomCode: roomCode || '',
          discreetMode,
          chatPreview,
          notifyOnline,
          panelNotification,
          vibration: vibrationEnabled,
          alwaysOn247: true,
        });
        setNotifEnabled(true);
      } else if (isNativeAndroid()) {
        requestNativePermissions(
          !nativePermStatus.batteryIgnored || !nativePermStatus.exactAlarmAllowed
        );
      }
      setNativePermStatus(getNativeNotificationStatus());
      setNotifStatusMsg(
        isNativeAndroid()
          ? '24/7 Background Alerts ON — chat messages will pop up & appear in panel even if app is closed.'
          : '24/7 Alerts preference saved.'
      );
    } else {
      setNotifStatusMsg('24/7 background service paused. Alerts only run while app is open.');
    }
  };

  const handleJoinChannel = async (rawCode: string, overrideNickname?: string) => {
    const code = normalizeChannelCode(rawCode);
    const chosenName = (overrideNickname ?? joinNickname ?? guestName).trim().slice(0, 24);
    if (code.length < 2) {
      setJoinError('Enter a channel code (at least 2 letters/numbers).');
      return;
    }
    if (!chosenName) {
      setJoinError('Please enter your nickname first.');
      return;
    }

    setJoinError(null);
    setJoiningChannel(true);
    try {
      const info = await checkCloudChannelCapacity(code, effectiveGuestId, true);
      if (info.isFull) {
        setJoinError(
          `Channel ${code} is full (${info.memberCount}/${info.maxMembers} people). Leave or try another code.`
        );
        setChannelCounts((prev) => ({ ...prev, [code]: info }));
        return;
      }

      const joined = await joinCloudChannel({
        guestId: effectiveGuestId,
        displayName: chosenName,
        channelCode: code,
        vanishTimerSec,
      });

      setGuestName(chosenName);
      setJoinNickname(chosenName);
      guestNameRef.current = chosenName;
      setSavedChannels((prev) =>
        [joined.channelCode, ...prev.filter((c) => c !== joined.channelCode)].slice(0, 12)
      );
      setRoomCode(joined.channelCode);
      setRoomCodeInput(joined.channelCode);
      setVanishMode(joined.vanishMode);
      setVanishTimerSec(joined.vanishTimerSec);
      setJoinedRoom(true);
    } catch (err) {
      setJoinError(formatFirestoreErrorMessage(err, 'Could not join channel.'));
    } finally {
      setJoiningChannel(false);
    }
  };

  const handleLeaveChannel = async (targetCode?: string) => {
    const codeToLeave = normalizeChannelCode(targetCode || roomCode);
    const isLeavingActive = !targetCode || codeToLeave === roomCode;
    setShowLeaveModal(false);
    setShowSettingsModal(false);

    if (isLeavingActive) {
      setJoinedRoom(false);
      setRoomCode('');
      setRoomCodeInput('');
      setMembers([]);
      setMessages([]);
      setTypingUsers({});
      setActiveSnap(null);
      setReplyingTo(null);
      setJoinError(null);
    }

    if (codeToLeave) {
      await leaveCloudChannel({ guestId: effectiveGuestId, channelCode: codeToLeave }).catch(() => {});
      const remainingChannels = savedChannels.filter((c) => c !== codeToLeave);
      setSavedChannels(remainingChannels);
      if (isLeavingActive && isNativeAndroid()) {
        syncNativeNotificationConfig({
          enabled: notifEnabled,
          alwaysOn247,
          panelNotification,
          chatPreview,
          discreetMode,
          vibration: vibrationEnabled,
          notifyOnline,
          roomCode: remainingChannels[0] || '',
          explicitClearRoom: remainingChannels.length === 0,
          guestId: effectiveGuestId,
          guestName: guestName.trim() || 'Guest',
          inActiveChat: false,
        });
      }
      setChannelCounts((prev) => {
        if (!prev[codeToLeave]) return prev;
        const next = { ...prev };
        delete next[codeToLeave];
        return next;
      });
    }
  };

  const handleKickMember = async (target: ChatMember) => {
    if (!roomCode || kickingMember) return;
    setKickingMember(true);
    try {
      await kickCloudChannelMember({
        channelCode: roomCode,
        targetGuestId: target.guestId,
      });
      setMembers((prev) => prev.filter((m) => m.guestId !== target.guestId));
      setKickTarget(null);
    } catch (err) {
      setMediaError(formatFirestoreErrorMessage(err, 'Could not remove member.'));
    } finally {
      setKickingMember(false);
    }
  };

  const partners = members.filter((m) => m.guestId !== effectiveGuestId);
  const primaryPartner = partners[0] || null;
  const onlineCount = members.filter((m) => m.online).length;
  const typingNames = Object.values(typingUsers);

  if (restoringChannel) {
    return (
      <div className="h-full min-h-0 relative overflow-hidden bg-[#040712] text-white flex flex-col items-center justify-center p-6">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_22%_18%,rgba(56,189,248,0.22),transparent_48%),radial-gradient(circle_at_80%_78%,rgba(99,102,241,0.24),transparent_52%)]"
        />
        <div className="relative z-10 liquid-glass rounded-[28px] px-7 py-6 flex flex-col items-center gap-3 text-center">
          <Loader2 className="w-7 h-7 text-sky-300 animate-spin" />
          <p className="text-xs font-medium text-slate-200">Opening your saved group chat...</p>
        </div>
      </div>
    );
  }

  // Nickname-Only Group Chat Join Screen (No Login / Password Required)
  if (!joinedRoom) {
    const normalizedInput = normalizeChannelCode(roomCodeInput);
    const canJoin = joinNickname.trim().length >= 1 && normalizedInput.length >= 2 && !joiningChannel;

    return (
      <div className="h-full min-h-0 relative overflow-y-auto bg-[#040712] text-white flex flex-col items-center justify-center p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 bg-[radial-gradient(circle_at_18%_14%,rgba(56,189,248,0.26),transparent_44%),radial-gradient(circle_at_85%_25%,rgba(129,140,248,0.22),transparent_45%),radial-gradient(circle_at_50%_92%,rgba(14,165,233,0.18),transparent_50%)]"
        />

        <button
          onClick={onExitToLudo}
          className="absolute top-[max(1rem,env(safe-area-inset-top))] left-4 z-10 px-4 h-10 rounded-full liquid-glass-pill hover:bg-white/[0.18] flex items-center gap-2 text-xs font-semibold text-white whitespace-nowrap transition active:scale-95"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>Back to Ludo</span>
        </button>

        <button
          type="button"
          onClick={toggleVersityMode}
          className={`absolute top-[max(1rem,env(safe-area-inset-top))] right-4 z-10 px-4 h-10 rounded-full flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap transition active:scale-95 ${
            versityMode
              ? 'bg-emerald-400/25 border border-emerald-300/50 backdrop-blur-xl text-emerald-200 shadow-[inset_0_1px_0_rgba(255,255,255,0.35),0_6px_20px_rgba(16,185,129,0.25)]'
              : 'liquid-glass-pill text-slate-200 hover:bg-white/[0.18]'
          }`}
        >
          <GraduationCap className="w-4 h-4 shrink-0" />
          <span>Versity Mode: {versityMode ? 'ON' : 'OFF'}</span>
        </button>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleJoinChannel(roomCodeInput);
          }}
          className="relative z-10 w-full max-w-sm rounded-[30px] liquid-glass-modal p-5 space-y-4 mt-12"
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-11 rounded-2xl liquid-glass-pill flex items-center justify-center shrink-0 text-sky-300">
              <Users className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="font-display font-bold text-lg text-white truncate">Join Group Chat</h1>
              <p className="text-xs text-slate-300/80 truncate">
                Nickname only · Cloud room (max {MAX_CHANNEL_MEMBERS} people)
              </p>
            </div>
          </div>

          {joinError && (
            <div className="p-3 rounded-2xl bg-rose-500/20 backdrop-blur-xl border border-rose-400/40 text-xs text-rose-100 flex items-start justify-between gap-2">
              <span>{joinError}</span>
              <button
                type="button"
                onClick={() => setJoinError(null)}
                className="text-rose-200 hover:text-white shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          <div className="space-y-3">
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">Your Nickname</label>
              <input
                value={joinNickname}
                onChange={(e) => {
                  setJoinError(null);
                  setJoinNickname(e.target.value);
                }}
                maxLength={24}
                placeholder="Enter your nickname"
                className="w-full h-11 px-4 rounded-2xl bg-white/[0.08] border border-white/20 text-sm text-white placeholder:text-slate-400 focus:outline-none focus:border-sky-300/70 focus:bg-white/[0.12] transition"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="text-xs font-medium text-slate-300">Channel Code</label>
                <button
                  type="button"
                  onClick={() => {
                    setJoinError(null);
                    setRoomCodeInput(Math.random().toString(36).substring(2, 8).toUpperCase());
                  }}
                  className="text-[11px] text-sky-300 hover:text-sky-200 font-semibold"
                >
                  Create New Code
                </button>
              </div>
              <input
                value={roomCodeInput}
                onChange={(e) => {
                  setJoinError(null);
                  setRoomCodeInput(normalizeChannelCode(e.target.value));
                }}
                maxLength={20}
                placeholder="e.g. STAR24"
                className="w-full h-11 px-4 rounded-2xl bg-white/[0.08] border border-white/20 font-mono-num text-center text-lg tracking-widest uppercase text-white placeholder:text-slate-400 focus:outline-none focus:border-sky-300/70 focus:bg-white/[0.12] transition"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={!canJoin}
            className="w-full h-12 rounded-2xl bg-gradient-to-b from-sky-400 to-blue-600 hover:from-sky-300 hover:to-blue-500 disabled:opacity-45 font-display font-bold text-sm text-white shadow-[0_10px_28px_rgba(37,99,235,0.45),inset_0_1px_0_rgba(255,255,255,0.45)] transition active:scale-[0.98] flex items-center justify-center gap-2"
          >
            {joiningChannel ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Users className="w-4 h-4" />
            )}
            <span>{joiningChannel ? 'Joining...' : 'Join Channel'}</span>
          </button>

          {savedChannels.length > 0 && (
            <div className="pt-3 border-t border-white/15 space-y-2">
              <div className="flex items-center justify-between text-[11px] text-slate-300/80 font-semibold">
                <span>Saved Channels</span>
                <button
                  type="button"
                  disabled={refreshingCounts}
                  onClick={() => void refreshSavedChannelCounts()}
                  className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200 disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${refreshingCounts ? 'animate-spin' : ''}`} />
                  <span>{refreshingCounts ? 'Checking...' : 'Check Slots'}</span>
                </button>
              </div>
              <div className="space-y-2 max-h-36 overflow-y-auto no-scrollbar">
                {savedChannels.map((code) => {
                  const info = channelCounts[code];
                  return (
                    <div
                      key={code}
                      className="flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-2xl liquid-glass"
                    >
                      <div className="min-w-0">
                        <div className="font-mono-num text-xs font-bold text-white truncate">
                          {code}
                        </div>
                        <div className="text-[11px] text-slate-300/80">
                          {info
                            ? `${info.memberCount}/${info.maxMembers} members${
                                info.isFull ? ' · Full' : ''
                              }`
                            : `Max ${MAX_CHANNEL_MEMBERS} members`}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={Boolean(info?.isFull) || joiningChannel}
                          onClick={() => {
                            const fallback =
                              joinNickname.trim() ||
                              guestName.trim() ||
                              `Guest ${effectiveGuestId.slice(-3).toUpperCase()}`;
                            void handleJoinChannel(code, fallback);
                          }}
                          className="px-3.5 h-9 rounded-full liquid-glass-pill hover:bg-sky-400/25 disabled:opacity-40 text-xs font-semibold text-sky-200 transition"
                        >
                          {info?.isFull ? 'Full' : 'Open'}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleLeaveChannel(code)}
                          title="Leave Channel"
                          aria-label={`Leave channel ${code}`}
                          className="w-9 h-9 rounded-full bg-rose-500/20 border border-rose-400/35 hover:bg-rose-500/35 text-rose-200 flex items-center justify-center transition"
                        >
                          <LogOut className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </form>
      </div>
    );
  }

  return (
    <div
      ref={chatContainerRef}
      className={`fixed inset-x-0 top-0 h-[100dvh] md:static md:inset-auto md:h-full min-h-0 flex flex-col text-white pt-[env(safe-area-inset-top)] overflow-hidden overscroll-none transition-colors duration-300 ${
        vanishMode ? 'bg-[#090416]' : 'bg-[#040712]'
      }`}
    >
      {/* Ambient iOS Depth Backdrop for Liquid Glass Refraction */}
      <div
        aria-hidden="true"
        className={`pointer-events-none fixed inset-0 transition-opacity duration-500 ${
          vanishMode
            ? 'bg-[radial-gradient(circle_at_18%_16%,rgba(167,139,250,0.22),transparent_44%),radial-gradient(circle_at_84%_24%,rgba(192,132,252,0.18),transparent_42%),radial-gradient(circle_at_50%_88%,rgba(109,40,217,0.24),transparent_54%)]'
            : 'bg-[radial-gradient(circle_at_16%_14%,rgba(56,189,248,0.22),transparent_44%),radial-gradient(circle_at_85%_26%,rgba(99,102,241,0.22),transparent_46%),radial-gradient(circle_at_45%_88%,rgba(14,165,233,0.18),transparent_52%)]'
        }`}
      />

      {/* Locked iPhone Liquid Glass Single-Row Header */}
      <header
        className={`shrink-0 relative z-20 h-14 flex items-center justify-between gap-2 px-3 border-b liquid-glass-bar ${
          vanishMode ? 'border-violet-300/20' : 'border-white/15'
        }`}
      >
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <button
            onClick={onExitToLudo}
            aria-label="Back to Ludo"
            className="w-10 h-10 rounded-full liquid-glass-pill hover:bg-white/[0.18] flex items-center justify-center shrink-0 transition active:scale-95"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>

          <div className="relative shrink-0">
            <div className="w-10 h-10 rounded-full liquid-glass-pill flex items-center justify-center font-display font-bold text-xs text-sky-100">
              {partners.length >= 2 ? (
                <Users className="w-4 h-4" />
              ) : primaryPartner ? (
                primaryPartner.guestName.slice(0, 2).toUpperCase()
              ) : (
                roomCode.slice(0, 2)
              )}
            </div>
            <span
              className={`absolute bottom-0 right-0 w-2.5 h-2.5 rounded-full border-2 border-[#080d1a] ${
                partners.length >= 2
                  ? partners.some((p) => p.online)
                    ? 'bg-emerald-400'
                    : 'bg-zinc-500'
                  : primaryPartner
                  ? primaryPartner.online
                    ? 'bg-emerald-400'
                    : 'bg-zinc-500'
                  : connected
                  ? 'bg-emerald-400'
                  : 'bg-zinc-500'
              }`}
            />
          </div>

          <div className="min-w-0 flex-1">
            <div className="font-display font-bold text-sm text-white truncate leading-tight">
              {partners.length >= 2
                ? partners.map((p) => p.guestName).join(', ')
                : primaryPartner
                ? primaryPartner.guestName
                : `Channel ${roomCode}`}
            </div>
            <div className="text-[11px] text-slate-300/80 truncate flex items-center gap-1.5 leading-tight mt-0.5">
              <span
                className={
                  typingNames.length > 0
                    ? 'text-sky-300 font-medium italic'
                    : partners.length >= 2
                    ? onlineCount > 1
                      ? 'text-emerald-300 font-medium'
                      : 'text-slate-300/80'
                    : primaryPartner
                    ? primaryPartner.online
                      ? 'text-emerald-300 font-medium'
                      : 'text-slate-300/80'
                    : connected
                    ? 'text-emerald-300 font-medium'
                    : 'text-slate-300/80'
                }
              >
                {typingNames.length > 0
                  ? typingNames.length === 1
                    ? `${typingNames[0]} is typing...`
                    : `${typingNames.join(' & ')} are typing...`
                  : partners.length >= 2
                  ? `${onlineCount}/${MAX_CHANNEL_MEMBERS} online`
                  : primaryPartner
                  ? primaryPartner.online
                    ? 'Online'
                    : `Last seen ${formatTime(
                        primaryPartner.lastOfflineAt || primaryPartner.lastOnlineAt
                      )}`
                  : connected
                  ? 'Online'
                  : 'Offline'}
              </span>
              <span aria-hidden="true">·</span>
              <button
                type="button"
                onClick={() => {
                  setJoinError(null);
                  setRoomCode('');
                  setJoinedRoom(false);
                }}
                className="font-mono-num text-sky-200 hover:text-white transition truncate"
                title="Switch or Join Channel"
              >
                {roomCode}
              </button>
            </div>
          </div>
        </div>

        {/* Clean 3-Button Glass Action Cluster */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={() => setShowVanishModal(true)}
            title="Vanish Mode & Timer"
            className={`h-10 rounded-full flex items-center justify-center gap-1 text-xs font-bold transition active:scale-95 ${
              vanishMode
                ? 'px-3 bg-violet-500/45 border border-violet-300/50 backdrop-blur-xl text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.35)]'
                : 'w-10 liquid-glass-pill text-slate-200 hover:bg-white/[0.18]'
            }`}
          >
            <Ghost className="w-4 h-4" />
            {vanishMode && (
              <span className="font-mono-num text-[11px]">
                {formatVanishTimer(vanishTimerSec)}
              </span>
            )}
          </button>

          <button
            onClick={() => setShowNotifModal(true)}
            aria-label="Notifications"
            title="Notifications"
            className={`w-10 h-10 rounded-full flex items-center justify-center transition active:scale-95 ${
              notifEnabled
                ? 'bg-emerald-400/20 border border-emerald-300/40 backdrop-blur-xl text-emerald-200 shadow-[inset_0_1px_0_rgba(255,255,255,0.3)]'
                : 'liquid-glass-pill text-slate-200 hover:bg-white/[0.18]'
            }`}
          >
            {notifEnabled ? <Bell className="w-4 h-4" /> : <BellOff className="w-4 h-4" />}
          </button>

          <button
            onClick={() => {
              setNicknameInput(guestName);
              setNicknameSavedMsg(null);
              setShowSettingsModal(true);
            }}
            aria-label="Chat Settings"
            title="Settings, PIN, Delete & Channel"
            className="w-10 h-10 rounded-full liquid-glass-pill hover:bg-white/[0.18] text-white flex items-center justify-center transition active:scale-95"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Locked Frosted Online Members & Leave Strip */}
      <div
        className={`shrink-0 relative z-20 px-3 py-2 border-b liquid-glass-bar flex items-center justify-between gap-2 ${
          vanishMode ? 'border-violet-300/20' : 'border-white/10'
        }`}
      >
        <div className="flex-1 min-w-0 flex items-center gap-2 overflow-x-auto no-scrollbar">
          {[...members]
            .sort((a, b) => Number(b.online) - Number(a.online))
            .map((m) => {
              const isSelf = m.guestId === effectiveGuestId;
              const seenTs = m.online
                ? m.lastOnlineAt || m.lastOfflineAt
                : m.lastOfflineAt || m.lastOnlineAt;
              if (isSelf) {
                return (
                  <div
                    key={m.guestId}
                    className="shrink-0 flex items-center gap-1.5 text-[11px] whitespace-nowrap pr-1"
                  >
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        m.online ? 'bg-emerald-400' : 'bg-zinc-500'
                      }`}
                    />
                    <span className="font-semibold text-white">
                      {`${guestName || 'You'} (You)`}
                    </span>
                    <span className={m.online ? 'text-emerald-300' : 'text-slate-300/75'}>
                      {m.online ? 'Online' : seenTs ? formatTime(seenTs) : 'Offline'}
                    </span>
                  </div>
                );
              }
              return (
                <button
                  key={m.guestId}
                  type="button"
                  onClick={() => setKickTarget(m)}
                  title={`Kick ${m.guestName}`}
                  aria-label={`Kick ${m.guestName} from channel`}
                  className="shrink-0 flex items-center gap-1.5 px-2.5 h-7 rounded-full liquid-glass-pill hover:bg-rose-500/20 hover:border-rose-400/40 text-[11px] whitespace-nowrap transition active:scale-95"
                >
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      m.online ? 'bg-emerald-400' : 'bg-zinc-500'
                    }`}
                  />
                  <span className="font-semibold text-white">{m.guestName}</span>
                  <span className={m.online ? 'text-emerald-300' : 'text-slate-300/75'}>
                    {m.online ? 'Online' : seenTs ? formatTime(seenTs) : 'Offline'}
                  </span>
                  <UserMinus className="w-3 h-3 text-rose-300 ml-0.5 shrink-0" />
                </button>
              );
            })}
        </div>

        <div className="shrink-0 flex items-center gap-1.5 pl-2 border-l border-white/15">
          <span className="text-[11px] font-mono-num text-slate-300">
            {members.length}/{MAX_CHANNEL_MEMBERS}
          </span>
          <button
            type="button"
            onClick={() => setShowLeaveModal(true)}
            className="flex items-center gap-1 px-2.5 h-7 rounded-full bg-rose-500/25 border border-rose-400/35 hover:bg-rose-500/35 text-[11px] font-semibold text-rose-100 whitespace-nowrap shrink-0 transition"
          >
            <LogOut className="w-3 h-3" />
            <span>Leave</span>
          </button>
        </div>
      </div>

      {/* Vanish Mode Active Glass Banner */}
      {vanishMode && (
        <button
          type="button"
          onClick={() => setShowVanishModal(true)}
          className="shrink-0 relative z-20 w-full bg-violet-500/20 backdrop-blur-xl border-b border-violet-300/25 px-4 py-1.5 flex items-center justify-center gap-2 text-xs text-violet-100 hover:bg-violet-500/30 transition"
        >
          <EyeOff className="w-3.5 h-3.5 text-violet-200 shrink-0" />
          <span>
            Vanish Mode ON ·{' '}
            {vanishTimerSec === 0
              ? 'Disappears on exit'
              : `Auto-vanish in ${formatVanishTimer(vanishTimerSec)}`}
          </span>
        </button>
      )}

      {/* Messages Feed (independently scrollable so header & keyboard stay locked) */}
      <main
        ref={messagesScrollRef}
        className="relative z-10 flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain px-3.5 py-4 space-y-3 max-w-3xl w-full mx-auto"
      >
        {messages.length === 0 && (
          <div className="h-full flex flex-col items-center justify-center text-center py-12">
            <div className="liquid-glass rounded-[30px] p-6 max-w-xs w-full flex flex-col items-center space-y-3.5">
              <div className="w-14 h-14 rounded-2xl liquid-glass-pill flex items-center justify-center">
                <Lock className="w-6 h-6 text-sky-300" />
              </div>
              <div>
                <p className="font-display font-bold text-base text-white">
                  {vanishMode ? 'Vanish Chat Ready' : 'Cloud Room Ready'}
                </p>
                <p className="text-xs text-slate-300/85 mt-1">
                  Share channel code <strong className="text-white font-mono-num">{roomCode}</strong>{' '}
                  (up to {MAX_CHANNEL_MEMBERS} people). Messages stay saved in cloud.
                </p>
              </div>
              <button
                onClick={() => {
                  void navigator.clipboard?.writeText(roomCode);
                  setCopiedCode(true);
                  setTimeout(() => setCopiedCode(false), 1800);
                }}
                className="px-4 h-10 rounded-full liquid-glass-pill hover:bg-white/[0.18] text-xs font-semibold flex items-center gap-2 transition active:scale-95"
              >
                {copiedCode ? (
                  <Check className="w-3.5 h-3.5 text-emerald-300" />
                ) : (
                  <Copy className="w-3.5 h-3.5 text-sky-200" />
                )}
                <span>{copiedCode ? 'Code Copied' : `Copy Code: ${roomCode}`}</span>
              </button>
            </div>
          </div>
        )}

        {messages.map((m) => {
          const isMe = m.senderId === effectiveGuestId;
          const seenByOthersCount = m.seenBy.filter((id) => id !== m.senderId).length;
          const isSeenByOther = seenByOthersCount > 0;
          const accent = getSenderAccent(m.senderId);
          const dragX = swipeOffset?.id === m.id ? swipeOffset.x : 0;
          const swipeReady = dragX >= 44;
          const isHighlighted = highlightedMsgId === m.id;

          const cancelLongPress = () => {
            if (longPressTimerRef.current !== null) {
              clearTimeout(longPressTimerRef.current);
              longPressTimerRef.current = null;
            }
          };

          const finishSwipe = (pointerId: number, el?: HTMLElement | null) => {
            cancelLongPress();
            const tr = swipeTrackerRef.current;
            if (!tr || tr.id !== m.id || tr.pointerId !== pointerId) return;
            if (el) {
              try {
                if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId);
              } catch {
                // ignore
              }
            }
            if (tr.lockedAxis === 'x' && tr.currentX > 8) {
              suppressClickUntilRef.current = Date.now() + 260;
            }
            if (tr.lockedAxis === 'x' && tr.currentX >= 44) {
              setReplyingTo(tr.msg);
              window.setTimeout(() => messageInputRef.current?.focus({ preventScroll: true }), 40);
            }
            swipeTrackerRef.current = null;
            setSwipeOffset(null);
          };

          const quotedReplyBlock = m.replyTo ? (
            <div
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                if (Date.now() < suppressClickUntilRef.current) return;
                scrollToMessage(m.replyTo!.id);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  scrollToMessage(m.replyTo!.id);
                }
              }}
              className={`mb-1.5 px-2.5 py-1.5 rounded-xl border text-left cursor-pointer transition ${
                isMe
                  ? 'bg-black/20 border-white/25 text-white/95 hover:bg-black/30'
                  : 'bg-white/[0.08] border-white/15 text-slate-100 hover:bg-white/[0.14]'
              }`}
            >
              <div className="text-[10px] font-bold opacity-90 truncate">
                {m.replyTo.senderId === effectiveGuestId ? 'You' : m.replyTo.senderName}
              </div>
              <div className="text-[11px] opacity-80 truncate">
                {formatReplyPreview(m.replyTo)}
              </div>
            </div>
          ) : null;

          return (
            <div
              key={m.id}
              data-msg-id={m.id}
              onContextMenu={(e) => {
                e.preventDefault();
                cancelLongPress();
                setActionTargetMsg(m);
              }}
              onPointerDown={(e) => {
                if (e.pointerType === 'mouse' && e.button !== 0) return;
                cancelLongPress();
                longPressTimerRef.current = window.setTimeout(() => {
                  longPressTimerRef.current = null;
                  suppressClickUntilRef.current = Date.now() + 550;
                  if (typeof navigator !== 'undefined' && navigator.vibrate) {
                    navigator.vibrate(18);
                  }
                  setActionTargetMsg(m);
                }, 450);
                swipeTrackerRef.current = {
                  id: m.id,
                  msg: m,
                  pointerId: e.pointerId,
                  startX: e.clientX,
                  startY: e.clientY,
                  currentX: 0,
                  lockedAxis: 'none',
                  triggeredHaptic: false,
                };
              }}
              onPointerMove={(e) => {
                const tr = swipeTrackerRef.current;
                if (!tr || tr.id !== m.id || tr.pointerId !== e.pointerId) return;
                const dx = e.clientX - tr.startX;
                const dy = e.clientY - tr.startY;
                if (Math.hypot(dx, dy) > 8) {
                  cancelLongPress();
                }
                if (tr.lockedAxis === 'none') {
                  if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) {
                    tr.lockedAxis = 'y';
                    return;
                  }
                  if (dx > 10 && dx > Math.abs(dy)) {
                    tr.lockedAxis = 'x';
                    try {
                      e.currentTarget.setPointerCapture(e.pointerId);
                    } catch {
                      // ignore
                    }
                  } else {
                    return;
                  }
                }
                if (tr.lockedAxis !== 'x') return;
                const clamped = Math.max(0, Math.min(72, dx));
                tr.currentX = clamped;
                setSwipeOffset({ id: m.id, x: clamped });
                if (clamped >= 44 && !tr.triggeredHaptic) {
                  tr.triggeredHaptic = true;
                  if (typeof navigator !== 'undefined' && navigator.vibrate) {
                    navigator.vibrate(12);
                  }
                }
              }}
              onPointerUp={(e) => finishSwipe(e.pointerId, e.currentTarget)}
              onPointerCancel={(e) => finishSwipe(e.pointerId, e.currentTarget)}
              className={`relative touch-pan-y select-none rounded-2xl transition-colors duration-300 ${
                isHighlighted ? 'bg-sky-400/20 ring-1 ring-sky-300/60 px-1.5 py-1 -mx-1.5' : ''
              }`}
            >
              {/* Left Reply Icon Reveal During Right Swipe */}
              {dragX > 4 && (
                <div
                  className="absolute left-1 top-1/2 -translate-y-1/2 pointer-events-none flex items-center justify-center"
                  style={{
                    opacity: Math.min(1, dragX / 40),
                    transform: `translateY(-50%) scale(${swipeReady ? 1.08 : 0.85 + Math.min(0.15, dragX / 300)})`,
                  }}
                >
                  <div
                    className={`w-8 h-8 rounded-full flex items-center justify-center transition-colors ${
                      swipeReady
                        ? 'bg-sky-500 text-white shadow-lg shadow-sky-500/35'
                        : 'liquid-glass-pill text-slate-200'
                    }`}
                  >
                    <Reply className="w-4 h-4" />
                  </div>
                </div>
              )}

              <div
                style={{
                  transform: dragX > 0 ? `translateX(${dragX}px)` : undefined,
                  transition: dragX > 0 ? 'none' : 'transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
                }}
                className={`flex flex-col ${isMe ? 'items-end' : 'items-start'}`}
              >
                <div className="flex items-center gap-1.5 text-[10px] text-slate-300/75 mb-1 px-1.5">
                  <span className={isMe ? 'text-slate-200 font-semibold' : `${accent.name} font-semibold`}>
                    {isMe ? 'You' : m.senderName}
                  </span>
                  <span>·</span>
                  <span className="font-mono-num">{formatTime(m.createdAt)}</span>
                  {m.vanish && (
                    <>
                      <span>·</span>
                      <span className="text-violet-300 flex items-center gap-0.5">
                        <Ghost className="w-2.5 h-2.5" /> Vanish
                      </span>
                    </>
                  )}
                </div>

                {m.type === 'text' ? (
                  <div
                    className={`max-w-[82%] px-3.5 py-2.5 text-sm leading-relaxed break-words ${
                      m.vanish
                        ? isMe
                          ? 'rounded-[22px] rounded-br-[6px] liquid-bubble-vanish-me text-white'
                          : 'rounded-[22px] rounded-bl-[6px] liquid-bubble-vanish-them text-violet-100'
                        : isMe
                        ? 'rounded-[22px] rounded-br-[6px] liquid-bubble-me text-white'
                        : 'rounded-[22px] rounded-bl-[6px] liquid-bubble-them text-white'
                    }`}
                  >
                    {quotedReplyBlock}
                    <div>{m.text}</div>
                  </div>
                ) : m.vanish && !isMe ? (
                  /* Tap-to-view Vanish Snap Card */
                  <button
                    onClick={() => handleOpenSnap(m)}
                    className="px-4 py-3 rounded-[22px] rounded-bl-[6px] liquid-bubble-vanish-me text-white flex flex-col items-stretch gap-1.5 active:scale-95 transition max-w-[82%]"
                  >
                    {quotedReplyBlock}
                    <div className="flex items-center gap-2.5">
                      {m.type === 'video' ? (
                        <Video className="w-5 h-5 shrink-0" />
                      ) : m.type === 'voice' ? (
                        <Mic className="w-5 h-5 shrink-0" />
                      ) : (
                        <Camera className="w-5 h-5 shrink-0" />
                      )}
                      <div className="text-left">
                        <div className="text-xs font-bold">
                          {m.type === 'video'
                            ? 'Tap to view Video Snap'
                            : m.type === 'voice'
                            ? `Tap to listen Voice (${m.durationSec || 0}s)`
                            : 'Tap to view Photo Snap'}
                        </div>
                        <div className="text-[10px] text-white/80">
                          {m.type === 'voice' ? 'Disappears after listening' : 'Disappears after viewing'}
                        </div>
                      </div>
                    </div>
                  </button>
                ) : m.type === 'voice' ? (
                  /* Voice Message Liquid Bubble */
                  <div
                    className={`px-3.5 py-2.5 flex flex-col gap-1.5 max-w-[85%] ${
                      m.vanish
                        ? isMe
                          ? 'rounded-[22px] rounded-br-[6px] liquid-bubble-vanish-me text-white'
                          : 'rounded-[22px] rounded-bl-[6px] liquid-bubble-vanish-them text-white'
                        : isMe
                        ? 'rounded-[22px] rounded-br-[6px] liquid-bubble-me text-white'
                        : 'rounded-[22px] rounded-bl-[6px] liquid-bubble-them text-white'
                    }`}
                  >
                    {quotedReplyBlock}
                    <div className="flex items-center gap-2.5">
                      <div className="w-8 h-8 rounded-full bg-white/20 border border-white/25 flex items-center justify-center shrink-0">
                        <Mic className="w-4 h-4 text-emerald-300" />
                      </div>
                      <div className="min-w-0 flex flex-col gap-1">
                        <CloudAudio
                          mediaUrl={m.mediaUrl}
                          mimeType={m.mimeType}
                          className="h-8 w-44 sm:w-52"
                        />
                        {typeof m.durationSec === 'number' && (
                          <span className="text-[10px] font-mono-num text-white/80">
                            Voice · {Math.floor(m.durationSec / 60)}:
                            {String(m.durationSec % 60).padStart(2, '0')}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                ) : (
                  /* Standard Photo / Video Liquid Glass Bubble */
                  <div
                    onClick={() => handleOpenSnap(m)}
                    className={`max-w-[74%] rounded-[22px] overflow-hidden liquid-glass cursor-pointer active:scale-[0.98] transition ${
                      isMe ? 'rounded-br-[6px]' : 'rounded-bl-[6px]'
                    }`}
                  >
                    {quotedReplyBlock && <div className="px-2.5 pt-2.5">{quotedReplyBlock}</div>}
                    <div className="relative bg-black/35">
                      {m.type === 'photo' ? (
                        <CloudPhoto
                          mediaUrl={m.mediaUrl}
                          mimeType={m.mimeType}
                          alt={m.caption || 'Photo snap'}
                          className="max-h-80 w-full object-contain"
                        />
                      ) : (
                        <div className="relative min-h-[120px] min-w-[180px] bg-black/40 flex items-center justify-center">
                          <CloudVideo
                            mediaUrl={m.mediaUrl}
                            mimeType={m.mimeType}
                            muted
                            lazyIfUncached
                            className="max-h-80 w-full object-contain"
                          />
                          <div className="absolute inset-0 bg-black/25 flex items-center justify-center pointer-events-none">
                            <div className="px-3.5 py-2 rounded-full liquid-glass-pill text-xs font-bold text-white flex items-center gap-1.5">
                              <Video className="w-3.5 h-3.5 text-sky-300" />
                              <span>Tap to play {m.durationSec ? `(${m.durationSec}s)` : ''}</span>
                            </div>
                          </div>
                        </div>
                      )}
                      {m.mediaUrl && (
                        <button
                          type="button"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => void handleDownloadMedia(m, e)}
                          disabled={downloadingMediaId === m.id}
                          title={`Download ${m.type}`}
                          aria-label={`Download ${m.type}`}
                          className="absolute bottom-2.5 right-2.5 z-10 w-8 h-8 rounded-full liquid-glass-pill hover:bg-sky-500/40 text-white flex items-center justify-center shadow-lg transition active:scale-90 disabled:opacity-60"
                        >
                          {downloadingMediaId === m.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Download className="w-3.5 h-3.5" />
                          )}
                        </button>
                      )}
                    </div>
                    {m.caption && (
                      <div className="px-3.5 py-2 text-xs text-white/95 bg-white/[0.06] backdrop-blur-md border-t border-white/15">
                        {m.caption}
                      </div>
                    )}
                  </div>
                )}

                {isMe && (
                  <div className="text-[10px] text-slate-300/75 mt-1 px-1.5 flex items-center gap-1">
                    <Eye className="w-2.5 h-2.5" />
                    <span>
                      {isSeenByOther
                        ? partners.length > 1
                          ? `Seen by ${seenByOthersCount}`
                          : 'Seen'
                        : 'Sent'}
                    </span>
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {typingNames.length > 0 && (
          <div className="inline-flex items-center px-3 py-1 rounded-full liquid-glass-pill text-xs text-sky-200 italic">
            {typingNames.length === 1
              ? `${typingNames[0]} is typing...`
              : `${typingNames.join(' & ')} are typing...`}
          </div>
        )}
        <div ref={messagesEndRef} />
      </main>

      {/* Download Success / Error Banner */}
      {downloadNotice && (
        <div
          className={`shrink-0 relative z-20 mx-3 mb-1.5 px-3.5 py-2 rounded-2xl backdrop-blur-xl border text-white text-xs flex items-center justify-between gap-2 shadow-lg max-w-3xl sm:mx-auto sm:w-full ${
            downloadNotice.isError
              ? 'bg-rose-500/85 border-rose-300/40'
              : 'bg-emerald-500/80 border-emerald-300/45'
          }`}
        >
          <span>{downloadNotice.text}</span>
          <button type="button" onClick={() => setDownloadNotice(null)} className="shrink-0 p-1">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Media Compression / Upload Progress Banner */}
      {uploadingMedia && uploadingStatusText && (
        <div className="shrink-0 relative z-20 mx-3 mb-1.5 px-3.5 py-2 rounded-2xl liquid-glass border border-sky-300/35 text-sky-100 text-xs flex items-center gap-2 shadow-lg max-w-3xl sm:mx-auto sm:w-full">
          <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-300 shrink-0" />
          <span>{uploadingStatusText}</span>
        </div>
      )}

      {/* Media Upload / Voice Error Banner */}
      {mediaError && (
        <div className="shrink-0 relative z-20 mx-3 mb-1.5 px-3.5 py-2 rounded-2xl bg-rose-500/85 backdrop-blur-xl border border-rose-300/40 text-white text-xs flex items-center justify-between gap-2 shadow-lg">
          <span>{mediaError}</span>
          <button type="button" onClick={() => setMediaError(null)} className="shrink-0 p-1">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Hidden Gallery Input for Picture & Video */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/*"
        onChange={(e) => void handleGalleryFileSelected(e)}
        className="hidden"
      />

      {/* Live Typing Pill Pinned Above Composer (always visible even if scrolled up) */}
      {typingNames.length > 0 && (
        <div className="shrink-0 relative z-20 px-3 pt-1 max-w-3xl w-full mx-auto">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full liquid-glass-pill text-xs text-sky-200 italic">
            <span className="w-1.5 h-1.5 rounded-full bg-sky-300 animate-pulse" />
            <span>
              {typingNames.length === 1
                ? `${typingNames[0]} is typing...`
                : `${typingNames.join(' & ')} are typing...`}
            </span>
          </div>
        </div>
      )}

      {/* Replying-To Frosted Banner Locked Above Composer */}
      {replyingTo && (
        <div className="shrink-0 relative z-20 px-3 pt-1 max-w-3xl w-full mx-auto">
          <div className="px-3.5 py-2 rounded-2xl liquid-glass flex items-center justify-between gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1 text-[11px] font-bold text-sky-300 truncate">
                <Reply className="w-3 h-3 shrink-0" />
                <span>
                  Replying to {replyingTo.senderId === effectiveGuestId ? 'You' : replyingTo.senderName}
                </span>
              </div>
              <div className="text-xs text-slate-200 truncate">{formatReplyPreview(replyingTo)}</div>
            </div>
            <button
              type="button"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => setReplyingTo(null)}
              aria-label="Cancel reply"
              className="w-9 h-9 rounded-full liquid-glass-pill hover:bg-white/20 text-slate-200 flex items-center justify-center shrink-0 transition"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Floating iPhone Liquid Glass Bottom Composer (keyboard-locked on Send) */}
      <footer className="shrink-0 relative z-20 px-2.5 pt-1.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] max-w-3xl w-full mx-auto">
        {isRecordingVoice ? (
          <div
            className={`p-1.5 rounded-[28px] liquid-glass-bar border flex items-center justify-between gap-2 ${
              vanishMode ? 'border-violet-300/30' : 'border-white/20'
            }`}
          >
            <button
              type="button"
              onClick={() => stopVoiceRecording(false)}
              aria-label="Cancel voice recording"
              className="w-10 h-10 rounded-full liquid-glass-pill hover:bg-rose-500/30 text-rose-200 flex items-center justify-center shrink-0 transition"
            >
              <X className="w-5 h-5" />
            </button>

            <div className="flex-1 flex items-center justify-center gap-2.5 h-10 px-3 rounded-full bg-rose-500/20 border border-rose-400/35">
              <span className="w-2.5 h-2.5 rounded-full bg-rose-400" />
              <span className="text-xs font-semibold text-rose-100">Recording voice</span>
              <span className="font-mono-num text-xs font-bold text-white">
                {Math.floor(voiceSeconds / 60)}:{String(voiceSeconds % 60).padStart(2, '0')}
              </span>
            </div>

            <button
              type="button"
              onClick={() => stopVoiceRecording(true)}
              aria-label="Send voice message"
              className="w-10 h-10 rounded-full bg-gradient-to-b from-emerald-400 to-emerald-600 text-slate-950 flex items-center justify-center shrink-0 shadow-[0_6px_18px_rgba(16,185,129,0.45),inset_0_1px_0_rgba(255,255,255,0.45)] active:scale-95 transition"
            >
              <Send className="w-4 h-4" />
            </button>
          </div>
        ) : (
          <form
            onSubmit={(e) => void sendTextMessage(e)}
            className={`p-1.5 rounded-[28px] liquid-glass-bar border flex items-center gap-1.5 ${
              vanishMode ? 'border-violet-300/30' : 'border-white/20'
            }`}
          >
            <button
              type="button"
              disabled={uploadingMedia}
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => setShowCamera(true)}
              aria-label="Open Camera for Photo or Video"
              title="Camera (Photo / Video)"
              className="w-10 h-10 rounded-full bg-gradient-to-b from-amber-300 to-amber-500 disabled:opacity-50 text-black flex items-center justify-center shrink-0 shadow-[0_4px_14px_rgba(245,158,11,0.38),inset_0_1px_0_rgba(255,255,255,0.55)] active:scale-95 transition"
            >
              <Camera className="w-4 h-4" />
            </button>

            <button
              type="button"
              disabled={uploadingMedia}
              onPointerDown={(e) => e.preventDefault()}
              onClick={openGalleryPicker}
              aria-label="Send Picture or Video from Gallery"
              title="Send Pic / Video"
              className="w-10 h-10 rounded-full liquid-glass-pill hover:bg-sky-400/25 disabled:opacity-50 text-sky-200 flex items-center justify-center shrink-0 active:scale-95 transition"
            >
              {uploadingMedia ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <ImageIcon className="w-4 h-4" />
              )}
            </button>

            <input
              ref={messageInputRef}
              value={textInput}
              onChange={(e) => handleTyping(e.target.value)}
              enterKeyHint="send"
              onFocus={() => {
                window.setTimeout(() => {
                  const scroller = messagesScrollRef.current;
                  if (scroller) scroller.scrollTop = scroller.scrollHeight;
                }, 120);
              }}
              placeholder={vanishMode ? 'Vanishing message...' : 'Message...'}
              className="flex-1 min-w-0 h-10 px-4 rounded-full bg-white/[0.08] border border-white/15 text-sm text-white placeholder:text-slate-300/70 focus:outline-none focus:border-sky-300/60 focus:bg-white/[0.12] transition"
            />

            {/* Single persistent non-stealing button keeps mobile soft keyboard locked on Send */}
            <button
              type="button"
              tabIndex={-1}
              disabled={!textInput.trim() && uploadingMedia}
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (textInput.trim()) {
                  void sendTextMessage();
                } else {
                  void startVoiceRecording();
                }
              }}
              aria-label={textInput.trim() ? 'Send Message' : 'Record Voice Message'}
              title={textInput.trim() ? 'Send Message' : 'Voice Message'}
              className={`w-10 h-10 rounded-full flex items-center justify-center shrink-0 active:scale-95 transition ${
                textInput.trim()
                  ? 'bg-gradient-to-b from-sky-400 to-blue-600 text-white shadow-[0_6px_18px_rgba(37,99,235,0.45),inset_0_1px_0_rgba(255,255,255,0.45)]'
                  : 'bg-gradient-to-b from-emerald-400 to-emerald-600 disabled:opacity-50 text-slate-950 shadow-[0_6px_18px_rgba(16,185,129,0.38),inset_0_1px_0_rgba(255,255,255,0.45)]'
              }`}
            >
              {textInput.trim() ? <Send className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
          </form>
        )}
      </footer>

      {/* Snapchat-style Camera Overlay */}
      {showCamera && (
        <SnapchatCamera
          vanishDefault={vanishMode}
          onClose={() => setShowCamera(false)}
          onSendMedia={handleSendCameraMedia}
        />
      )}

      {/* Fullscreen Snap Viewer */}
      {activeSnap && (
        <div className="fixed inset-0 z-50 bg-black/95 backdrop-blur-2xl flex flex-col justify-between">
          <div className="p-4 pt-[max(1rem,env(safe-area-inset-top))] flex items-center justify-between gap-2 liquid-glass-bar border-b border-white/15 z-10">
            <div className="min-w-0">
              <div className="font-display font-bold text-sm text-white truncate">{activeSnap.senderName}</div>
              <div className="text-[11px] text-slate-300">
                {activeSnap.vanish ? 'Vanishes after closing' : formatTime(activeSnap.createdAt)}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {activeSnap.mediaUrl && (activeSnap.type === 'photo' || activeSnap.type === 'video') && (
                <button
                  type="button"
                  onClick={() => void handleDownloadMedia(activeSnap)}
                  disabled={downloadingMediaId === activeSnap.id}
                  aria-label={`Download ${activeSnap.type}`}
                  title={`Download ${activeSnap.type}`}
                  className="px-3.5 h-11 rounded-full liquid-glass-pill text-white flex items-center justify-center gap-1.5 hover:bg-sky-500/30 transition active:scale-95 disabled:opacity-60 text-xs font-semibold"
                >
                  {downloadingMediaId === activeSnap.id ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Download className="w-4 h-4" />
                  )}
                  <span>{downloadingMediaId === activeSnap.id ? 'Saving...' : 'Save'}</span>
                </button>
              )}
              <button
                onClick={handleCloseSnap}
                aria-label="Close viewer"
                className="w-11 h-11 rounded-full liquid-glass-pill text-white flex items-center justify-center hover:bg-white/20 transition"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {downloadNotice && (
            <div
              className={`mx-4 mt-2 px-3.5 py-2 rounded-2xl backdrop-blur-xl border text-white text-xs text-center shadow-lg ${
                downloadNotice.isError
                  ? 'bg-rose-500/85 border-rose-300/40'
                  : 'bg-emerald-500/80 border-emerald-300/45'
              }`}
            >
              {downloadNotice.text}
            </div>
          )}

          <div className="flex-1 flex items-center justify-center overflow-hidden p-4 min-h-0">
            {activeSnap.type === 'photo' ? (
              <CloudPhoto
                mediaUrl={activeSnap.mediaUrl}
                mimeType={activeSnap.mimeType}
                alt={activeSnap.caption || 'Snap'}
                className="max-h-full max-w-full object-contain rounded-2xl"
              />
            ) : activeSnap.type === 'voice' ? (
              <div className="w-full max-w-xs rounded-[30px] liquid-glass-modal p-6 flex flex-col items-center gap-4 text-center">
                <div className="w-16 h-16 rounded-full liquid-glass-pill flex items-center justify-center">
                  <Mic className="w-8 h-8 text-violet-300" />
                </div>
                <div className="text-sm font-bold text-white">Voice Message</div>
                <CloudAudio
                  mediaUrl={activeSnap.mediaUrl}
                  mimeType={activeSnap.mimeType}
                  autoPlay
                  className="w-full"
                />
              </div>
            ) : (
              <CloudVideo
                mediaUrl={activeSnap.mediaUrl}
                mimeType={activeSnap.mimeType}
                autoPlay
                controls
                preload="auto"
                className="max-h-full max-w-full object-contain rounded-2xl"
              />
            )}
          </div>

          {activeSnap.caption && (
            <div className="p-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-center liquid-glass-bar border-t border-white/15 text-sm text-white">
              {activeSnap.caption}
            </div>
          )}
        </div>
      )}

      {/* Vanish Mode & Timer Modal */}
      {showVanishModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-[30px] liquid-glass-modal border-violet-300/30 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Ghost className="w-5 h-5 text-violet-300" />
                <h3 className="font-display font-bold text-lg text-white">Vanish Mode &amp; Timer</h3>
              </div>
              <button
                onClick={() => setShowVanishModal(false)}
                className="w-9 h-9 rounded-full liquid-glass-pill flex items-center justify-center text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex items-center justify-between p-3.5 rounded-2xl liquid-glass">
              <div>
                <div className="text-sm font-semibold text-white">Vanish Mode</div>
                <div className="text-[11px] text-slate-300/80">
                  Auto-delete seen messages &amp; snaps
                </div>
              </div>
              <button
                onClick={() => applyVanishSettings(!vanishMode, vanishTimerSec)}
                className={`px-4 h-9 rounded-full text-xs font-bold transition ${
                  vanishMode
                    ? 'bg-gradient-to-b from-violet-400 to-violet-600 text-white shadow-[0_6px_16px_rgba(124,58,237,0.45)]'
                    : 'liquid-glass-pill text-slate-200'
                }`}
              >
                {vanishMode ? 'ON' : 'OFF'}
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <Timer className="w-3.5 h-3.5 text-violet-300" />
                <span>Disappear After Seen</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {[
                  { label: '10s', val: 10 },
                  { label: '30s', val: 30 },
                  { label: '1m', val: 60 },
                  { label: '5m', val: 300 },
                  { label: '10m', val: 600 },
                  { label: '1hr', val: 3600 },
                  { label: '24hr', val: 86400 },
                ].map((opt) => {
                  const selected = vanishTimerSec === opt.val;
                  return (
                    <button
                      key={opt.val}
                      type="button"
                      onClick={() => applyVanishSettings(true, opt.val)}
                      className={`h-10 flex-1 min-w-[68px] rounded-2xl font-mono-num text-xs font-bold transition ${
                        selected
                          ? 'bg-gradient-to-b from-violet-400 to-violet-600 border border-violet-200/50 text-white shadow-md'
                          : 'liquid-glass text-slate-200 hover:bg-white/[0.14]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <button
              onClick={() => setShowVanishModal(false)}
              className="w-full h-11 rounded-2xl liquid-glass-pill hover:bg-white/[0.18] font-display font-bold text-xs text-white transition"
            >
              Done
            </button>
          </div>
        </div>
      )}

      {/* Notification, Panel Bar & Vibration Settings Modal */}
      {showNotifModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-[30px] liquid-glass-modal p-5 space-y-3.5 max-h-[88vh] overflow-y-auto no-scrollbar">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Bell className="w-5 h-5 text-emerald-300" />
                <h3 className="font-display font-bold text-lg text-white">Notifications &amp; Alerts</h3>
              </div>
              <button
                onClick={() => setShowNotifModal(false)}
                className="w-9 h-9 rounded-full liquid-glass-pill flex items-center justify-center text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5">
              {/* Master Notifications ON/OFF */}
              <div className="flex items-center justify-between p-3.5 rounded-2xl liquid-glass">
                <div className="flex items-center gap-2.5">
                  {notifEnabled ? (
                    <Bell className="w-4 h-4 text-emerald-300" />
                  ) : (
                    <BellOff className="w-4 h-4 text-slate-400" />
                  )}
                  <div>
                    <div className="text-xs font-semibold text-white">Notifications</div>
                    <div className="text-[10px] text-slate-300/80">
                      Turn all chat alerts on or off
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => void handleToggleNotifications()}
                  className={`px-3.5 h-8 rounded-full text-xs font-bold transition ${
                    notifEnabled ? 'bg-emerald-400 text-slate-950' : 'liquid-glass-pill text-slate-200'
                  }`}
                >
                  {notifEnabled ? 'ON' : 'OFF'}
                </button>
              </div>

              {/* 24/7 Background Alerts (Even When App Closed) */}
              <div className="flex items-center justify-between p-3.5 rounded-2xl liquid-glass">
                <div className="flex items-center gap-2.5 pr-2">
                  <Zap
                    className={`w-4 h-4 shrink-0 ${
                      alwaysOn247 && notifEnabled ? 'text-amber-300' : 'text-slate-400'
                    }`}
                  />
                  <div>
                    <div className="text-xs font-semibold text-white">24/7 Alerts (App Closed)</div>
                    <div className="text-[10px] text-slate-300/80">
                      Stay running in background to alert when app is closed
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => void handleToggleAlwaysOn247()}
                  className={`px-3.5 h-8 rounded-full text-xs font-bold shrink-0 transition ${
                    alwaysOn247 ? 'bg-amber-400 text-black' : 'liquid-glass-pill text-slate-200'
                  }`}
                >
                  {alwaysOn247 ? 'ON' : 'OFF'}
                </button>
              </div>

              {isNativeAndroid() && (
                <div className="p-3.5 rounded-2xl liquid-glass flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold text-white">
                      {nativePermStatus.hasPermission &&
                      nativePermStatus.batteryIgnored &&
                      nativePermStatus.exactAlarmAllowed
                        ? 'Android 24/7 Permissions Ready'
                        : 'Android Permission Needed'}
                    </div>
                    <div className="text-[10px] text-slate-300/80">
                      {!nativePermStatus.hasPermission
                        ? 'Allow notification popup & panel permission'
                        : !nativePermStatus.batteryIgnored
                        ? 'Allow unrestricted battery so alerts never stop'
                        : !nativePermStatus.exactAlarmAllowed
                        ? 'Allow Alarms & Reminders so locked-screen alerts stay instant'
                        : 'Notification popup + unrestricted background + exact alarms granted'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      requestNativePermissions(true);
                      window.setTimeout(() => {
                        setNativePermStatus(getNativeNotificationStatus());
                      }, 500);
                    }}
                    className={`px-3.5 h-8 rounded-full text-[11px] font-bold shrink-0 transition ${
                      nativePermStatus.hasPermission &&
                      nativePermStatus.batteryIgnored &&
                      nativePermStatus.exactAlarmAllowed
                        ? 'bg-emerald-400/20 text-emerald-200 border border-emerald-300/40'
                        : 'bg-sky-500 hover:bg-sky-400 text-white'
                    }`}
                  >
                    {nativePermStatus.hasPermission &&
                    nativePermStatus.batteryIgnored &&
                    nativePermStatus.exactAlarmAllowed
                      ? 'Granted'
                      : 'Allow Auto'}
                  </button>
                </div>
              )}

              {/* Show on Notification Panel Bar ON/OFF */}
              <div className="flex items-center justify-between p-3.5 rounded-2xl liquid-glass">
                <div className="flex items-center gap-2.5">
                  <Smartphone className="w-4 h-4 text-sky-300" />
                  <div>
                    <div className="text-xs font-semibold text-white">Show on Notification Panel</div>
                    <div className="text-[10px] text-slate-300/80">
                      Show popup banner &amp; phone notification panel bar
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => {
                    const next = !panelNotification;
                    setPanelNotification(next);
                    void updatePushPreferences({ guestId: effectiveGuestId, panelNotification: next });
                  }}
                  className={`px-3.5 h-8 rounded-full text-xs font-bold transition ${
                    panelNotification
                      ? 'bg-sky-400 text-slate-950'
                      : 'liquid-glass-pill text-slate-200'
                  }`}
                >
                  {panelNotification ? 'ON' : 'OFF'}
                </button>
              </div>

              {/* Vibration ON/OFF */}
              <div className="flex items-center justify-between p-3.5 rounded-2xl liquid-glass">
                <div className="flex items-center gap-2.5">
                  <Vibrate className="w-4 h-4 text-indigo-300" />
                  <div>
                    <div className="text-xs font-semibold text-white">Vibration</div>
                    <div className="text-[10px] text-slate-300/80">
                      Vibrate when new message arrives
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => {
                    const next = !vibrationEnabled;
                    setVibrationEnabled(next);
                    if (next && typeof navigator !== 'undefined' && navigator.vibrate) {
                      navigator.vibrate(80);
                    }
                    void updatePushPreferences({ guestId: effectiveGuestId, vibration: next });
                  }}
                  className={`px-3.5 h-8 rounded-full text-xs font-bold transition ${
                    vibrationEnabled
                      ? 'bg-indigo-400 text-slate-950'
                      : 'liquid-glass-pill text-slate-200'
                  }`}
                >
                  {vibrationEnabled ? 'ON' : 'OFF'}
                </button>
              </div>

              {/* Notification Chat Preview ON/OFF */}
              <div className="flex items-center justify-between p-3.5 rounded-2xl liquid-glass">
                <div className="flex items-center gap-2.5">
                  {chatPreview ? (
                    <Eye className="w-4 h-4 text-violet-300" />
                  ) : (
                    <EyeOff className="w-4 h-4 text-slate-400" />
                  )}
                  <div>
                    <div className="text-xs font-semibold text-white">Chat Preview</div>
                    <div className="text-[10px] text-slate-300/80">
                      Show exact chat message text in popup &amp; panel
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => {
                    const next = !chatPreview;
                    setChatPreview(next);
                    void updatePushPreferences({ guestId: effectiveGuestId, chatPreview: next });
                  }}
                  className={`px-3.5 h-8 rounded-full text-xs font-bold transition ${
                    chatPreview ? 'bg-violet-500 text-white' : 'liquid-glass-pill text-slate-200'
                  }`}
                >
                  {chatPreview ? 'ON' : 'OFF'}
                </button>
              </div>

              {/* Discreet Lock-Screen Text */}
              <div className="flex items-center justify-between p-3.5 rounded-2xl liquid-glass">
                <div className="flex items-center gap-2.5">
                  <Shield className="w-4 h-4 text-amber-300" />
                  <div>
                    <div className="text-xs font-semibold text-white">Discreet Lock-Screen Text</div>
                    <div className="text-[10px] text-slate-300/80">
                      Show Ludo text instead of chat preview
                    </div>
                  </div>
                </div>
                <button
                  onClick={() => {
                    const next = !discreetMode;
                    setDiscreetMode(next);
                    void updatePushPreferences({ guestId: effectiveGuestId, discreetMode: next });
                  }}
                  className={`px-3.5 h-8 rounded-full text-xs font-bold transition ${
                    discreetMode ? 'bg-amber-400 text-black' : 'liquid-glass-pill text-slate-200'
                  }`}
                >
                  {discreetMode ? 'ON' : 'OFF'}
                </button>
              </div>

              {/* Partner Online Alerts */}
              <div className="flex items-center justify-between p-3.5 rounded-2xl liquid-glass">
                <div>
                  <div className="text-xs font-semibold text-white">Partner Online Alerts</div>
                  <div className="text-[10px] text-slate-300/80">
                    Notify when partner comes online
                  </div>
                </div>
                <button
                  onClick={() => {
                    const next = !notifyOnline;
                    setNotifyOnline(next);
                    void updatePushPreferences({ guestId: effectiveGuestId, notifyOnline: next });
                  }}
                  className={`px-3.5 h-8 rounded-full text-xs font-bold transition ${
                    notifyOnline ? 'bg-emerald-400 text-slate-950' : 'liquid-glass-pill text-slate-200'
                  }`}
                >
                  {notifyOnline ? 'ON' : 'OFF'}
                </button>
              </div>

              {notifEnabled && panelNotification && (
                <button
                  onClick={async () => {
                    const sent = await triggerTestPush(
                      effectiveGuestId,
                      discreetMode,
                      vibrationEnabled,
                      chatPreview
                    );
                    setNotifStatusMsg(
                      sent
                        ? 'Test popup notification sent!'
                        : isNativeAndroid()
                        ? 'Please allow notification permission in the prompt.'
                        : 'Could not send test notification.'
                    );
                  }}
                  className="w-full h-11 rounded-2xl liquid-glass-pill hover:bg-white/[0.18] text-xs font-semibold text-white transition"
                >
                  Send Test Notification
                </button>
              )}
            </div>

            {notifStatusMsg && (
              <div className="p-3 rounded-2xl liquid-glass text-xs text-emerald-300">
                {notifStatusMsg}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Delete All Chat Confirmation Modal */}
      {showClearModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-xs rounded-[30px] liquid-glass-modal border-rose-400/35 p-5 space-y-4 text-center">
            <div className="w-12 h-12 rounded-2xl bg-rose-500/20 border border-rose-400/35 text-rose-300 flex items-center justify-center mx-auto">
              <Trash2 className="w-6 h-6" />
            </div>
            <div>
              <h3 className="font-display font-bold text-lg text-white">Delete All Chat?</h3>
              <p className="text-xs text-slate-300 mt-1">
                All messages, photos, and videos in this room will be permanently deleted for everyone.
              </p>
            </div>
            <div className="flex gap-2.5">
              <button
                type="button"
                onClick={() => setShowClearModal(false)}
                className="flex-1 h-11 rounded-2xl liquid-glass-pill hover:bg-white/[0.18] font-display font-bold text-xs text-white transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleDeleteAllChat()}
                className="flex-1 h-11 rounded-2xl bg-gradient-to-b from-rose-500 to-rose-700 hover:from-rose-400 hover:to-rose-600 font-display font-bold text-xs text-white shadow-lg transition"
              >
                Delete All
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Chat Password (This Device Only) Modal */}
      {showPinSettingsModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-[30px] liquid-glass-modal p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="font-display font-bold text-sm text-white">
                Chat Password (This Device Only)
              </h3>
              <button
                onClick={() => setShowPinSettingsModal(false)}
                className="w-9 h-9 rounded-full liquid-glass-pill hover:bg-white/[0.18] flex items-center justify-center text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Require PIN to Open Chat Status Card */}
            <div className="flex items-center justify-between px-4 py-3.5 rounded-2xl liquid-glass">
              <div className="flex items-center gap-2.5">
                <KeyRound
                  className={`w-5 h-5 shrink-0 ${
                    pinRequired ? 'text-emerald-300' : 'text-slate-400'
                  }`}
                />
                <span className="text-sm font-medium text-white">
                  Require PIN to Open Chat
                </span>
              </div>
              <span
                className={`text-sm font-bold ${
                  pinRequired ? 'text-emerald-300' : 'text-slate-400'
                }`}
              >
                {pinRequired ? 'On' : 'Off'}
              </span>
            </div>

            {/* Side-by-side Change PIN & Turn PIN Off/On buttons */}
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setPinNotice(null);
                  setPinActionMode(
                    localStorage.getItem(PIN_HASH_KEY) ? 'change' : 'create'
                  );
                }}
                className="h-11 rounded-2xl liquid-glass hover:bg-white/[0.14] font-display font-semibold text-xs text-white transition"
              >
                Change PIN
              </button>
              <button
                type="button"
                onClick={() => {
                  if (pinRequired) {
                    setChatPinRequired(false);
                    setPinRequired(false);
                    setPinNotice('PIN lock turned off on this device.');
                  } else if (localStorage.getItem(PIN_HASH_KEY)) {
                    setChatPinRequired(true);
                    setPinRequired(true);
                    setPinNotice('PIN lock turned on.');
                  } else {
                    setPinActionMode('create');
                  }
                }}
                className="h-11 rounded-2xl liquid-glass hover:bg-white/[0.14] font-display font-semibold text-xs text-white transition"
              >
                {pinRequired ? 'Turn PIN Off' : 'Turn PIN On'}
              </button>
            </div>

            {pinNotice && (
              <div className="px-3 py-2 rounded-2xl bg-emerald-400/15 border border-emerald-400/35 text-xs text-emerald-200 text-center">
                {pinNotice}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Chat Settings Modal (Nickname, PIN, Delete Chat & Channel Controls) */}
      {showSettingsModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-[30px] liquid-glass-modal p-5 space-y-4 max-h-[88vh] overflow-y-auto no-scrollbar">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Settings className="w-5 h-5 text-sky-300" />
                <h3 className="font-display font-bold text-lg text-white">Chat Settings</h3>
              </div>
              <button
                onClick={() => setShowSettingsModal(false)}
                className="w-9 h-9 rounded-full liquid-glass-pill hover:bg-white/[0.18] flex items-center justify-center text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveNickname(e)} className="space-y-2">
              <label className="block text-xs font-semibold text-slate-200">
                Your Nickname
              </label>
              <div className="flex gap-2">
                <input
                  value={nicknameInput}
                  onChange={(e) => setNicknameInput(e.target.value)}
                  maxLength={24}
                  placeholder="Enter nickname"
                  className="flex-1 h-11 px-4 rounded-2xl bg-white/[0.08] border border-white/20 text-sm text-white focus:outline-none focus:border-sky-300/70"
                />
                <button
                  type="submit"
                  disabled={!nicknameInput.trim()}
                  className="px-4 h-11 rounded-2xl bg-gradient-to-b from-sky-400 to-blue-600 disabled:opacity-45 font-display font-bold text-xs text-white shrink-0 transition"
                >
                  Save
                </button>
              </div>
              {nicknameSavedMsg && (
                <div className="text-xs text-emerald-300 font-medium">{nicknameSavedMsg}</div>
              )}
            </form>

            <div className="pt-2 border-t border-white/15 space-y-2">
              <div className="flex items-center justify-between text-[11px] font-semibold text-slate-300/80 px-1">
                <span>Group Members</span>
                <span className="font-mono-num">
                  {members.length}/{MAX_CHANNEL_MEMBERS}
                </span>
              </div>
              <div className="space-y-1.5">
                {members.map((m) => {
                  const isSelf = m.guestId === effectiveGuestId;
                  return (
                    <div
                      key={m.guestId}
                      className="px-3.5 py-2 rounded-2xl liquid-glass flex items-center justify-between gap-2"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            m.online ? 'bg-emerald-400' : 'bg-zinc-500'
                          }`}
                        />
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-white truncate">
                            {isSelf ? `${guestName || 'You'} (You)` : m.guestName}
                          </div>
                          <div className="text-[10px] text-slate-300/75">
                            {m.online ? 'Online' : 'Offline'}
                          </div>
                        </div>
                      </div>
                      {isSelf ? (
                        <span className="px-2.5 py-1 rounded-full liquid-glass-pill text-[10px] font-semibold text-slate-300 shrink-0">
                          You
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setShowSettingsModal(false);
                            setKickTarget(m);
                          }}
                          className="px-3 h-8 rounded-full bg-rose-500/20 hover:bg-rose-500/35 border border-rose-400/40 text-[11px] font-bold text-rose-200 flex items-center gap-1 shrink-0 transition"
                        >
                          <UserMinus className="w-3 h-3" />
                          <span>Kick</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="pt-2 border-t border-white/15 space-y-2">
              <button
                type="button"
                onClick={toggleVersityMode}
                className={`w-full px-3.5 py-3 rounded-2xl flex items-center justify-between text-xs font-semibold transition ${
                  versityMode
                    ? 'bg-emerald-400/20 border border-emerald-300/40 text-white'
                    : 'liquid-glass hover:bg-white/[0.14] text-white'
                }`}
              >
                <span className="flex items-center gap-2.5 text-left min-w-0">
                  <GraduationCap
                    className={`w-4 h-4 shrink-0 ${
                      versityMode ? 'text-emerald-300' : 'text-sky-300'
                    }`}
                  />
                  <span className="min-w-0">
                    <span className="block">Versity Mode</span>
                    <span className="block text-[10px] font-normal text-slate-300/80">
                      Reopen straight to chat without Home or PIN
                    </span>
                  </span>
                </span>
                <span
                  className={`shrink-0 ml-2 px-2.5 py-0.5 rounded-full font-bold ${
                    versityMode
                      ? 'bg-emerald-400 text-slate-950'
                      : 'liquid-glass-pill text-slate-300'
                  }`}
                >
                  {versityMode ? 'ON' : 'OFF'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowSettingsModal(false);
                  setShowNotifModal(true);
                }}
                className="w-full h-11 px-3.5 rounded-2xl liquid-glass hover:bg-white/[0.14] flex items-center justify-between text-xs font-semibold text-white transition"
              >
                <span className="flex items-center gap-2">
                  <Bell className="w-4 h-4 text-amber-300" />
                  <span>24/7 Notifications</span>
                </span>
                <span
                  className={
                    notifEnabled && alwaysOn247
                      ? 'text-emerald-300'
                      : notifEnabled
                      ? 'text-sky-300'
                      : 'text-slate-400'
                  }
                >
                  {notifEnabled && alwaysOn247 ? '24/7 ON' : notifEnabled ? 'ON' : 'OFF'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowSettingsModal(false);
                  setPinNotice(null);
                  setShowPinSettingsModal(true);
                }}
                className="w-full h-11 px-3.5 rounded-2xl liquid-glass hover:bg-white/[0.14] flex items-center justify-between text-xs font-semibold text-white transition"
              >
                <span className="flex items-center gap-2">
                  <Lock className="w-4 h-4 text-emerald-300" />
                  <span>Chat Password (PIN)</span>
                </span>
                <span className={pinRequired ? 'text-emerald-300' : 'text-slate-400'}>
                  {pinRequired ? 'On' : 'Off'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowSettingsModal(false);
                  setJoinError(null);
                  setRoomCode('');
                  setJoinedRoom(false);
                }}
                className="w-full h-11 px-3.5 rounded-2xl liquid-glass hover:bg-white/[0.14] flex items-center justify-between text-xs font-semibold text-white transition"
              >
                <span className="flex items-center gap-2">
                  <Users className="w-4 h-4 text-sky-300" />
                  <span>Join / Switch Channel</span>
                </span>
                <span className="font-mono-num text-slate-300">
                  {roomCode} ({members.length}/{MAX_CHANNEL_MEMBERS})
                </span>
              </button>

              <button
                type="button"
                disabled={messages.length === 0}
                onClick={() => {
                  setShowSettingsModal(false);
                  setShowClearModal(true);
                }}
                className="w-full h-11 px-3.5 rounded-2xl liquid-glass hover:bg-rose-500/20 disabled:opacity-40 flex items-center justify-between text-xs font-semibold text-rose-200 transition"
              >
                <span className="flex items-center gap-2">
                  <Trash2 className="w-4 h-4" />
                  <span>Delete All Chat</span>
                </span>
                <span className="text-[11px] text-slate-300">{messages.length} msgs</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowSettingsModal(false);
                  setShowLeaveModal(true);
                }}
                className="w-full h-11 px-3.5 rounded-2xl bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/40 flex items-center justify-between text-xs font-semibold text-rose-200 transition"
              >
                <span className="flex items-center gap-2">
                  <LogOut className="w-4 h-4" />
                  <span>Leave This Channel</span>
                </span>
                <span className="font-mono-num text-rose-200/80">{roomCode}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Kick Member Confirmation Modal */}
      {kickTarget && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-xs rounded-[30px] liquid-glass-modal border-rose-400/35 p-5 space-y-4 text-center">
            <div className="w-12 h-12 rounded-2xl bg-rose-500/20 border border-rose-400/35 text-rose-300 flex items-center justify-center mx-auto">
              <UserMinus className="w-6 h-6" />
            </div>
            <div>
              <h3 className="font-display font-bold text-lg text-white">
                Kick {kickTarget.guestName}?
              </h3>
              <p className="text-xs text-slate-300 mt-1">
                {kickTarget.guestName} will be removed from channel {roomCode} immediately.
              </p>
            </div>
            <div className="flex gap-2.5">
              <button
                type="button"
                disabled={kickingMember}
                onClick={() => setKickTarget(null)}
                className="flex-1 h-11 rounded-2xl liquid-glass-pill hover:bg-white/[0.18] font-display font-bold text-xs text-white transition"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={kickingMember}
                onClick={() => void handleKickMember(kickTarget)}
                className="flex-1 h-11 rounded-2xl bg-gradient-to-b from-rose-500 to-rose-700 hover:from-rose-400 hover:to-rose-600 disabled:opacity-50 font-display font-bold text-xs text-white shadow-lg flex items-center justify-center gap-1.5 transition"
              >
                {kickingMember ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <UserMinus className="w-4 h-4" />
                )}
                <span>{kickingMember ? 'Kicking...' : 'Kick'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Leave Channel Confirmation Modal */}
      {showLeaveModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-md flex items-center justify-center p-4">
          <div className="w-full max-w-xs rounded-[30px] liquid-glass-modal border-rose-400/35 p-5 space-y-4 text-center">
            <div className="w-12 h-12 rounded-2xl bg-rose-500/20 border border-rose-400/35 text-rose-300 flex items-center justify-center mx-auto">
              <LogOut className="w-6 h-6" />
            </div>
            <div>
              <h3 className="font-display font-bold text-lg text-white">
                Leave Channel {roomCode}?
              </h3>
              <p className="text-xs text-slate-300 mt-1">
                You will leave this group ({members.length}/{MAX_CHANNEL_MEMBERS}) and free your slot for someone else.
              </p>
            </div>
            <div className="flex gap-2.5">
              <button
                type="button"
                onClick={() => setShowLeaveModal(false)}
                className="flex-1 h-11 rounded-2xl liquid-glass-pill hover:bg-white/[0.18] font-display font-bold text-xs text-white transition"
              >
                Stay
              </button>
              <button
                type="button"
                onClick={() => void handleLeaveChannel()}
                className="flex-1 h-11 rounded-2xl bg-gradient-to-b from-rose-500 to-rose-700 hover:from-rose-400 hover:to-rose-600 font-display font-bold text-xs text-white shadow-lg transition"
              >
                Leave Channel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Long-Press Hold Message Actions Modal (Unsend / Delete / Reply / Save) */}
      {actionTargetMsg && (
        <div
          onClick={() => setActionTargetMsg(null)}
          className="fixed inset-0 z-50 bg-black/65 backdrop-blur-md flex items-end sm:items-center justify-center p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-xs rounded-[28px] liquid-glass-modal border border-white/20 p-4 space-y-2.5 shadow-2xl"
          >
            <div className="px-2 pb-2 border-b border-white/15">
              <div className="text-[11px] font-bold text-sky-300 truncate">
                {actionTargetMsg.senderId === effectiveGuestId ? 'Your message' : actionTargetMsg.senderName} ·{' '}
                {formatTime(actionTargetMsg.createdAt)}
              </div>
              <div className="text-xs text-slate-200/90 truncate mt-0.5">
                {actionTargetMsg.type === 'text'
                  ? actionTargetMsg.text || 'Message'
                  : actionTargetMsg.type === 'photo'
                  ? actionTargetMsg.caption
                    ? `Photo: ${actionTargetMsg.caption}`
                    : 'Photo'
                  : actionTargetMsg.type === 'video'
                  ? actionTargetMsg.caption
                    ? `Video: ${actionTargetMsg.caption}`
                    : 'Video'
                  : 'Voice message'}
              </div>
            </div>

            <button
              type="button"
              onClick={() => {
                const target = actionTargetMsg;
                setActionTargetMsg(null);
                setReplyingTo(target);
                window.setTimeout(() => messageInputRef.current?.focus({ preventScroll: true }), 40);
              }}
              className="w-full h-11 px-4 rounded-2xl liquid-glass hover:bg-white/[0.16] flex items-center gap-3 text-xs font-semibold text-white transition"
            >
              <Reply className="w-4 h-4 text-sky-300 shrink-0" />
              <span>Reply</span>
            </button>

            {actionTargetMsg.mediaUrl && (
              <button
                type="button"
                onClick={() => {
                  const target = actionTargetMsg;
                  setActionTargetMsg(null);
                  void handleDownloadMedia(target);
                }}
                className="w-full h-11 px-4 rounded-2xl liquid-glass hover:bg-white/[0.16] flex items-center gap-3 text-xs font-semibold text-white transition"
              >
                <Download className="w-4 h-4 text-emerald-300 shrink-0" />
                <span>
                  Save{' '}
                  {actionTargetMsg.type === 'video'
                    ? 'Video'
                    : actionTargetMsg.type === 'voice'
                    ? 'Voice'
                    : 'Photo'}
                </span>
              </button>
            )}

            <button
              type="button"
              disabled={deletingMsgId === actionTargetMsg.id}
              onClick={() => void handleDeleteSingleMessage(actionTargetMsg)}
              className="w-full h-11 px-4 rounded-2xl bg-rose-500/25 hover:bg-rose-500/35 border border-rose-400/40 flex items-center gap-3 text-xs font-bold text-rose-200 transition disabled:opacity-50"
            >
              {deletingMsgId === actionTargetMsg.id ? (
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              ) : (
                <Trash2 className="w-4 h-4 shrink-0" />
              )}
              <span>
                {actionTargetMsg.senderId === effectiveGuestId
                  ? 'Unsend (Delete for Everyone)'
                  : 'Delete for Everyone'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setActionTargetMsg(null)}
              className="w-full h-10 rounded-2xl liquid-glass-pill hover:bg-white/[0.16] font-display font-semibold text-xs text-slate-200 transition"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Embedded PIN Create / Change Modal */}
      {pinActionMode && (
        <PinLockModal
          initialMode={pinActionMode}
          onCancel={() => setPinActionMode(null)}
          onSuccess={() => {
            setPinActionMode(null);
            setPinRequired(true);
            setPinNotice('4-digit PIN saved and turned On.');
          }}
        />
      )}
    </div>
  );
};
