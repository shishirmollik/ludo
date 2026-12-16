import { useEffect, useState } from 'react';
import { AppScreen, LudoMode, UserProfile } from './types';
import { LoginScreen } from './components/LoginScreen';
import { LobbyScreen } from './components/LobbyScreen';
import { LudoGameScreen } from './components/LudoGameScreen';
import {
  isChatPinRequired,
  isVersityModeEnabled,
  PinLockModal,
} from './components/PinLockModal';
import { PrivateChatRoom } from './components/PrivateChatRoom';
import { GlobalChatNotifier } from './components/GlobalChatNotifier';
import { ErrorBoundary } from './components/ErrorBoundary';
import { soundFX } from './utils/sound';
import { sanitizeDeviceGuestId } from './utils/cloudChat';
import {
  isNativeAndroid,
  requestNativePermissions,
  syncNativeNotificationConfig,
  updateNativeForegroundChatState,
} from './utils/notifications';

const PROFILE_STORAGE_KEY = 'ludostar_profile_v1';
const CHAT_PROFILE_KEY = 'ludostar_secret_guest_v1';

function createInitialProfile(): UserProfile {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as UserProfile;
      if (parsed.name === 'Omega Mist') {
        parsed.name = 'Player 1';
      }
      return parsed;
    }
  } catch {
    // ignore
  }
  const randomId =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `guest-${Math.random().toString(36).slice(2, 10)}`;

  return {
    guestId: randomId,
    name: 'Player 1',
    avatarId: 0,
    coins: 2700,
    gems: 60,
    level: 1,
    stars: 0,
    maxStars: 15,
    soundEnabled: true,
    offerClaimed: false,
    lastChestClaim: 0,
  };
}

