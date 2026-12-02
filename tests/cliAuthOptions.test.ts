import { describe, it, expect } from 'vitest';
import { buildAuthServiceOptions } from '../src/config/loader.js';

describe('buildAuthServiceOptions (CLI auth wiring)', () => {
  it('forwards authType, wifConfigPath, and serviceAccountKeyPath from validated config', () => {
    const opts = buildAuthServiceOptions({
      auth: {
        authType: 'WORKFORCE_IDENTITY_FEDERATION',
        wifConfigPath: './workforce-identity-config.json',
        serviceAccountKeyPath: './sa-dwd-key.json'
      }
    });

    expect(opts.authType).toBe('WORKFORCE_IDENTITY_FEDERATION');
    expect(opts.wifConfigPath).toBe('./workforce-identity-config.json');
    expect(opts.serviceAccountKeyPath).toBe('./sa-dwd-key.json');
  });

  it('prefers explicit CLI --service-account-key over config auth.serviceAccountKeyPath', () => {
    const opts = buildAuthServiceOptions(
      {
        auth: {
          authType: 'WORKFORCE_IDENTITY_FEDERATION',
          wifConfigPath: './workforce-identity-config.json',
          serviceAccountKeyPath: './config-sa.json'
        }
      },
      { serviceAccountKey: './cli-override-sa.json', token: 'explicit-tok' }
    );

    expect(opts.serviceAccountKeyPath).toBe('./cli-override-sa.json');
    expect(opts.staticToken).toBe('explicit-tok');
    expect(opts.wifConfigPath).toBe('./workforce-identity-config.json');
  });
});
