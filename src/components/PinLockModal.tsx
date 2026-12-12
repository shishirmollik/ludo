import React, { useEffect, useState } from 'react';
import { Delete, X } from 'lucide-react';
import { soundFX } from '../utils/sound';

export const PIN_HASH_KEY = 'ludostar_vault_pin_hash_v1';
export const PIN_ENABLED_KEY = 'ludostar_vault_pin_enabled_v1';
export const VERSITY_MODE_KEY = 'ludostar_versity_mode_v1';

export function isChatPinRequired(): boolean {
  try {
    return localStorage.getItem(PIN_ENABLED_KEY) !== 'false';
  } catch {
    return true;
  }
}

export function setChatPinRequired(enabled: boolean) {
  try {
    localStorage.setItem(PIN_ENABLED_KEY, enabled ? 'true' : 'false');
  } catch {
    // ignore
  }
}

export function isVersityModeEnabled(): boolean {
  try {
    return localStorage.getItem(VERSITY_MODE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setVersityModeEnabled(enabled: boolean) {
  try {
    localStorage.setItem(VERSITY_MODE_KEY, enabled ? 'true' : 'false');
  } catch {
    // ignore
  }
}

async function hashPin(pin: string): Promise<string> {
  const data = new TextEncoder().encode(`ludostar-pin-salt:${pin}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

interface PinLockModalProps {
  initialMode?: 'unlock' | 'create' | 'change';
  onSuccess: () => void;
  onCancel: () => void;
}

export const PinLockModal: React.FC<PinLockModalProps> = ({
  initialMode = 'unlock',
  onSuccess,
  onCancel,
}) => {
  const [savedHash, setSavedHash] = useState<string | null>(() =>
    localStorage.getItem(PIN_HASH_KEY)
  );
  const [step, setStep] = useState<'enter' | 'verify_old' | 'create' | 'confirm'>(() => {
    const hasExisting = Boolean(localStorage.getItem(PIN_HASH_KEY));
    if (initialMode === 'create') return 'create';
    if (initialMode === 'change') return hasExisting ? 'verify_old' : 'create';
    return hasExisting ? 'enter' : 'create';
  });
  const [pin, setPin] = useState('');
  const [firstPin, setFirstPin] = useState('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [shake, setShake] = useState(false);

  const triggerError = (msg: string) => {
    setErrorMsg(msg);
    setShake(true);
    setPin('');
    setTimeout(() => setShake(false), 400);
  };

  useEffect(() => {
    if (pin.length !== 4) return;

    const processPin = async () => {
      if (step === 'verify_old' && savedHash) {
        const hashed = await hashPin(pin);
        if (hashed === savedHash) {
          setPin('');
          setErrorMsg(null);
          setStep('create');
        } else {
          triggerError('Incorrect current PIN');
        }
        return;
      }

      if (step === 'create') {
        setFirstPin(pin);
        setPin('');
        setErrorMsg(null);
        setStep('confirm');
        return;
      }

      if (step === 'confirm') {
        if (pin !== firstPin) {
          triggerError('PINs did not match. Try again.');
          setFirstPin('');
          setStep('create');
          return;
        }
        const hashed = await hashPin(pin);
        localStorage.setItem(PIN_HASH_KEY, hashed);
        setChatPinRequired(true);
        setSavedHash(hashed);
        soundFX.playUnlock();
        onSuccess();
        return;
      }

      if (step === 'enter' && savedHash) {
        const hashed = await hashPin(pin);
        if (hashed === savedHash) {
          soundFX.playUnlock();
          onSuccess();
        } else {
          triggerError('Incorrect 4-digit PIN');
        }
      }
    };

    void processPin();
  }, [pin, step, firstPin, savedHash, onSuccess]);

  const handleDigit = (d: string) => {
    if (pin.length >= 4) return;
    setErrorMsg(null);
    setPin((prev) => prev + d);
  };

  const handleBackspace = () => {
    setPin((prev) => prev.slice(0, -1));
  };

  const handleResetPin = () => {
    localStorage.removeItem(PIN_HASH_KEY);
    setSavedHash(null);
    setFirstPin('');
    setPin('');
    setErrorMsg(null);
    setStep('create');
  };

  const handleContinueClick = () => {
    if (pin.length < 4) {
      setErrorMsg('Enter all 4 digits');
      setShake(true);
      setTimeout(() => setShake(false), 400);
    }
  };

  const title =
    step === 'verify_old'
      ? 'Enter current PIN'
      : step === 'create'
      ? initialMode === 'change'
        ? 'Set new PIN'
        : 'Set PIN code'
      : step === 'confirm'
      ? 'Confirm PIN code'
      : 'Enter code to join game';

  const subtitle =
    step === 'verify_old'
      ? 'Verify your current 4-digit PIN before changing it.'
      : step === 'create'
      ? 'Create a 4-digit PIN to lock access on this browser.'
      : step === 'confirm'
      ? 'Re-enter your 4-digit PIN to save and unlock.'
      : 'Enter your 4-digit code to join the game.';

  return (
    <div className="fixed inset-0 z-50 bg-gradient-to-b from-[#290311] via-[#340517] to-[#1f020c] flex flex-col justify-between text-white select-none overflow-y-auto">
      {/* Top Bar */}
      <div className="relative flex items-center justify-center px-4 pt-[max(0.85rem,env(safe-area-inset-top))] pb-3 border-b border-white/5 shrink-0">
        <span className="font-display font-bold text-sm tracking-wide text-[#fcebb6]">
          PIN Lock
        </span>
        <button
          type="button"
          onClick={onCancel}
          aria-label="Back to Ludo"
          className="absolute right-4 top-[max(0.55rem,env(safe-area-inset-top))] w-10 h-10 rounded-full bg-[#3f1627] hover:bg-[#4e1c31] border border-white/10 text-[#f3dfb0] flex items-center justify-center transition active:scale-95"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Center Dark Maroon Card */}
      <div className="flex-1 flex items-center justify-center px-4 py-4">
        <div className="w-full max-w-[340px] rounded-3xl bg-[#240511]/95 border border-white/10 p-5 shadow-[0_20px_50px_rgba(0,0,0,0.65)]">
          <h2 className="font-display font-extrabold text-xl text-white tracking-tight">
            {title}
          </h2>
          <p className="text-xs text-white/65 leading-relaxed mt-1 mb-4">
            {subtitle}
          </p>

          {/* 4-Digit PIN Box */}
          <div
            className={`w-full h-12 rounded-xl bg-[#160209] border border-white/10 flex items-center justify-center px-4 mb-3 ${
              shake ? 'animate-shake border-rose-500/50' : ''
            }`}
          >
            {pin.length === 0 ? (
              <span className="text-sm text-white/35 font-medium">
                Four-digit PIN code
              </span>
            ) : (
              <div className="flex items-center gap-4">
                {[0, 1, 2, 3].map((idx) => {
                  const filled = idx < pin.length;
                  return (
                    <div
                      key={idx}
                      className={`w-3.5 h-3.5 rounded-full border-2 transition-all duration-150 ${
                        filled
                          ? 'bg-[#fcebb6] border-[#fcebb6] scale-110 shadow-[0_0_10px_rgba(252,235,182,0.55)]'
                          : 'bg-transparent border-white/30'
                      }`}
                    />
                  );
                })}
              </div>
            )}
          </div>

          {errorMsg && (
            <p className="text-xs text-rose-400 font-medium mb-2.5 text-center">
              {errorMsg}
            </p>
          )}

          {/* Action Buttons */}
          <div className="space-y-2.5">
            <button
              type="button"
              onClick={handleContinueClick}
              className="w-full h-12 rounded-xl bg-gradient-to-b from-[#0b6e13] to-[#054e0a] hover:from-[#0d7d16] hover:to-[#065a0c] border border-[#199324]/40 text-white font-display font-bold text-base shadow-[0_3px_0_#033106] active:translate-y-0.5 transition"
            >
              Continue
            </button>

            <button
              type="button"
              onClick={handleResetPin}
              className="w-full h-12 rounded-xl bg-[#431d32] hover:bg-[#50233c] border border-white/10 text-[#e09f1f] font-display font-bold text-sm transition active:scale-[0.99]"
            >
              Reset PIN Code
            </button>
          </div>

          <p className="text-[11px] text-white/45 mt-3.5">
            Tap the keypad below to enter your 4-digit code.
          </p>
        </div>
      </div>

      {/* Bottom Maroon Pill Numeric Keypad */}
      <div className="w-full bg-[#18020a]/80 border-t border-white/5 pt-3.5 pb-[max(1rem,env(safe-area-inset-bottom))] px-5 shrink-0">
        <div className="grid grid-cols-3 gap-2.5 max-w-[350px] mx-auto">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
            <button
              key={d}
              type="button"
              onClick={() => handleDigit(d)}
              className="h-12 min-[380px]:h-[52px] rounded-full bg-[#3d0e22] hover:bg-[#4c122b] active:bg-[#5e1836] active:scale-95 border border-white/10 shadow-[0_3px_0_rgba(0,0,0,0.45)] transition font-mono-num text-xl font-bold text-white flex items-center justify-center"
            >
              {d}
            </button>
          ))}
          <div aria-hidden="true" />
          <button
            type="button"
            onClick={() => handleDigit('0')}
            className="h-12 min-[380px]:h-[52px] rounded-full bg-[#3d0e22] hover:bg-[#4c122b] active:bg-[#5e1836] active:scale-95 border border-white/10 shadow-[0_3px_0_rgba(0,0,0,0.45)] transition font-mono-num text-xl font-bold text-white flex items-center justify-center"
          >
            0
          </button>
          <button
            type="button"
            onClick={handleBackspace}
            aria-label="Backspace"
            className="h-12 min-[380px]:h-[52px] rounded-full hover:bg-white/5 active:scale-90 transition flex items-center justify-center text-[#e5b822]"
          >
            <Delete className="w-6 h-6" />
          </button>
        </div>
      </div>
    </div>
  );
};
