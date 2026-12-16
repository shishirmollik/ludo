import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import {
  doc,
  Firestore,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import { markDailyQuotaExhausted, recordFirestoreReadUnits } from './utils/quotaTracker';

const app = initializeApp(firebaseConfig);
const dbId =
  firebaseConfig.firestoreDatabaseId && firebaseConfig.firestoreDatabaseId !== '(default)'
    ? firebaseConfig.firestoreDatabaseId
    : undefined;

// Must explicitly pass firestoreDatabaseId from firebase-applet-config.json
function createFirestoreInstance(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      dbId
    );
  } catch {
    return dbId ? getFirestore(app, dbId) : getFirestore(app);
  }
}

export const db = createFirestoreInstance();

export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function isQuotaExceededError(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error || '')).toLowerCase();
  return (
    msg.includes('quota limit exceeded') ||
    msg.includes('quota exceeded') ||
    msg.includes('resource-exhausted') ||
    msg.includes('resource_exhausted') ||
    msg.includes('free daily')
  );
}

export function formatFirestoreErrorMessage(error: unknown, fallback = 'Cloud sync unavailable right now.'): string {
  if (isQuotaExceededError(error)) {
    return 'Daily cloud database quota reached. Free quota resets at midnight Pacific time.';
  }
  if (error instanceof Error) {
    const raw = error.message || '';
    if (raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw) as Partial<FirestoreErrorInfo>;
        if (parsed.error) {
          if (isQuotaExceededError(parsed.error)) {
            return 'Daily cloud database quota reached. Free quota resets at midnight Pacific time.';
          }
          return parsed.error;
        }
      } catch {
        // ignore JSON parse failure
      }
    }
    return raw || fallback;
  }
  return String(error || fallback);
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  if (isQuotaExceededError(error)) {
    markDailyQuotaExhausted();
    console.warn(`Firestore quota reached during ${operationType} on ${path || 'unknown path'}.`);
    throw new Error('Daily cloud database quota reached. Free quota resets at midnight Pacific time.');
  }

  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    recordFirestoreReadUnits(1);
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    } else if (isQuotaExceededError(error)) {
      markDailyQuotaExhausted();
      console.warn('Firestore daily free quota is currently reached.');
    }
  }
}
void testConnection();

export { app };
