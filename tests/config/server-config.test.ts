/**
 * @fileoverview Tests for server-specific environment configuration (ENSEMBL_BASE_URL, ENSEMBL_CLAMP_LIMITS).
 * @module tests/config/server-config.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getServerConfig, loadServerConfig } from '@/config/server-config.js';

afterEach(() => {
  vi.unstubAllEnvs();
  loadServerConfig();
});

describe('loadServerConfig()', () => {
  describe('ENSEMBL_BASE_URL', () => {
    it.each([
      ['unset', undefined],
      ['empty string', ''],
      ['whitespace only', '   '],
      ['unsubstituted user_config placeholder', `${'$'}{user_config.base_url}`],
    ])('resolves %s to the default Ensembl REST endpoint', (_label, value) => {
      vi.stubEnv('ENSEMBL_BASE_URL', value);
      expect(loadServerConfig().baseUrl).toBe('https://rest.ensembl.org');
      expect(getServerConfig().baseUrl).toBe('https://rest.ensembl.org');
    });

    it.each([
      [
        'https GRCh37 endpoint',
        'https://grch37.rest.ensembl.org',
        'https://grch37.rest.ensembl.org',
      ],
      ['http local mirror', 'http://localhost:8080', 'http://localhost:8080'],
      [
        'trailing slash stripped',
        'https://grch37.rest.ensembl.org/',
        'https://grch37.rest.ensembl.org',
      ],
      ['multiple trailing slashes stripped', 'http://127.0.0.1:8080///', 'http://127.0.0.1:8080'],
    ])('accepts valid HTTP(S) URLs (%s)', (_label, raw, expected) => {
      vi.stubEnv('ENSEMBL_BASE_URL', raw);
      expect(loadServerConfig().baseUrl).toBe(expected);
    });

    it.each([
      ['non-URL string', 'not-a-url'],
      ['bare hostname without scheme', 'rest.ensembl.org'],
      ['ftp scheme', 'ftp://rest.ensembl.org'],
      ['javascript scheme', 'javascript:alert(1)'],
      ['file scheme', 'file:///etc/passwd'],
    ])(
      'rejects invalid URL (%s) with ConfigurationError naming ENSEMBL_BASE_URL',
      (_label, raw) => {
        vi.stubEnv('ENSEMBL_BASE_URL', raw);
        let caught: unknown;
        try {
          loadServerConfig();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(McpError);
        expect((caught as McpError).code).toBe(JsonRpcErrorCode.ConfigurationError);
        expect((caught as McpError).message).toMatch(/ENSEMBL_BASE_URL/);
      },
    );
  });

  describe('ENSEMBL_CLAMP_LIMITS', () => {
    it('defaults to true when unset and parses false', () => {
      vi.stubEnv('ENSEMBL_CLAMP_LIMITS', undefined);
      expect(loadServerConfig().clampLimits).toBe(true);
      vi.stubEnv('ENSEMBL_CLAMP_LIMITS', 'false');
      expect(loadServerConfig().clampLimits).toBe(false);
    });

    it('rejects non-boolean values naming ENSEMBL_CLAMP_LIMITS', () => {
      vi.stubEnv('ENSEMBL_CLAMP_LIMITS', 'maybe');
      expect(() => loadServerConfig()).toThrow(/ENSEMBL_CLAMP_LIMITS/);
    });
  });
});
