import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectAppBaseUrl } from '../../src/studio/utils/detect-app-url';

describe('detectAppBaseUrl', () => {
  const originalEnv = { ...process.env };
  let tempDir: string;

  beforeEach(() => {
    delete process.env.PORT;
    delete process.env.APP_PORT;
    delete process.env.SERVER_PORT;
    delete process.env.API_PORT;
    delete process.env.BACKEND_PORT;
    delete process.env.HOST;
    delete process.env.APP_HOST;
    delete process.env.HTTPS;
    delete process.env.SSL;

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axiomify-detect-test-'));
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('prioritizes explicit user CLI option --app-url', () => {
    const result = detectAppBaseUrl({
      userUrl: 'http://127.0.0.1:8080',
      cwd: tempDir,
    });
    expect(result.url).toBe('http://127.0.0.1:8080');
    expect(result.port).toBe(8080);
    expect(result.host).toBe('127.0.0.1');
    expect(result.source).toBe('cli-option');
  });

  it('detects port from app._adapterPort', () => {
    const mockApp = {
      _adapterPort: 4500,
    };
    const result = detectAppBaseUrl({
      app: mockApp,
      cwd: tempDir,
    });
    expect(result.url).toBe('http://localhost:4500');
    expect(result.port).toBe(4500);
    expect(result.source).toBe('adapter');
  });

  it('detects port from loadedExports.adapter.port', () => {
    const mockExports = {
      adapter: { port: 5050 },
    };
    const result = detectAppBaseUrl({
      loadedExports: mockExports,
      cwd: tempDir,
    });
    expect(result.url).toBe('http://localhost:5050');
    expect(result.port).toBe(5050);
    expect(result.source).toBe('exports');
  });

  it('detects port from process.env.PORT', () => {
    process.env.PORT = '8008';
    process.env.HOST = '127.0.0.1';
    const result = detectAppBaseUrl({ cwd: tempDir });
    expect(result.url).toBe('http://127.0.0.1:8008');
    expect(result.port).toBe(8008);
    expect(result.source).toBe('env-var');
  });

  it('detects port and host from .env file', () => {
    const envPath = path.join(tempDir, '.env');
    fs.writeFileSync(
      envPath,
      'NODE_ENV=development\nHOST=localhost\nPORT=29335\n',
      'utf-8',
    );
    const result = detectAppBaseUrl({ cwd: tempDir });
    expect(result.url).toBe('http://localhost:29335');
    expect(result.port).toBe(29335);
    expect(result.source).toBe('dotenv-file');
  });

  it('detects port from .env.development if .env is missing', () => {
    const envPath = path.join(tempDir, '.env.development');
    fs.writeFileSync(envPath, 'PORT=9000\n', 'utf-8');
    const result = detectAppBaseUrl({ cwd: tempDir });
    expect(result.url).toBe('http://localhost:9000');
    expect(result.port).toBe(9000);
    expect(result.source).toBe('dotenv-file');
  });

  it('falls back to default localhost:3000 if nothing configured', () => {
    const result = detectAppBaseUrl({ cwd: tempDir });
    expect(result.url).toBe('http://localhost:3000');
    expect(result.port).toBe(3000);
    expect(result.source).toBe('default');
  });
});
