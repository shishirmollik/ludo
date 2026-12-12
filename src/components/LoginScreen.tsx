import React, { useEffect, useRef, useState } from 'react';
import { Check, Lock, Sparkles, User, Users, X } from 'lucide-react';
import homeStageBg from '../assets/images/ludo_home_stage_bold_1797095738538.jpg';
import { UserProfile } from '../types';
import { PlayerAvatar } from './Avatars';

interface LoginScreenProps {
  profile: UserProfile;
  onUpdateProfile: (next: Partial<UserProfile>) => void;
  onPlay: () => void;
  onPlayOffline: (playerCount: 2 | 3 | 4) => void;
  onJoinLudoCode: (code: string) => void;
  onSecretHoldComplete: () => void;
}

const HOLD_DURATION_MS = 800;

export const LoginScreen: React.FC<LoginScreenProps> = ({
  profile,
  onUpdateProfile,
  onPlay,
  onPlayOffline,
  onJoinLudoCode,
  onSecretHoldComplete,
}) => {
  const [agreed, setAgreed] = useState(true);
  const [showGuestModal, setShowGuestModal] = useState(false);
  const [showOfflineModal, setShowOfflineModal] = useState(false);
  const [showCodeModal, setShowCodeModal] = useState(false);
  const [showTermsModal, setShowTermsModal] = useState(false);
  const [tempName, setTempName] = useState(profile.name);
  const [tempAvatar, setTempAvatar] = useState(profile.avatarId);
  const [ludoCodeInput, setLudoCodeInput] = useState('');
  const [shakeAgree, setShakeAgree] = useState(false);
  const [bgError, setBgError] = useState(false);

  // Silent secret hold timer on "OR" (no visual effect, no sound)
  const holdTimerRef = useRef<number | null>(null);

  const cancelHold = () => {
    if (holdTimerRef.current !== null) {
      window.clearTimeout(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      if (holdTimerRef.current !== null) {
        window.clearTimeout(holdTimerRef.current);
      }
    };
  }, []);

  const startHold = (e: React.PointerEvent) => {
    e.preventDefault();
    cancelHold();
    holdTimerRef.current = window.setTimeout(() => {
      holdTimerRef.current = null;
      onSecretHoldComplete();
    }, HOLD_DURATION_MS);
  };

  const requireTerms = (action: () => void) => {
    if (!agreed) {
      setShakeAgree(true);
      setTimeout(() => setShakeAgree(false), 400);
      return;
    }
    action();
  };

  return (
    <div className="relative w-full h-full min-h-0 flex flex-col items-center justify-between overflow-y-auto overflow-x-hidden bg-[#2b0518] select-none">
      {/* Bold & Highlighted Theatrical Stage Backdrop */}
      <div className="absolute inset-0 pointer-events-none overflow-hidden">
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_42%,rgba(196,48,108,0.8)_0%,rgba(86,14,48,0.94)_55%,rgba(34,4,19,1)_100%)]" />
        {!bgError && (
          <img
            src={homeStageBg}
            alt="Ludo Star Stage"
            referrerPolicy="no-referrer"
            onError={() => setBgError(true)}
            className="w-full h-full object-cover object-center brightness-105 contrast-105 select-none pointer-events-none"
          />
        )}
        {/* Subtle top & bottom readability scrims */}
        <div className="absolute inset-x-0 top-0 h-20 bg-gradient-to-b from-[#1a0310]/45 to-transparent" />
        <div className="absolute inset-x-0 bottom-0 h-[36%] bg-gradient-to-t from-[#19030f]/90 via-[#19030f]/40 to-transparent" />
      </div>

      {/* Top PLAY OFFLINE button */}
      <div className="relative z-10 pt-[max(0.85rem,env(safe-area-inset-top))] flex justify-center w-full px-4 shrink-0">
        <button
          type="button"
          onClick={() => requireTerms(() => setShowOfflineModal(true))}
          className="px-7 py-2.5 rounded-xl bg-[#2a0c21]/85 hover:bg-[#36102b]/90 border border-white/10 text-white font-display font-bold tracking-wider text-xs min-[380px]:text-[13px] shadow-lg active:scale-95 transition min-h-[42px] whitespace-nowrap"
        >
          PLAY OFFLINE
        </button>
      </div>

      {/* Center spacer so logo, star marquee, floating die & heart remain framed */}
      <div className="relative z-10 flex-1 min-h-[160px] pointer-events-none" />

      {/* Action Buttons Stack matching Reference */}
      <div className="relative z-10 w-full max-w-[310px] px-4 pb-[max(1.1rem,env(safe-area-inset-bottom))] flex flex-col items-center shrink-0">
        <div className="w-full max-w-[265px] flex flex-col items-center gap-2">
          {/* Deep Green Play Button */}
          <button
            type="button"
            onClick={() => requireTerms(onPlay)}
            className="w-full h-12 min-[380px]:h-[52px] rounded-2xl bg-gradient-to-b from-[#0b7314] via-[#075c0e] to-[#044309] border-t border-white/20 shadow-[0_4px_0_#022b05,0_8px_18px_rgba(0,0,0,0.45)] active:translate-y-0.5 active:shadow-[0_2px_0_#022b05] transition-all font-display font-extrabold text-xl text-white tracking-wide"
          >
            Play
          </button>

          {/* Deep Royal Blue Login Button */}
          <button
            type="button"
            onClick={() =>
              requireTerms(() => {
                setTempName(profile.name);
                setTempAvatar(profile.avatarId);
                setShowGuestModal(true);
              })
            }
            className="w-full h-12 min-[380px]:h-[52px] rounded-2xl bg-gradient-to-b from-[#0a4b9e] via-[#073b80] to-[#042a5e] border-t border-white/20 shadow-[0_4px_0_#02193b,0_8px_18px_rgba(0,0,0,0.45)] active:translate-y-0.5 active:shadow-[0_2px_0_#02193b] transition-all font-display font-extrabold text-xl text-white tracking-wide"
          >
            Login
          </button>

          {/* OR Divider — Silent Quick-Hold Trigger (no visual effect, no sound) */}
          <div className="w-full flex items-center gap-3 my-0.5">
            <div className="flex-1 h-[1px] bg-gradient-to-r from-transparent to-white/35" />
            <button
              type="button"
              onPointerDown={startHold}
              onPointerUp={cancelHold}
              onPointerLeave={cancelHold}
              onPointerCancel={cancelHold}
              onContextMenu={(e) => e.preventDefault()}
              aria-label="OR"
              className="px-3 py-2 min-h-[44px] min-w-[52px] flex items-center justify-center font-display font-bold text-base tracking-wider text-white cursor-default touch-none select-none focus:outline-none"
            >
              <span>OR</span>
            </button>
            <div className="flex-1 h-[1px] bg-gradient-to-l from-transparent to-white/35" />
          </div>

          {/* Berry/Magenta Join with code Button */}
          <button
            type="button"
            onClick={() => requireTerms(() => setShowCodeModal(true))}
            className="w-full h-12 min-[380px]:h-[52px] rounded-2xl bg-gradient-to-b from-[#a30e51] via-[#870942] to-[#680632] border-t border-white/20 shadow-[0_4px_0_#40031e,0_8px_18px_rgba(0,0,0,0.45)] active:translate-y-0.5 active:shadow-[0_2px_0_#40031e] transition-all font-display font-extrabold text-lg text-white tracking-wide"
          >
            Join with code
          </button>
        </div>

        {/* Terms of Service & Privacy Policy Checkbox */}
        <div
          className={`mt-4 w-full flex items-center gap-2.5 text-left text-[11px] min-[380px]:text-xs text-white/95 ${
            shakeAgree ? 'animate-shake' : ''
          }`}
        >
          <button
            type="button"
            onClick={() => setAgreed((v) => !v)}
            aria-label="Agree to terms"
            className={`w-[22px] h-[22px] min-w-[22px] rounded-[5px] flex items-center justify-center transition ${
              agreed
                ? 'bg-white shadow-sm'
                : 'bg-white/15 border border-white/60'
            }`}
          >
            {agreed && <Check className="w-4 h-4 text-[#16a34a] stroke-[3.5]" />}
          </button>
          <p className="leading-snug text-white/90">
            I have read and agreed to the{' '}
            <button
              type="button"
              onClick={() => setShowTermsModal(true)}
              className="underline font-semibold text-white hover:text-amber-300"
            >
              Terms of Service
            </button>{' '}
            and{' '}
            <button
              type="button"
              onClick={() => setShowTermsModal(true)}
              className="underline font-semibold text-white hover:text-amber-300"
            >
              Privacy policy
            </button>
          </p>
        </div>
      </div>

      {/* Guest Login Modal */}
      {showGuestModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-3xl bg-[#3c0b24] border border-amber-400/30 p-5 shadow-2xl text-white">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <User className="w-5 h-5 text-sky-400" />
                <h2 className="font-display font-bold text-lg">Guest Profile</h2>
              </div>
              <button
                onClick={() => setShowGuestModal(false)}
                className="w-9 h-9 rounded-full bg-white/10 flex items-center justify-center hover:bg-white/20"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex flex-col items-center gap-4">
              <PlayerAvatar avatarId={tempAvatar} size={76} />
              <div className="flex gap-2">
                {[0, 1, 2, 3, 4].map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTempAvatar(id)}
                    className={`rounded-full p-0.5 transition ${
                      tempAvatar === id ? 'ring-2 ring-amber-400 scale-110' : 'opacity-65 hover:opacity-100'
                    }`}
                  >
                    <PlayerAvatar avatarId={id} size={40} />
                  </button>
                ))}
              </div>
              <div className="w-full">
                <label className="block text-xs text-white/75 mb-1.5 font-medium">
                  Display Name (No account required)
                </label>
                <input
                  value={tempName}
                  onChange={(e) => setTempName(e.target.value)}
                  maxLength={18}
                  placeholder="Enter player name"
                  className="w-full h-11 px-3.5 rounded-xl bg-black/35 border border-white/15 text-white placeholder:text-white/40 focus:outline-none focus:border-sky-400"
                />
              </div>
              <button
                onClick={() => {
                  onUpdateProfile({
                    name: tempName.trim() || 'Player 1',
                    avatarId: tempAvatar,
                  });
                  setShowGuestModal(false);
                  onPlay();
                }}
                className="w-full h-12 rounded-xl bg-gradient-to-b from-sky-400 to-blue-600 font-display font-bold text-base shadow-lg active:scale-95 transition"
              >
                Continue as Guest
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Join with Ludo Code Modal */}
      {showCodeModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-3xl bg-[#3c0b24] border border-pink-400/30 p-5 shadow-2xl text-white">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-2">
                <Users className="w-5 h-5 text-pink-400" />
                <h2 className="font-display font-bold text-lg">Join Ludo Table</h2>
              </div>
              <button
                onClick={() => setShowCodeModal(false)}
                className="w-9 h-9 rounded-full bg-white/10 flex items-center justify-center hover:bg-white/20"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-white/75 mb-3">
              Enter a shared Ludo room code to play live with friends.
            </p>
            <input
              value={ludoCodeInput}
              onChange={(e) => setLudoCodeInput(e.target.value.toUpperCase())}
              maxLength={10}
              placeholder="e.g. LUDO42"
              className="w-full h-12 px-4 rounded-xl bg-black/40 border border-white/15 font-mono-num text-center text-lg tracking-widest text-white uppercase focus:outline-none focus:border-pink-400 mb-4"
            />
            <button
              disabled={ludoCodeInput.trim().length < 2}
              onClick={() => {
                setShowCodeModal(false);
                onJoinLudoCode(ludoCodeInput.trim().toUpperCase());
              }}
              className="w-full h-12 rounded-xl bg-gradient-to-b from-pink-400 to-rose-600 disabled:opacity-45 font-display font-bold text-base shadow-lg active:scale-95 transition"
            >
              Join Match
            </button>
          </div>
        </div>
      )}

      {/* Terms Modal */}
      {showTermsModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-3xl bg-[#3c0b24] border border-white/15 p-5 shadow-2xl text-white">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <Sparkles className="w-5 h-5 text-amber-400" />
                <h2 className="font-display font-bold text-lg">Terms & Privacy</h2>
              </div>
              <button
                onClick={() => setShowTermsModal(false)}
                className="w-9 h-9 rounded-full bg-white/10 flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-sm text-white/80 leading-relaxed mb-4">
              Ludo Star lets you play classic offline, bot, and live room-code Ludo matches without creating an account. Game preferences and guest profile details are stored locally on your device.
            </p>
            <div className="flex items-center gap-2 text-xs text-white/60 mb-4">
              <Lock className="w-4 h-4 text-amber-400 shrink-0" />
              <span>Private rooms only connect participants who share the same code.</span>
            </div>
            <button
              onClick={() => {
                setAgreed(true);
                setShowTermsModal(false);
              }}
              className="w-full h-11 rounded-xl bg-emerald-500 hover:bg-emerald-600 font-display font-bold text-sm"
            >
              I Agree
            </button>
          </div>
        </div>
      )}

      {/* Play Offline Mode Picker Modal (2, 3, or 4 Players) */}
      {showOfflineModal && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-xs rounded-3xl bg-[#3c0b24] border border-amber-400/35 p-5 shadow-2xl text-white space-y-3.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Users className="w-5 h-5 text-amber-400" />
                <h2 className="font-display font-bold text-lg">Play Offline</h2>
              </div>
              <button
                onClick={() => setShowOfflineModal(false)}
                className="w-9 h-9 rounded-full bg-white/10 flex items-center justify-center hover:bg-white/20"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-white/75">
              Choose how many players will play on this device:
            </p>
            <div className="space-y-2.5">
              <button
                onClick={() => {
                  setShowOfflineModal(false);
                  onPlayOffline(2);
                }}
                className="w-full h-12 rounded-2xl bg-gradient-to-b from-[#fbb02d] to-[#d97706] border-t border-amber-200 shadow-[0_4px_0_#92400e] active:translate-y-0.5 font-display font-extrabold text-base flex items-center justify-center gap-2 transition"
              >
                <span>2 Player</span>
              </button>
              <button
                onClick={() => {
                  setShowOfflineModal(false);
                  onPlayOffline(3);
                }}
                className="w-full h-12 rounded-2xl bg-gradient-to-b from-[#34befa] to-[#0a6eb8] border-t border-sky-200 shadow-[0_4px_0_#07477a] active:translate-y-0.5 font-display font-extrabold text-base flex items-center justify-center gap-2 transition"
              >
                <span>3 Player</span>
              </button>
              <button
                onClick={() => {
                  setShowOfflineModal(false);
                  onPlayOffline(4);
                }}
                className="w-full h-12 rounded-2xl bg-gradient-to-b from-[#9b7bff] to-[#6d42d9] border-t border-purple-200 shadow-[0_4px_0_#4c1d95] active:translate-y-0.5 font-display font-extrabold text-base flex items-center justify-center gap-2 transition"
              >
                <span>4 Player</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
