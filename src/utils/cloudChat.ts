import {
  arrayRemove,
  arrayUnion,
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { db, handleFirestoreError, isQuotaExceededError, OperationType } from '../firebase';
import { ChatMember, ChatMessage } from '../types';
import {
  estimateDocReadUnits,
  estimateJsonByteSize,
  markDailyQuotaExhausted,
  recordFirestoreReadUnits,
} from './quotaTracker';

export const MAX_CHANNEL_MEMBERS = 3;
const FIRESTORE_MEDIA_PREFIX = 'firestore://';
const FIRESTORE_CHUNK_RAW_BYTES = 220 * 1024; // ~294KB base64 per chunk, up to 48 chunks (~10.5MB)
const MAX_FIRESTORE_MEDIA_CHUNKS = 48;
const MAX_FIRESTORE_MEDIA_BYTES = 10 * 1024 * 1024; // 10MB cap matching firestore.rules

const cloudMediaObjectUrlCache = new Map<string, string>();
const cloudMediaLoadingPromises = new Map<string, Promise<string>>();

const MEDIA_IDB_NAME = 'ludostar_media_cache_v1';
const MEDIA_IDB_STORE = 'media';

function openMediaCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(MEDIA_IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const dbInst = req.result;
        if (!dbInst.objectStoreNames.contains(MEDIA_IDB_STORE)) {
          dbInst.createObjectStore(MEDIA_IDB_STORE, { keyPath: 'mediaUrl' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readCachedMediaBlob(
  mediaUrl: string
): Promise<{ blob: Blob; mimeType: string } | null> {
  const idb = await openMediaCacheDb();
  if (!idb) return null;
  return new Promise((resolve) => {
    try {
      const tx = idb.transaction(MEDIA_IDB_STORE, 'readonly');
      const store = tx.objectStore(MEDIA_IDB_STORE);
      const req = store.get(mediaUrl);
      req.onsuccess = () => {
        const val = req.result as { blob?: Blob; mimeType?: string } | undefined;
        if (val?.blob && val.blob.size > 0) {
          resolve({ blob: val.blob, mimeType: val.mimeType || val.blob.type || 'application/octet-stream' });
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeCachedMediaBlob(
  mediaUrl: string,
  blob: Blob,
  mimeType: string
): Promise<void> {
  const idb = await openMediaCacheDb();
  if (!idb) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = idb.transaction(MEDIA_IDB_STORE, 'readwrite');
      const store = tx.objectStore(MEDIA_IDB_STORE);
      store.put({ mediaUrl, blob, mimeType, savedAt: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function hasCachedCloudMedia(mediaUrl?: string): Promise<boolean> {
  if (!mediaUrl) return false;
  if (!isFirestoreMediaUrl(mediaUrl)) return true;
  if (cloudMediaObjectUrlCache.has(mediaUrl)) return true;
  const cached = await readCachedMediaBlob(mediaUrl);
  return Boolean(cached);
}

export function normalizeChannelCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 24);
}

export function sanitizeDeviceGuestId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
  return cleaned || `guest_${Math.random().toString(36).slice(2, 10)}`;
}

export interface CloudChannelInfo {
  channelCode: string;
  memberCount: number;
  maxMembers: number;
  isFull: boolean;
  alreadyMember: boolean;
}

export interface CloudJoinedChannelState {
  channelCode: string;
  memberIds: string[];
  vanishMode: boolean;
  vanishTimerSec: number;
}

function toMillis(val: unknown): number | null {
  if (val instanceof Timestamp) {
    return val.toMillis();
  }
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val;
  }
  if (val && typeof val === 'object' && 'toMillis' in val && typeof (val as { toMillis: () => number }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  return null;
}

const channelCapacityCache = new Map<
  string,
  { fetchedAt: number; info: CloudChannelInfo }
>();
const CHANNEL_CACHE_TTL_MS = 120_000;

export async function checkCloudChannelCapacity(
  channelCode: string,
  guestId: string,
  forceFresh = false
): Promise<CloudChannelInfo> {
  const code = normalizeChannelCode(channelCode);
  const cleanGuestId = sanitizeDeviceGuestId(guestId);
  if (code.length < 2) {
    throw new Error('Channel code must be at least 2 characters.');
  }

  const cacheKey = `${code}:${cleanGuestId}`;
  const cached = channelCapacityCache.get(cacheKey);
  if (!forceFresh && cached && Date.now() - cached.fetchedAt < CHANNEL_CACHE_TTL_MS) {
    return cached.info;
  }

  const path = `channels/${code}`;
  try {
    const snap = await getDoc(doc(db, 'channels', code));
    recordFirestoreReadUnits(snap.exists() ? estimateDocReadUnits(estimateJsonByteSize(snap.data())) : 1);
    if (!snap.exists()) {
      const info: CloudChannelInfo = {
        channelCode: code,
        memberCount: 0,
        maxMembers: MAX_CHANNEL_MEMBERS,
        isFull: false,
        alreadyMember: false,
      };
      channelCapacityCache.set(cacheKey, { fetchedAt: Date.now(), info });
      return info;
    }
    const memberIds: string[] = Array.isArray(snap.data().memberIds)
      ? snap.data().memberIds.map(String)
      : [];
    const alreadyMember = memberIds.includes(cleanGuestId);
    const info: CloudChannelInfo = {
      channelCode: code,
      memberCount: memberIds.length,
      maxMembers: MAX_CHANNEL_MEMBERS,
      isFull: !alreadyMember && memberIds.length >= MAX_CHANNEL_MEMBERS,
      alreadyMember,
    };
    channelCapacityCache.set(cacheKey, { fetchedAt: Date.now(), info });
    return info;
  } catch (error) {
    if (cached) {
      return cached.info;
    }
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function joinCloudChannel(params: {
  guestId: string;
  displayName: string;
  channelCode: string;
  vanishTimerSec: number;
}): Promise<CloudJoinedChannelState> {
  const code = normalizeChannelCode(params.channelCode);
  const cleanGuestId = sanitizeDeviceGuestId(params.guestId);
  const cleanName = params.displayName.trim().slice(0, 30) || 'Guest';
  if (code.length < 2) {
    throw new Error('Channel code must be at least 2 characters.');
  }

  const channelRef = doc(db, 'channels', code);
  const memberRef = doc(db, 'channels', code, 'members', cleanGuestId);
  const path = `channels/${code}`;

  try {
    const channelSnap = await getDoc(channelRef);
    recordFirestoreReadUnits(
      channelSnap.exists() ? estimateDocReadUnits(estimateJsonByteSize(channelSnap.data())) : 1
    );
    const batch = writeBatch(db);

    let vanishMode = false;
    let vanishTimerSec = Math.min(86400, Math.max(0, Math.floor(params.vanishTimerSec ?? 10)));
    let nextMembers: string[] = [cleanGuestId];

    if (!channelSnap.exists()) {
      batch.set(channelRef, {
        channelCode: code,
        createdBy: cleanGuestId,
        memberIds: [cleanGuestId],
        vanishMode: false,
        vanishTimerSec,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(memberRef, {
        id: cleanGuestId,
        channelCode: code,
        guestName: cleanName,
        online: true,
        joinedAt: serverTimestamp(),
        lastSeenAt: serverTimestamp(),
      });
    } else {
      const data = channelSnap.data();
      const memberIds: string[] = Array.isArray(data.memberIds) ? data.memberIds.map(String) : [];
      const alreadyMember = memberIds.includes(cleanGuestId);
      vanishMode = Boolean(data.vanishMode);
      vanishTimerSec = typeof data.vanishTimerSec === 'number' ? data.vanishTimerSec : vanishTimerSec;

      if (!alreadyMember) {
        if (memberIds.length >= MAX_CHANNEL_MEMBERS) {
          throw new Error(`Channel ${code} is full (max ${MAX_CHANNEL_MEMBERS} people).`);
        }
        nextMembers = [...memberIds, cleanGuestId];
        batch.update(channelRef, {
          memberIds: arrayUnion(cleanGuestId),
          updatedAt: serverTimestamp(),
        });
        batch.set(memberRef, {
          id: cleanGuestId,
          channelCode: code,
          guestName: cleanName,
          online: true,
          joinedAt: serverTimestamp(),
          lastSeenAt: serverTimestamp(),
        });
      } else {
        nextMembers = memberIds;
        const memberSnap = await getDoc(memberRef);
        recordFirestoreReadUnits(
          memberSnap.exists() ? estimateDocReadUnits(estimateJsonByteSize(memberSnap.data())) : 1
        );
        if (memberSnap.exists()) {
          batch.update(memberRef, {
            guestName: cleanName,
            online: true,
            lastSeenAt: serverTimestamp(),
          });
        } else {
          batch.set(memberRef, {
            id: cleanGuestId,
            channelCode: code,
            guestName: cleanName,
            online: true,
            joinedAt: serverTimestamp(),
            lastSeenAt: serverTimestamp(),
          });
        }
      }
    }

    await batch.commit();

    return {
      channelCode: code,
      memberIds: nextMembers,
      vanishMode,
      vanishTimerSec,
    };
  } catch (error) {
    if (error instanceof Error && error.message.includes('is full')) {
      throw error;
    }
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function leaveCloudChannel(params: {
  guestId: string;
  channelCode: string;
}): Promise<void> {
  const code = normalizeChannelCode(params.channelCode);
  const cleanGuestId = sanitizeDeviceGuestId(params.guestId);
  if (!code) return;

  const path = `channels/${code}`;
  try {
    const channelRef = doc(db, 'channels', code);
    const channelSnap = await getDoc(channelRef);
    recordFirestoreReadUnits(
      channelSnap.exists() ? estimateDocReadUnits(estimateJsonByteSize(channelSnap.data())) : 1
    );
    const batch = writeBatch(db);

    if (channelSnap.exists()) {
      const memberIds: string[] = Array.isArray(channelSnap.data().memberIds)
        ? channelSnap.data().memberIds.map(String)
        : [];
      if (memberIds.includes(cleanGuestId)) {
        batch.update(channelRef, {
          memberIds: arrayRemove(cleanGuestId),
          updatedAt: serverTimestamp(),
        });
      }
      batch.delete(doc(db, 'channels', code, 'members', cleanGuestId));
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function kickCloudChannelMember(params: {
  channelCode: string;
  targetGuestId: string;
}): Promise<void> {
  return leaveCloudChannel({
    channelCode: params.channelCode,
    guestId: params.targetGuestId,
  });
}

export async function updateCloudMemberPresence(params: {
  channelCode: string;
  guestId: string;
  guestName: string;
  online: boolean;
}): Promise<void> {
  const code = normalizeChannelCode(params.channelCode);
  const cleanGuestId = sanitizeDeviceGuestId(params.guestId);
  const cleanName = params.guestName.trim().slice(0, 30) || 'Guest';
  if (!code) return;
  try {
    await updateDoc(doc(db, 'channels', code, 'members', cleanGuestId), {
      guestName: cleanName,
      online: params.online,
      lastSeenAt: serverTimestamp(),
      ...(params.online ? {} : { typingUntilMs: 0 }),
    });
  } catch {
    // ignore transient presence errors when member left or channel is transitioning
  }
}

export async function updateCloudMemberTyping(params: {
  channelCode: string;
  guestId: string;
  isTyping: boolean;
}): Promise<void> {
  const code = normalizeChannelCode(params.channelCode);
  const cleanGuestId = sanitizeDeviceGuestId(params.guestId);
  if (!code || !cleanGuestId) return;
  const typingUntilMs = params.isTyping ? Math.floor(Date.now() + 5500) : 0;

  const commitViaRest = async () => {
    const projectId = firebaseConfig.projectId;
    const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';
    const apiKey = firebaseConfig.apiKey;
    const baseDocPath = `projects/${projectId}/databases/${databaseId}/documents`;
    const commitUrl = `https://firestore.googleapis.com/v1/${baseDocPath}:commit?key=${encodeURIComponent(
      apiKey
    )}`;
    await fetch(commitUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: `${baseDocPath}/channels/${code}/members/${cleanGuestId}`,
              fields: {
                online: { booleanValue: true },
                typingUntilMs: { integerValue: String(typingUntilMs) },
              },
            },
            updateMask: { fieldPaths: ['online', 'typingUntilMs'] },
            currentDocument: { exists: true },
            updateTransforms: [
              { fieldPath: 'lastSeenAt', setToServerValue: 'REQUEST_TIME' },
            ],
          },
        ],
      }),
    });
  };

  try {
    const sdkPromise = updateDoc(doc(db, 'channels', code, 'members', cleanGuestId), {
      online: true,
      typingUntilMs,
      lastSeenAt: serverTimestamp(),
    });
    const timedOut = await Promise.race([
      sdkPromise.then(() => false),
      new Promise<boolean>((resolve) => window.setTimeout(() => resolve(true), 1200)),
    ]);
    if (timedOut) {
      await commitViaRest();
    }
  } catch {
    try {
      await commitViaRest();
    } catch {
      // ignore transient typing sync errors
    }
  }
}

export async function saveCloudMessage(params: {
  channelCode: string;
  message: ChatMessage;
}): Promise<void> {
  const code = normalizeChannelCode(params.channelCode);
  const cleanSenderId = sanitizeDeviceGuestId(params.message.senderId);
  const cleanMsgId = sanitizeDeviceGuestId(params.message.id);
  const path = `channels/${code}/messages/${cleanMsgId}`;

  const payload: Record<string, unknown> = {
    id: cleanMsgId,
    channelCode: code,
    senderId: cleanSenderId,
    senderName: params.message.senderName.trim().slice(0, 30) || 'Guest',
    type: params.message.type,
    vanish: Boolean(params.message.vanish),
    seenBy: (params.message.seenBy || [cleanSenderId]).map(sanitizeDeviceGuestId).slice(0, MAX_CHANNEL_MEMBERS),
    createdAtMs: Math.max(1, Math.floor(params.message.createdAt || Date.now())),
    createdAt: serverTimestamp(),
  };

  if (typeof params.message.text === 'string' && params.message.text.length > 0) {
    payload.text = params.message.text.slice(0, 4000);
  }
  if (typeof params.message.mediaUrl === 'string' && params.message.mediaUrl.length > 0) {
    payload.mediaUrl = params.message.mediaUrl.slice(0, 500);
  }
  if (typeof params.message.mediaId === 'string' && params.message.mediaId.length > 0) {
    payload.mediaId = params.message.mediaId.slice(0, 128);
  }
  if (typeof params.message.mimeType === 'string' && params.message.mimeType.length > 0) {
    payload.mimeType = params.message.mimeType.slice(0, 100);
  }
  if (typeof params.message.caption === 'string' && params.message.caption.trim()) {
    payload.caption = params.message.caption.slice(0, 300);
  }
  if (typeof params.message.durationSec === 'number') {
    payload.durationSec = Math.max(0, Math.min(3600, Math.floor(params.message.durationSec)));
  }
  if (params.message.replyTo && params.message.replyTo.id) {
    const replyPayload: Record<string, unknown> = {
      id: sanitizeDeviceGuestId(params.message.replyTo.id),
      senderId: sanitizeDeviceGuestId(params.message.replyTo.senderId),
      senderName: (params.message.replyTo.senderName || 'Guest').trim().slice(0, 30) || 'Guest',
      type: params.message.replyTo.type,
    };
    if (typeof params.message.replyTo.text === 'string' && params.message.replyTo.text.length > 0) {
      replyPayload.text = params.message.replyTo.text.slice(0, 300);
    }
    if (typeof params.message.replyTo.caption === 'string' && params.message.replyTo.caption.trim()) {
      replyPayload.caption = params.message.replyTo.caption.slice(0, 200);
    }
    payload.replyTo = replyPayload;
  }

  try {
    await setDoc(doc(db, 'channels', code, 'messages', cleanMsgId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function markCloudMessagesSeen(
  channelCode: string,
  messagesToMark: ChatMessage[],
  viewerId: string
): Promise<void> {
  const code = normalizeChannelCode(channelCode);
  const cleanViewer = sanitizeDeviceGuestId(viewerId);
  if (!code || messagesToMark.length === 0) return;

  const eligible = messagesToMark.filter(
    (m) => m.senderId !== cleanViewer && !m.seenBy.includes(cleanViewer) && m.seenBy.length < MAX_CHANNEL_MEMBERS
  );
  if (eligible.length === 0) return;

  const batch = writeBatch(db);
  for (const m of eligible.slice(0, 40)) {
    batch.update(doc(db, 'channels', code, 'messages', sanitizeDeviceGuestId(m.id)), {
      seenBy: arrayUnion(cleanViewer),
    });
  }
  await batch.commit().catch(() => {});
}

export async function deleteCloudMessages(channelCode: string, messageIds: string[]): Promise<void> {
  const code = normalizeChannelCode(channelCode);
  if (!code || messageIds.length === 0) return;
  try {
    for (let i = 0; i < messageIds.length; i += 400) {
      const batch = writeBatch(db);
      for (const id of messageIds.slice(i, i + 400)) {
        batch.delete(doc(db, 'channels', code, 'messages', sanitizeDeviceGuestId(id)));
      }
      await batch.commit();
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `channels/${code}/messages`);
  }
}

export async function clearCloudMessages(channelCode: string): Promise<void> {
  const code = normalizeChannelCode(channelCode);
  const path = `channels/${code}/messages`;
  try {
    while (true) {
      const snap = await getDocs(query(collection(db, 'channels', code, 'messages'), limit(400)));
      if (snap.empty) {
        recordFirestoreReadUnits(1);
        break;
      }
      let readUnits = 0;
      snap.docs.forEach((d) => {
        readUnits += estimateDocReadUnits(estimateJsonByteSize(d.data()));
      });
      recordFirestoreReadUnits(readUnits);
      const batch = writeBatch(db);
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      if (snap.size < 400) break;
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function updateCloudVanishConfig(params: {
  channelCode: string;
  vanishMode: boolean;
  vanishTimerSec: number;
}): Promise<void> {
  const code = normalizeChannelCode(params.channelCode);
  const path = `channels/${code}`;
  try {
    await updateDoc(doc(db, 'channels', code), {
      vanishMode: params.vanishMode,
      vanishTimerSec: Math.min(86400, Math.max(0, Math.floor(params.vanishTimerSec))),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToUint8(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function uploadMediaToCloud(params: {
  channelCode: string;
  senderId: string;
  blob: Blob;
  mimeType: string;
}): Promise<{ mediaId: string; mediaUrl: string; mimeType: string }> {
  const code = normalizeChannelCode(params.channelCode);
  const cleanSenderId = sanitizeDeviceGuestId(params.senderId);
  const cleanMime = (params.mimeType || params.blob.type || 'application/octet-stream')
    .split(';')[0]
    .trim()
    .toLowerCase();

  if (params.blob.size === 0) {
    throw new Error('Cannot send an empty media file.');
  }
  if (params.blob.size > MAX_FIRESTORE_MEDIA_BYTES) {
    throw new Error('Media is too large for cloud backup (keep videos/files under 10MB).');
  }

  const mediaId = sanitizeDeviceGuestId(crypto.randomUUID());
  const bytes = new Uint8Array(await params.blob.arrayBuffer());
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += FIRESTORE_CHUNK_RAW_BYTES) {
    const slice = bytes.subarray(offset, Math.min(offset + FIRESTORE_CHUNK_RAW_BYTES, bytes.length));
    chunks.push(uint8ToBase64(slice));
  }

  if (chunks.length > MAX_FIRESTORE_MEDIA_CHUNKS) {
    throw new Error('Media has too many chunks (max 10MB).');
  }

  const headerPayload = {
    id: mediaId,
    channelCode: code,
    senderId: cleanSenderId,
    mimeType: cleanMime.slice(0, 100),
    chunkCount: chunks.length,
    totalBytes: bytes.length,
    createdAt: serverTimestamp(),
  };

  const commitMediaViaRest = async (targetMediaId: string): Promise<void> => {
    const projectId = firebaseConfig.projectId;
    const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';
    const apiKey = firebaseConfig.apiKey;
    const baseDocPath = `projects/${projectId}/databases/${databaseId}/documents`;
    const commitUrl = `https://firestore.googleapis.com/v1/${baseDocPath}:commit?key=${encodeURIComponent(
      apiKey
    )}`;

    const postCommit = async (body: unknown) => {
      const res = await fetch(commitUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(text || `REST commit failed (${res.status})`);
      }
    };

    await postCommit({
      writes: [
        {
          update: {
            name: `${baseDocPath}/channels/${code}/media/${targetMediaId}`,
            fields: {
              id: { stringValue: targetMediaId },
              channelCode: { stringValue: code },
              senderId: { stringValue: cleanSenderId },
              mimeType: { stringValue: cleanMime.slice(0, 100) },
              chunkCount: { integerValue: String(chunks.length) },
              totalBytes: { integerValue: String(bytes.length) },
            },
          },
          currentDocument: { exists: false },
          updateTransforms: [
            { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
          ],
        },
      ],
    });

    for (let idx = 0; idx < chunks.length; idx++) {
      await postCommit({
        writes: [
          {
            update: {
              name: `${baseDocPath}/channels/${code}/media/${targetMediaId}/chunks/${idx}`,
              fields: {
                index: { integerValue: String(idx) },
                channelCode: { stringValue: code },
                mediaId: { stringValue: targetMediaId },
                data: { stringValue: chunks[idx] },
              },
            },
            currentDocument: { exists: false },
          },
        ],
      });
    }
  };

  const headerRef = doc(db, 'channels', code, 'media', mediaId);
  const path = `channels/${code}/media/${mediaId}`;
  try {
    await setDoc(headerRef, headerPayload);

    // Commit 1 compact chunk (~294KB base64) at a time with retry so mobile WebView & 4G never hit 1MB batch limits
    for (let idx = 0; idx < chunks.length; idx++) {
      const chunkRef = doc(db, 'channels', code, 'media', mediaId, 'chunks', String(idx));
      const chunkDoc = {
        index: idx,
        channelCode: code,
        mediaId,
        data: chunks[idx],
      };
      try {
        await setDoc(chunkRef, chunkDoc);
      } catch {
        await new Promise((r) => setTimeout(r, 250));
        await setDoc(chunkRef, chunkDoc);
      }
    }

    const mediaUrl = `${FIRESTORE_MEDIA_PREFIX}${code}/${mediaId}`;
    const objectUrl = URL.createObjectURL(params.blob);
    cloudMediaObjectUrlCache.set(mediaUrl, objectUrl);
    void writeCachedMediaBlob(mediaUrl, params.blob, cleanMime);

    return { mediaId, mediaUrl, mimeType: cleanMime };
  } catch (error) {
    void deleteDoc(headerRef).catch(() => {});

    // Fall back to direct HTTPS Firestore REST :commit when WebChannel/IndexedDB cache stalls inside APK
    const errText = (error instanceof Error ? error.message : String(error || '')).toLowerCase();
    const isHardDeny =
      isQuotaExceededError(error) ||
      errText.includes('permission') ||
      errText.includes('insufficient');
    if (!isHardDeny) {
      try {
        const restMediaId = sanitizeDeviceGuestId(crypto.randomUUID());
        await commitMediaViaRest(restMediaId);
        const mediaUrl = `${FIRESTORE_MEDIA_PREFIX}${code}/${restMediaId}`;
        const objectUrl = URL.createObjectURL(params.blob);
        cloudMediaObjectUrlCache.set(mediaUrl, objectUrl);
        void writeCachedMediaBlob(mediaUrl, params.blob, cleanMime);
        return { mediaId: restMediaId, mediaUrl, mimeType: cleanMime };
      } catch (restErr) {
        handleFirestoreError(restErr, OperationType.WRITE, path);
      }
    }

    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export function isFirestoreMediaUrl(url?: string): boolean {
  return Boolean(url && url.startsWith(FIRESTORE_MEDIA_PREFIX));
}

export function normalizePlayableMimeType(rawMime?: string): string {
  const clean = (rawMime || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  if (
    clean === 'video/quicktime' ||
    clean === 'video/x-m4v' ||
    clean === 'video/mp4v-es' ||
    clean === 'video/3gpp'
  ) {
    return 'video/mp4';
  }
  if (clean === 'audio/x-m4a' || clean === 'audio/mp4a-latm') {
    return 'audio/mp4';
  }
  return clean;
}

export async function resolveCloudMediaUrl(
  mediaUrl: string,
  fallbackMimeType?: string
): Promise<string> {
  if (!isFirestoreMediaUrl(mediaUrl)) {
    return mediaUrl;
  }
  const cached = cloudMediaObjectUrlCache.get(mediaUrl);
  if (cached) return cached;

  const inflight = cloudMediaLoadingPromises.get(mediaUrl);
  if (inflight) return inflight;

  const task = (async () => {
    const idbCached = await readCachedMediaBlob(mediaUrl);
    if (idbCached) {
      const normalized = new Blob([idbCached.blob], {
        type: normalizePlayableMimeType(idbCached.mimeType || fallbackMimeType),
      });
      const cachedUrl = URL.createObjectURL(normalized);
      cloudMediaObjectUrlCache.set(mediaUrl, cachedUrl);
      return cachedUrl;
    }

    const rest = mediaUrl.slice(FIRESTORE_MEDIA_PREFIX.length);
    const [rawCode, rawMediaId] = rest.split('/');
    const code = normalizeChannelCode(rawCode || '');
    const mediaId = sanitizeDeviceGuestId(rawMediaId || '');
    if (!code || !mediaId) throw new Error('Invalid cloud media URL');

    let mimeType = normalizePlayableMimeType(fallbackMimeType);
    if (!fallbackMimeType) {
      const headerSnap = await getDoc(doc(db, 'channels', code, 'media', mediaId));
      recordFirestoreReadUnits(
        headerSnap.exists() ? estimateDocReadUnits(estimateJsonByteSize(headerSnap.data())) : 1
      );
      if (!headerSnap.exists()) {
        throw new Error('Media expired or removed');
      }
      mimeType = normalizePlayableMimeType(String(headerSnap.data().mimeType || 'application/octet-stream'));
    }

    const chunksSnap = await getDocs(
      query(
        collection(db, 'channels', code, 'media', mediaId, 'chunks'),
        orderBy('index', 'asc'),
        limit(MAX_FIRESTORE_MEDIA_CHUNKS)
      )
    );
    if (chunksSnap.empty) {
      recordFirestoreReadUnits(1);
      throw new Error('Media expired or removed');
    }
    let mediaChunkReadUnits = 0;
    const partBuffers: Uint8Array[] = [];
    let totalLen = 0;
    for (const d of chunksSnap.docs) {
      const b64 = String(d.data().data || '');
      mediaChunkReadUnits += estimateDocReadUnits(b64.length + 128);
      if (b64) {
        const arr = base64ToUint8(b64);
        partBuffers.push(arr);
        totalLen += arr.length;
      }
    }
    recordFirestoreReadUnits(mediaChunkReadUnits);
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const arr of partBuffers) {
      combined.set(arr, offset);
      offset += arr.length;
    }

    const blob = new Blob([combined], { type: mimeType });
    void writeCachedMediaBlob(mediaUrl, blob, mimeType);
    const objectUrl = URL.createObjectURL(blob);
    cloudMediaObjectUrlCache.set(mediaUrl, objectUrl);
    return objectUrl;
  })().finally(() => {
    cloudMediaLoadingPromises.delete(mediaUrl);
  });

  cloudMediaLoadingPromises.set(mediaUrl, task);
  return task;
}

export async function deleteSingleCloudMedia(channelCode: string, mediaId: string): Promise<void> {
  const code = normalizeChannelCode(channelCode);
  const cleanMediaId = sanitizeDeviceGuestId(mediaId);
  if (!code || !cleanMediaId) return;
  try {
    const chunksSnap = await getDocs(
      query(collection(db, 'channels', code, 'media', cleanMediaId, 'chunks'), limit(MAX_FIRESTORE_MEDIA_CHUNKS))
    );
    recordFirestoreReadUnits(Math.max(1, chunksSnap.size));
    const batch = writeBatch(db);
    chunksSnap.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(doc(db, 'channels', code, 'media', cleanMediaId));
    await batch.commit();
  } catch {
    // ignore cleanup errors
  }
}

export function subscribeToChannelRealtime(
  channelCode: string,
  callbacks: {
    onChannelConfig: (cfg: { vanishMode: boolean; vanishTimerSec: number; memberIds: string[] }) => void;
    onMembers: (members: ChatMember[]) => void;
    onMessages: (messages: ChatMessage[]) => void;
    onError?: (err: unknown) => void;
  }
): () => void {
  const code = normalizeChannelCode(channelCode);

  const handleSubError = (error: unknown) => {
    if (isQuotaExceededError(error)) {
      markDailyQuotaExhausted();
    }
    callbacks.onError?.(error);
  };

  let initialChannelSnap = true;
  const unsubChannel = onSnapshot(
    doc(db, 'channels', code),
    (snap) => {
      if (!snap.metadata.hasPendingWrites && !snap.metadata.fromCache) {
        recordFirestoreReadUnits(
          snap.exists() ? estimateDocReadUnits(estimateJsonByteSize(snap.data())) : 1
        );
      } else if (initialChannelSnap) {
        recordFirestoreReadUnits(1);
      }
      initialChannelSnap = false;
      if (!snap.exists()) return;
      const d = snap.data();
      callbacks.onChannelConfig({
        vanishMode: Boolean(d.vanishMode),
        vanishTimerSec: typeof d.vanishTimerSec === 'number' ? d.vanishTimerSec : 10,
        memberIds: Array.isArray(d.memberIds) ? d.memberIds.map(String) : [],
      });
    },
    handleSubError
  );

  let initialMembersSnap = true;
  const unsubMembers = onSnapshot(
    query(collection(db, 'channels', code, 'members'), limit(10)),
    (snap) => {
      if (!snap.metadata.fromCache) {
        if (initialMembersSnap) {
          recordFirestoreReadUnits(Math.max(1, snap.size));
        } else {
          let units = 0;
          for (const ch of snap.docChanges()) {
            if ((ch.type === 'added' || ch.type === 'modified') && !ch.doc.metadata.hasPendingWrites) {
              units += estimateDocReadUnits(estimateJsonByteSize(ch.doc.data()));
            }
          }
          if (units > 0) recordFirestoreReadUnits(units);
        }
      }
      initialMembersSnap = false;

      const list: ChatMember[] = snap.docs.map((d) => {
        const data = d.data();
        const online = Boolean(data.online);
        const lastSeen = toMillis(data.lastSeenAt) ?? Date.now();
        return {
          guestId: String(data.id || d.id),
          guestName: String(data.guestName || 'Guest'),
          online,
          lastOnlineAt: online ? lastSeen : null,
          lastOfflineAt: online ? null : lastSeen,
          tabVisible: online,
          inChat: online,
          typingUntilMs: typeof data.typingUntilMs === 'number' ? data.typingUntilMs : 0,
        };
      });
      callbacks.onMembers(list);
    },
    handleSubError
  );

  let initialMessagesSnap = true;
  const unsubMessages = onSnapshot(
    query(
      collection(db, 'channels', code, 'messages'),
      orderBy('createdAtMs', 'asc')
    ),
    (snap) => {
      if (!snap.metadata.fromCache) {
        if (initialMessagesSnap) {
          let units = snap.empty ? 1 : 0;
          for (const d of snap.docs) {
            units += estimateDocReadUnits(estimateJsonByteSize(d.data()));
          }
          recordFirestoreReadUnits(units);
        } else {
          let units = 0;
          for (const ch of snap.docChanges()) {
            if ((ch.type === 'added' || ch.type === 'modified') && !ch.doc.metadata.hasPendingWrites) {
              units += estimateDocReadUnits(estimateJsonByteSize(ch.doc.data()));
            }
          }
          if (units > 0) recordFirestoreReadUnits(units);
        }
      }
      initialMessagesSnap = false;

      const list: ChatMessage[] = snap.docs.map((d) => {
        const data = d.data();
        return {
          id: String(data.id || d.id),
          roomCode: code,
          senderId: String(data.senderId || ''),
          senderName: String(data.senderName || 'Guest'),
          type: (data.type as ChatMessage['type']) || 'text',
          text: typeof data.text === 'string' ? data.text : undefined,
          mediaUrl: typeof data.mediaUrl === 'string' ? data.mediaUrl : undefined,
          mediaId: typeof data.mediaId === 'string' ? data.mediaId : undefined,
          mimeType: typeof data.mimeType === 'string' ? data.mimeType : undefined,
          caption: typeof data.caption === 'string' ? data.caption : undefined,
          durationSec: typeof data.durationSec === 'number' ? data.durationSec : undefined,
          replyTo:
            data.replyTo && typeof data.replyTo === 'object'
              ? {
                  id: String((data.replyTo as Record<string, unknown>).id || ''),
                  senderId: String((data.replyTo as Record<string, unknown>).senderId || ''),
                  senderName: String((data.replyTo as Record<string, unknown>).senderName || 'Guest'),
                  type:
                    ((data.replyTo as Record<string, unknown>).type as ChatMessage['type']) ||
                    'text',
                  text:
                    typeof (data.replyTo as Record<string, unknown>).text === 'string'
                      ? String((data.replyTo as Record<string, unknown>).text)
                      : undefined,
                  caption:
                    typeof (data.replyTo as Record<string, unknown>).caption === 'string'
                      ? String((data.replyTo as Record<string, unknown>).caption)
                      : undefined,
                }
              : undefined,
          vanish: Boolean(data.vanish),
          createdAt: typeof data.createdAtMs === 'number' ? data.createdAtMs : Date.now(),
          seenBy: Array.isArray(data.seenBy) ? data.seenBy.map(String) : [],
        };
      });
      callbacks.onMessages(list);
    },
    handleSubError
  );

  return () => {
    unsubChannel();
    unsubMembers();
    unsubMessages();
  };
}
