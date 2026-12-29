import { CivicDecisionTriageSummary, SeverityType } from '../types';
import { ensureAnonymousAuth } from './firebaseSync';

export const CLEAN_GREYSTONES_TRIAGE_ENDPOINT =
  'https://europe-west1-rapid-prototyping-4134c.cloudfunctions.net/triageCleanGreystonesCivicReport' as const;

const SEVERITY_KEYS: readonly SeverityType[] = [
  'just_poop',
  'stepped_in',
  'buggy_wheels',
  'wheelchair_wheels',
];

export class GeminiTriageUnconfiguredError extends Error {
  constructor() {
    super('Clean Greystones photo triage is not configured on the server.');
    this.name = 'GeminiTriageUnconfiguredError';
  }
}

export interface CivicReportDecisionInput {
  photoDataUrl?: string | null;
  note?: string;
  streetName?: string;
  areaName?: string;
  dBinAllM?: number;
  currentSeverity?: SeverityType;
}

export interface EvaluateDecisionOptions {
  fetchFn?: typeof fetch;
  getIdToken?: () => Promise<string>;
  signal?: AbortSignal;
  endpoint?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function isCivicDecisionTriageSummary(value: unknown): value is CivicDecisionTriageSummary {
  if (!isRecord(value)) return false;
  if (value.model !== 'gemini-decision-1') return false;
  if (typeof value.allowedToPublish !== 'boolean') return false;
  if (typeof value.isCivicIssue !== 'boolean') return false;
  if (typeof value.isPrivacySafe !== 'boolean') return false;
  if (!isProbability(value.civicIssueProb) || !isProbability(value.privacySafeProb)) return false;
  if (!isProbability(value.confidence)) return false;
  if (
    typeof value.recommendedSeverity !== 'string' ||
    !SEVERITY_KEYS.includes(value.recommendedSeverity as SeverityType)
  ) {
    return false;
  }
  if (typeof value.hazardScore !== 'number' || !Number.isFinite(value.hazardScore)) return false;
  if (value.hazardScore < 1 || value.hazardScore > 5) return false;
  if (typeof value.totalInputTokens !== 'number' || !Number.isFinite(value.totalInputTokens)) return false;
  if (value.totalInputTokens < 0) return false;
  if (!isRecord(value.severityProbabilities)) return false;
  for (const key of SEVERITY_KEYS) {
    if (!isProbability(value.severityProbabilities[key])) return false;
  }
  if (!Array.isArray(value.blockingReasons) || value.blockingReasons.length > 12) return false;
  if (!value.blockingReasons.every((reason) => typeof reason === 'string' && reason.length <= 400)) {
    return false;
  }
  return true;
}

async function defaultGetIdToken(): Promise<string> {
  const user = await ensureAnonymousAuth();
  const token = await user.getIdToken();
  if (!token) {
    throw new Error('Sign in is required before photo triage can run.');
  }
  return token;
}

/**
 * Asks the Clean Greystones Cloud Function to score a report.
 * The browser never receives or sends a Gemini API key.
 */
export async function evaluateCivicReportDecision(
  input: CivicReportDecisionInput,
  options?: EvaluateDecisionOptions
): Promise<CivicDecisionTriageSummary> {
  const fetchImpl = options?.fetchFn ?? (typeof fetch !== 'undefined' ? fetch : undefined);
  if (!fetchImpl) {
    throw new Error('Global fetch is unavailable in this runtime.');
  }

  const getToken = options?.getIdToken ?? defaultGetIdToken;
  const token = (await getToken()).trim();
  if (!token) {
    throw new Error('Sign in is required before photo triage can run.');
  }

  const endpoint = options?.endpoint ?? CLEAN_GREYSTONES_TRIAGE_ENDPOINT;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        photoDataUrl: input.photoDataUrl ?? null,
        note: input.note ?? '',
        streetName: input.streetName ?? '',
        areaName: input.areaName ?? '',
        dBinAllM: input.dBinAllM,
        currentSeverity: input.currentSeverity,
      }),
      signal: options?.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new Error('Could not reach photo triage.');
  }

  const body = await response.json().catch(() => null);

  if (response.status === 503 && isRecord(body) && body.code === 'UNCONFIGURED') {
    throw new GeminiTriageUnconfiguredError();
  }

  if (!response.ok) {
    const message =
      isRecord(body) && typeof body.error === 'string' && body.error.length > 0 && body.error.length <= 240
        ? body.error
        : 'Could not reach photo triage.';
    throw new Error(message);
  }

  if (!isRecord(body) || !isCivicDecisionTriageSummary(body.triage)) {
    throw new Error('Photo triage returned an unexpected response.');
  }

  return body.triage;
}
