import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { UserReportGenerator } from '../src/engines/userReportGenerator';
import { SessionMigrator } from '../src/engines/sessionMigrator';
import { NotebookMigrator } from '../src/engines/notebookMigrator';
import type { MigrationReport } from '../src/models/types';

function makeBaseConfig() {
  return {
    source: {
      projectId: 'src-proj',
      appLocation: 'global',
      appId: 'src-engine',
      collectionId: 'default_collection',
    },
    target: {
      projectId: 'tgt-proj',
      appLocation: 'global',
      appId: 'tgt-engine',
      collectionId: 'default_collection',
    },
    options: {
      dryRun: false,
      migrateSessionFiles: false,
      continuableSessions: false,
    },
  } as any;
}

describe('Section C Adversarial Audit Fixes', () => {
  const originalFetch = global.fetch;
  const originalAdminEmail = process.env.ADMIN_EMAIL;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sec-c-fixes-'));
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalAdminEmail === undefined) {
      delete process.env.ADMIN_EMAIL;
    } else {
      process.env.ADMIN_EMAIL = originalAdminEmail;
    }
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Fix 1: sendBulkUserEmails calls generateAllUserBundles only once across N users (no O(N^2) storm)', async () => {
    const gen = new UserReportGenerator(tmpDir);
    const report: MigrationReport = {
      timestamp: new Date().toISOString(),
      sourceProjectId: 'src-proj',
      targetProjectId: 'tgt-proj',
      sourceLocation: 'global',
      targetLocation: 'global',
      sourceAppId: 'src-engine',
      targetAppId: 'tgt-engine',
      dryRun: false,
      summary: { total: 3, succeeded: 3, failed: 0, skipped: 0 },
      results: [
        { type: 'NOTEBOOK', id: 'nb-1', targetId: 't-nb-1', displayName: 'NB 1', originalOwner: 'alice@corp.com', targetOwner: 'alice@corp.com', status: 'SUCCESS' },
        { type: 'NOTEBOOK', id: 'nb-2', targetId: 't-nb-2', displayName: 'NB 2', originalOwner: 'bob@corp.com', targetOwner: 'bob@corp.com', status: 'SUCCESS' },
        { type: 'NOTEBOOK', id: 'nb-3', targetId: 't-nb-3', displayName: 'NB 3', originalOwner: 'carol@corp.com', targetOwner: 'carol@corp.com', status: 'SUCCESS' },
      ],
    } as any;

    const bundleSpy = vi.spyOn(gen, 'generateAllUserBundles').mockResolvedValue([]);
    const mockAuth = {
      hasDwdConfigured: () => false,
      getAccessToken: vi.fn().mockRejectedValue(new Error('offline mode')),
    } as any;

    // Trigger local EML fallback mode (no SMTP, no Gmail token) so sendUserEmail completes cleanly without network
    const res = await gen.sendBulkUserEmails(
      {
        userEmails: ['alice@corp.com', 'bob@corp.com', 'carol@corp.com'],
        pacingDelayMs: 0,
        authService: mockAuth,
      },
      report
    );

    expect(res.results).toHaveLength(3);
    expect(bundleSpy).toHaveBeenCalledTimes(1);
  });

  it('Fix 2: HTML handover email renders failed sources visibly without display:none and escapes HTML injection', () => {
    const gen = new UserReportGenerator(tmpDir);
    const html = gen.generateHtmlReport({
      userEmail: 'alice@corp.com',
      targetCid: 'cid-123',
      targetLocation: 'global',
      agents: [],
      notebooks: [
        {
          type: 'notebook',
          id: 'nb-1',
          targetId: 't-nb-1',
          displayName: 'Q4 Strategy',
          owner: 'alice@corp.com',
          status: 'success',
          details: {
            sourcesRestored: 1,
            sourcesFailed: 1,
            sources: [
              { title: 'Board_Deck.gdoc', status: 'restored' },
              { title: '<script>alert("xss")</script>Confidential.pdf', status: 'failed', reason: 'Uploaded binary requires manual re-upload' },
            ],
          },
        },
      ],
      sessions: [],
      memories: [],
    } as any);

    expect(html).toContain('View Restored Source Documents (2)');
    expect(html).toContain('Action Required — Sources to Re-Upload Manually (1)');
    expect(html).toContain('Board_Deck.gdoc');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;Confidential.pdf');
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).not.toContain('display: none');
  });

  it('Fix 3: listSourceSessions sorts oldest-first and migrateSession caches listTargetSessions once per user', async () => {
    const mockAuth = {
      hasDwdConfigured: () => false,
      getAccessToken: vi.fn().mockResolvedValue('tok-123'),
    } as any;

    const migrator = new SessionMigrator(makeBaseConfig(), mockAuth);

    // Part A: verify oldest-first sorting in listSourceSessions
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        sessions: [
          { name: 'projects/src-proj/locations/global/collections/default_collection/engines/src-engine/sessions/s-new', displayName: 'Newest', startTime: '2026-11-20T10:00:00Z' },
          { name: 'projects/src-proj/locations/global/collections/default_collection/engines/src-engine/sessions/s-old', displayName: 'Oldest', startTime: '2026-10-01T10:00:00Z' },
          { name: 'projects/src-proj/locations/global/collections/default_collection/engines/src-engine/sessions/s-mid', displayName: 'Middle', startTime: '2026-11-01T10:00:00Z' },
        ],
      }),
    } as any);

    const listed = await migrator.listSourceSessions(['alice@corp.com']);
    expect(listed.map(s => s.displayName)).toEqual(['Oldest', 'Middle', 'Newest']);

    // Part B: verify migrateSession calls listTargetSessions once across 3 sessions for same user
    const listTargetSpy = vi.spyOn(migrator, 'listTargetSessions').mockResolvedValue([]);
    let createCount = 0;
    global.fetch = vi.fn().mockImplementation(async (_url: string, init?: any) => {
      if (init?.method === 'POST') {
        createCount++;
        const body = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            name: `projects/tgt-proj/locations/global/collections/default_collection/engines/tgt-engine/sessions/created-${createCount}`,
            displayName: body.displayName,
            labels: body.labels,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }) as any;

    for (const s of listed) {
      await migrator.migrateSession({ ...s, userPseudoId: 'alice@corp.com', turns: [] });
    }

    expect(listTargetSpy).toHaveBeenCalledTimes(1);
    expect(createCount).toBe(3);
  });

  it('Fix 4: sessionCache is user-scoped, DWD fails closed without userEmail, and non-numeric opaque userPseudoId is preserved', async () => {
    // Part A: sessionCache keyed by userEmail prevents cross-user bleed
    const mockAuthNoDwd = {
      hasDwdConfigured: () => false,
      getAccessToken: vi.fn().mockImplementation(async (email: string) => `tok-for-${email}`),
    } as any;
    const migrator = new SessionMigrator(makeBaseConfig(), mockAuthNoDwd);

    const seenAuthHeaders: string[] = [];
    global.fetch = vi.fn().mockImplementation(async (_url: string, init?: any) => {
      seenAuthHeaders.push(init?.headers?.Authorization || '');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          name: 'projects/src-proj/locations/global/collections/default_collection/engines/src-engine/sessions/shared-id',
          displayName: 'Test',
        }),
      };
    }) as any;

    const sName = 'projects/src-proj/locations/global/collections/default_collection/engines/src-engine/sessions/shared-id';
    await migrator.getSession(sName, 'alice@corp.com');
    await migrator.getSession(sName, 'bob@corp.com');
    expect(seenAuthHeaders).toEqual(['Bearer tok-for-alice@corp.com', 'Bearer tok-for-bob@corp.com']);

    // Part B: fail closed when DWD is configured and userEmail is omitted (even if ADMIN_EMAIL is set)
    process.env.ADMIN_EMAIL = 'superadmin@corp.com';
    const mockAuthDwd = {
      hasDwdConfigured: () => true,
      getAccessToken: vi.fn().mockResolvedValue('should-never-be-called'),
    } as any;
    const dwdMigrator = new SessionMigrator(makeBaseConfig(), mockAuthDwd);
    await expect(dwdMigrator.getSession(sName, undefined)).rejects.toThrow(/ADMIN_EMAIL/);
    expect(mockAuthDwd.getAccessToken).not.toHaveBeenCalled();

    // Part C: do not overwrite non-numeric opaque userPseudoId with email
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        sessions: [
          {
            name: 'projects/src-proj/locations/global/collections/default_collection/engines/src-engine/sessions/s-opaque',
            userPseudoId: 'opaque-external-sub-999',
            displayName: 'Opaque Session',
          },
        ],
      }),
    } as any);
    const opaqueList = await migrator.listSourceSessions(['alice@corp.com']);
    expect(opaqueList[0].userPseudoId).toBe('opaque-external-sub-999');
  });

  it('Fix 5: merges plannerSteps with replies citations/code and preserves consecutive identical prompts', async () => {
    const mockAuth = {
      hasDwdConfigured: () => false,
      getAccessToken: vi.fn().mockResolvedValue('tok-123'),
    } as any;
    const migrator = new SessionMigrator(makeBaseConfig(), mockAuth);

    vi.spyOn(migrator, 'listTargetSessions').mockResolvedValue([]);

    let capturedPayload: any;
    global.fetch = vi.fn().mockImplementation(async (_url: string, init?: any) => {
      if (init?.method === 'POST') {
        capturedPayload = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ name: 'projects/tgt-proj/locations/global/collections/default_collection/engines/tgt-engine/sessions/s1' }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }) as any;

    await migrator.migrateSession({
      name: 'projects/src-proj/locations/global/collections/default_collection/engines/src-engine/sessions/s1',
      displayName: 'Multi-turn Planner Test',
      userPseudoId: 'alice@corp.com',
      turns: [
        {
          query: { text: 'continue' },
          detailedAssistAnswer: {
            diagnosticInfo: {
              plannerSteps: [
                { planStep: { parts: [{ text: 'Detailed planner synthesis for step one.' }] } },
              ],
            },
            replies: [
              {
                groundedContent: {
                  content: {
                    executableCode: { code: 'print(42)' },
                  },
                  textGroundingMetadata: {
                    references: [
                      { documentMetadata: { title: 'Architecture Spec', uri: 'https://example.com/spec' } },
                    ],
                  },
                },
              },
            ],
          },
        },
        {
          query: { text: 'continue' },
          detailedAssistAnswer: {
            replies: [
              {
                groundedContent: {
                  content: { text: 'Second distinct answer for the second continue prompt.' },
                },
              },
            ],
          },
        },
      ],
    } as any);

    expect(capturedPayload.turns).toHaveLength(2);
    // Turn 1 keeps plannerSteps text AND executableCode AND citations from replies
    expect(capturedPayload.turns[0].query.text).toContain('Detailed planner synthesis for step one.');
    expect(capturedPayload.turns[0].query.text).toContain('print(42)');
    expect(capturedPayload.turns[0].query.text).toContain('Architecture Spec');
    // Turn 2 is NOT collapsed into Turn 1
    expect(capturedPayload.turns[1].query.text).toContain('Second distinct answer for the second continue prompt.');
  });

  it('Fix 6: NotebookMigrator caches listNotebooks(targetEnv, userOwner) once per user across multiple notebooks', async () => {
    const sourceNotebooks = [
      { name: 'projects/src-proj/locations/global/notebooks/nb-1', title: 'Notebook nb-1', owner: 'alice@corp.com', metadata: { userRole: 'PROJECT_ROLE_OWNER', isShared: false } },
      { name: 'projects/src-proj/locations/global/notebooks/nb-2', title: 'Notebook nb-2', owner: 'alice@corp.com', metadata: { userRole: 'PROJECT_ROLE_OWNER', isShared: false } },
      { name: 'projects/src-proj/locations/global/notebooks/nb-3', title: 'Notebook nb-3', owner: 'alice@corp.com', metadata: { userRole: 'PROJECT_ROLE_OWNER', isShared: false } },
    ];
    let targetListCalls = 0;
    const listNotebooksMock = vi.fn().mockImplementation(async (env: any) => {
      if (env.projectId === 'src-proj') {
        return sourceNotebooks;
      }
      targetListCalls++;
      return [];
    });
    let createdIdx = 0;
    const createNotebookMock = vi.fn().mockImplementation(async (_env: any, payload: any) => {
      createdIdx++;
      return {
        name: `projects/tgt-proj/locations/global/notebooks/tgt-nb-${createdIdx}`,
        title: payload.title,
      };
    });

    const mockClient = {
      listNotebooks: listNotebooksMock,
      createNotebook: createNotebookMock,
      getNotebook: vi.fn().mockImplementation(async (id: string) => ({
        name: `projects/src-proj/locations/global/notebooks/${id}`,
        title: `Notebook ${id}`,
        metadata: { userRole: 'PROJECT_ROLE_OWNER', isShared: false },
        sources: [],
      })),
      listNotes: vi.fn().mockResolvedValue([]),
      listArtifacts: vi.fn().mockResolvedValue([]),
    } as any;

    const migrator = new NotebookMigrator(mockClient);
    const config = makeBaseConfig();

    const results = await migrator.migrateNotebooks(
      config.source,
      config.target,
      { dryRun: false, concurrency: 1, exportArtifacts: false },
      {},
      ['alice@corp.com']
    );

    expect(results).toHaveLength(3);
    expect(results.every(r => r.status === 'SUCCESS')).toBe(true);
    expect(targetListCalls).toBe(1);
    expect(createNotebookMock).toHaveBeenCalledTimes(3);
  });
});
