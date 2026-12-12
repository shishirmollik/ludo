import firebaseConfig from '../../firebase-applet-config.json';
import { getApiUrl } from './network';

export interface LudoAndroidBridgeApi {
  hasNotificationPermission: () => boolean;
  isBatteryOptimizationIgnored: () => boolean;
  requestNotificationPermissions: (includeBatteryPrompt: boolean) => void;
  syncNotificationConfig: (jsonConfig: string) => void;
  updateForegroundChatState: (inActiveChat: boolean, lastSeenMsgMs: number) => void;
  showNativeNotification: (title: string, body: string, vibration: boolean) => void;
}

declare global {
  interface Window {
    LudoAndroidBridge?: LudoAndroidBridgeApi;
  }
}

export interface NativeNotificationSyncConfig {
  enabled: boolean;
  alwaysOn247: boolean;
  panelNotification: boolean;
  chatPreview: boolean;
  discreetMode: boolean;
  vibration: boolean;
  notifyOnline: boolean;
  roomCode: string;
  guestId: string;
  guestName: string;
  inActiveChat?: boolean;
  lastSeenMsgMs?: number;
}

export function isNativeAndroid(): boolean {
  return typeof window !== 'undefined' && Boolean(window.LudoAndroidBridge);
}

export function getNativeNotificationStatus(): {
  hasPermission: boolean;
  batteryIgnored: boolean;
} {
  if (!isNativeAndroid()) {
    return { hasPermission: false, batteryIgnored: true };
  }
  try {
    return {
      hasPermission: Boolean(window.LudoAndroidBridge?.hasNotificationPermission()),
      batteryIgnored: Boolean(window.LudoAndroidBridge?.isBatteryOptimizationIgnored()),
    };
  } catch {
    return { hasPermission: false, batteryIgnored: false };
  }
}

export function requestNativePermissions(includeBatteryPrompt = true): void {
  if (!isNativeAndroid()) return;
  try {
    window.LudoAndroidBridge?.requestNotificationPermissions(includeBatteryPrompt);
  } catch {
    // ignore
  }
}

export function syncNativeNotificationConfig(config: NativeNotificationSyncConfig): void {
  if (!isNativeAndroid()) return;
  try {
    window.LudoAndroidBridge?.syncNotificationConfig(
      JSON.stringify({
        ...config,
        firestoreProjectId: firebaseConfig.projectId,
        firestoreDatabaseId: firebaseConfig.firestoreDatabaseId || '(default)',
        firestoreApiKey: firebaseConfig.apiKey,
      })
    );
  } catch {
    // ignore
  }
}

export function updateNativeForegroundChatState(
  inActiveChat: boolean,
  lastSeenMsgMs = 0
): void {
  if (!isNativeAndroid()) return;
  try {
    window.LudoAndroidBridge?.updateForegroundChatState(inActiveChat, lastSeenMsgMs);
  } catch {
    // ignore
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function getNotificationPermission(): Promise<NotificationPermission> {
  if (isNativeAndroid()) {
    const { hasPermission } = getNativeNotificationStatus();
    return hasPermission ? 'granted' : 'default';
  }
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'denied';
  }
  return Notification.permission;
}

export async function subscribeToBackgroundPush(params: {
  guestId: string;
  guestName: string;
  roomCode: string;
  discreetMode: boolean;
  chatPreview: boolean;
  notifyOnline: boolean;
  panelNotification: boolean;
  vibration: boolean;
  alwaysOn247?: boolean;
}): Promise<{ ok: boolean; permission: NotificationPermission; pushSupported: boolean; error?: string }> {
  if (isNativeAndroid()) {
    requestNativePermissions(true);
    syncNativeNotificationConfig({
      enabled: true,
      alwaysOn247: params.alwaysOn247 !== false,
      panelNotification: params.panelNotification,
      chatPreview: params.chatPreview,
      discreetMode: params.discreetMode,
      vibration: params.vibration,
      notifyOnline: params.notifyOnline,
      roomCode: params.roomCode,
      guestId: params.guestId,
      guestName: params.guestName,
      inActiveChat: true,
    });
    const { hasPermission } = getNativeNotificationStatus();
    return {
      ok: true,
      permission: hasPermission ? 'granted' : 'default',
      pushSupported: true,
    };
  }

  if (typeof window === 'undefined' || !('Notification' in window)) {
    return { ok: false, permission: 'denied', pushSupported: false, error: 'Notifications unsupported in this browser' };
  }

  let permission = Notification.permission;
  if (permission === 'default') {
    permission = await Notification.requestPermission();
  }

  if (permission !== 'granted') {
    return { ok: false, permission, pushSupported: 'PushManager' in window, error: 'Notification permission was not granted' };
  }

  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    return { ok: true, permission, pushSupported: false };
  }

  try {
    const reg = await navigator.serviceWorker.ready;
    const keyRes = await fetch(getApiUrl('/api/push/vapid-public-key'));
    const { publicKey } = (await keyRes.json()) as { publicKey: string };

    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
      });
    }

    await fetch(getApiUrl('/api/push/subscribe'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...params,
        subscription: sub.toJSON(),
      }),
    });

    return { ok: true, permission, pushSupported: true };
  } catch (err) {
    return { ok: true, permission, pushSupported: false, error: String(err) };
  }
}

