import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { sql } from 'kysely';
import { db } from '../db/pools';
import { CodeNodeEmit, CodeNodeData } from './CodeNodeEmit';
import { CodeParent } from './CodeNodeStep';
import { McpEndpoint } from '../Services/McpEndpoint';

/**
 * Runs one code node server-side: backend/scripts/code_node_run.mjs, the harness in Pyodide (as in the editor) under
 * a short-lived Node with its permission model on (no fs write, no child process, fs read of the launcher, harness,
 * Pyodide and input files only), started with no backend variable in its environment. The node reaches the user's MCP
 * servers it checked, with their stored headers (held by the launcher's MCP worker, never by Python). Switched off
 * with CODE_NODES_SERVER_SIDE=0. Node is code_nodes.node (CODE_NODE_NODE), 22.13 or later; never python3.
 * Mirrors backend/src/AgentTeam/Services/CodeNodeExecutor.php.
 */
const SCRIPTS_DIR = path.resolve(__dirname, '../../../backend/scripts');
/** The launcher and its MCP worker, read by Node from SCRIPTS_DIR (code_node_run.mjs nodeFlags). */
const SCRIPTS = ['code_node_run.mjs', 'code_node_mcp_worker.mjs'];
const HARNESS_DIR = path.resolve(__dirname, '../../../frontend/assets/py');
const PYODIDE_DIR = path.resolve(__dirname, '../../../frontend/vendor/pyodide/v0.27.7');
/** The only variables the launcher gets: what Node itself needs to start. */
const CHILD_ENV = ['PATH', 'SYSTEMROOT'];
/** code_node_run.mjs OLD_NODE_ERROR: Node missing, or older than 22.13 (it then rejects --permission). */
export const OLD_NODE_ERROR = 'code nodes on this server need Node.js 22.13 or later (set CODE_NODE_NODE to its path)';
/** Extra seconds beyond the node's own timeout before the process is killed. */
const KILL_GRACE_S = 5;
/**
 * Seconds allowed for Node and Pyodide to start (3-4 s measured, more on a cold disk or a busy host): the node's own
 * timeout starts once Pyodide has loaded, the kill clock at spawn.
 */
const PYODIDE_START_S = 20;

export interface CodeNodeResult {
  ok: boolean;
  route?: string;
  output_text?: string;
  error?: string;
  stdout?: string;
  tool_calls?: Array<{ server: string; tool: string; ok: boolean; ms: number }>;
  [k: string]: any;
}

export class CodeNodeExecutor {
  constructor(private config: Record<string, any> = {}) {}

  /** PHP config code_nodes.server_side (ai_config: CODE_NODES_SERVER_SIDE, default on). */
  static enabled(config: Record<string, any> = {}): boolean {
    const set = config?.code_nodes?.server_side;
    if (set !== undefined && set !== null) return Boolean(set);
    return (process.env.CODE_NODES_SERVER_SIDE ?? '1') !== '0';
  }

  private static readonly REF_PREFIX = 'node-output:/';

  /**
   * The absolute path of a `node-output:/<run>/<name>` file ref under the run folder; null for any other ref and for
   * a path that leaves the folder (a `..` segment, or an absolute path after the prefix). A guard on the run
   * folder's own layout, not a sandbox.
   */
  static resolveFileRef(ref: string, runFolder: string): string | null {
    if (!ref.startsWith(CodeNodeExecutor.REF_PREFIX)) return null;
    const rest = ref.slice(CodeNodeExecutor.REF_PREFIX.length);
    // A backslash or NUL is refused too: Windows takes a backslash as a separator, and NUL cuts a path short.
    if (rest === '' || rest.startsWith('/') || /[\\\0]/.test(rest) || rest.split('/').includes('..')) {
      return null;
    }
    return runFolder.replace(/\/+$/, '') + '/' + rest;
  }

  /**
   * The run's own folder, which the backend owns: <temp>/synergyai-runs/<run id> (a random id per run; PHP:
   * sys_get_temp_dir()). The workflow's output_folder is not used: the user sets it, and it names a folder of their
   * output storage, not a server path, so a ref under it could reach any server file (`node-output:/.env`).
   */
  static runFolder(runId: string): string {
    return os.tmpdir() + '/synergyai-runs/' + runId;
  }

