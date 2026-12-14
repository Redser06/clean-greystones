import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { onRequest } from 'firebase-functions/v2/https';
import { defineSecret } from 'firebase-functions/params';
import { handleTriageCleanGreystonesCivicReport } from './civicTriage.js';

/**
 * Clean Greystones only. This codebase is `clean-greystones`, not `default`.
 * Do not export ingestPropertyUrls or evaluatePropertyDecisions here.
 * Those belong to Redser06/property-decision-matrix and share this Firebase project.
 *
 * Secret name is CLEAN_GREYSTONES_GEMINI_API_KEY, not the other repo's GEMINI_API_KEY.
 * CORS is disabled on the framework (`cors: false`); the handler allowlists origins.
 */
const geminiApiKey = defineSecret('CLEAN_GREYSTONES_GEMINI_API_KEY');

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

export const triageCleanGreystonesCivicReport = onRequest(
  {
    region: 'europe-west1',
    cors: false,
    secrets: [geminiApiKey],
    timeoutSeconds: 30,
    memory: '256MiB',
    maxInstances: 10,
    invoker: 'public',
  },
  (req, res) =>
    handleTriageCleanGreystonesCivicReport(req, res, {
      getApiKey: readGeminiApiKey,
      fetchFn: fetch,
      verifyIdToken: async (token: string) => {
        ensureAdmin();
        const decoded = await getAuth().verifyIdToken(token);
        const uid = typeof decoded.uid === 'string' ? decoded.uid.trim() : '';
        if (!uid) {
          throw new Error('Firebase ID token is missing a uid.');
        }
        return { uid };
      },
    })
);
