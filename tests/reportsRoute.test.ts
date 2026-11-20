import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { reportsRouter } from '../src/routes/reports';

describe('Reports Route (/api/reports)', () => {
  let tmpDir: string;
  let origCwd: string;
  let server: http.Server;
  let baseUrl: string;

  beforeEach(async () => {
    origCwd = process.cwd();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-route-test-'));
    fs.mkdirSync(path.join(tmpDir, 'reports'), { recursive: true });
    process.chdir(tmpDir);

    const app = express();
    app.use('/api', reportsRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.chdir(origCwd);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('excludes .checkpoint and diagnostic-troubleshoot files and returns valid timestamps sorted newest-first', async () => {
    const reportsDir = path.join(tmpDir, 'reports');

    // Hidden checkpoint file without startTime (previously caused "Invalid Date")
    fs.writeFileSync(
      path.join(reportsDir, '.checkpoint-abc12345.json'),
      JSON.stringify({ migrationId: 'abc12345', completedAgentIds: [] })
    );

    // Diagnostic bundle without startTime
    fs.writeFileSync(
      path.join(reportsDir, 'diagnostic-troubleshoot-abc12345.json'),
      JSON.stringify({ migrationId: 'abc12345', logs: [] })
    );

    // Older real migration report
    fs.writeFileSync(
      path.join(reportsDir, 'migration-report-old11111-2026-10-01T10-00-00-000Z.json'),
      JSON.stringify({
        id: 'old11111',
        startTime: '2026-10-01T10:00:00.000Z',
        options: { dryRun: true },
        summary: { totalMigratedAgents: 3, totalMigratedSessions: 12 }
      })
    );

    // Newer real migration report
    fs.writeFileSync(
      path.join(reportsDir, 'migration-report-abc12345-2026-11-20T15-49-59-000Z.json'),
      JSON.stringify({
        id: 'abc12345',
        startTime: '2026-11-20T15:49:59.000Z',
        options: { dryRun: false },
        summary: { totalMigratedAgents: 29, totalMigratedSessions: 654 }
      })
    );

    // Real migration report missing startTime -> should fallback to file mtime, never "Invalid Date"
    fs.writeFileSync(
      path.join(reportsDir, 'migration-report-notime99-2026-09-01T00-00-00-000Z.json'),
      JSON.stringify({
        id: 'notime99',
        summary: { totalMigratedAgents: 1 }
      })
    );

    const res = await fetch(`${baseUrl}/api/reports`);
    expect(res.status).toBe(200);
    const body = await res.json() as { reports: any[] };
    expect(body.reports).toHaveLength(3);

    const ids = body.reports.map((r: any) => r.id);
    expect(ids).toContain('abc12345');
    expect(ids).toContain('old11111');
    expect(ids).toContain('notime99');
    expect(body.reports.every((r: any) => r.timestamp !== 'Invalid Date')).toBe(true);
    expect(body.reports.every((r: any) => !r.fileName.startsWith('.checkpoint-'))).toBe(true);
    expect(body.reports.every((r: any) => !r.fileName.startsWith('diagnostic-'))).toBe(true);
    expect(ids.indexOf('abc12345')).toBeLessThan(ids.indexOf('old11111'));
  });

  it('GET /api/reports/:id loads the migration-report file rather than .checkpoint file', async () => {
    const reportsDir = path.join(tmpDir, 'reports');
    fs.writeFileSync(
      path.join(reportsDir, '.checkpoint-abc12345.json'),
      JSON.stringify({ migrationId: 'abc12345', isCheckpointOnly: true })
    );
    fs.writeFileSync(
      path.join(reportsDir, 'migration-report-abc12345-2026-11-20T15-49-59-000Z.json'),
      JSON.stringify({ id: 'abc12345', startTime: '2026-11-20T15:49:59.000Z', summary: { totalMigratedAgents: 29 } })
    );

    const res = await fetch(`${baseUrl}/api/reports/abc12345`);
    expect(res.status).toBe(200);
    const body = await res.json() as { report: any };
    expect(body.report.summary.totalMigratedAgents).toBe(29);
    expect(body.report.isCheckpointOnly).toBeUndefined();
  });

  it('rejects hostile/malformed report IDs with 400 and unknown IDs with 404', async () => {
    const badRes = await fetch(`${baseUrl}/api/reports/..%2Fpackage.json`);
    expect(badRes.status).toBe(400);
    const badBody = await badRes.json() as { error: string };
    expect(badBody.error).toBe('InvalidReportId');

    const missingRes = await fetch(`${baseUrl}/api/reports/nonexistent123`);
    expect(missingRes.status).toBe(404);
    const missingBody = await missingRes.json() as { error: string };
    expect(missingBody.error).toBe('ReportNotFound');
  });
});