  /**
   * parents with each file's `path` set here alone: any `path` a file already carries is dropped (an upstream node
   * chose it), and a file whose ref resolves to an existing file under runFolder gets that file's real path. A link
   * that leads out of the folder gives no path. With no run folder, every path is dropped. The ref stays.
   */
  static withFilePaths(parents: CodeParent[], runFolder: string | null): CodeParent[] {
    const realOf = (p: string): string | null => {
      try {
        return fs.realpathSync(p);
      } catch {
        return null;
      }
    };
    const root = runFolder !== null ? realOf(runFolder) : null;
    return parents.map((p) => {
      if (p === null || typeof p !== 'object' || !Array.isArray(p.files)) return p;
      const files = p.files.map((f: any) => {
        if (f === null || typeof f !== 'object' || Array.isArray(f)) return f;
        const { path: _dropped, ...rest } = f;
        const resolved = root !== null && runFolder !== null && typeof f.ref === 'string'
          ? CodeNodeExecutor.resolveFileRef(f.ref, runFolder) : null;
        const real = resolved !== null ? realOf(resolved) : null;
        return real !== null && real.startsWith(root + '/') && fs.statSync(real).isFile() ? { ...rest, path: real } : rest;
      });
      return { ...p, files };
    });
  }

  async run(
    node: any,
    edges: any[],
    nodeIds: Array<string | number>,
    userId: string,
    parents: CodeParent[],
    userPrompt: string,
    runFolder: string | null = null
  ): Promise<{ data: CodeNodeData; result: CodeNodeResult }> {
    parents = CodeNodeExecutor.withFilePaths(parents, runFolder);
    const servers = await this.servers(userId);
    const slugToUrl: Record<string, string> = {};
    for (const [slug, s] of Object.entries(servers)) slugToUrl[slug] = s.url;
    const data = CodeNodeEmit.nodeData(node, edges, slugToUrl, nodeIds);
    const cfgArgs = node?.config?.args;
    // PHP array_intersect_key: the node's ticked servers, in the servers' order.
    const picked: Record<string, any> = {};
    for (const [slug, s] of Object.entries(servers)) if (data.mcp_servers.includes(slug)) picked[slug] = s;
    const request = {
      source: data.source, exits: data.exits, timeout_s: data.timeout_s,
      parents, user_prompt: userPrompt, name: data.display,
      // (object) in PHP: a list becomes {"0": ...}, an empty one {}.
      args: cfgArgs !== null && typeof cfgArgs === 'object' ? { ...cfgArgs } : {},
      arg_decls: data.arg_decls,
      servers: picked,
    };
    return { data, result: await this.spawn(request, data.timeout_s + KILL_GRACE_S + PYODIDE_START_S) };
  }

  /** slug => {url, headers}: enabled global servers plus the user's own; the user's row wins a name clash. */
  async servers(userId: string): Promise<Record<string, { url: string; headers: Record<string, any> }>> {
    const rows = (
      await sql<any>`SELECT name, url, headers, user_id FROM mcp_servers WHERE enabled = 1 AND (user_id IS NULL OR user_id = ${userId})`.execute(db)
    ).rows;
    // Globals first, own overwrite (a stable sort keeps the DB order within each group).
    const ordered = [...rows].sort((a, b) => Number(b.user_id === null) - Number(a.user_id === null));
    const out: Record<string, { url: string; headers: Record<string, any> }> = {};
    for (const r of ordered) {
      let headers: any = {};
      if (typeof r.headers === 'string') {
        try {
          headers = JSON.parse(r.headers) || {};
        } catch {
          headers = {};
        }
      } else if (r.headers !== null && typeof r.headers === 'object') {
        headers = r.headers; // mysql2 already decoded a JSON column
      }
      out[CodeNodeEmit.slug(String(r.name))] = { url: McpEndpoint.internal(String(r.url)), headers: { ...headers } };
    }
    return out;
  }

  /** The real path of p (macOS /tmp -> /private/tmp); p resolved when it does not exist. */
  private static real(p: string): string {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  }

