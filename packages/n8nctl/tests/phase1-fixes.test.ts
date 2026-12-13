import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { makeFakeFactory } from './helpers/fake-factory.js';
import { userInviteHandler } from '../src/commands/user/invite.js';
import { validateHandler } from '../src/commands/workflow/validate.js';
import { diffHandler } from '../src/commands/workflow/diff.js';
import { backupHandler } from '../src/commands/workflow/backup.js';
import { collectCommandMetadata } from '../src/commands/meta/index.js';
import { buildProgram } from '../src/program.js';
import { ValidationError } from '../src/lib/errors.js';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'n8nctl-p1-'));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('Phase 1 contract & bug regression suite', () => {
  it('flattens Commander v12 variadic <emails...> in user invite', async () => {
    const env = makeFakeFactory();
    let capturedBody: unknown;
    env.apiMock.onPost('/users').reply((cfg) => {
      capturedBody = JSON.parse(cfg.data);
      return [200, [{ user: { email: 'a@b.com', inviteAcceptUrl: 'https://x/1' } }]];
    });

    // Commander v12 passes variadic arg as [['a@b.com', 'c@d.com']]
    const p = new Command();
    p.argument('<emails...>');
    let parsedArgs: unknown[] = [];
    p.action((...rest: unknown[]) => {
      parsedArgs = rest.slice(0, rest.length - 2);
    });
    await p.parseAsync(['node', 'invite', 'a@b.com', 'c@d.com']);

    await userInviteHandler(env.factory, { role: 'global:member' }, parsedArgs);
    expect(capturedBody).toEqual([
      { email: 'a@b.com', role: 'global:member' },
      { email: 'c@d.com', role: 'global:member' },
    ]);
  });

  it('workflow validate --json emits structured issues before throwing ValidationError', async () => {
    const env = makeFakeFactory({ json: true });
    const f = path.join(tmpDir, 'bad.json');
    await fs.writeFile(f, JSON.stringify({ name: 'bad' }), 'utf8');

    await expect(validateHandler(env.factory, {}, [f])).rejects.toThrow(ValidationError);
    const parsed = JSON.parse(env.stdout());
    expect(parsed.valid).toBe(false);
    expect(Array.isArray(parsed.issues)).toBe(true);
    expect(parsed.issues.length).toBeGreaterThan(0);
  });

  it('workflow diff --json outputs valid JSON even when identical (0 changes)', async () => {
    const wf = { id: 'w1', name: 'Same', nodes: [], connections: {} };
    const env = makeFakeFactory({ json: true });
    env.apiMock.onGet('/workflows/w1').reply(200, wf);
    const f = path.join(tmpDir, 'same.json');
    await fs.writeFile(f, JSON.stringify(wf), 'utf8');

    await diffHandler(env.factory, {}, ['w1', f]);
    const parsed = JSON.parse(env.stdout());
    expect(parsed.identical).toBe(true);
    expect(parsed.changes).toEqual([]);
  });

  it('workflow backup --manifest --json emits and writes a SHA-256 manifest', async () => {
    const wf = { id: 'w42', name: 'My Flow', active: false, nodes: [], connections: {} };
    const env = makeFakeFactory({ json: true });
    env.apiMock.onGet('/workflows/w42').reply(200, wf);

    const outDir = path.join(tmpDir, 'backups');
    await backupHandler(env.factory, { output: outDir, manifest: true }, ['w42']);
    const data = JSON.parse(env.stdout());
    expect(data.workflowId).toBe('w42');
    expect(data.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(data.manifestFile).toMatch(/\.manifest\.json$/);
    const manifestJson = JSON.parse(await fs.readFile(data.manifestFile, 'utf8'));
    expect(manifestJson.sha256).toBe(data.sha256);
  });

  it('collectCommandMetadata captures mutability & session flags from live program', () => {
    const entries = collectCommandMetadata(buildProgram);
    const byKey = new Map(entries.map((e) => [`${e.resource}:${e.verb ?? ''}`, e]));
    expect(byKey.get('workflow:archive')?.mutating).toBe(true);
    expect(byKey.get('workflow:archive')?.destructive).toBe(true);
    expect(byKey.get('workflow:list')?.mutating).toBe(false);
    expect(byKey.get('variable:set')?.mutating).toBe(true);
    expect(byKey.get('workflow:run')?.requiresSession).toBe(true);
    expect(byKey.get('meta:commands')?.mutating).toBe(false);
  });
});
