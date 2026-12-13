import { loadCatalog } from './catalog.js';
import type {
  ValidationIssue,
  ValidationResult,
  ValidateOptions,
  Workflow,
  WorkflowNode,
  NodeSchema,
  ParamType,
  Severity,
} from './types.js';

export const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'Bearer token', re: /Bearer\s+[A-Za-z0-9\-._~+/]{20,}/ },
  { name: 'JWT', re: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: 'AWS access key', re: /AKIA[0-9A-Z]{16}/ },
  { name: 'AWS session token', re: /ASIA[0-9A-Z]{16}/ },
  { name: 'Google API key', re: /AIza[0-9A-Za-z_-]{35}/ },
  { name: 'Slack token', re: /xox[baprs]-[0-9A-Za-z-]{10,}/ },
  { name: 'GitHub PAT (classic)', re: /ghp_[A-Za-z0-9]{36}/ },
  { name: 'GitHub OAuth token', re: /gho_[A-Za-z0-9]{36}/ },
  { name: 'GitHub user-to-server', re: /ghu_[A-Za-z0-9]{36}/ },
  { name: 'GitHub server-to-server', re: /ghs_[A-Za-z0-9]{36}/ },
  { name: 'GitHub refresh token', re: /ghr_[A-Za-z0-9]{36}/ },
  { name: 'Stripe live secret key', re: /sk_live_[A-Za-z0-9]{24,}/ },
  { name: 'Stripe live restricted key', re: /rk_live_[A-Za-z0-9]{24,}/ },
  { name: 'OpenAI API key', re: /sk-(proj-)?[A-Za-z0-9_-]{32,}/ },
  { name: 'Anthropic API key', re: /sk-ant-[A-Za-z0-9_-]{32,}/ },
  { name: 'PEM private key', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/ },
  {
    name: 'Generic api_key=',
    re: /["']?(api[_-]?key|apikey|secret|password|token)["']?\s*[:=]\s*["'][A-Za-z0-9_\-]{16,}["']/i,
  },
];

function redactSecretSnippet(raw: string): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= 6) return '***';
  return `${clean.slice(0, 4)}***`;
}