  /**
   * The node flags for one launch, exactly as code_node_run.mjs nodeFlags() builds them: permission mode, a worker
   * (the MCP worker), no code generation from strings, and read access only to the two scripts, the harness
   * folder, the Pyodide folder (real paths) and each input file as given and by its real path (Node checks the path
   * string it is given). Never fs write, never child process.
   */
  static nodeFlags(scriptDir: string, harnessDir: string, pyodideDir: string, inputPaths: string[]): string[] {
    const paths = [
      ...SCRIPTS.map((s) => path.join(CodeNodeExecutor.real(scriptDir), s)),
      CodeNodeExecutor.real(harnessDir), CodeNodeExecutor.real(pyodideDir),
      ...inputPaths.flatMap((p) => {
        const abs = path.resolve(p);
        return [abs, CodeNodeExecutor.real(abs)];
      }),
    ];
    return ['--permission', '--allow-worker', '--disallow-code-generation-from-strings',
      ...[...new Set(paths)].map((p) => `--allow-fs-read=${p}`)];
  }

  /** The host path of every parent file the launcher stages (code_node_run.mjs stageFiles: a string `path`). */
  private static inputPaths(parents: any[]): string[] {
    const out: string[] = [];
    for (const p of parents ?? []) {
      for (const f of Array.isArray(p?.files) ? p.files : []) {
        if (f !== null && typeof f === 'object' && typeof f.path === 'string') out.push(f.path);
      }
    }
    return out;
  }

  private spawn(request: Record<string, any>, killAfterS: number): Promise<CodeNodeResult> {
    const node = String(this.config?.code_nodes?.node ?? process.env.CODE_NODE_NODE ?? 'node');
    const real = (p: string) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return null;
      }
    };
    const scripts = real(SCRIPTS_DIR);
    const harness = real(HARNESS_DIR);
    const pyodide = real(PYODIDE_DIR);
    if (scripts === null || !fs.existsSync(path.join(scripts, SCRIPTS[0])) || harness === null
      || pyodide === null || !fs.existsSync(path.join(pyodide, 'pyodide.mjs'))) {
      throw new Error('code node runner files are missing (backend/scripts/code_node_run.mjs, frontend/assets/py, '
        + 'frontend/vendor/pyodide/v0.27.7: run scripts/vendor-pyodide.sh)');
    }
    const errorResult = (error: string): CodeNodeResult => ({ ok: false, error, stdout: '', tool_calls: [] });
    const flags = CodeNodeExecutor.nodeFlags(scripts, harness, pyodide, CodeNodeExecutor.inputPaths(request.parents));
    // Node splits --allow-fs-read on commas: such a path cannot be allowed as one file.
    const comma = flags.find((f) => f.includes(','));
    if (comma !== undefined) {
      const p = comma.slice('--allow-fs-read='.length);
      return Promise.resolve(errorResult(`code node cannot read ${p}: a file path with a comma is not supported on the server`));
    }
    const env: Record<string, string> = {};
    for (const k of CHILD_ENV) if (process.env[k] !== undefined) env[k] = process.env[k] as string;
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let killed = false;
      let settled = false;
      const done = (r: CodeNodeResult) => {
        if (!settled) {
          settled = true;
          resolve(r);
        }
      };
      let child;
      try {
        child = spawn(node, [...flags, path.join(scripts, SCRIPTS[0]), harness, pyodide], { stdio: ['pipe', 'pipe', 'pipe'], env });
      } catch {
        done(errorResult(OLD_NODE_ERROR));
        return;
      }
      const timer = setTimeout(() => {
        killed = true;
        child.kill('SIGKILL');
      }, killAfterS * 1000);
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      // A child that died early closes the pipe: not an error here, the empty stdout reports it.
      child.stdin.on('error', () => {});
      // The binary did not start (missing, not executable): the Node message, as PHP's failed proc_open.
      child.on('error', () => {
        clearTimeout(timer);
        done(errorResult(OLD_NODE_ERROR));
      });
      child.on('close', (code: number | null) => {
        clearTimeout(timer);
        if (killed) {
          done(errorResult(`code node timed out after ${killAfterS}s (process killed)`));
          return;
        }
        let result: any = null;
        try {
          result = JSON.parse(stdout);
        } catch {
          result = null;
        }
        if (result === null || typeof result !== 'object') {
          // Node before 22.13 stops at the flags ("bad option: --permission") before the launcher runs.
          if (stderr.includes('bad option')) {
            done(errorResult(OLD_NODE_ERROR));
            return;
          }
          // stderr always carries Node's SecurityWarning about --allow-worker: it is only read when there is no result.
          done(errorResult('code node runner failed: ' + (stderr.trim() || stdout.trim() || `exit code ${code}`)));
          return;
        }
        done(result);
      });
      child.stdin.end(JSON.stringify(request));
    });
  }
}
