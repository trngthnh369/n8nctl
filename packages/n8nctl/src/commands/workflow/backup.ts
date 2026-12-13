import { Command } from 'commander';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { withAction } from '../../lib/runtime.js';
import { c } from '../../lib/io.js';
import { printMutation } from '../../lib/output.js';
import type { Factory } from '../../factory.js';
import type { Workflow } from '../../types/n8n.js';

interface BackupOpts {
  output?: string;
  manifest?: string | boolean;
}

export async function backupHandler(
  factory: Factory,
  opts: BackupOpts,
  args: string[],
): Promise<void> {
  const [id] = args;
  const client = await factory.client();
  const workflow = await client.get<Workflow>(`/workflows/${encodeURIComponent(id)}`);

  const outDir = path.resolve(opts.output ?? '_backups');
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const slug = workflow.name.replace(/[^a-zA-Z0-9-_]/g, '_').slice(0, 50);
  const filename = `${slug}_${id}_${ts}.json`;
  const outPath = path.join(outDir, filename);
  const content = JSON.stringify(workflow, null, 2);
  const sha256 = createHash('sha256').update(content, 'utf8').digest('hex');

  if (factory.flags.dryRun) {
    const bytes = JSON.stringify(workflow).length;
    await printMutation(
      { io: factory.io, opts: factory.flags },
      { dryRun: true, workflowId: id, name: workflow.name, active: workflow.active ?? false, path: outPath, bytes, sha256 },
      `${c.yellow('[dry-run]')} would back up ${c.bold(workflow.name)} (${id}, ${bytes} bytes) → ${outPath}\n`,
    );
    return;
  }

  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(outPath, content, 'utf8');

  const manifestData = {
    workflowId: String(workflow.id ?? id),
    name: workflow.name,
    active: workflow.active ?? false,
    sha256,
    timestamp: new Date().toISOString(),
    file: outPath,
  };
  let manifestPath: string | undefined;
  if (opts.manifest) {
    manifestPath =
      typeof opts.manifest === 'string'
        ? path.resolve(opts.manifest)
        : path.join(outDir, `${slug}_${id}_${ts}.manifest.json`);
    await fs.mkdir(path.dirname(manifestPath), { recursive: true });
    await fs.writeFile(manifestPath, JSON.stringify(manifestData, null, 2) + '\n', 'utf8');
  }

  await printMutation(
    { io: factory.io, opts: factory.flags },
    manifestPath ? { ...manifestData, manifestFile: manifestPath } : manifestData,
    `${c.green('✓')} backed up ${c.bold(workflow.name)} (${id}) → ${outPath}\n` +
      (manifestPath ? `${c.dim('→')} manifest → ${manifestPath}\n` : ''),
  );
}

export function createBackupCommand(): Command {
  return new Command('backup')
    .description('Backup a workflow to a timestamped JSON file')
    .argument('<id>', 'workflow ID')
    .option('-o, --output <dir>', 'Output directory (default: ./_backups)')
    .option('--manifest [path]', 'Also write a SHA-256 integrity manifest JSON alongside the backup (or to <path>)')
    .action(withAction<BackupOpts>(backupHandler));
}
