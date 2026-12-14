/**
 * Daily spend caps for Clean Greystones photo triage.
 * Counters live in `clean_greystones_triage_quota`, keyed by UTC day.
 * The Admin SDK writes them. Firestore rules deny every client.
 */

export const TRIAGE_QUOTA_COLLECTION = 'clean_greystones_triage_quota';

/** Conservative defaults. Override with params or env; invalid values fall back to these. */
export const DEFAULT_UID_DAILY_LIMIT = 10;
export const DEFAULT_GLOBAL_DAILY_LIMIT = 200;

const UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface TriageQuotaLimits {
  perUidPerDay: number;
  globalPerDay: number;
}

export type QuotaConsumeResult =
  | { allowed: true }
  | { allowed: false; scope: 'uid' | 'global' };

export interface QuotaSnapshot {
  count: number;
}

export interface QuotaWrite {
  count: number;
  day: string;
  scope: 'uid' | 'global';
  uid?: string;
}

export interface QuotaTransaction {
  get(docId: string): Promise<QuotaSnapshot | null>;
  set(docId: string, data: QuotaWrite): void;
}

export interface QuotaDatabase {
  runTransaction<T>(update: (tx: QuotaTransaction) => Promise<T>): Promise<T>;
}

export function utcQuotaDay(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function assertQuotaUid(uid: string): string {
  const trimmed = uid.trim();
  if (!UID_PATTERN.test(trimmed)) {
    throw new Error('Firebase ID token uid cannot be used as a quota key.');
  }
  return trimmed;
}

export function quotaDocId(scope: 'uid' | 'global', day: string, uid?: string): string {
  if (!DAY_PATTERN.test(day)) {
    throw new Error('Quota day must be YYYY-MM-DD.');
  }
  if (scope === 'global') return `global_${day}`;
  return `uid_${day}_${assertQuotaUid(uid ?? '')}`;
}

export function readPositiveInt(raw: string | undefined, fallback: number): number {
  if (raw == null || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 100_000) return fallback;
  return value;
}

export function readTriageQuotaLimits(input: {
  env: NodeJS.ProcessEnv;
  paramUid?: () => number;
  paramGlobal?: () => number;
}): TriageQuotaLimits {
  const envUid = input.env.CLEAN_GREYSTONES_TRIAGE_UID_DAILY_LIMIT;
  const envGlobal = input.env.CLEAN_GREYSTONES_TRIAGE_GLOBAL_DAILY_LIMIT;
  return {
    perUidPerDay:
      envUid != null && envUid.trim() !== ''
        ? readPositiveInt(envUid, DEFAULT_UID_DAILY_LIMIT)
        : readParam(input.paramUid, DEFAULT_UID_DAILY_LIMIT),
    globalPerDay:
      envGlobal != null && envGlobal.trim() !== ''
        ? readPositiveInt(envGlobal, DEFAULT_GLOBAL_DAILY_LIMIT)
        : readParam(input.paramGlobal, DEFAULT_GLOBAL_DAILY_LIMIT),
  };
}

function readParam(read: (() => number) | undefined, fallback: number): number {
  if (!read) return fallback;
  try {
    const value = read();
    if (!Number.isInteger(value) || value < 1 || value > 100_000) return fallback;
    return value;
  } catch {
    return fallback;
  }
}

function readCount(snap: QuotaSnapshot | null): number {
  if (!snap) return 0;
  if (!Number.isInteger(snap.count) || snap.count < 0) {
    throw new Error('Quota counter is corrupt.');
  }
  return snap.count;
}

/**
 * Reads the uid-day and global-day counters, then increments both, in one transaction.
 * A denied call does not increment either counter.
 */
export async function consumeTriageQuota(
  db: QuotaDatabase,
  input: { uid: string; day: string; perUidPerDay: number; globalPerDay: number }
): Promise<QuotaConsumeResult> {
  const uid = assertQuotaUid(input.uid);
  if (!Number.isInteger(input.perUidPerDay) || input.perUidPerDay < 1) {
    throw new Error('Per-uid daily limit is not configured.');
  }
  if (!Number.isInteger(input.globalPerDay) || input.globalPerDay < 1) {
    throw new Error('Global daily limit is not configured.');
  }

  return db.runTransaction(async (tx) => {
    const uidId = quotaDocId('uid', input.day, uid);
    const globalId = quotaDocId('global', input.day);
    const uidCount = readCount(await tx.get(uidId));
    const globalCount = readCount(await tx.get(globalId));
    if (uidCount >= input.perUidPerDay) return { allowed: false, scope: 'uid' };
    if (globalCount >= input.globalPerDay) return { allowed: false, scope: 'global' };
    tx.set(uidId, { count: uidCount + 1, day: input.day, scope: 'uid', uid });
    tx.set(globalId, { count: globalCount + 1, day: input.day, scope: 'global' });
    return { allowed: true };
  });
}

/** In-memory transaction runner. Transactions are serialized so parallel calls cannot both pass a cap of 1. */
export function createMemoryQuotaDatabase(): QuotaDatabase {
  const docs = new Map<string, QuotaWrite>();
  let tail: Promise<void> = Promise.resolve();

  return {
    runTransaction(update) {
      const run = tail.then(async () => {
        const staged = new Map<string, QuotaWrite>();
        const tx: QuotaTransaction = {
          async get(docId) {
            const stagedWrite = staged.get(docId);
            if (stagedWrite) return { count: stagedWrite.count };
            const current = docs.get(docId);
            return current ? { count: current.count } : null;
          },
          set(docId, data) {
            staged.set(docId, data);
          },
        };
        const result = await update(tx);
        for (const [docId, data] of staged) {
          docs.set(docId, data);
        }
        return result;
      });
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
}
