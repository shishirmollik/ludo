export const DAILY_FREE_READ_LIMIT = 50_000;
const QUOTA_STORAGE_KEY = 'ludostar_quota_tracker_v1';
const QUOTA_EVENT = 'ludostar-quota-updated';

interface StoredQuotaState {
  ptDate: string;
  clientUsedUnits: number;
  exhausted: boolean;
}

export interface ReadQuotaSnapshot {
  ptDate: string;
  clientUsedUnits: number;
  backgroundUsedUnits: number;
  totalUsedUnits: number;
  remainingUnits: number;
  limit: number;
  percentLeft: number;
  exhausted: boolean;
  msUntilReset: number;
  resetCountdownLabel: string;
  localResetTimeLabel: string;
}

export function getPacificDateKey(date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    const ptApprox = new Date(date.getTime() - 8 * 3600 * 1000);
    return ptApprox.toISOString().slice(0, 10);
  }
}

export function getNextPacificMidnightTimestamp(now = new Date()): number {
  const currentPtDate = getPacificDateKey(now);
  // Step forward in 30-minute increments for up to 26 hours to find the exact PT date rollover
  // (immune to DST transitions and browser timezone quirks)
  const startMs = now.getTime();
  for (let offsetMin = 30; offsetMin <= 26 * 60; offsetMin += 30) {
    const candidate = new Date(startMs + offsetMin * 60_000);
    if (getPacificDateKey(candidate) !== currentPtDate) {
      // Refine down to the exact minute
      for (let backMin = 1; backMin <= 30; backMin++) {
        const finer = new Date(candidate.getTime() - backMin * 60_000);
        if (getPacificDateKey(finer) === currentPtDate) {
          const resetDate = new Date(finer.getTime() + 60_000);
          resetDate.setSeconds(0, 0);
          return resetDate.getTime();
        }
      }
      return candidate.getTime();
    }
  }
  return startMs + 24 * 3600_000;
}

function formatDurationShort(ms: number): string {
  const clampedMin = Math.max(1, Math.ceil(ms / 60_000));
  const hours = Math.floor(clampedMin / 60);
  const mins = clampedMin % 60;
  if (hours <= 0) return `${mins}m`;
  if (mins === 0) return `${hours}h`;
  return `${hours}h ${mins}m`;
}

function readStoredQuota(): StoredQuotaState {
  const today = getPacificDateKey();
  if (typeof localStorage === 'undefined') {
    return { ptDate: today, clientUsedUnits: 0, exhausted: false };
  }
  try {
    const raw = localStorage.getItem(QUOTA_STORAGE_KEY);
    if (!raw) return { ptDate: today, clientUsedUnits: 0, exhausted: false };
    const parsed = JSON.parse(raw) as Partial<StoredQuotaState>;
    if (parsed.ptDate !== today) {
      const fresh: StoredQuotaState = { ptDate: today, clientUsedUnits: 0, exhausted: false };
      localStorage.setItem(QUOTA_STORAGE_KEY, JSON.stringify(fresh));
      return fresh;
    }
    return {
      ptDate: today,
      clientUsedUnits: Math.max(0, Math.floor(Number(parsed.clientUsedUnits) || 0)),
      exhausted: Boolean(parsed.exhausted),
    };
  } catch {
    return { ptDate: today, clientUsedUnits: 0, exhausted: false };
  }
}

function writeStoredQuota(state: StoredQuotaState): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(QUOTA_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

function emitQuotaUpdate(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(QUOTA_EVENT));
  }
}

export function estimateJsonByteSize(obj: unknown): number {
  try {
    return JSON.stringify(obj).length + 64;
  } catch {
    return 512;
  }
}

export function estimateDocReadUnits(byteSize: number): number {
  return Math.max(1, Math.ceil(Math.max(1, byteSize) / 4096));
}

export function recordFirestoreReadUnits(units: number): void {
  const clean = Math.max(0, Math.round(units));
  if (clean <= 0) return;
  const current = readStoredQuota();
  const next: StoredQuotaState = {
    ptDate: current.ptDate,
    clientUsedUnits: current.clientUsedUnits + clean,
    exhausted: current.exhausted,
  };
  writeStoredQuota(next);
  emitQuotaUpdate();
}

export function markDailyQuotaExhausted(): void {
  const current = readStoredQuota();
  if (current.exhausted) return;
  const next: StoredQuotaState = {
    ptDate: current.ptDate,
    clientUsedUnits: Math.max(current.clientUsedUnits, DAILY_FREE_READ_LIMIT),
    exhausted: true,
  };
  writeStoredQuota(next);
  emitQuotaUpdate();
}

function getNativeBackgroundReadsToday(ptDate: string): {
  units: number;
  exhausted: boolean;
} {
  if (typeof window === 'undefined' || !window.LudoAndroidBridge) {
    return { units: 0, exhausted: false };
  }
  try {
    const units = Number(window.LudoAndroidBridge.getBackgroundReadUnitsToday?.(ptDate) || 0);
    const exhausted = Boolean(window.LudoAndroidBridge.isBackgroundQuotaExhaustedToday?.(ptDate));
    return {
      units: Number.isFinite(units) && units > 0 ? Math.floor(units) : 0,
      exhausted,
    };
  } catch {
    return { units: 0, exhausted: false };
  }
}

export function getReadQuotaSnapshot(): ReadQuotaSnapshot {
  const stored = readStoredQuota();
  const nativeBg = getNativeBackgroundReadsToday(stored.ptDate);
  const exhausted = stored.exhausted || nativeBg.exhausted;
  const totalUsedUnits = exhausted
    ? Math.max(DAILY_FREE_READ_LIMIT, stored.clientUsedUnits + nativeBg.units)
    : stored.clientUsedUnits + nativeBg.units;
  const remainingUnits = exhausted ? 0 : Math.max(0, DAILY_FREE_READ_LIMIT - totalUsedUnits);
  const percentLeft = Math.max(0, Math.min(100, (remainingUnits / DAILY_FREE_READ_LIMIT) * 100));

  const now = new Date();
  const nextResetMs = getNextPacificMidnightTimestamp(now);
  const msUntilReset = Math.max(60_000, nextResetMs - now.getTime());
  const localResetTimeLabel = new Date(nextResetMs).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });

  return {
    ptDate: stored.ptDate,
    clientUsedUnits: stored.clientUsedUnits,
    backgroundUsedUnits: nativeBg.units,
    totalUsedUnits,
    remainingUnits,
    limit: DAILY_FREE_READ_LIMIT,
    percentLeft,
    exhausted,
    msUntilReset,
    resetCountdownLabel: formatDurationShort(msUntilReset),
    localResetTimeLabel,
  };
}

export function subscribeReadQuota(listener: (snap: ReadQuotaSnapshot) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const notify = () => listener(getReadQuotaSnapshot());
  window.addEventListener(QUOTA_EVENT, notify);
  const intervalId = window.setInterval(notify, 30_000);
  return () => {
    window.removeEventListener(QUOTA_EVENT, notify);
    window.clearInterval(intervalId);
  };
}
