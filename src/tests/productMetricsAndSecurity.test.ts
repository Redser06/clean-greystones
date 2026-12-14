import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// In Node.js test environment, polyfill sessionStorage for unit tests
class MemoryStorage {
  private store: Record<string, string> = {};
  getItem(key: string): string | null {
    return this.store[key] ?? null;
  }
  setItem(key: string, value: string): void {
    this.store[key] = String(value);
  }
  removeItem(key: string): void {
    delete this.store[key];
  }
  clear(): void {
    this.store = {};
  }
}

if (typeof globalThis.window === 'undefined') {
  const memStore = new MemoryStorage();
  (globalThis as any).window = {
    sessionStorage: memStore,
    location: { href: 'http://localhost/' },
  };
  (globalThis as any).sessionStorage = memStore;
}

import { computeProductMetrics } from '../utils/productMetrics';
import * as adminAnalytics from '../utils/adminAnalytics';
import {
  isAdminSessionActive,
  setAdminSessionActive,
  SESSION_EXPIRATION_MS,
} from '../utils/adminAnalytics';
import {
  verifyUserAdminRole,
  clearAllLiveReportsFromCloud,
  hasUserAlreadyConfirmedReport,
  buildSeededReportCloudPayload,
} from '../utils/firebaseSync';
import { Timestamp } from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { CivicActionEvent, FoulingReport } from '../types';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe('Clean Greystones Product Metrics & Secure Admin Suite', () => {
  const baseTime = new Date('2026-10-19T14:00:00Z');
  const nowMs = baseTime.getTime();

  beforeEach(() => {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.clear();
    }
  });

  const mockReports: FoulingReport[] = [
    {
      id: 'rep-1',
      createdAt: new Date(nowMs - 2 * 60 * 60 * 1000).toISOString(), // 2 hours ago (Today)
      lat: 53.1443,
      lng: -6.0604,
      accuracyM: 2.0,
      streetName: 'South Beach Promenade',
      areaName: 'South Beach',
      h3Cell: '881f185293fffff',
      severity: 'wheelchair_wheels',
      status: 'spotted',
      confirmations: 2,
      submitterToken: 'GS-ANON-1111-2222',
      additionalSubmitters: ['GS-ANON-3333-4444'],
      nearestBinId: 'bin-1',
      nearestBinCode: 'G-14',
      dBinAllM: 8,
      dBinVerifiedM: 8,
    },
    {
      id: 'rep-2',
      createdAt: new Date(nowMs - 3 * 24 * 60 * 60 * 1000).toISOString(), // 3 days ago (This week)
      lat: 53.1460,
      lng: -6.0620,
      accuracyM: 3.0,
      streetName: 'Church Road',
      areaName: 'Town Centre',
      h3Cell: '881f185295fffff',
      severity: 'just_poop',
      status: 'spotted',
      confirmations: 1,
      submitterToken: 'GS-ANON-5555-6666',
      nearestBinId: 'bin-2',
      nearestBinCode: 'G-02',
      dBinAllM: 22,
      dBinVerifiedM: 22,
    },
    {
      id: 'rep-3',
      createdAt: new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString(), // 10 days ago (This month, outside week)
      lat: 53.1410,
      lng: -6.0700,
      accuracyM: 2.5,
      streetName: 'Charlesland Spine Path',
      areaName: 'Charlesland',
      h3Cell: '881f185291fffff',
      severity: 'stepped_in',
      status: 'spotted',
      confirmations: 1,
      submitterToken: 'GS-ANON-7777-8888',
      nearestBinId: 'bin-3',
      nearestBinCode: 'G-08',
      dBinAllM: 910,
      dBinVerifiedM: 910,
    },
  ];

  const mockEvents: CivicActionEvent[] = [
    {
      id: 'evt-1',
      type: 'email_council_mailto',
      submitterToken: 'GS-ANON-1111-2222',
      timestamp: new Date(nowMs - 1 * 60 * 60 * 1000).toISOString(),
      metadata: { targetButton: 'mailto', templateId: 'practical_action' },
    },
    {
      id: 'evt-2',
      type: 'email_council_copy',
      submitterToken: 'GS-ANON-3333-4444',
      timestamp: new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString(),
      metadata: { targetButton: 'copy', templateId: 'bin_mythbuster' },
    },
    {
      id: 'evt-3',
      type: 'email_council_gmail',
      submitterToken: 'GS-ANON-1111-2222',
      timestamp: new Date(nowMs - 30 * 60 * 1000).toISOString(),
      metadata: { targetButton: 'gmail', templateId: 'wheel_contamination' },
    },
  ];

  it('computes accurate DAU, WAU, MAU, and unique resident device tokens', () => {
    const metrics = computeProductMetrics(mockReports, mockEvents, baseTime);

    // Active in past 24h: GS-ANON-1111-2222, GS-ANON-3333-4444
    assert.equal(metrics.dau, 2);

    // Active in past 7d: + GS-ANON-5555-6666
    assert.equal(metrics.wau, 3);

    // Active in past 30d: + GS-ANON-7777-8888
    assert.equal(metrics.mau, 4);
    assert.equal(metrics.totalUniqueTokens, 4);
  });

  it('computes email ledger, action button breakdown, and council conversion rate', () => {
    const metrics = computeProductMetrics(mockReports, mockEvents, baseTime);

    assert.equal(metrics.totalEmailClicks, 3);
    assert.equal(metrics.mailtoClicks, 1);
    assert.equal(metrics.copyClicks, 1);
    assert.equal(metrics.gmailClicks, 1);

    // Unique email senders: GS-ANON-1111-2222 and GS-ANON-3333-4444 = 2 senders out of 4 total tokens (50%)
    assert.equal(metrics.uniqueEmailSenders, 2);
    assert.equal(metrics.emailConversionRate, 50);

    // Ledger sorted newest first
    assert.equal(metrics.emailLedger.length, 3);
    assert.equal(metrics.emailLedger[0].id, 'evt-3'); // 30 mins ago
    assert.equal(metrics.emailLedger[1].id, 'evt-1'); // 1 hour ago
    assert.equal(metrics.emailLedger[2].id, 'evt-2'); // 2 days ago
  });

  it('computes 14-day daily poos time series, bin proximity, and corroboration stats', () => {
    const metrics = computeProductMetrics(mockReports, mockEvents, baseTime);

    assert.equal(metrics.dailyPoos.length, 14);
    assert.equal(metrics.totalPoosLogged, 4); // 2 + 1 + 1

    // Bin proximity (<=50m): rep-1 (8m) and rep-2 (22m) = 2 out of 3 = 67%
    assert.equal(metrics.nearBin50mPct, 67);

    // Corroboration rate: rep-1 has confirmations=2 = 1 out of 3 = 33%
    assert.equal(metrics.corroborationRate, 33);

    // High impact (wheels / stepped in): rep-1 (wheelchair) + rep-3 (stepped in) = 2 out of 3 = 67%
    assert.equal(metrics.highImpactPct, 67);
  });

  it('verifies that admin authentication relies exclusively on Firebase administrator role, having eliminated passcodes and static hashes', () => {
    // 1. Module exports must NOT contain legacy passcode hashes or passcode verifiers
    const exported = adminAnalytics as Record<string, unknown>;
    assert.equal(exported.AUTHORISED_ADMIN_HASHES, undefined);
    assert.equal(exported.verifyAdminPasscodeSecure, undefined);
    assert.equal(exported.getAdminLockoutState, undefined);
    assert.equal(exported.recordFailedAdminLogin, undefined);
    assert.equal(exported.resetAdminLockout, undefined);

    // 2. Session expiration constant exists and enforces 2 hours
    assert.equal(SESSION_EXPIRATION_MS, 2 * 60 * 60 * 1000);
  });

  it('enforces Firestore database rules: reports can only be created or have confirmations added by public, while deletes, snapshot writes, and arbitrary edits require admin role', () => {
    // Read the actual deployed firestore.rules file
    const rulesPath = path.resolve(__dirname, '../../firestore.rules');
    assert.ok(fs.existsSync(rulesPath), 'firestore.rules must exist');
    const rulesContent = fs.readFileSync(rulesPath, 'utf-8');

    // Rule assertion 1: clean_greystones_reports create must validate schema and update must increment confirmations by exactly +1
    assert.ok(
      rulesContent.includes('allow create: if isAdmin() || isValidReportCreate(reportId, request.resource.data);'),
      'Reports create rule must enforce isValidReportCreate schema validation'
    );
    assert.ok(
      rulesContent.includes('request.resource.data.confirmations == resource.data.confirmations + 1'),
      'Confirmations update must strictly increment by +1 (preventing arbitrary jump to 999999)'
    );

    // Rule assertion 1b: clean_greystones_events read must be restricted to isAdmin()
    const eventsBlock = rulesContent.slice(
      rulesContent.indexOf('match /clean_greystones_events/{eventId}'),
      rulesContent.indexOf('match /greystones_roads_reports/{reportId}')
    );
    assert.ok(
      eventsBlock.includes('allow read: if isAdmin();'),
      'Events collection read must be restricted to admins'
    );

    // Rule assertion 2: delete must be restricted to isAdmin
    assert.ok(
      rulesContent.includes('match /clean_greystones_reports/{reportId}'),
      'Rules must contain clean_greystones_reports block'
    );
    const reportsBlock = rulesContent.slice(
      rulesContent.indexOf('match /clean_greystones_reports/{reportId}'),
      rulesContent.indexOf('match /clean_greystones_snapshots/{dateId}')
    );
    assert.ok(reportsBlock.includes('allow delete: if isAdmin();'), 'Reports delete must be restricted to isAdmin');

    // Rule assertion 3: clean_greystones_snapshots writes must be restricted to isAdmin
    const snapshotsBlock = rulesContent.slice(
      rulesContent.indexOf('match /clean_greystones_snapshots/{dateId}'),
      rulesContent.indexOf('match /clean_greystones_events/{eventId}')
    );
    assert.ok(snapshotsBlock.includes('allow write: if isAdmin();'), 'Snapshots write must be restricted to isAdmin');
    assert.equal(snapshotsBlock.includes('allow read, write: if true;'), false, 'Snapshots write must not be open to public');

    // Rule assertion 4: protofleet state and deployments writes must be restricted to isAdmin
    assert.ok(
      rulesContent.includes('match /protofleet_state/{docId} {\n      allow read: if true;\n      allow write: if isAdmin();'),
      'protofleet_state write must be restricted to isAdmin'
    );
    assert.ok(
      rulesContent.includes('match /protofleet_deployments/{slug} {\n      allow read: if true;\n      allow write: if isAdmin();'),
      'protofleet_deployments write must be restricted to isAdmin'
    );
  });

  it('verifies administrator roles via custom claims and administrator email allowlists', async () => {
    // 1. User with admin custom claim
    const adminClaimUser = {
      uid: 'user-admin-1',
      email: 'organizer@cleangreystones.ie',
      getIdTokenResult: async () => ({
        claims: { admin: true },
        authTime: 'now',
        issuedAtTime: 'now',
        expirationTime: 'later',
        signInProvider: 'password',
        signInSecondFactor: null,
        token: 'mock-jwt-token',
      }),
    } as unknown as User;
    assert.equal(await verifyUserAdminRole(adminClaimUser), true);

    // 2. User with role === 'admin' claim
    const roleClaimUser = {
      uid: 'user-admin-2',
      email: 'staff@wicklow.ie',
      getIdTokenResult: async () => ({
        claims: { role: 'admin' },
        authTime: 'now',
        issuedAtTime: 'now',
        expirationTime: 'later',
        signInProvider: 'password',
        signInSecondFactor: null,
        token: 'mock-jwt-token',
      }),
    } as unknown as User;
    assert.equal(await verifyUserAdminRole(roleClaimUser), true);

    // 3. User with matching default admin email
    const emailAdminUser = {
      uid: 'user-admin-3',
      email: 'admin@cleangreystones.ie',
      getIdTokenResult: async () => ({
        claims: {},
        authTime: 'now',
        issuedAtTime: 'now',
        expirationTime: 'later',
        signInProvider: 'password',
        signInSecondFactor: null,
        token: 'mock-jwt-token',
      }),
    } as unknown as User;
    assert.equal(await verifyUserAdminRole(emailAdminUser), true);

    // 4. Regular citizen / resident without admin claims
    const residentUser = {
      uid: 'user-resident-1',
      email: 'resident@gmail.com',
      getIdTokenResult: async () => ({
        claims: {},
        authTime: 'now',
        issuedAtTime: 'now',
        expirationTime: 'later',
        signInProvider: 'password',
        signInSecondFactor: null,
        token: 'mock-jwt-token',
      }),
    } as unknown as User;
    assert.equal(await verifyUserAdminRole(residentUser), false);

    // 5. Unauthenticated visitor (null user)
    assert.equal(await verifyUserAdminRole(null), false);
  });

  it('protects destructive cloud backend wipe operations against unauthenticated access', async () => {
    // Calling clearAllLiveReportsFromCloud without active Firebase admin session must throw
    await assert.rejects(
      async () => {
        await clearAllLiveReportsFromCloud();
      },
      {
        message: /Unauthorized: An authenticated administrator with an admin role is required to clear cloud data\./,
      }
    );
  });

  it('manages expiring 2-hour admin sessions safely without keeping plaintext secrets', () => {
    setAdminSessionActive(true);
    assert.equal(isAdminSessionActive(), true);

    // Verify session object format in storage
    const sessionRaw = window.sessionStorage.getItem('greystones_civic_common_admin_session_v2');
    assert.ok(sessionRaw !== null);
    const session = JSON.parse(sessionRaw!);
    assert.equal(session.authenticated, true);
    assert.ok(session.expiresAt > Date.now());

    // Expired session is evicted
    window.sessionStorage.setItem(
      'greystones_civic_common_admin_session_v2',
      JSON.stringify({ authenticated: true, expiresAt: Date.now() - 1000 })
    );
    window.sessionStorage.removeItem('greystones_civic_common_admin_session_v1');
    assert.equal(isAdminSessionActive(), false);
  });

  it('makes repeat +1 from the same user or report owner a client-side no-op', () => {
    const report = {
      id: 'rep-confirm-check',
      ownerUid: 'owner-uid-1',
      submitterToken: 'GS-ANON-1111-2222',
      additionalSubmitters: ['voter-uid-2', 'GS-ANON-3333-4444'],
    };

    // Report owner is blocked from confirming
    assert.equal(hasUserAlreadyConfirmedReport(report, 'owner-uid-1', 'GS-ANON-9999-9999'), true);
    assert.equal(hasUserAlreadyConfirmedReport(report, 'other-uid', 'GS-ANON-1111-2222'), true);

    // Existing corroborator (by uid or token) is treated as already confirmed (no-op)
    assert.equal(hasUserAlreadyConfirmedReport(report, 'voter-uid-2', 'GS-ANON-0000-0000'), true);
    assert.equal(hasUserAlreadyConfirmedReport(report, 'fresh-uid', 'GS-ANON-3333-4444'), true);

    // Distinct new user who has not confirmed yet returns false
    assert.equal(hasUserAlreadyConfirmedReport(report, 'voter-uid-3', 'GS-ANON-5555-6666'), false);
  });

  it('converts createdAt and lastConfirmedAt to Firestore Timestamps when seeding demo reports to cloud', () => {
    const sample: FoulingReport = {
      ...mockReports[0],
      createdAt: '2026-10-22T10:15:00.000Z',
      lastConfirmedAt: '2026-10-22T11:30:00.000Z',
    };
    const payload = buildSeededReportCloudPayload(sample);
    assert.ok(payload.createdAt instanceof Timestamp, 'createdAt must be a Firestore Timestamp');
    assert.equal(
      (payload.createdAt as Timestamp).toDate().toISOString(),
      '2026-10-22T10:15:00.000Z'
    );
    assert.ok(
      payload.lastConfirmedAt instanceof Timestamp,
      'lastConfirmedAt must be a Firestore Timestamp'
    );
    assert.equal(
      (payload.lastConfirmedAt as Timestamp).toDate().toISOString(),
      '2026-10-22T11:30:00.000Z'
    );
  });

  it('migrate-created-at CLI parser defaults to dry-run, requires --apply to write, rejects unknown flags, and requires explicit project', async () => {
    const scriptUrl = pathToFileURL(
      path.resolve(__dirname, '../../scripts/migrate-created-at.mjs')
    ).href;
    const { parseMigrationArgs } = (await import(scriptUrl)) as {
      parseMigrationArgs: (
        argv?: string[],
        env?: Record<string, string | undefined>
      ) => { projectId: string; isApply: boolean; isDryRun: boolean };
    };

    // Missing project is rejected
    assert.throws(
      () => parseMigrationArgs([], {}),
      /Target Firebase project is required explicitly/
    );

    // Default mode with explicit project is dry-run
    const defaultRun = parseMigrationArgs(['--project', 'demo-clean-greystones'], {});
    assert.equal(defaultRun.projectId, 'demo-clean-greystones');
    assert.equal(defaultRun.isDryRun, true);
    assert.equal(defaultRun.isApply, false);

    // Explicit --apply enables live writes
    const applyRun = parseMigrationArgs(['--project=demo-clean-greystones', '--apply'], {});
    assert.equal(applyRun.projectId, 'demo-clean-greystones');
    assert.equal(applyRun.isDryRun, false);
    assert.equal(applyRun.isApply, true);

    // Unknown flags (such as --dryrun typo) are rejected instead of writing live
    assert.throws(
      () => parseMigrationArgs(['--project', 'demo-clean-greystones', '--dryrun'], {}),
      /Unknown argument "--dryrun"/
    );

    // Conflicting --apply and --dry-run are rejected
    assert.throws(
      () => parseMigrationArgs(['--project', 'demo-clean-greystones', '--apply', '--dry-run'], {}),
      /Cannot pass both --apply and --dry-run/
    );
  });

  it('prevents Service Worker from intercepting cross-origin map tiles, fonts, and stylesheets and permits them in CSP connect-src', () => {
    const swPath = path.resolve(__dirname, '../../public/sw.js');
    const swContent = fs.readFileSync(swPath, 'utf-8');
    assert.ok(
      swContent.includes('if (url.origin !== self.location.origin) return;'),
      'public/sw.js must ignore cross-origin requests so Service Worker fetch() does not hijack map tiles or fonts'
    );

    const firebaseJsonPath = path.resolve(__dirname, '../../firebase.json');
    const firebaseConfig = JSON.parse(fs.readFileSync(firebaseJsonPath, 'utf-8'));
    const allHeaders = firebaseConfig.hosting.headers.find((h: { source: string }) => h.source === '**');
    const cspHeader = allHeaders.headers.find((h: { key: string }) => h.key === 'Content-Security-Policy');
    assert.ok(cspHeader, 'Content-Security-Policy header must exist in firebase.json');

    const connectSrcMatch = cspHeader.value.match(/connect-src\s+([^;]+);/);
    assert.ok(connectSrcMatch, 'CSP must define connect-src');
    const connectSrc = connectSrcMatch[1];

    for (const requiredOrigin of [
      'https://fonts.googleapis.com',
      'https://fonts.gstatic.com',
      'https://unpkg.com',
      'https://*.google.com',
      'https://*.basemaps.cartocdn.com',
      'https://*.tile.openstreetmap.org',
      'https://europe-west1-rapid-prototyping-4134c.cloudfunctions.net',
    ]) {
      assert.ok(
        connectSrc.includes(requiredOrigin),
        `CSP connect-src must permit ${requiredOrigin} so Service Worker transitions never block map tiles or fonts`
      );
    }
  });

  it('keeps Gemini API key material out of the client, env example, and docs', () => {
    const repoRoot = path.resolve(__dirname, '../..');
    const keyAccess = new RegExp(
      [
        ['VITE', 'GEMINI'].join('_'),
        ['x-goog', 'api-key'].join('-'),
        ['generativelanguage', 'googleapis', 'com'].join('\\.'),
      ].join('|')
    );
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'lib') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else files.push(full);
      }
    };
    walk(path.join(repoRoot, 'src'));
    for (const extra of ['.env.example', 'README.md', 'PRD.md', 'DESIGN.md', 'GRAPH_DESIGN.md']) {
      files.push(path.join(repoRoot, extra));
    }
    const wholeEnv = /import\.meta\.env(?!\.(?:VITE_[A-Z0-9_]+|PROD|DEV|MODE|BASE_URL|SSR)\b)|process\.env(?!\.(?:VITE_[A-Z0-9_]+|NODE_ENV)\b)/;
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      const relative = path.relative(repoRoot, file);
      assert.equal(
        keyAccess.test(text),
        false,
        `${relative} must not read a Gemini API key or call the Gemini API`
      );
      if (relative.startsWith('src/') && !relative.includes(`${path.sep}tests${path.sep}`)) {
        assert.equal(wholeEnv.test(text), false, `${relative} must read env vars statically by name`);
      }
    }

    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
    assert.match(readme, /CLEAN_GREYSTONES_GEMINI_API_KEY/);
    assert.match(readme, /functions:secrets:set/);
    assert.match(readme, /functions:clean-greystones:triageCleanGreystonesCivicReport/);

    const firebaseConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'firebase.json'), 'utf8'));
    assert.ok(Array.isArray(firebaseConfig.functions));
    assert.equal(firebaseConfig.functions.length, 1);
    assert.equal(firebaseConfig.functions[0].codebase, 'clean-greystones');
    assert.equal(firebaseConfig.functions[0].source, 'functions');
    assert.notEqual(firebaseConfig.functions[0].codebase, 'default');
    const serialized = JSON.stringify(firebaseConfig);
    assert.equal(serialized.includes('ingestPropertyUrls'), false);
    assert.equal(serialized.includes('evaluatePropertyDecisions'), false);
  });
});
