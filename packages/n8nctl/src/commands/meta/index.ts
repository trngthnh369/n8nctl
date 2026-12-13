import { Command } from 'commander';
import { createRequire } from 'node:module';
import { withAction } from '../../lib/runtime.js';
import { printData } from '../../lib/output.js';
import type { Factory } from '../../factory.js';

const require = createRequire(import.meta.url);
const pkg = require('../../../package.json') as { version: string };

export interface CommandMetaEntry {
  resource: string;
  verb: string | null;
  aliases: string[];
  resourceAliases: string[];
  mutating: boolean;
  destructive: boolean;
  idArgIndex: number | null;
  requiresSession: boolean;
  description: string;
}

const MUTATING_KEYS = new Set([
  'workflow:create',
  'workflow:update',
  'workflow:deploy',
  'workflow:activate',
  'workflow:deactivate',
  'workflow:archive',
  'workflow:unarchive',
  'workflow:refresh',
  'workflow:restore',
  'workflow:import',
  'workflow:rollback',
  'workflow:tag',
  'workflow:promote',
  'workflow:transfer',
  'workflow:delete',
  'credential:create',
  'credential:transfer',
  'credential:delete',
  'execution:delete',
  'execution:retry',
  'tag:create',
  'tag:update',
  'tag:delete',
  'variable:set',
  'variable:delete',
  'source-control:pull',
  'user:invite',
  'user:role',
  'user:delete',
  'project:create',
  'project:update',
  'project:delete',
  'project:add-user',
  'project:remove-user',
]);

const DESTRUCTIVE_KEYS = new Set([
  'workflow:delete',
  'workflow:archive',
  'credential:delete',
  'execution:delete',
  'tag:delete',
  'variable:delete',
  'user:delete',
  'project:delete',
  'source-control:pull',
]);

const SESSION_KEYS = new Set([
  'workflow:run',
  'workflow:refresh',
  'execution:retry',
  'node:list',
  'node:search',
  'node:describe',
  'catalog:sync',
]);

const ID_POSITIONAL_VERBS = new Set([
  'get',
  'status',
  'update',
  'activate',
  'deactivate',
  'archive',
  'unarchive',
  'refresh',
  'rollback',
  'promote',
  'transfer',
  'tag',
  'delete',
  'backup',
  'diff',
  'run',
  'trigger-webhook',
  'verify',
  'watch',
]);

export function collectCommandMetadata(buildProgramFn: () => Command): CommandMetaEntry[] {
  const program = buildProgramFn();
  const entries: CommandMetaEntry[] = [];

  for (const top of program.commands) {
    const subs = top.commands ?? [];
    if (subs.length === 0) {
      entries.push({
        resource: top.name(),
        verb: null,
        aliases: top.aliases(),
        resourceAliases: top.aliases(),
        mutating: false,
        destructive: false,
        idArgIndex: null,
        requiresSession: false,
        description: top.description(),
      });
      continue;
    }

    for (const sub of subs) {
      const key = `${top.name()}:${sub.name()}`;
      const requiredArgs = sub.registeredArguments ?? [];
      const hasFirstIdArg =
        ID_POSITIONAL_VERBS.has(sub.name()) &&
        requiredArgs.length > 0 &&
        /id/i.test(requiredArgs[0]?.name() ?? '');

      entries.push({
        resource: top.name(),
        verb: sub.name(),
        aliases: sub.aliases(),
        resourceAliases: top.aliases(),
        mutating: MUTATING_KEYS.has(key),
        destructive: DESTRUCTIVE_KEYS.has(key),
        idArgIndex: hasFirstIdArg ? 0 : null,
        requiresSession: SESSION_KEYS.has(key),
        description: sub.description(),
      });
    }
  }

  return entries;
}

export function createMetaCommand(buildProgramFn: () => Command): Command {
  const cmd = new Command('meta').description('Introspect CLI command metadata for agent guards and docs');

  cmd
    .command('commands')
    .description('List all CLI commands with mutability, alias, and session metadata')
    .action(
      withAction(async (factory: Factory) => {
        const commands = collectCommandMetadata(buildProgramFn);
        await printData(
          {
            version: pkg.version,
            totalCommands: commands.length,
            commands,
          },
          { io: factory.io, opts: factory.flags },
          () => ({
            head: ['Command', 'Mutating', 'Destructive', 'Session', 'Description'],
            rows: commands.map((c) => [
              c.verb ? `${c.resource} ${c.verb}` : c.resource,
              c.mutating ? 'yes' : 'no',
              c.destructive ? 'yes' : 'no',
              c.requiresSession ? 'yes' : 'no',
              c.description,
            ]),
          }),
        );
      }),
    );

  return cmd;
}
