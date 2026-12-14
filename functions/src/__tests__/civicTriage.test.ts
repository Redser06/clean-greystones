import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GEMINI_DECISIONS_ENDPOINT,
  GEMINI_DECISION_MODEL,
  GEMINI_FETCH_TIMEOUT_MS,
  MAX_BODY_CHARS,
  TRIAGE_FUNCTION_NAME,
  buildCivicReportDecisionRequest,
  handleTriageCleanGreystonesCivicReport,
  isTriageOriginAllowed,
  parseCivicReportDecisionResponse,
  type TriageDeps,
  type TriageHttpRequest,
  type TriageHttpResponse,
  type TriageQuotaResult,
} from '../civicTriage.ts';
import { verifyCleanGreystonesCaller } from '../index.ts';
import {
  DEFAULT_GLOBAL_DAILY_LIMIT,
  DEFAULT_UID_DAILY_LIMIT,
  TRIAGE_QUOTA_COLLECTION,
  consumeTriageQuota,
  createMemoryQuotaDatabase,
  readTriageQuotaLimits,
  utcQuotaDay,
} from '../triageQuota.ts';

const TEST_API_KEY = 'test-gemini-key-not-a-real-secret';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const validApiPayload = {
  answers: {
    is_civic_issue: { type: 'noul', noul: 0.96, confidence: 0.98 },
    privacy_safe: { type: 'noul', noul: 0.99, confidence: 0.99 },
    recommended_severity: {
      type: 'choice',
      choice: 'buggy_wheels',
      probabilities: {
        just_poop: 0.08,
        stepped_in: 0.12,
        buggy_wheels: 0.75,
        wheelchair_wheels: 0.05,
      },
      confidence: 0.92,
    },
    hazard_rubric: { type: 'score', score: 4.1, confidence: 0.9 },
  },
  usage: { total_input_tokens: 312, total_output_tokens: 0, total_tokens: 312 },
};

function createHarness(init?: {
  method?: string;
  origin?: string | undefined;
  authorization?: string;
  body?: unknown;
  contentLength?: string;
}) {
  const headers = new Map<string, string>();
  const state = { statusCode: 0, jsonBody: undefined as unknown, ended: false };
  const req: TriageHttpRequest = {
    method: init?.method ?? 'POST',
    body: init?.body,
    get(name: string) {
      const key = name.toLowerCase();
      if (key === 'origin') return init && 'origin' in init ? init.origin : 'https://cleangreystones.ie';
      if (key === 'authorization') return init?.authorization;
      if (key === 'content-length') return init?.contentLength;
      if (key === 'content-type') return 'application/json';
      return undefined;
    },
  };
  const res: TriageHttpResponse = {
    setHeader(name, value) {
      headers.set(name.toLowerCase(), String(value));
    },
    status(code) {
      state.statusCode = code;
      return res;
    },
    json(body) {
      state.jsonBody = body;
    },
    end() {
      state.ended = true;
    },
  };
  return { req, res, headers, state };
}

function depsWithFetch(
  fetchFn: TriageDeps['fetchFn'],
  apiKey = TEST_API_KEY,
  consumeQuota?: TriageDeps['consumeQuota']
): TriageDeps {
  return {
    getApiKey: () => apiKey,
    verifyIdToken: async (token: string) => {
      if (token !== 'valid-token') throw new Error('invalid token');
      return { uid: 'anon-resident' };
    },
    fetchFn,
    allowLocalOrigins: true,
    consumeQuota:
      consumeQuota ??
      (async () => {
        return { allowed: true };
      }),
  };
}

