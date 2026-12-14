import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { onRequest } from 'firebase-functions/v2/https';
import { defineInt, defineSecret } from 'firebase-functions/params';
import { handleTriageCleanGreystonesCivicReport } from './civicTriage.js';
import { firestoreQuotaDatabase } from './firestoreQuota.js';
import {
  consumeTriageQuota,
  DEFAULT_GLOBAL_DAILY_LIMIT,
  DEFAULT_UID_DAILY_LIMIT,
  readTriageQuotaLimits,
  utcQuotaDay,
} from './triageQuota.js';

/**
 * Clean Greystones only. This codebase is `clean-greystones`, not `default`.
 * Do not export ingestPropertyUrls or evaluatePropertyDecisions here.
 * Those belong to Redser06/property-decision-matrix and share this Firebase project.
 *
 * Secret name is CLEAN_GREYSTONES_GEMINI_API_KEY, not the other repo's GEMINI_API_KEY.
 * CORS is disabled on the framework (`cors: false`); the handler allowlists origins.
 * Daily quota counters are server-only Firestore docs in clean_greystones_triage_quota.
 */
const geminiApiKey = defineSecret('CLEAN_GREYSTONES_GEMINI_API_KEY');
const uidDailyLimit = defineInt('CLEAN_GREYSTONES_TRIAGE_UID_DAILY_LIMIT', {
  default: DEFAULT_UID_DAILY_LIMIT,
  description: 'Max Clean Greystones photo-triage calls per Firebase uid per UTC day.',
});
const globalDailyLimit = defineInt('CLEAN_GREYSTONES_TRIAGE_GLOBAL_DAILY_LIMIT', {
  default: DEFAULT_GLOBAL_DAILY_LIMIT,
  description: 'Max Clean Greystones photo-triage calls across all uids per UTC day.',
});

function ensureAdmin(): void {
  if (getApps().length === 0) {
    initializeApp();
  }
}

function readGeminiApiKey(): string {
  try {
    return geminiApiKey.value().trim();
  } catch {
    return '';
  }
}

/** Real token check used in production. Tests pass a fake verifier; they do not call Google. */
export async function verifyCleanGreystonesCaller(
  token: string,
  verifyIdToken: (token: string) => Promise<{ uid?: unknown }>
): Promise<{ uid: string }> {
  const decoded = await verifyIdToken(token);
  const uid = typeof decoded?.uid === 'string' ? decoded.uid.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) {
    throw new Error('Firebase ID token is missing a uid.');
  }
  return { uid };
}

export const triageCleanGreystonesCivicReport = onRequest(
  {
    region: 'europe-west1',
    cors: false,
    secrets: [geminiApiKey],
    timeoutSeconds: 30,
    memory: '256MiB',
    maxInstances: 2,
    concurrency: 5,
    invoker: 'public',
  },
  (req, res) =>
    handleTriageCleanGreystonesCivicReport(req, res, {
      getApiKey: readGeminiApiKey,
      fetchFn: fetch,
      verifyIdToken: async (token: string) => {
        ensureAdmin();
        return verifyCleanGreystonesCaller(token, (idToken) => getAuth().verifyIdToken(idToken));
      },
      consumeQuota: async (uid: string) => {
        ensureAdmin();
        const limits = readTriageQuotaLimits({
          env: process.env,
          paramUid: () => uidDailyLimit.value(),
          paramGlobal: () => globalDailyLimit.value(),
        });
        return consumeTriageQuota(firestoreQuotaDatabase(), {
          uid,
          day: utcQuotaDay(),
          perUidPerDay: limits.perUidPerDay,
          globalPerDay: limits.globalPerDay,
        });
      },
      log: (event) => {
        console.info(
          JSON.stringify({
            msg: 'clean-greystones-triage',
            status: event.status,
            uid: event.uid,
            code: event.code,
          })
        );
      },
      allowLocalOrigins:
        process.env.FUNCTIONS_EMULATOR === 'true' ||
        process.env.CLEAN_GREYSTONES_ALLOW_LOCAL_ORIGINS === 'true',
    })
);