export function validate(
  workflow: unknown,
  options: ValidateOptions = {},
): ValidationResult {
  const catalog = options.catalog ?? loadCatalog();
  const issues: ValidationIssue[] = [];
  // E070/E071 are mechanically fixable by `n8nctl workflow normalize`.
  const FIXABLE_CODES = new Set(['E070', 'E071']);
  const push = (severity: Severity, code: string, msg: string) =>
    issues.push({ severity, code, msg, ...(FIXABLE_CODES.has(code) ? { fixable: true } : {}) });

  // Layer 1: Structural schema
  if (typeof workflow !== 'object' || workflow === null) {
    push('CRITICAL', 'E001', 'Workflow is not a JSON object');
    return { valid: false, issues, nodeCount: 0 };
  }

  const wf = workflow as Workflow;
  if (!Array.isArray(wf.nodes)) push('CRITICAL', 'E002', 'Missing or invalid "nodes" array');
  if (typeof wf.connections !== 'object' || wf.connections === null) {
    push('CRITICAL', 'E003', 'Missing or invalid "connections" object');
  }
  if (typeof wf.name !== 'string' || !wf.name.trim()) {
    push('HIGH', 'E004', 'Workflow must have non-empty "name"');
  }

  if (issues.some((i) => i.severity === 'CRITICAL')) {
    return { valid: false, issues, nodeCount: wf.nodes?.length ?? 0 };
  }

  const nodes = wf.nodes as WorkflowNode[];
  const nodeNames = new Set<string>();
  const nodeIds = new Set<string>();

  // Layer 5: Node sanity
  nodes.forEach((node, idx) => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) {
      push('HIGH', 'E009', `nodes[${idx}] must be an object, got ${node === null ? 'null' : Array.isArray(node) ? 'array' : typeof node}`);
      return;
    }
    const tag = `nodes[${idx}]${node.name ? ` "${node.name}"` : ''}`;
    if (!node.id || typeof node.id !== 'string') push('HIGH', 'E010', `${tag} missing string "id"`);
    else if (nodeIds.has(node.id)) push('HIGH', 'E011', `${tag} duplicate id "${node.id}"`);
    else {
      nodeIds.add(node.id);
      // n8n generates UUID-format node ids. Hand-written ids like "1"/"node_a"
      // are accepted by n8n but break the convention and tooling that assumes
      // UUIDs. `n8nctl workflow normalize` regenerates these.
      if (!UUID_RE.test(node.id)) {
        push('LOW', 'E071', `${tag} id "${node.id}" is not UUID format — run \`n8nctl workflow normalize\``);
      }
    }

    if (!node.name || typeof node.name !== 'string') push('HIGH', 'E012', `${tag} missing string "name"`);
    else if (nodeNames.has(node.name)) push('HIGH', 'E013', `${tag} duplicate name "${node.name}"`);
    else nodeNames.add(node.name);

    if (!node.type || typeof node.type !== 'string') push('HIGH', 'E014', `${tag} missing string "type"`);
    else if (!/^n8n-nodes-(base|langchain)\.|^@/.test(node.type)) {
      push('MEDIUM', 'E015', `${tag} unusual type "${node.type}" — verify against n8n node catalog`);
    }

    if (typeof node.typeVersion !== 'number')
      push('HIGH', 'E016', `${tag} "typeVersion" must be number, got ${typeof node.typeVersion}`);

    if (
      !Array.isArray(node.position) ||
      node.position.length !== 2 ||
      typeof node.position[0] !== 'number' ||
      typeof node.position[1] !== 'number'
    ) {
      push('HIGH', 'E017', `${tag} "position" must be [x, y] number array`);
    }

    if (typeof node.parameters !== 'object' || node.parameters === null) {
      push('HIGH', 'E018', `${tag} missing "parameters" object`);
    }
  });

  // Layer 2: Referential integrity — connections
  const connections = wf.connections as Record<string, unknown>;
  Object.entries(connections ?? {}).forEach(([sourceName, sourceConn]) => {
    if (!nodeNames.has(sourceName)) {
      push('HIGH', 'E020', `connections["${sourceName}"] references non-existent node`);
      return;
    }
    if (typeof sourceConn !== 'object' || sourceConn === null) {
      push('HIGH', 'E021', `connections["${sourceName}"] must be object`);
      return;
    }
    Object.entries(sourceConn as Record<string, unknown>).forEach(([outputType, outputs]) => {
      if (!Array.isArray(outputs)) {
        push('HIGH', 'E022', `connections["${sourceName}"].${outputType} must be array`);
        return;
      }
      outputs.forEach((group, gi) => {
        if (!Array.isArray(group)) {
          push('HIGH', 'E023', `connections["${sourceName}"].${outputType}[${gi}] must be array`);
          return;
        }
        group.forEach((link: unknown, li: number) => {
          if (!link || typeof link !== 'object') {
            push('HIGH', 'E024', `connections["${sourceName}"].${outputType}[${gi}][${li}] must be object`);
            return;
          }
          const l = link as { node?: string; index?: unknown; type?: unknown };
          if (!l.node || !nodeNames.has(l.node)) {
            push('HIGH', 'E025', `connections["${sourceName}"] → "${l.node}" target not found`);
          }
          if (typeof l.index !== 'number') {
            push('MEDIUM', 'E026', `connections["${sourceName}"][${gi}][${li}] missing numeric "index"`);
          }
          if (typeof l.type !== 'string') {
            push('MEDIUM', 'E027', `connections["${sourceName}"][${gi}][${li}] missing "type"`);
          }
        });
      });
    });
  });

  // Orphan detection
  const referenced = new Set<string>();
  Object.values(connections ?? {}).forEach((src: unknown) => {
    if (typeof src !== 'object' || src === null) return;
    Object.values(src as Record<string, unknown>).forEach((outputs: unknown) => {
      if (!Array.isArray(outputs)) return;
      outputs.forEach((group: unknown) => {
        if (!Array.isArray(group)) return;
        group.forEach((link: unknown) => {
          if (link && typeof link === 'object') {
            const node = (link as { node?: string }).node;
            if (node) referenced.add(node);
          }
        });
      });
    });
  });

  const triggerLike = /trigger|webhook|schedule|cron|manual|start/i;
  nodes.forEach((node) => {
    if (node === null || typeof node !== 'object') return;
    const name = node.name as string | undefined;
    if (!name) return;
    if (!referenced.has(name) && !triggerLike.test(node.type ?? '')) {
      const outgoing = (connections?.[name] as Record<string, unknown> | undefined);
      if (!outgoing || Object.keys(outgoing).length === 0) {
        push('MEDIUM', 'E030', `node "${name}" is orphaned (no incoming or outgoing connections)`);
      }
    }
  });

  // Layer 3: Expression syntax — walk only string values
  let exprOpen = 0,
    exprClose = 0;
  const walkStrings = (v: unknown): void => {
    if (typeof v === 'string') {
      exprOpen += (v.match(/\{\{/g) ?? []).length;
      exprClose += (v.match(/\}\}/g) ?? []).length;
    } else if (Array.isArray(v)) v.forEach(walkStrings);
    else if (v && typeof v === 'object') Object.values(v).forEach(walkStrings);
  };
  walkStrings(workflow);
  if (exprOpen !== exprClose) {
    push('HIGH', 'E040', `expression braces unbalanced: ${exprOpen} "{{" vs ${exprClose} "}}"`);
  }

  // Layer 4: Secret leakage
  const raw = JSON.stringify(workflow);
  for (const pat of SECRET_PATTERNS) {
    const flags = pat.re.flags.includes('g') ? pat.re.flags : `${pat.re.flags}g`;
    const globalRe = new RegExp(pat.re.source, flags);
    let m: RegExpExecArray | null;
    while ((m = globalRe.exec(raw)) !== null) {
      push('CRITICAL', 'E050', `hardcoded ${pat.name} detected (${redactSecretSnippet(m[0])})`);
      if (m[0].length === 0) globalRe.lastIndex++;
    }
  }

  // Layer 6: Node parameter type check
  if (catalog?.nodes) {
    nodes.forEach((node, idx) => {
      if (node === null || typeof node !== 'object') return;
      const tag = `nodes[${idx}] "${node.name ?? '?'}" (${node.type ?? '?'})`;
      const schema: NodeSchema | undefined = catalog.nodes[node.type ?? ''];
      if (!schema) return;

      if (
        Array.isArray(schema.typeVersion) &&
        typeof node.typeVersion === 'number' &&
        !schema.typeVersion.includes(node.typeVersion)
      ) {
        push(
          'MEDIUM',
          'E060',
          `${tag} typeVersion ${node.typeVersion} not in catalog (known: ${schema.typeVersion.join(', ')})`,
        );
      } else if (
        Array.isArray(schema.typeVersion) &&
        schema.typeVersion.length > 0 &&
        typeof node.typeVersion === 'number'
      ) {
        // Warn (not fix) when an older-but-valid typeVersion is used. Bumping is
        // risky (params differ across versions) — surface it so /n8n-build can
        // pick the latest at generation time.
        const latest = Math.max(...schema.typeVersion);
        if (node.typeVersion < latest) {
          push('MEDIUM', 'E072', `${tag} typeVersion ${node.typeVersion} is outdated (latest: ${latest})`);
        }
      }

      const params = (node.parameters ?? {}) as Record<string, unknown>;

      Object.entries(schema.required ?? {}).forEach(([field, expectedType]) => {
        if (!(field in params)) {
          push('HIGH', 'E061', `${tag} missing required parameter "${field}" (expected ${expectedType})`);
          return;
        }
        const value = params[field];
        if (isExpression(value)) return;
        if (!checkType(value, expectedType)) {
          push(
            'HIGH',
            'E062',
            `${tag} parameter "${field}" expected ${expectedType}, got ${actualType(value)}`,
          );
        }
      });

      Object.entries(schema.optional ?? {}).forEach(([field, expectedType]) => {
        if (!(field in params)) return;
        const value = params[field];
        if (isExpression(value)) return;
        if (!checkType(value, expectedType)) {
          push(
            'MEDIUM',
            'E063',
            `${tag} parameter "${field}" expected ${expectedType}, got ${actualType(value)}`,
          );
        }
      });

      Object.entries(schema.enums ?? {}).forEach(([field, allowed]) => {
        if (!(field in params)) return;
        const value = params[field];
        if (isExpression(value)) return;
        if (typeof value === 'string' && !allowed.includes(value)) {
          push(
            'MEDIUM',
            'E064',
            `${tag} parameter "${field}" value "${value}" not in allowed: [${allowed.join(', ')}]`,
          );
        }
      });

      // conditionalRequired: field B is required only when field A matches
      // a specific value. Example for the Code node:
      //   conditionalRequired: {
      //     pythonCode: { when: { language: "python" }, type: "string" }
      //   }
      Object.entries(schema.conditionalRequired ?? {}).forEach(([field, rule]) => {
        const conditionMet = Object.entries(rule.when).every(([whenField, whenValue]) => {
          const actualValue = params[whenField];
          // Runtime expression: can't evaluate statically, so skip this rule
          if (isExpression(actualValue)) return false;
          return actualValue === whenValue;
        });
        if (!conditionMet) return;

        const conditionDescr = Object.entries(rule.when)
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join(', ');

        if (!(field in params)) {
          push(
            'HIGH',
            'E065',
            `${tag} missing conditionally required parameter "${field}" (required when ${conditionDescr})`,
          );
          return;
        }
        const value = params[field];
        if (isExpression(value)) return;
        if (!checkType(value, rule.type)) {
          push(
            'HIGH',
            'E066',
            `${tag} conditionally required "${field}" expected ${rule.type}, got ${actualType(value)} (when ${conditionDescr})`,
          );
        }
      });
    });
  }

  // Layer 7: Workflow settings hygiene — executions are invisible for debugging
  // when error/manual saving is off. n8n falls back to instance defaults when
  // unset, which are frequently "none" — surface it so the workflow is
  // observable. `n8nctl workflow normalize` injects sensible defaults.
  const settings = (wf.settings ?? {}) as Record<string, unknown>;
  const missingLog: string[] = [];
  if (!('saveDataErrorExecution' in settings)) missingLog.push('saveDataErrorExecution');
  if (!('saveManualExecutions' in settings)) missingLog.push('saveManualExecutions');
  if (missingLog.length > 0) {
    push(
      'MEDIUM',
      'E070',
      `workflow "settings" missing ${missingLog.join(', ')} — executions may not be logged for debugging ` +
        `(run \`n8nctl workflow normalize\`)`,
    );
  }

  // Severity policy profiles. `strict: true` is kept as an alias of the
  // 'strict' profile for backward compatibility.
  //   dev    → only CRITICAL blocks (fast local iteration)
  //   ci     → CRITICAL + HIGH block (default; pre-0.5.0 behavior)
  //   strict → CRITICAL + HIGH + MEDIUM block
  const profile = options.profile ?? (options.strict ? 'strict' : 'ci');
  const blocking = issues.some((i) => {
    if (i.severity === 'CRITICAL') return true;
    if (profile === 'dev') return false;
    if (i.severity === 'HIGH') return true;
    return profile === 'strict' && i.severity === 'MEDIUM';
  });

  return { valid: !blocking, issues, nodeCount: nodes.length };
}

/** UUID format (any version) — n8n generates UUID node ids. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isExpression(value: unknown): boolean {
  return typeof value === 'string' && /^=/.test(value);
}

function checkType(value: unknown, expected: ParamType): boolean {
  if (expected === 'any') return true;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object')
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  return typeof value === expected;
}

function actualType(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}