describe('Clean Greystones civic triage function', () => {
  it('allowlists the public site and localhost dev origins only', () => {
    assert.equal(isTriageOriginAllowed('https://cleangreystones.ie'), true);
    assert.equal(isTriageOriginAllowed('https://www.cleangreystones.ie'), true);
    assert.equal(isTriageOriginAllowed('http://localhost:5173', true), true);
    assert.equal(isTriageOriginAllowed('http://127.0.0.1:4173', true), true);
    assert.equal(isTriageOriginAllowed('http://localhost:5173'), false);
    assert.equal(isTriageOriginAllowed('http://127.0.0.1:4173'), false);
    assert.equal(isTriageOriginAllowed('https://cleangreystones.ie.evil.com'), false);
    assert.equal(isTriageOriginAllowed('http://cleangreystones.ie'), false);
    assert.equal(isTriageOriginAllowed('https://evil.com'), false);
    assert.equal(isTriageOriginAllowed('*'), false);
    assert.equal(isTriageOriginAllowed('null'), false);
  });

  it('builds structured Gemini Decision 1 requests and rejects non-JPEG image payloads', () => {
    const req = buildCivicReportDecisionRequest({
      photoDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==',
      note: 'Right beside Bin #G-14 on promenade',
      streetName: 'South Beach Promenade (near Lifeguard Hut)',
      areaName: 'South Beach Prom',
      dBinAllM: 8,
      currentSeverity: 'buggy_wheels',
    });

    assert.equal(req.model, GEMINI_DECISION_MODEL);
    assert.equal(req.input.length, 2);
    assert.ok(req.input[0].type === 'text' && req.input[0].text.includes('South Beach Promenade'));
    assert.equal(req.input[1].type === 'text' ? '' : req.input[1].inline_data.mime_type, 'image/jpeg');
    assert.equal(req.input[1].type === 'text' ? '' : req.input[1].inline_data.data, '/9j/4AAQSkZJRgABAQ==');
    assert.equal(req.questions.is_civic_issue.type, 'noul');
    assert.equal(req.questions.privacy_safe.type, 'noul');
    assert.equal(req.questions.recommended_severity.type, 'choice');
    assert.equal(req.questions.hazard_rubric.type, 'score');
    assert.equal(req.questions.hazard_rubric.criteria.length, 5);

    assert.throws(
      () => buildCivicReportDecisionRequest({ photoDataUrl: 'data:image/png;base64,iVBORw0KGgo=' }),
      /must be a stripped JPEG data URL/i
    );
  });

  it('parses Gemini Decision 1 responses, enforces civic and GDPR thresholds, and combines text guardrails', () => {
    const verified = parseCivicReportDecisionResponse(
      validApiPayload,
      'Buggy wheel rolled through mess 6m from bin'
    );
    assert.equal(verified.allowedToPublish, true);
    assert.equal(verified.isCivicIssue, true);
    assert.equal(verified.isPrivacySafe, true);
    assert.equal(verified.recommendedSeverity, 'buggy_wheels');
    assert.equal(verified.hazardScore, 4.1);
    assert.equal(verified.blockingReasons.length, 0);
    assert.equal(verified.totalInputTokens, 312);

    const blockedByNotePii = parseCivicReportDecisionResponse(
      validApiPayload,
      'Owner drove away in 241-WW-1928'
    );
    assert.equal(blockedByNotePii.allowedToPublish, false);
    assert.equal(blockedByNotePii.isPrivacySafe, false);
    assert.ok(blockedByNotePii.blockingReasons.some((reason) => reason.includes('Vehicle registration')));

    const blockedByVisualPii = parseCivicReportDecisionResponse({
      ...validApiPayload,
      answers: {
        ...validApiPayload.answers,
        privacy_safe: { type: 'noul', noul: 0.15, confidence: 0.95 },
      },
    });
    assert.equal(blockedByVisualPii.allowedToPublish, false);
    assert.ok(blockedByVisualPii.blockingReasons.some((reason) => reason.includes('Privacy & GDPR guardrail')));

    const blockedNonCivic = parseCivicReportDecisionResponse({
      ...validApiPayload,
      answers: {
        ...validApiPayload.answers,
        is_civic_issue: { type: 'noul', noul: 0.12, confidence: 0.97 },
      },
    });
    assert.equal(blockedNonCivic.allowedToPublish, false);
    assert.equal(blockedNonCivic.isCivicIssue, false);

    assert.throws(
      () => parseCivicReportDecisionResponse({ invalid: true }),
      /top-level "answers" object is missing/i
    );
  });

  it('calls Gemini with a mocked fetch and never returns the API key', async () => {
    let capturedUrl = '';
    let capturedKey = '';
    let fetchCalls = 0;
    const harness = createHarness({
      authorization: 'Bearer valid-token',
      origin: 'https://www.cleangreystones.ie',
      body: {
        photoDataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==',
        note: 'Stepped in on footpath',
        streetName: 'Church Road',
      },
    });

    await handleTriageCleanGreystonesCivicReport(
      harness.req,
      harness.res,
      depsWithFetch(async (url, init) => {
        fetchCalls += 1;
        capturedUrl = String(url);
        const headers = init?.headers as Record<string, string>;
        capturedKey = headers['x-goog-api-key'];
        return new Response(JSON.stringify(validApiPayload), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );

    assert.equal(fetchCalls, 1);
    assert.equal(capturedUrl, GEMINI_DECISIONS_ENDPOINT);
    assert.equal(capturedKey, TEST_API_KEY);
    assert.equal(harness.state.statusCode, 200);
    assert.equal(harness.headers.get('access-control-allow-origin'), 'https://www.cleangreystones.ie');
    const body = harness.state.jsonBody as { ok: boolean; triage: { allowedToPublish: boolean } };
    assert.equal(body.ok, true);
    assert.equal(body.triage.allowedToPublish, true);
    assert.equal(JSON.stringify(harness.state.jsonBody).includes(TEST_API_KEY), false);
  });

  it('does not call Gemini when the secret, origin, auth, or payload is rejected', async () => {
    let fetchCalls = 0;
    const fetchFn: TriageDeps['fetchFn'] = async () => {
      fetchCalls += 1;
      throw new Error('live Gemini call is not allowed in tests');
    };

    const unconfigured = createHarness({
      authorization: 'Bearer valid-token',
      body: { note: 'Footpath mess' },
    });
    await handleTriageCleanGreystonesCivicReport(
      unconfigured.req,
      unconfigured.res,
      depsWithFetch(fetchFn, '')
    );
    assert.equal(unconfigured.state.statusCode, 503);
    assert.equal((unconfigured.state.jsonBody as { code: string }).code, 'UNCONFIGURED');

    const badOrigin = createHarness({
      origin: 'https://evil.example',
      authorization: 'Bearer valid-token',
      body: { note: 'Footpath mess' },
    });
    await handleTriageCleanGreystonesCivicReport(badOrigin.req, badOrigin.res, depsWithFetch(fetchFn));
    assert.equal(badOrigin.state.statusCode, 403);
    assert.equal(badOrigin.headers.get('access-control-allow-origin'), undefined);

    const preflight = createHarness({ method: 'OPTIONS', origin: 'http://localhost:5173' });
    await handleTriageCleanGreystonesCivicReport(preflight.req, preflight.res, depsWithFetch(fetchFn));
    assert.equal(preflight.state.statusCode, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.equal(preflight.headers.get('access-control-allow-headers')?.includes('Authorization'), true);

    const deniedPreflight = createHarness({ method: 'OPTIONS', origin: 'https://evil.example' });
    await handleTriageCleanGreystonesCivicReport(
      deniedPreflight.req,
      deniedPreflight.res,
      depsWithFetch(fetchFn)
    );
    assert.equal(deniedPreflight.state.statusCode, 403);
    assert.equal(deniedPreflight.headers.get('access-control-allow-origin'), undefined);

    const missingAuth = createHarness({ body: { note: 'Footpath mess' } });
    await handleTriageCleanGreystonesCivicReport(missingAuth.req, missingAuth.res, depsWithFetch(fetchFn));
    assert.equal(missingAuth.state.statusCode, 401);

    const badAuth = createHarness({
      authorization: 'Bearer stolen',
      body: { note: 'Footpath mess' },
    });
    await handleTriageCleanGreystonesCivicReport(badAuth.req, badAuth.res, depsWithFetch(fetchFn));
    assert.equal(badAuth.state.statusCode, 401);

    const hugePhoto = createHarness({
      authorization: 'Bearer valid-token',
      body: {
        photoDataUrl: `data:image/jpeg;base64,${'A'.repeat(350_001)}`,
      },
    });
    await handleTriageCleanGreystonesCivicReport(hugePhoto.req, hugePhoto.res, depsWithFetch(fetchFn));
    assert.equal(hugePhoto.state.statusCode, 413);

    const png = createHarness({
      authorization: 'Bearer valid-token',
      body: { photoDataUrl: 'data:image/png;base64,iVBORw0KGgo=' },
    });
    await handleTriageCleanGreystonesCivicReport(png.req, png.res, depsWithFetch(fetchFn));
    assert.equal(png.state.statusCode, 400);

    assert.equal(fetchCalls, 0);
  });

  it('hides upstream Gemini errors that echo the API key', async () => {
    const harness = createHarness({
      authorization: 'Bearer valid-token',
      body: { note: 'Footpath mess beside the bin' },
    });
    await handleTriageCleanGreystonesCivicReport(
      harness.req,
      harness.res,
      depsWithFetch(async () => {
        return new Response(
          JSON.stringify({ error: { message: `API key not valid: ${TEST_API_KEY}` } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );
    assert.equal(harness.state.statusCode, 502);
    const encoded = JSON.stringify(harness.state.jsonBody);
    assert.equal(encoded.includes(TEST_API_KEY), false);
    assert.equal(encoded.includes('API key not valid'), false);
  });

  it('blocks a note that contains a registration plate after a successful model response', async () => {
    const harness = createHarness({
      authorization: 'Bearer valid-token',
      body: { note: 'Owner drove away in 241-WW-1928' },
    });
    await handleTriageCleanGreystonesCivicReport(
      harness.req,
      harness.res,
      depsWithFetch(async () => {
        return new Response(JSON.stringify(validApiPayload), { status: 200 });
      })
    );
    const body = harness.state.jsonBody as { triage: { allowedToPublish: boolean; blockingReasons: string[] } };
    assert.equal(harness.state.statusCode, 200);
    assert.equal(body.triage.allowedToPublish, false);
    assert.ok(body.triage.blockingReasons.some((reason) => reason.includes('Vehicle registration')));
  });

  it('keeps this codebase isolated from property-decision-matrix functions', () => {
    const indexSource = fs.readFileSync(path.join(repoRoot, 'functions/src/index.ts'), 'utf8');
    const firebaseConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'firebase.json'), 'utf8'));
    const clientSource = fs.readFileSync(path.join(repoRoot, 'src/utils/geminiDecision.ts'), 'utf8');

    assert.match(indexSource, new RegExp(`export const ${TRIAGE_FUNCTION_NAME}`));
    assert.match(indexSource, /cors:\s*false/);
    assert.doesNotMatch(indexSource, /cors:\s*true/);
    assert.match(indexSource, /CLEAN_GREYSTONES_GEMINI_API_KEY/);
    assert.doesNotMatch(indexSource, /defineSecret\(\s*'GEMINI_API_KEY'\s*\)/);
    assert.doesNotMatch(indexSource, /export const (ingestPropertyUrls|evaluatePropertyDecisions)/);
    assert.match(indexSource, /europe-west1/);
    assert.doesNotMatch(indexSource, /VITE_GEMINI/);

    assert.ok(Array.isArray(firebaseConfig.functions));
    assert.equal(firebaseConfig.functions.length, 1);
    assert.equal(firebaseConfig.functions[0].codebase, 'clean-greystones');
    assert.equal(firebaseConfig.functions[0].source, 'functions');
    assert.notEqual(firebaseConfig.functions[0].codebase, 'default');
    const serialized = JSON.stringify(firebaseConfig);
    assert.equal(serialized.includes('ingestPropertyUrls'), false);
    assert.equal(serialized.includes('evaluatePropertyDecisions'), false);

    assert.match(clientSource, new RegExp(TRIAGE_FUNCTION_NAME));
    assert.match(clientSource, /europe-west1-rapid-prototyping-4134c\.cloudfunctions\.net/);
    assert.doesNotMatch(clientSource, /VITE_GEMINI|x-goog-api-key|generativelanguage\.googleapis\.com/);
    assert.match(indexSource, /maxInstances:\s*2/);
    assert.match(indexSource, /concurrency:\s*5/);

    const rules = fs.readFileSync(path.join(repoRoot, 'firestore.rules'), 'utf8');
    assert.match(rules, new RegExp(`match /${TRIAGE_QUOTA_COLLECTION}/\\{docId\\}`));
    assert.match(rules, /allow read, write: if false;/);
  });

  it('returns 429 and does not call Gemini when the per-uid or global daily cap is already spent', async () => {
    const cases: Array<{ scope: 'uid' | 'global'; error: RegExp }> = [
      { scope: 'uid', error: /limit reached for today/i },
      { scope: 'global', error: /at capacity for today/i },
    ];

    for (const item of cases) {
      let fetchCalls = 0;
      const logs: Array<{ status: number; uid?: string; code?: string }> = [];
      const harness = createHarness({
        authorization: 'Bearer valid-token',
        body: { note: 'Footpath mess beside the bin' },
      });
      const consumeQuota = async (): Promise<TriageQuotaResult> => {
        return { allowed: false, scope: item.scope };
      };
      await handleTriageCleanGreystonesCivicReport(
        harness.req,
        harness.res,
        {
          ...depsWithFetch(async () => {
            fetchCalls += 1;
            throw new Error('live Gemini call is not allowed in tests');
          }, TEST_API_KEY, consumeQuota),
          log: (event) => logs.push(event),
        }
      );
      assert.equal(fetchCalls, 0);
      assert.equal(harness.state.statusCode, 429);
      const body = harness.state.jsonBody as { ok: boolean; code: string; error: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, 'QUOTA_EXCEEDED');
      assert.match(body.error, item.error);
      assert.equal(JSON.stringify(body).includes(TEST_API_KEY), false);
      assert.equal(logs.some((event) => event.status === 429 && event.uid === 'anon-resident'), true);
      assert.equal(JSON.stringify(logs).includes(TEST_API_KEY), false);
    }
  });

  it('fails closed when the quota store errors and still does not call Gemini', async () => {
    let fetchCalls = 0;
    const harness = createHarness({
      authorization: 'Bearer valid-token',
      body: { note: 'Footpath mess beside the bin' },
    });
    await handleTriageCleanGreystonesCivicReport(
      harness.req,
      harness.res,
      depsWithFetch(
        async () => {
          fetchCalls += 1;
          throw new Error('live Gemini call is not allowed in tests');
        },
        TEST_API_KEY,
        async () => {
          throw new Error('firestore unavailable');
        }
      )
    );
    assert.equal(fetchCalls, 0);
    assert.equal(harness.state.statusCode, 503);
    assert.equal((harness.state.jsonBody as { code: string }).code, 'QUOTA_UNAVAILABLE');
    assert.equal(JSON.stringify(harness.state.jsonBody).includes('firestore'), false);
  });

  it('increments per-uid and global UTC-day counters atomically and stops before either cap', async () => {
    const db = createMemoryQuotaDatabase();
    const day = '2026-12-14';
    const limits = { perUidPerDay: 2, globalPerDay: 3, day };

    const first = await consumeTriageQuota(db, { uid: 'user-a', ...limits });
    const second = await consumeTriageQuota(db, { uid: 'user-a', ...limits });
    const thirdSameUid = await consumeTriageQuota(db, { uid: 'user-a', ...limits });
    assert.equal(first.allowed, true);
    assert.equal(second.allowed, true);
    assert.deepEqual(thirdSameUid, { allowed: false, scope: 'uid' });

    const otherUid = await consumeTriageQuota(db, { uid: 'user-b', ...limits });
    const overGlobal = await consumeTriageQuota(db, { uid: 'user-c', ...limits });
    assert.equal(otherUid.allowed, true);
    assert.deepEqual(overGlobal, { allowed: false, scope: 'global' });

    const nextDay = await consumeTriageQuota(db, { uid: 'user-a', ...limits, day: '2026-12-15' });
    assert.equal(nextDay.allowed, true);

    const raced = createMemoryQuotaDatabase();
    const parallel = await Promise.all([
      consumeTriageQuota(raced, { uid: 'user-a', day, perUidPerDay: 1, globalPerDay: 10 }),
      consumeTriageQuota(raced, { uid: 'user-a', day, perUidPerDay: 1, globalPerDay: 10 }),
    ]);
    assert.equal(parallel.filter((result) => result.allowed).length, 1);

    assert.equal(utcQuotaDay(new Date('2026-12-14T23:30:00.000Z')), '2026-12-14');
    assert.equal(
      readTriageQuotaLimits({
        env: {
          CLEAN_GREYSTONES_TRIAGE_UID_DAILY_LIMIT: '4',
          CLEAN_GREYSTONES_TRIAGE_GLOBAL_DAILY_LIMIT: 'nope',
        },
        paramUid: () => 99,
        paramGlobal: () => 500,
      }).perUidPerDay,
      4
    );
    assert.equal(
      readTriageQuotaLimits({
        env: {},
        paramUid: () => {
          throw new Error('params unavailable');
        },
        paramGlobal: () => 0,
      }).perUidPerDay,
      DEFAULT_UID_DAILY_LIMIT
    );
    assert.equal(
      readTriageQuotaLimits({ env: {}, paramGlobal: () => 0 }).globalPerDay,
      DEFAULT_GLOBAL_DAILY_LIMIT
    );
    assert.equal(TRIAGE_QUOTA_COLLECTION, 'clean_greystones_triage_quota');
  });

  it('rejects the wrong method, oversized content-length, bad base64, and an overlong note before Gemini', async () => {
    let fetchCalls = 0;
    const fetchFn: TriageDeps['fetchFn'] = async () => {
      fetchCalls += 1;
      throw new Error('live Gemini call is not allowed in tests');
    };

    const wrongMethod = createHarness({
      method: 'GET',
      authorization: 'Bearer valid-token',
      body: { note: 'Footpath mess' },
    });
    await handleTriageCleanGreystonesCivicReport(wrongMethod.req, wrongMethod.res, depsWithFetch(fetchFn));
    assert.equal(wrongMethod.state.statusCode, 405);

    const tooLong = createHarness({
      authorization: 'Bearer valid-token',
      contentLength: String(MAX_BODY_CHARS + 1),
      body: { note: 'Footpath mess' },
    });
    await handleTriageCleanGreystonesCivicReport(tooLong.req, tooLong.res, depsWithFetch(fetchFn));
    assert.equal(tooLong.state.statusCode, 413);

    const badBase64 = createHarness({
      authorization: 'Bearer valid-token',
      body: { photoDataUrl: 'data:image/jpeg;base64,%%%%' },
    });
    await handleTriageCleanGreystonesCivicReport(badBase64.req, badBase64.res, depsWithFetch(fetchFn));
    assert.equal(badBase64.state.statusCode, 400);

    const longNote = createHarness({
      authorization: 'Bearer valid-token',
      body: { note: 'a'.repeat(141) },
    });
    await handleTriageCleanGreystonesCivicReport(longNote.req, longNote.res, depsWithFetch(fetchFn));
    assert.equal(longNote.state.statusCode, 400);
    assert.equal(fetchCalls, 0);
  });

  it('drops a successful upstream body that echoes the API key and aborts a hung Gemini call', async () => {
    const leaked = createHarness({
      authorization: 'Bearer valid-token',
      body: { note: 'Footpath mess beside the bin' },
    });
    let sawSignal = false;
    await handleTriageCleanGreystonesCivicReport(
      leaked.req,
      leaked.res,
      depsWithFetch(async (_url, init) => {
        sawSignal = init?.signal instanceof AbortSignal;
        return new Response(JSON.stringify({ ...validApiPayload, leak: TEST_API_KEY }), { status: 200 });
      })
    );
    assert.equal(sawSignal, true);
    assert.equal(leaked.state.statusCode, 502);
    assert.equal(JSON.stringify(leaked.state.jsonBody).includes(TEST_API_KEY), false);
    assert.equal(GEMINI_FETCH_TIMEOUT_MS < 30_000, true);

    const caller = await verifyCleanGreystonesCaller('token', async () => ({ uid: 'anon-resident' }));
    assert.equal(caller.uid, 'anon-resident');
    await assert.rejects(
      () => verifyCleanGreystonesCaller('token', async () => ({ uid: '' })),
      /missing a uid/i
    );
    await assert.rejects(
      () => verifyCleanGreystonesCaller('token', async () => { throw new Error('bad token'); }),
      /bad token/i
    );
  });
});