export default function App() {
  const [profile, setProfile] = useState<UserProfile>(createInitialProfile);
  const [screen, setScreen] = useState<AppScreen>(() =>
    isVersityModeEnabled() ? 'private_chat' : 'login'
  );
  const [activeMode, setActiveMode] = useState<LudoMode>('2player_bot');
  const [ludoRoomCode, setLudoRoomCode] = useState<string | undefined>(undefined);
  const [gameReturnScreen, setGameReturnScreen] = useState<'login' | 'lobby'>('lobby');
  const [showPinGate, setShowPinGate] = useState(false);

  useEffect(() => {
    soundFX.enabled = profile.soundEnabled;
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
  }, [profile]);

  // Sync saved chat notification config to native Android 24/7 service on startup & screen switches
  useEffect(() => {
    if (!isNativeAndroid()) return;
    try {
      const saved = JSON.parse(localStorage.getItem(CHAT_PROFILE_KEY) || '{}') as Record<
        string,
        unknown
      >;
      const migratedKey = 'ludostar_notif_v3_migrated';
      let notifEnabled =
        saved.notifEnabled !== undefined ? Boolean(saved.notifEnabled) : true;
      let alwaysOn247 = saved.alwaysOn247 !== false;
      let panelNotification = saved.panelNotification !== false;
      if (!localStorage.getItem(migratedKey)) {
        localStorage.setItem(migratedKey, '1');
        notifEnabled = true;
        alwaysOn247 = true;
        panelNotification = true;
        localStorage.setItem(
          CHAT_PROFILE_KEY,
          JSON.stringify({
            ...saved,
            notifEnabled: true,
            alwaysOn247: true,
            panelNotification: true,
          })
        );
      }

      const rawRoom = typeof saved.roomCode === 'string' ? saved.roomCode.trim() : '';
      const fallbackRoom =
        Array.isArray(saved.savedChannels) && typeof saved.savedChannels[0] === 'string'
          ? String(saved.savedChannels[0]).trim()
          : '';
      const roomCode = rawRoom || fallbackRoom;

      syncNativeNotificationConfig({
        enabled: notifEnabled,
        alwaysOn247,
        panelNotification,
        chatPreview: saved.chatPreview !== false,
        discreetMode: Boolean(saved.discreetMode),
        vibration: saved.vibration !== false,
        notifyOnline: saved.notifyOnline !== false,
        roomCode,
        guestId: sanitizeDeviceGuestId(profile.guestId),
        guestName: typeof saved.guestName === 'string' ? saved.guestName : profile.name,
        inActiveChat: screen === 'private_chat' && roomCode.length >= 2,
      });

      if (notifEnabled && alwaysOn247) {
        requestNativePermissions(false);
      }
    } catch {
      // ignore
    }
  }, [profile.guestId, profile.name, screen]);

  // Immediately return to the Ludo Star home screen whenever the user exits/backgrounds the app
  useEffect(() => {
    const returnToHome = () => {
      updateNativeForegroundChatState(false, 0);
      setShowPinGate(false);
      setScreen('login');
    };

    const handleVisibilityChange = () => {
      const win = window as Window & {
        __ludostarPickingMedia?: boolean;
        __ludostarAuthInProgress?: boolean;
      };
      if (
        document.visibilityState === 'hidden' &&
        !isVersityModeEnabled() &&
        !win.__ludostarPickingMedia &&
        !win.__ludostarAuthInProgress
      ) {
        returnToHome();
      }
    };

    const handlePageHide = () => {
      const win = window as Window & {
        __ludostarPickingMedia?: boolean;
        __ludostarAuthInProgress?: boolean;
      };
      if (
        !isVersityModeEnabled() &&
        !win.__ludostarPickingMedia &&
        !win.__ludostarAuthInProgress
      ) {
        returnToHome();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, []);

  const updateProfile = (next: Partial<UserProfile>) => {
    setProfile((prev) => ({ ...prev, ...next }));
  };

  return (
    <div className="min-h-[100dvh] w-full bg-[#12020b] md:flex md:items-center md:justify-center md:p-4">
      <div className="relative w-full h-[100dvh] md:h-[min(94dvh,780px)] md:w-full md:max-w-[430px] bg-[#230616] text-white overflow-hidden md:rounded-[32px] md:border md:border-white/15 md:shadow-[0_24px_80px_rgba(0,0,0,0.85)] [transform:translateZ(0)]">
      {screen === 'login' && (
        <LoginScreen
          profile={profile}
          onUpdateProfile={updateProfile}
          onPlay={() => setScreen('lobby')}
          onPlayOffline={(playerCount) => {
            setActiveMode(
              playerCount === 2
                ? '2player_local'
                : playerCount === 3
                ? '3player_local'
                : '4player_local'
            );
            setLudoRoomCode(undefined);
            setGameReturnScreen('login');
            setScreen('game');
          }}
          onJoinLudoCode={(code) => {
            setActiveMode('private_table');
            setLudoRoomCode(code);
            setGameReturnScreen('login');
            setScreen('game');
          }}
          onSecretHoldComplete={() => {
            if (isChatPinRequired() && !isVersityModeEnabled()) {
              setShowPinGate(true);
            } else {
              setScreen('private_chat');
            }
          }}
        />
      )}

      {screen === 'lobby' && (
        <LobbyScreen
          profile={profile}
          onUpdateProfile={updateProfile}
          onStartMode={(mode, code) => {
            setActiveMode(mode);
            setLudoRoomCode(code);
            setGameReturnScreen('lobby');
            setScreen('game');
          }}
          onBackToLogin={() => setScreen('login')}
        />
      )}

      {screen === 'game' && (
        <LudoGameScreen
          mode={activeMode}
          roomCode={ludoRoomCode}
          profile={profile}
          onUpdateProfile={updateProfile}
          onExit={() => setScreen(gameReturnScreen)}
        />
      )}

      {screen === 'private_chat' && (
        <ErrorBoundary>
          <PrivateChatRoom
            guestId={profile.guestId}
            onExitToLudo={() => setScreen('login')}
          />
        </ErrorBoundary>
      )}

      {showPinGate && (
        <PinLockModal
          onCancel={() => setShowPinGate(false)}
          onSuccess={() => {
            setShowPinGate(false);
            setScreen('private_chat');
          }}
        />
      )}

      <GlobalChatNotifier
        active={screen !== 'private_chat'}
        guestId={profile.guestId}
      />
      </div>
    </div>
  );
}