export async function updatePushPreferences(params: {
  guestId: string;
  discreetMode?: boolean;
  chatPreview?: boolean;
  notifyOnline?: boolean;
  panelNotification?: boolean;
  vibration?: boolean;
}) {
  try {
    let endpoint: string | undefined;
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager?.getSubscription();
      endpoint = sub?.endpoint;
    }
    await fetch(getApiUrl('/api/push/preferences'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...params, endpoint }),
    });
  } catch {
    // ignore network failure
  }
}

export async function unsubscribeFromBackgroundPush(guestId: string) {
  if (isNativeAndroid()) {
    try {
      window.LudoAndroidBridge?.syncNotificationConfig(JSON.stringify({ enabled: false }));
    } catch {
      // ignore
    }
  }
  try {
    let endpoint: string | undefined;
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager?.getSubscription();
      endpoint = sub?.endpoint;
      if (sub) await sub.unsubscribe();
    }
    await fetch(getApiUrl('/api/push/unsubscribe'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId, endpoint }),
    });
  } catch {
    // ignore
  }
}

export async function triggerTestPush(
  guestId: string,
  discreetMode: boolean,
  vibration: boolean,
  chatPreview = true
): Promise<boolean> {
  if (vibration && typeof navigator !== 'undefined' && navigator.vibrate) {
    navigator.vibrate([140, 60, 140]);
  }

  const title = discreetMode ? 'Ludo Star' : 'Friend';
  const body = discreetMode
    ? 'Your daily dice reward is ready!'
    : chatPreview
    ? 'Hello! 24/7 chat popup notifications are working.'
    : 'New message (chat preview hidden)';

  if (isNativeAndroid()) {
    const { hasPermission } = getNativeNotificationStatus();
    if (!hasPermission) {
      requestNativePermissions(false);
      return false;
    }
    window.LudoAndroidBridge?.showNativeNotification(title, body, vibration);
    return true;
  }

  try {
    let endpoint: string | undefined;
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager?.getSubscription();
      endpoint = sub?.endpoint;
    }
    const res = await fetch(getApiUrl('/api/push/test'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guestId, endpoint, discreetMode, chatPreview, vibration }),
    });
    if (res.ok) return true;
  } catch {
    // fall back to local notification
  }

  if ('Notification' in window && Notification.permission === 'granted') {
    await showLocalBackgroundNotification(title, body, vibration);
    return true;
  }
  return false;
}

export async function showLocalBackgroundNotification(
  title: string,
  body: string,
  vibration = true
) {
  if (isNativeAndroid()) {
    try {
      window.LudoAndroidBridge?.showNativeNotification(title, body, vibration);
    } catch {
      // ignore
    }
    return;
  }

  if (typeof window === 'undefined' || !('Notification' in window)) return;
  if (Notification.permission !== 'granted') return;

  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && 'showNotification' in reg) {
        const opts: NotificationOptions & { vibrate?: number[] } = {
          body,
          icon: '/pwa-192x192.png',
          badge: '/pwa-192x192.png',
          tag: 'ludo-star-local',
          ...(vibration ? { vibrate: [150, 75, 150] } : {}),
        };
        await reg.showNotification(title, opts);
        return;
      }
    }
    new Notification(title, { body, icon: '/pwa-192x192.png' });
  } catch {
    // ignore inside restricted iframes
  }
}
