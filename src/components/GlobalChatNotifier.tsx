import React, { useEffect, useState } from 'react';
import { collection, limit, onSnapshot, orderBy, query } from 'firebase/firestore';
import { db } from '../firebase';
import { sanitizeDeviceGuestId, normalizeChannelCode } from '../utils/cloudChat';
import {
  isNativeAndroid,
  showLocalBackgroundNotification,
  updateNativeForegroundChatState,
} from '../utils/notifications';
import { soundFX } from '../utils/sound';

const CHAT_PROFILE_KEY = 'ludostar_secret_guest_v1';

interface SavedChatPrefs {
  roomCode: string;
  notifEnabled: boolean;
  panelNotification: boolean;
  vibration: boolean;
  discreetMode: boolean;
  chatPreview: boolean;
  notifyOnline: boolean;
}

function readSavedChatPrefs(): SavedChatPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(CHAT_PROFILE_KEY) || '{}') as Record<
      string,
      unknown
    >;
    const rawRoom = typeof raw.roomCode === 'string' ? normalizeChannelCode(raw.roomCode) : '';
    const fallbackRoom =
      Array.isArray(raw.savedChannels) && typeof raw.savedChannels[0] === 'string'
        ? normalizeChannelCode(String(raw.savedChannels[0]))
        : '';
    return {
      roomCode: rawRoom || fallbackRoom,
      notifEnabled:
        raw.notifEnabled !== undefined ? Boolean(raw.notifEnabled) : isNativeAndroid(),
      panelNotification: raw.panelNotification !== false,
      vibration: raw.vibration !== false,
      discreetMode: Boolean(raw.discreetMode),
      chatPreview: raw.chatPreview !== false,
      notifyOnline: raw.notifyOnline !== false,
    };
  } catch {
    return {
      roomCode: '',
      notifEnabled: isNativeAndroid(),
      panelNotification: true,
      vibration: true,
      discreetMode: false,
      chatPreview: true,
      notifyOnline: true,
    };
  }
}

interface GlobalChatNotifierProps {
  active: boolean;
  guestId: string;
}

export const GlobalChatNotifier: React.FC<GlobalChatNotifierProps> = ({
  active,
  guestId,
}) => {
  const [prefs, setPrefs] = useState<SavedChatPrefs>(() => readSavedChatPrefs());
  const cleanGuestId = sanitizeDeviceGuestId(guestId);

  useEffect(() => {
    const sync = () => setPrefs(readSavedChatPrefs());
    sync();
    window.addEventListener('ludostar-chat-prefs-changed', sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener('ludostar-chat-prefs-changed', sync);
      window.removeEventListener('storage', sync);
    };
  }, [active]);

  useEffect(() => {
    if (!active || !prefs.notifEnabled || prefs.roomCode.length < 2) {
      return;
    }

    const code = prefs.roomCode;
    let initialMembersLoaded = false;
    const prevOnline = new Map<string, boolean>();
    let initialMessageLoaded = false;
    const knownMsgIds = new Set<string>();

    const unsubMembers = onSnapshot(
      query(collection(db, 'channels', code, 'members'), limit(10)),
      (snap) => {
        if (initialMembersLoaded && prefs.notifyOnline) {
          for (const d of snap.docs) {
            const data = d.data();
            const memberId = String(data.id || d.id);
            if (!memberId || memberId === cleanGuestId) continue;
            const online = Boolean(data.online);
            const wasOnline = prevOnline.get(memberId);
            if ((wasOnline === false || wasOnline === undefined) && online) {
              soundFX.playMessageChime(true);
              if (prefs.vibration && typeof navigator !== 'undefined' && navigator.vibrate) {
                navigator.vibrate([120, 60, 120]);
              }
              if (prefs.panelNotification) {
                const name = String(data.guestName || 'Friend');
                void showLocalBackgroundNotification(
                  prefs.discreetMode ? 'Ludo Star' : name,
                  prefs.discreetMode ? 'Your match room is ready!' : 'Joined the chat online',
                  prefs.vibration
                );
              }
            }
          }
        }
        prevOnline.clear();
        for (const d of snap.docs) {
          const data = d.data();
          prevOnline.set(String(data.id || d.id), Boolean(data.online));
        }
        initialMembersLoaded = true;
      },
      () => {
        // Ignore silent background listener errors when offline or unjoined
      }
    );

    const unsubLatestMessage = onSnapshot(
      query(
        collection(db, 'channels', code, 'messages'),
        orderBy('createdAtMs', 'desc'),
        limit(1)
      ),
      (snap) => {
        if (!initialMessageLoaded) {
          for (const d of snap.docs) {
            knownMsgIds.add(String(d.data().id || d.id));
          }
          initialMessageLoaded = true;
          return;
        }

        for (const d of snap.docs) {
          const data = d.data();
          const msgId = String(data.id || d.id);
          if (!msgId || knownMsgIds.has(msgId)) continue;
          knownMsgIds.add(msgId);

          const senderId = String(data.senderId || '');
          if (senderId === cleanGuestId) continue;

          const createdAtMs =
            typeof data.createdAtMs === 'number' ? data.createdAtMs : Date.now();
          updateNativeForegroundChatState(false, createdAtMs, [msgId]);

          soundFX.playMessageChime(true);
          if (prefs.vibration && typeof navigator !== 'undefined' && navigator.vibrate) {
            navigator.vibrate([120, 60, 120]);
          }

          if (prefs.panelNotification) {
            const senderName = String(data.senderName || 'Friend');
            const msgType = String(data.type || 'text');
            const text = typeof data.text === 'string' ? data.text : '';
            const caption = typeof data.caption === 'string' ? data.caption : '';
            const durationSec =
              typeof data.durationSec === 'number' ? data.durationSec : undefined;

            const title = prefs.discreetMode ? 'Ludo Star' : senderName;
            const body = prefs.discreetMode
              ? 'Your bonus turn is ready!'
              : !prefs.chatPreview
              ? msgType === 'text'
                ? 'New message (preview hidden)'
                : msgType === 'voice'
                ? 'Sent a voice message'
                : `Sent a ${msgType} snap`
              : msgType === 'text'
              ? text || 'New message'
              : msgType === 'voice'
              ? durationSec
                ? `Voice message (${durationSec}s)`
                : 'Sent a voice message'
              : msgType === 'photo'
              ? caption
                ? `Photo: ${caption}`
                : 'Sent a photo'
              : caption
              ? `Video: ${caption}`
              : 'Sent a video';

            void showLocalBackgroundNotification(title, body, prefs.vibration);
          }
        }
      },
      () => {
        // Ignore silent background listener errors
      }
    );

    return () => {
      unsubMembers();
      unsubLatestMessage();
    };
  }, [
    active,
    cleanGuestId,
    prefs.roomCode,
    prefs.notifEnabled,
    prefs.panelNotification,
    prefs.vibration,
    prefs.discreetMode,
    prefs.chatPreview,
    prefs.notifyOnline,
  ]);

  return null;
};
