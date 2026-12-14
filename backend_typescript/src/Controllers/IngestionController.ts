import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { Request, Response } from 'express';
import { sql } from 'kysely';
import { db } from '../db/pools';
import { Ctx, ControllerResult, buildCtx } from '../Support/Http';
import { WorkflowRepository, phpIntval, phpEmpty } from '../AgentTeam/WorkflowRepository';
import { IngestionCompiler } from '../AgentTeam/IngestionCompiler';
import { VectorMcpStore } from '../AgentTeam/VectorMcpStore';
import { CopilotAccess } from '../Services/CopilotAccess';
import { IngestionLoader, LoaderDescriptor } from '../AgentTeam/IngestionLoader';
import { IngestionSplitter } from '../AgentTeam/IngestionSplitter';
import { MCPToolsLoader } from '../Services/MCPToolsLoader';
import { McpEndpoint } from '../Services/McpEndpoint';

/**
 * Shared parallel-run state. PHP persists this to /tmp files + a flock cursor
 * because each PHP request is a separate prefork process; the TS backend is a
 * SINGLE Node process, so the run record + claim cursor live in this
 * module-level Map (same call the SkillToolBridge/GraphWorkflowRunner port made).
 * `cursor++` is atomic across concurrent run-worker requests because Node is
 * single-threaded, so no lock is needed to mirror PHP's flock claim.
 */
interface RunState {
  config: Record<string, any>;
  descriptors: LoaderDescriptor[];
  cursor: number;
  /** ms creation stamp for the 2h TTL sweep (mirrors PHP filemtime housekeeping). */
  createdAt: number;
}
const ingestionRuns = new Map<string, RunState>();

/** PHP trim() charset. */
const PHP_WS = ' \t\n\r\0\x0B';
function phpTrim(v: any): string {
  const s = v === undefined || v === null ? '' : String(v);
  let start = 0;
  let end = s.length;
  while (start < end && PHP_WS.indexOf(s[start]) !== -1) start++;
  while (end > start && PHP_WS.indexOf(s[end - 1]) !== -1) end--;
  return s.slice(start, end);
}

/** PHP (string) cast (bool true->'1', false->'', else String). */
function phpStrval(v: any): string {
  if (v === true) return '1';
  if (v === false) return '';
  if (v === null || v === undefined) return '';
  return String(v);
}

/** PHP is_scalar(): int/float/string/bool. */
function isScalar(v: any): boolean {
  const t = typeof v;
  return t === 'string' || t === 'number' || t === 'boolean';
}

/** PHP mb_strlen(..,'UTF-8'): code-point count. */
function cpLen(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** PHP mb_substr($s, 0, $len) by code points. */
function cpSubstr(s: string, len: number): string {
  return Array.from(s).slice(0, len).join('');
}

/**
 * Mirrors src/AgentTeam/Controllers/IngestionController.php — `compile`, `nodeCode`, `saveScript`,
 * `storeFind`, the per-node interpreters (`loaderText`, `splitterChunks`, `storeChunks`), the SSE
 * run endpoints (`runStream`, `runStart`, `runWorker`), plus the JSON-RPC MCP session client and
 * `buildLoaderClosures`. `runStream` is a RAW Express handler (same pattern as
 * WorkflowController.runStream): it owns the SSE headers/frames and the `data: [DONE]` sentinel.
 */
export class IngestionController {
  private workflowRepository = new WorkflowRepository();

  /** PHP `(array)($x ?? [])` for a json body field (object passes through, else {}). */
  private asArr(v: any): Record<string, any> {
    return v !== null && typeof v === 'object' ? v : {};
  }

  /** Whether userId chose GitHub Copilot: it has no embeddings, so the vector store is refused (NO_EMBEDDINGS). */
  private copilotUser(userId: unknown): Promise<boolean> {
    return CopilotAccess.isRouted(CopilotAccess.userId(userId));
  }

  private static noEmbeddings(): ControllerResult {
    return { success: false, error: CopilotAccess.NO_EMBEDDINGS, code: 'COPILOT_NO_EMBEDDINGS', status_code: 403 };
  }

  /** POST /api/v1/workflows/{id}/ingestion/compile */
  async compile(ctx: Ctx): Promise<ControllerResult> {
    const userId = Number(ctx.user_id ?? 0);
    const workflowId = phpIntval(ctx.params?.id ?? 0);

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (!phpEmpty((ctx.body ?? {}).vectorstore) && (await this.copilotUser(userId))) {
      return IngestionController.noEmbeddings(); // the compiled program embeds: Copilot has no embeddings
    }
    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }
    if (!(await this.workflowRepository.canUserAccess(userId, workflowId))) {
      return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
    }

    const body: any = ctx.body ?? {};
    const loader = this.asArr(body.loader ?? []);
    const splitter = this.asArr(body.splitter ?? []);
    const store = this.asArr(body.vectorstore ?? []);

    // Resolve runtime URLs: langfs (from the loader's storage MCP) and mcp_qrant (from store:"mcp:<id>").
    const context: Record<string, any> = {};
    if (!phpEmpty(loader.storage_mcp_url)) {
      context.langfs_url = String(loader.storage_mcp_url);
    }
    const m = String(store.store ?? '').match(/^mcp:(\d+)$/);
    if (m) {
      const row = (
        await sql<any>`SELECT url FROM mcp_servers WHERE id = ${phpIntval(m[1])} AND enabled = 1`.execute(db)
      ).rows[0];
      if (row) {
        context.mcpqrant_url = String(row.url);
      }
    }

    try {
      const r = IngestionCompiler.compileScript(loader, splitter, store, context);

      // gpt/langchain_runner (3 levels up from src/Controllers), matching PHP dirname(__DIR__,4)=gpt
      // and saveScript's repoRoot. Was ../../../.. (htdocs) — an off-by-one.
      const filePath = path.resolve(__dirname, '../../../langchain_runner', path.basename(r.filename));
      let written = true;
      try {
        fs.writeFileSync(filePath, r.code);
      } catch {
        written = false;
      }

      return {
        success: true,
        data: {
          filename: r.filename,
          path: written ? filePath : null,
          written,
          code: r.code,
        },
        status_code: 200,
      };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 400 };
    }
  }

  /**
   * POST /api/v1/workflows/{id}/ingestion/node-code
   * Compile the Python chunk for a SINGLE node (or the cumulative view of ordered
   * stages) from the config the frontend sends.
   */
  async nodeCode(ctx: Ctx): Promise<ControllerResult> {
    const userId = Number(ctx.user_id ?? 0);
    const workflowId = phpIntval(ctx.params?.id ?? 0);

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }
    if (!(await this.workflowRepository.canUserAccess(userId, workflowId))) {
      return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
    }

    const body: any = ctx.body ?? {};
    const stages = body.stages ?? null;

    try {
      let view: { input: string; generated: string; output: string };
      let nodeType: string;
      if (stages !== null && typeof stages === 'object' && !phpEmpty(stages)) {
        // Ordered pipeline stages (start … target) → cumulative view.
        const stagesArr: any[] = Array.isArray(stages) ? stages : Object.values(stages);
        view = IngestionCompiler.compileView(stagesArr);
        const last = stagesArr[stagesArr.length - 1] ?? {};
        nodeType = String(last?.node_type ?? last?.type ?? 'loader');
      } else {
        // Single node fallback.
        nodeType = String(body.node_type ?? 'loader');
        view = IngestionCompiler.compileNodeView(nodeType, this.asArr(body.config ?? []));
      }
      return {
        success: true,
        data: { node: nodeType, ...view },
        status_code: 200,
      };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 400 };
    }
  }

  /**
   * POST /api/v1/workflows/{id}/ingestion/save-script
   * Store an already-compiled ingestion script to a chosen location (default:
   * the langchain_runner/ Python env). Body: { code, dest?, filename? }.
   */
  async saveScript(ctx: Ctx): Promise<ControllerResult> {
    const userId = Number(ctx.user_id ?? 0);
    const workflowId = phpIntval(ctx.params?.id ?? 0);
    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (!workflowId || !(await this.workflowRepository.canUserAccess(userId, workflowId))) {
      return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
    }

    const body: any = ctx.body ?? {};
    const code = phpStrval(body.code ?? '');
    const dest = phpTrim(body.dest ?? '');
    let filename = path.posix.basename(phpTrim(body.filename ?? ''));
    if (code === '') {
      return { success: false, error: 'Nothing to save (empty script).', status_code: 400 };
    }
    if (filename === '') {
      filename = 'ingestion_pipeline.py';
    }
    if (!filename.endsWith('.py')) {
      filename += '.py';
    }

    // PHP dirname(__DIR__, 4) from src/AgentTeam/Controllers = the gpt repo root.
    // Here from src/Controllers the gpt repo root is three levels up.
    const repoRoot = path.resolve(__dirname, '../../..');
    const defaultDir = repoRoot + '/langchain_runner';

    // Resolve the destination directory.
    let dir: string;
    if (dest === '') {
      dir = defaultDir;
    } else if (dest.endsWith('.py')) {
      dir = path.posix.dirname(dest);
      filename = path.posix.basename(dest);
    } else if (dest[0] === '/' || dest[0] === '~') {
      dir = dest.startsWith('~') ? (process.env.HOME ?? '') + dest.substring(1) : dest;
    } else {
      dir = repoRoot + '/' + dest;
    }
    dir = dir.replace(/\/+$/, '');

    if (!this.isDir(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o775 });
      } catch {
        /* fall through to the re-check */
      }
      if (!this.isDir(dir)) {
        return { success: false, error: `Could not create directory: ${dir}`, status_code: 400 };
      }
    }
    const filePath = dir + '/' + filename;
    try {
      fs.writeFileSync(filePath, code);
    } catch {
      return { success: false, error: `Could not write to: ${filePath}`, status_code: 400 };
    }
    return { success: true, data: { path: filePath, default_dir: defaultDir }, status_code: 200 };
  }

  /** PHP is_dir(). */
  private isDir(p: string): boolean {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * POST /api/v1/workflows/{id}/ingestion/loader-text
   *
   * The LOADER node's interpreter (first node of the interpreter, built
   * node-by-node): enumerate the source (single file, or a folder walked
   * recursively) through the langfs MCP and transform each file into TEXT —
   * the content shown in the loader's Output tab and, later, fed to the
   * splitter. Body: { config: { provider, path, is_dir, types[],
   * storage_mcp_id, storage_mcp_url, ufskey }, cursor }.
   */
  async loaderText(ctx: Ctx): Promise<ControllerResult> {
    const userId = Number(ctx.user_id ?? 0);
    const workflowId = phpIntval(ctx.params?.id ?? 0);

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }
    if (!(await this.workflowRepository.canUserAccess(userId, workflowId))) {
      return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
    }

    const body: any = ctx.body ?? {};
    const cfg = this.asArr(body.config ?? []);
    const cursor = Math.max(0, phpIntval(body.cursor ?? 0));
    // PHP `(string)(... ?? 'local') ?: 'local'` — `?:` treats '' AND '0' as falsy.
    const providerRaw = phpStrval(cfg.provider ?? 'local');
    const provider = providerRaw === '' || providerRaw === '0' ? 'local' : providerRaw;
    const srcPath = phpTrim(cfg.path ?? '');
    const isDir = !phpEmpty(cfg.is_dir);
    const types = (Array.isArray(cfg.types) ? cfg.types : Object.values(cfg.types ?? {})).filter(
      (t: any) => typeof t === 'string'
    ) as string[];

    if (srcPath === '') {
      return { success: false, error: 'Choose a file or folder in the loader first.', status_code: 400 };
    }

    const [listFiles, readFile] = this.buildLoaderClosures(userId, phpStrval(cfg.storage_mcp_id ?? ''));

    try {
      // One round = one file's text (the store clocks the loop; here the
      // Output tab's stepper supplies the cursor).
      const round: Record<string, any> = await IngestionLoader.readRound(
        listFiles,
        readFile,
        provider,
        srcPath,
        types,
        isDir,
        cursor
      );
      const cur = round.current;
      if (cur === null) {
        round.logs = [
          '[loader] ' + (round.count === 0 ? 'no matching files (check Source + File types)' : 'done — ' + round.count + ' file(s)'),
        ];
      } else if (cur.error !== undefined) {
        round.logs = [`[loader] ${cur.source}: ERROR — ${cur.error}`];
      } else {
        round.logs = ['[loader] file ' + (round.cursor + 1) + `/${round.count}: ${cur.source} → ${cur.type}, ${cur.chars} chars`];
      }
      return { success: true, data: round, status_code: 200 };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 400 };
    }
  }

  /**
   * POST /api/v1/workflows/{id}/ingestion/splitter-chunks
   *
   * The SPLITTER node's interpreter: read one file's text from the upstream
   * loader (round `cursor`), then chunk it with the recursive splitter — the
   * chunks shown in the splitter's Output tab and, later, fed to the store.
   * Body: { loader: {...loader config...}, splitter: { chunk_size, overlap },
   * cursor }.
   */
  async splitterChunks(ctx: Ctx): Promise<ControllerResult> {
    const userId = Number(ctx.user_id ?? 0);
    const workflowId = phpIntval(ctx.params?.id ?? 0);

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }
    if (!(await this.workflowRepository.canUserAccess(userId, workflowId))) {
      return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
    }

    const body: any = ctx.body ?? {};
    const loaderCfg = this.asArr(body.loader ?? []);
    const splitterCfg = this.asArr(body.splitter ?? []);
    const cursor = Math.max(0, phpIntval(body.cursor ?? 0));

    const providerRaw = phpStrval(loaderCfg.provider ?? 'local');
    const provider = providerRaw === '' || providerRaw === '0' ? 'local' : providerRaw;
    const srcPath = phpTrim(loaderCfg.path ?? '');
    const isDir = !phpEmpty(loaderCfg.is_dir);
    const types = (Array.isArray(loaderCfg.types) ? loaderCfg.types : Object.values(loaderCfg.types ?? {})).filter(
      (t: any) => typeof t === 'string'
    ) as string[];
    const chunkSize = Math.max(1, phpIntval(splitterCfg.chunk_size ?? 1000));
    const overlap = Math.max(0, phpIntval(splitterCfg.overlap ?? 150));

    if (srcPath === '') {
      return {
        success: false,
        error: 'The upstream loader has no Source set — pick a file or folder first.',
        status_code: 400,
      };
    }

    const [listFiles, readFile] = this.buildLoaderClosures(userId, phpStrval(loaderCfg.storage_mcp_id ?? ''));

    try {
      // Full text for this file (no display clipping — the splitter needs
      // the whole document), then chunk it.
      const round = await IngestionLoader.readRound(
        listFiles,
        readFile,
        provider,
        srcPath,
        types,
        isDir,
        cursor,
        5_000_000
      );
      const cur = round.current;
      const out: Record<string, any> = {
        count: round.count,
        cursor: round.cursor,
        sources: round.sources,
        current: null,
      };
      const logs: string[] = [];
      if (cur === null) {
        logs.push('[splitter] ' + (round.count === 0 ? 'no files to chunk' : 'done'));
      } else if (cur.error !== undefined) {
        out.current = { source: cur.source, type: cur.type ?? null, error: cur.error };
        logs.push(`[loader] ${cur.source}: ERROR — ${cur.error}`);
      } else {
        logs.push('[loader] file ' + (round.cursor + 1) + `/${round.count}: ${cur.source} → ${cur.type}, ` + cpLen(cur.text) + ' chars');
        const chunks = IngestionSplitter.recursiveSplit(cur.text, chunkSize, overlap);
        // Cap what we ship to the Output panel (full count kept).
        const maxChunks = 200;
        const maxLen = 2000;
        const shown = chunks.slice(0, maxChunks).map((c: string) => {
          const len = cpLen(c);
          return { chars: len, text: len > maxLen ? cpSubstr(c, maxLen) : c, clipped: len > maxLen };
        });
        out.current = {
          source: cur.source,
          type: cur.type,
          chunk_count: chunks.length,
          chunks: shown,
          truncated: chunks.length > maxChunks,
        };
        logs.push(`[splitter] ${cur.source}: ` + chunks.length + ` chunk(s) (size=${chunkSize}, overlap=${overlap})`);
      }
      out.logs = logs;
      return { success: true, data: out, status_code: 200 };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 400 };
    }
  }

  /**
   * POST /api/v1/workflows/{id}/ingestion/store-chunks
   *
   * The STORE node's interpreter (terminal node): loader round → split →
   * write each chunk to the chosen vector-DB MCP (store/find contract).
   * WRITES. Body: { loader, splitter, vectorstore: { store:"mcp:<id>",
   * collection, provider, connection, embedding }, cursor }.
   */
  async storeChunks(ctx: Ctx): Promise<ControllerResult> {
    const userId = Number(ctx.user_id ?? 0);
    const workflowId = phpIntval(ctx.params?.id ?? 0);

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (await this.copilotUser(userId)) return IngestionController.noEmbeddings();
    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }
    if (!(await this.workflowRepository.canUserAccess(userId, workflowId))) {
      return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
    }

    const body: any = ctx.body ?? {};
    const loaderCfg = this.asArr(body.loader ?? []);
    const splitterCfg = this.asArr(body.splitter ?? []);
    const storeCfg = this.asArr(body.vectorstore ?? []);
    const cursor = Math.max(0, phpIntval(body.cursor ?? 0));

    const providerRaw = phpStrval(loaderCfg.provider ?? 'local');
    const provider = providerRaw === '' || providerRaw === '0' ? 'local' : providerRaw;
    const srcPath = phpTrim(loaderCfg.path ?? '');
    const isDir = !phpEmpty(loaderCfg.is_dir);
    const types = (Array.isArray(loaderCfg.types) ? loaderCfg.types : Object.values(loaderCfg.types ?? {})).filter(
      (t: any) => typeof t === 'string'
    ) as string[];
    const chunkSize = Math.max(1, phpIntval(splitterCfg.chunk_size ?? 1000));
    const overlap = Math.max(0, phpIntval(splitterCfg.overlap ?? 150));
    const collection = phpTrim(storeCfg.collection ?? '');
    const vsProvider = phpTrim(storeCfg.provider ?? '');
    const connection = this.asArr(storeCfg.connection ?? []);
    const embedding = phpTrim(storeCfg.embedding ?? '');

    if (srcPath === '') {
      return { success: false, error: 'The upstream loader has no Source set.', status_code: 400 };
    }
    const m = String(storeCfg.store ?? '').match(/^mcp:(\d+)$/);
    if (!m) {
      return { success: false, error: 'Pick a vector-DB MCP server in the store node.', status_code: 400 };
    }
    const serverId = phpIntval(m[1]);
    // headers is a MySQL json column; CAST AS CHAR to get the raw json string
    // (mcpBaseHeaders json-parses it, mirroring PHP), not the auto-parsed object.
    const srv = (
      await sql<any>`SELECT url, CAST(headers AS CHAR) AS headers FROM mcp_servers WHERE id = ${serverId} AND enabled = 1`.execute(
        db
      )
    ).rows[0];
    if (!srv) {
      return { success: false, error: `Vector MCP server #${serverId} not found or disabled.`, status_code: 400 };
    }
    if (collection === '') {
      return { success: false, error: 'Set a collection name in the store node.', status_code: 400 };
    }

    const [listFiles, readFile] = this.buildLoaderClosures(userId, phpStrval(loaderCfg.storage_mcp_id ?? ''));
    try {
      const round = await IngestionLoader.readRound(
        listFiles,
        readFile,
        provider,
        srcPath,
        types,
        isDir,
        cursor,
        5_000_000
      );
      const out: Record<string, any> = {
        count: round.count,
        cursor: round.cursor,
        sources: round.sources,
        current: null,
      };
      const cur = round.current;
      const logs: string[] = [];
      if (cur === null) {
        logs.push('[store] ' + (round.count === 0 ? 'no files to store' : 'done'));
      } else if (cur.error !== undefined) {
        out.current = { source: cur.source, type: cur.type ?? null, error: cur.error };
        logs.push(`[loader] ${cur.source}: ERROR — ${cur.error}`);
      } else {
        logs.push('[loader] file ' + (round.cursor + 1) + `/${round.count}: ${cur.source} → ${cur.type}, ` + cpLen(cur.text) + ' chars');
        const chunks = IngestionSplitter.recursiveSplit(cur.text, chunkSize, overlap);
        logs.push(`[splitter] ${cur.source}: ` + chunks.length + ` chunk(s) (size=${chunkSize}, overlap=${overlap})`);
        // One session for this file's chunk writes.
        const sess = await this.openMcpSession(String(srv.url), this.mcpBaseHeaders(srv.headers ?? null));
        if (!phpEmpty(sess.error)) {
          throw new Error('Vector store connection failed: ' + (sess.message ?? 'session error'));
        }
        const sessHeaders = sess.headers!;
        const vs = new VectorMcpStore((_sid: number, tool: string, args: any) =>
          this.callMcpTool(String(srv.url), sessHeaders, tool, args),
          await this.copilotUser(userId)
        );
        const r = await vs.store(serverId, chunks, {
          provider: vsProvider,
          connection,
          collection: collection !== '' ? collection : null,
          embedding: embedding !== '' ? embedding : null,
          metadata: { source: cur.source },
        });
        out.current = {
          source: cur.source,
          type: cur.type,
          chunk_count: chunks.length,
          stored: r.stored,
          collection: r.collection,
        };
        const coll = r.collection ?? '(server default)';
        logs.push(
          `[store] ${cur.source}: wrote ${r.stored} chunk(s)` +
            (r.errors ? ` (${r.errors} failed)` : '') +
            ` → collection "${coll}" on mcp:${serverId}`
        );
      }
      out.logs = logs;
      return { success: true, data: out, status_code: 200 };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 400 };
    }
  }

  /**
   * POST /api/v1/workflows/{id}/ingestion/run-stream  (SSE)
   *
   * The CLOSED event loop, server-side: enumerate the source ONCE (the loader
   * as a stateful iterator), then loop loader→split→store per file — the loop
   * continuation IS the store clocking the loader (one file fully to the end
   * before the next; true backpressure, no browser cursor, no re-enumeration).
   * Streams per-file progress / logs / node-glow as SSE events so the UI stays
   * live. Body: { loader, splitter?, vectorstore? }.
   *
   * Raw Express handler (same pattern as WorkflowController.runStream): owns the
   * SSE headers, writes each event as `data: <json>\n\n`, and terminates with
   * `data: [DONE]\n\n`. Validation failures are emitted as SSE {type:'error'}
   * frames (NOT HTTP status codes), exactly as PHP does after headers are sent.
   */
  async runStream(req: Request, res: Response): Promise<void> {
    const ctx = buildCtx(req);

    // SSE headers (mirror PHP runStream).
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') (res as any).flushHeaders();

    const sse = (event: Record<string, any>) => {
      if (!res.writableEnded) res.write('data: ' + JSON.stringify(event) + '\n\n');
    };
    const done = () => {
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
    };
    // PHP connection_aborted(): Node signals a client disconnect via 'close'.
    let aborted = false;
    res.on('close', () => {
      aborted = true;
    });

    try {
      const userId = Number(ctx.user_id ?? 0);
      const workflowId = phpIntval(ctx.params?.id ?? 0);
      if (!userId) {
        sse({ type: 'error', error: 'Authentication required' });
        done();
        return;
      }
      if (!workflowId || !(await this.workflowRepository.canUserAccess(userId, workflowId))) {
        sse({ type: 'error', error: 'Workflow not found or access denied' });
        done();
        return;
      }

      const body: any = ctx.body ?? {};
      const loaderCfg = this.asArr(body.loader ?? []);
      // PHP isset() — false when the key is absent OR the value is null.
      const hasSplitter = body.splitter !== undefined && body.splitter !== null;
      const hasStore = body.vectorstore !== undefined && body.vectorstore !== null;
      if (hasStore && (await this.copilotUser(userId))) {
        sse({ type: 'error', error: CopilotAccess.NO_EMBEDDINGS });
        done();
        return;
      }
      const splitterCfg = this.asArr(body.splitter ?? []);
      const storeCfg = this.asArr(body.vectorstore ?? []);

      const providerRaw = phpStrval(loaderCfg.provider ?? 'local');
      const provider = providerRaw === '' || providerRaw === '0' ? 'local' : providerRaw;
      const srcPath = phpTrim(loaderCfg.path ?? '');
      const isDir = !phpEmpty(loaderCfg.is_dir);
      const types = (Array.isArray(loaderCfg.types) ? loaderCfg.types : Object.values(loaderCfg.types ?? {})).filter(
        (t: any) => typeof t === 'string'
      ) as string[];
      const chunkSize = Math.max(1, phpIntval(splitterCfg.chunk_size ?? 1000));
      const overlap = Math.max(0, phpIntval(splitterCfg.overlap ?? 150));
      const collection = phpTrim(storeCfg.collection ?? '');
      const vsProvider = phpTrim(storeCfg.provider ?? '');
      const connection = this.asArr(storeCfg.connection ?? []);
      const embedding = phpTrim(storeCfg.embedding ?? '');

      if (srcPath === '') {
        sse({ type: 'error', error: 'The loader has no Source set.' });
        done();
        return;
      }

      // Resolve the store server up front (so we fail fast before reading files).
      let srv: any = null;
      let serverId = 0;
      if (hasStore) {
        const m = String(storeCfg.store ?? '').match(/^mcp:(\d+)$/);
        if (!m) {
          sse({ type: 'error', error: 'The store node needs a vector-DB MCP server selected.' });
          done();
          return;
        }
        serverId = phpIntval(m[1]);
        srv = (
          await sql<any>`SELECT url, CAST(headers AS CHAR) AS headers FROM mcp_servers WHERE id = ${serverId} AND enabled = 1`.execute(
            db
          )
        ).rows[0];
        if (!srv) {
          sse({ type: 'error', error: `Vector MCP server #${serverId} not found or disabled.` });
          done();
          return;
        }
        if (collection === '') {
          sse({ type: 'error', error: 'Set a collection name in the store node.' });
          done();
          return;
        }
      }

      const [listFiles, readFile] = this.buildLoaderClosures(userId, phpStrval(loaderCfg.storage_mcp_id ?? ''));

      // --- ENUMERATE ONCE (the loader's stateful iterator) ---
      let descs: LoaderDescriptor[];
      try {
        descs = await IngestionLoader.enumerateFiles(listFiles, provider, srcPath, types, isDir);
      } catch (e: any) {
        sse({ type: 'error', error: 'Loader enumeration failed: ' + (e?.message ?? '') });
        done();
        return;
      }
      const count = descs.length;
      sse({ type: 'start', count, sources: descs.map((d) => d.source) });

      // Open the vector-store session ONCE for the whole run (one handshake),
      // then every chunk write reuses it.
      let vs: VectorMcpStore | null = null;
      if (hasStore) {
        const sess = await this.openMcpSession(String(srv.url), this.mcpBaseHeaders(srv.headers ?? null));
        if (!phpEmpty(sess.error)) {
          sse({ type: 'error', error: 'Vector store connection failed: ' + (sess.message ?? 'session error') });
          done();
          return;
        }
        const sessHeaders = sess.headers!;
        vs = new VectorMcpStore((_sid: number, tool: string, args: any) =>
          this.callMcpTool(String(srv.url), sessHeaders, tool, args),
          await this.copilotUser(userId)
        );
      }

      let files = 0;
      let chunks = 0;
      let stored = 0;
      let errors = 0;
      for (let i = 0; i < descs.length; i++) {
        if (aborted) {
          break;
        }
        const desc = descs[i];
        // loader
        sse({ type: 'node', node: 'loader', state: 'active' });
        let text: string;
        try {
          text = await IngestionLoader.loadFile(readFile, desc);
        } catch (e: any) {
          errors++;
          sse({ type: 'log', lines: [`[loader] ${desc.source}: ERROR — ` + (e?.message ?? '')] });
          sse({ type: 'node', node: 'loader', state: 'error' });
          continue;
        }
        sse({
          type: 'log',
          lines: ['[loader] file ' + (i + 1) + `/${count}: ${desc.source} → ${desc.doc_type}, ` + cpLen(text) + ' chars'],
        });
        sse({ type: 'node', node: 'loader', state: 'done' });

        // splitter (chunk even with no splitter node — the store needs chunks)
        sse({ type: 'node', node: 'splitter', state: 'active' });
        const ch = IngestionSplitter.recursiveSplit(text, chunkSize, overlap);
        chunks += ch.length;
        if (hasSplitter) {
          sse({
            type: 'log',
            lines: [`[splitter] ${desc.source}: ` + ch.length + ` chunk(s) (size=${chunkSize}, overlap=${overlap})`],
          });
        }
        sse({ type: 'node', node: 'splitter', state: 'done' });

        // store
        if (hasStore && vs !== null) {
          sse({ type: 'node', node: 'vectorstore', state: 'active' });
          try {
            const r = await vs.store(serverId, ch, {
              provider: vsProvider,
              connection,
              collection: collection !== '' ? collection : null,
              embedding: embedding !== '' ? embedding : null,
              metadata: { source: desc.source },
            });
            stored += r.stored;
            errors += r.errors;
            sse({
              type: 'log',
              lines: [
                `[store] ${desc.source}: wrote ${r.stored} chunk(s)` +
                  (r.errors ? ` (${r.errors} failed)` : '') +
                  (collection !== '' ? ` → "${collection}"` : '') +
                  ` on mcp:${serverId}`,
              ],
            });
            sse({ type: 'node', node: 'vectorstore', state: 'done' });
          } catch (e: any) {
            errors++;
            sse({ type: 'log', lines: [`[store] ${desc.source}: ERROR — ` + (e?.message ?? '')] });
            sse({ type: 'node', node: 'vectorstore', state: 'error' });
            continue;
          }
        }

        files++;
        sse({ type: 'progress', cursor: i + 1, count, source: desc.source, files, chunks, stored });
      }

      // Silence = done (the loader is exhausted → the loop ends).
      sse({ type: 'done', count, files, chunks, stored, errors, wrote: hasStore });
    } catch (e: any) {
      // PHP has no outer catch (a fatal just kills the stream); emitting the
      // error as an SSE frame before [DONE] matches WorkflowController.runStream.
      sse({ type: 'error', error: e?.message ?? 'Unknown error' });
    }
    done();
  }

  /**
   * POST /api/v1/workflows/{id}/ingestion/store-find
   * Retrieval test panel: run `find` against the store node's vector-DB MCP and
   * return the matched chunks. Body: { vectorstore: { store:"mcp:<id>",
   * collection?, provider?, connection?, embedding? }, query }.
   */
  async storeFind(ctx: Ctx): Promise<ControllerResult> {
    const userId = Number(ctx.user_id ?? 0);
    const workflowId = phpIntval(ctx.params?.id ?? 0);

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (await this.copilotUser(userId)) return IngestionController.noEmbeddings();
    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }
    if (!(await this.workflowRepository.canUserAccess(userId, workflowId))) {
      return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
    }

    const body: any = ctx.body ?? {};
    const storeCfg = this.asArr(body.vectorstore ?? []);
    const query = phpTrim(body.query ?? '');
    const collection = phpTrim(storeCfg.collection ?? '');
    const provider = phpTrim(storeCfg.provider ?? '');
    const connection = this.asArr(storeCfg.connection ?? []);
    const embedding = phpTrim(storeCfg.embedding ?? '');

    if (query === '') {
      return { success: false, error: 'Enter a search query.', status_code: 400 };
    }
    const m = String(storeCfg.store ?? '').match(/^mcp:(\d+)$/);
    if (!m) {
      return { success: false, error: 'Pick a vector-DB MCP server in the store node.', status_code: 400 };
    }
    const serverId = phpIntval(m[1]);
    // headers is a MySQL json column; mysql2 auto-parses it, but mcpBaseHeaders wants the raw
    // json string (PHP json_decodes it), so CAST AS CHAR to get the original text.
    const srv = (
      await sql<any>`SELECT url, CAST(headers AS CHAR) AS headers FROM mcp_servers WHERE id = ${serverId} AND enabled = 1`.execute(
        db
      )
    ).rows[0];
    if (!srv) {
      return { success: false, error: `Vector MCP server #${serverId} not found or disabled.`, status_code: 400 };
    }
    if (collection === '') {
      return { success: false, error: 'Set a collection name in the store node.', status_code: 400 };
    }

    const vs = new VectorMcpStore((_sid: number, tool: string, args: any) =>
      this.callMcpServer(String(srv.url), srv.headers ?? null, tool, args),
      await this.copilotUser(userId)
    );
    let find: { results: Array<{ text: string; metadata: any; score: number | null }> };
    try {
      find = await vs.find(serverId, query, {
        provider,
        connection,
        collection,
        embedding: embedding !== '' ? embedding : null,
        limit: 5,
      });
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 400 };
    }
    // Map the MCP's {text,metadata,score} to the Search panel's {content,source,score}.
    const results = find.results.map((r) => ({
      content: r.text,
      source: r.metadata?.source ?? null,
      score: r.score,
    }));
    return {
      success: true,
      data: { query, results },
      status_code: 200,
    };
  }

  /**
   * POST /api/v1/workflows/{id}/ingestion/run-start
   * Parallel run, step 1: enumerate the source ONCE and create a shared run
   * record ({run_id, count}). The frontend then opens K concurrent run-worker
   * streams that pull files from the shared cursor. Body: { loader, splitter?,
   * vectorstore? }.
   */
  async runStart(ctx: Ctx): Promise<ControllerResult> {
    const userId = Number(ctx.user_id ?? 0);
    const workflowId = phpIntval(ctx.params?.id ?? 0);
    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    const vectorstore = (ctx.body ?? {}).vectorstore;
    if (vectorstore !== undefined && vectorstore !== null && (await this.copilotUser(userId))) {
      return IngestionController.noEmbeddings();
    }
    if (!workflowId || !(await this.workflowRepository.canUserAccess(userId, workflowId))) {
      return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
    }

    const body: any = ctx.body ?? {};
    const loaderCfg = this.asArr(body.loader ?? []);
    // PHP isset() — false when the key is absent OR the value is null.
    const hasSplitter = body.splitter !== undefined && body.splitter !== null;
    const hasStore = body.vectorstore !== undefined && body.vectorstore !== null;
    const splitterCfg = this.asArr(body.splitter ?? []);
    const storeCfg = this.asArr(body.vectorstore ?? []);

    // PHP `(string)(... ?? 'local') ?: 'local'` — `?:` treats '' AND '0' as falsy.
    const providerRaw = phpStrval(loaderCfg.provider ?? 'local');
    const provider = providerRaw === '' || providerRaw === '0' ? 'local' : providerRaw;
    const path = phpTrim(loaderCfg.path ?? '');
    const isDir = !phpEmpty(loaderCfg.is_dir);
    const types = (Array.isArray(loaderCfg.types) ? loaderCfg.types : Object.values(loaderCfg.types ?? {})).filter(
      (t: any) => typeof t === 'string'
    ) as string[];

    if (path === '') {
      return { success: false, error: 'The loader has no Source set.', status_code: 400 };
    }

    let serverId = 0;
    let srv: any = null;
    if (hasStore) {
      const m = String(storeCfg.store ?? '').match(/^mcp:(\d+)$/);
      if (!m) {
        return { success: false, error: 'The store node needs a vector-DB MCP server selected.', status_code: 400 };
      }
      serverId = phpIntval(m[1]);
      // headers is a MySQL json column; CAST AS CHAR to get the raw json string
      // (mcpBaseHeaders json-parses it, mirroring PHP), not the auto-parsed object.
      srv = (
        await sql<any>`SELECT url, CAST(headers AS CHAR) AS headers FROM mcp_servers WHERE id = ${serverId} AND enabled = 1`.execute(
          db
        )
      ).rows[0];
      if (!srv) {
        return { success: false, error: `Vector MCP server #${serverId} not found or disabled.`, status_code: 400 };
      }
      if (phpTrim(storeCfg.collection ?? '') === '') {
        return { success: false, error: 'Set a collection name in the store node.', status_code: 400 };
      }
    }

    const [listFiles] = this.buildLoaderClosures(userId, phpStrval(loaderCfg.storage_mcp_id ?? ''));
    let descriptors: LoaderDescriptor[];
    try {
      descriptors = await IngestionLoader.enumerateFiles(listFiles, provider, path, types, isDir);
    } catch (e: any) {
      return { success: false, error: 'Loader enumeration failed: ' + (e?.message ?? ''), status_code: 400 };
    }
    const count = descriptors.length;
    if (count === 0) {
      return { success: true, data: { run_id: null, count: 0 }, status_code: 200 };
    }

    const runId = crypto.randomBytes(8).toString('hex');
    const config: Record<string, any> = {
      user_id: Number(userId),
      has_splitter: hasSplitter,
      has_store: hasStore,
      chunk_size: Math.max(1, phpIntval(splitterCfg.chunk_size ?? 1000)),
      overlap: Math.max(0, phpIntval(splitterCfg.overlap ?? 150)),
      collection: phpTrim(storeCfg.collection ?? ''),
      provider: phpTrim(storeCfg.provider ?? ''),
      connection: this.asArr(storeCfg.connection ?? []),
      embedding: phpTrim(storeCfg.embedding ?? ''),
      server_id: serverId,
      server_url: srv?.url ?? null,
      server_headers: srv?.headers ?? null,
    };
    ingestionRuns.set(runId, { config, descriptors, cursor: 0, createdAt: Date.now() });
    this.cleanupOldRuns();

    return { success: true, data: { run_id: runId, count }, status_code: 200 };
  }

  /**
   * POST /api/v1/workflows/{id}/ingestion/run-worker  (SSE)
   * Parallel run, step 2 — ONE worker. Repeatedly CLAIMS the next file from the
   * shared in-memory cursor and processes it (read→decode→split→store),
   * streaming logs/progress. K of these run concurrently = work-stealing across
   * requests. Body: { run_id }. Streaming is owned by the raw route handler,
   * which writes each emitted event as `data: <json>\n\n` and terminates the
   * stream — mirroring PHP's `$sse(...)` / `$done()` sentinel.
   */
  async runWorker(ctx: Ctx, sse: (event: Record<string, any>) => void, isAborted: () => boolean): Promise<void> {
    const userId = Number(ctx.user_id ?? 0);
    if (!userId) {
      sse({ type: 'error', error: 'Authentication required' });
      return;
    }
    const runId = phpStrval((ctx.body ?? {}).run_id ?? '');
    if (!/^[a-f0-9]{16}$/.test(runId)) {
      sse({ type: 'error', error: 'Invalid run id' });
      return;
    }
    const run = ingestionRuns.get(runId);
    if (!run) {
      sse({ type: 'error', error: 'Run not found (it may have expired).' });
      return;
    }
    const config = run.config ?? {};
    const descriptors = run.descriptors ?? [];
    if (phpIntval(config.user_id ?? -1) !== Number(userId)) {
      sse({ type: 'error', error: 'Access denied' });
      return;
    }
    if (!phpEmpty(config.has_store) && (await this.copilotUser(userId))) {
      sse({ type: 'error', error: CopilotAccess.NO_EMBEDDINGS });
      return;
    }
    const count = descriptors.length;

    // NOTE (PHP quirk, faithfully mirrored): PHP reads $config['loader']['storage_mcp_id'],
    // but runStart never stores a 'loader' key in $config, so this is always '' — the loader
    // closures here are therefore never scoped to a storage server. Same here.
    const [, readFile] = this.buildLoaderClosures(userId, phpStrval((config.loader?.storage_mcp_id) ?? ''));

    let vs: VectorMcpStore | null = null;
    const serverId = phpIntval(config.server_id ?? 0);
    if (!phpEmpty(config.has_store)) {
      const url = phpStrval(config.server_url ?? '');
      const hdrs = (config.server_headers ?? null) as string | null;
      const sess = await this.openMcpSession(url, this.mcpBaseHeaders(hdrs));
      if (!phpEmpty(sess.error)) {
        sse({ type: 'error', error: 'Vector store connection failed: ' + (sess.message ?? 'session error') });
        return;
      }
      const sessHeaders = sess.headers!;
      vs = new VectorMcpStore((_sid: number, tool: string, args: any) => this.callMcpTool(url, sessHeaders, tool, args), await this.copilotUser(userId));
    }

    const chunkSize = phpIntval(config.chunk_size);
    const overlap = phpIntval(config.overlap);
    const collection = phpStrval(config.collection ?? '');
    const provider = phpStrval(config.provider ?? '');
    const connection = this.asArr(config.connection ?? []);
    const embedding = phpStrval(config.embedding ?? '');
    const hasSplitter = !phpEmpty(config.has_splitter);

    let files = 0;
    let chunks = 0;
    let stored = 0;
    let errors = 0;
    while (true) {
      if (isAborted()) {
        break;
      }
      const i = this.claimNextFile(runId, count);
      if (i === null) {
        break; // exhausted — every file claimed
      }
      const desc = descriptors[i];
      const src = phpStrval(desc.source ?? '?') || '?';
      let text: string;
      try {
        text = await IngestionLoader.loadFile(readFile, desc);
      } catch (e: any) {
        errors++;
        sse({ type: 'log', lines: [`[loader] ${src}: ERROR — ` + (e?.message ?? '')] });
        continue;
      }
      sse({
        type: 'log',
        lines: [`[loader] ${i + 1}/${count}: ${src} → ` + (desc.doc_type ?? '?') + ', ' + cpLen(text) + ' chars'],
      });
      const ch = IngestionSplitter.recursiveSplit(text, chunkSize, overlap);
      chunks += ch.length;
      if (hasSplitter) {
        sse({ type: 'log', lines: [`[splitter] ${src}: ${ch.length} chunk(s) (size=${chunkSize}, overlap=${overlap})`] });
      }
      if (vs !== null) {
        try {
          const r = await vs.store(serverId, ch, {
            provider,
            connection,
            collection: collection !== '' ? collection : null,
            embedding: embedding !== '' ? embedding : null,
            metadata: { source: src },
          });
          stored += r.stored;
          errors += r.errors;
          sse({
            type: 'log',
            lines: [
              `[store] ${src}: wrote ${r.stored} chunk(s)` +
                (r.errors ? ` (${r.errors} failed)` : '') +
                ` on mcp:${serverId}`,
            ],
          });
        } catch (e: any) {
          errors++;
          sse({ type: 'log', lines: [`[store] ${src}: ERROR — ` + (e?.message ?? '')] });
          continue;
        }
      }
      files++;
      sse({ type: 'progress', index: i, count, files, chunks, stored });
    }

    sse({ type: 'done', files, chunks, stored, errors, wrote: !phpEmpty(config.has_store) });
  }

  // ---- JSON-RPC MCP session client (vector-store / storage MCP) --------------

  /**
   * Call ONE specific MCP server (url + stored headers) for a tool: open a
   * session (initialize → capture Mcp-Session-Id → notifications/initialized),
   * then tools/call. Returns the JSON-RPC result, or {error:true,message}.
   */
  private async callMcpServer(
    url: string,
    headersJson: string | null,
    tool: string,
    args: any
  ): Promise<Record<string, any>> {
    const sess = await this.openMcpSession(url, this.mcpBaseHeaders(headersJson));
    if (!phpEmpty(sess.error)) {
      return sess as Record<string, any>;
    }
    return this.callMcpTool(url, sess.headers!, tool, args);
  }

  /** Build the base headers (content/accept + the server's stored auth headers). */
  private mcpBaseHeaders(headersJson: string | null): Record<string, string> {
    const base: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (headersJson && headersJson !== '0') {
      let h: any = null;
      try {
        h = JSON.parse(headersJson);
      } catch {
        h = null;
      }
      if (h !== null && typeof h === 'object') {
        for (const [k, v] of Object.entries(h)) {
          if (typeof k === 'string' && k !== '' && isScalar(v)) {
            const key = k.replace(/[\r\n:]/g, '');
            const val = phpStrval(v).replace(/[\r\n]/g, '');
            base[key] = val;
          }
        }
      }
    }
    return base;
  }

  /**
   * Open a Streamable-HTTP session ONCE: initialize (capture the Mcp-Session-Id
   * response header) → notifications/initialized. Returns {headers} to reuse for
   * every subsequent tools/call.
   */
  private async openMcpSession(
    url: string,
    base: Record<string, string>
  ): Promise<{ headers?: Record<string, string>; error?: boolean; message?: string }> {
    const init = await this.mcpPost(url, base, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'gpt-ingestion', version: '1' },
      },
    });
    if (!phpEmpty(init.body.error)) {
      return init.body;
    }
    const callHeaders = { ...base };
    if (init.session) {
      callHeaders['Mcp-Session-Id'] = init.session;
      await this.mcpPost(url, callHeaders, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    }
    return { headers: callHeaders };
  }

  /** One tools/call on an already-opened session. Returns the JSON-RPC result, or {error:true,...}. */
  private async callMcpTool(
    url: string,
    callHeaders: Record<string, string>,
    tool: string,
    args: any
  ): Promise<Record<string, any>> {
    const isEmptyArgs =
      (Array.isArray(args) && args.length === 0) ||
      (args !== null && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 0);
    const res = await this.mcpPost(url, callHeaders, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: tool, arguments: isEmptyArgs ? {} : args },
    });
    return this.interpretToolResult(res.body);
  }

  /**
   * One JSON-RPC POST to an MCP server. Captures the Mcp-Session-Id response
   * header, parses a JSON or SSE body, and normalizes a JSON-RPC error. A
   * bodyless notification ack (202) normalizes to {ok:true}.
   */
  private async mcpPost(
    url: string,
    headers: Record<string, string>,
    payload: any
  ): Promise<{ body: Record<string, any>; session: string | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    // globalThis.Response = the fetch Response (the express Response import shadows it).
    let res: globalThis.Response;
    try {
      res = await fetch(McpEndpoint.internal(url), { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal });
    } catch (e: any) {
      clearTimeout(timer);
      return { body: { error: true, message: `MCP connection failed: ${e?.message ?? e}` }, session: null };
    }
    clearTimeout(timer);

    const sessionHeader = res.headers.get('mcp-session-id');
    const session = sessionHeader !== null ? sessionHeader.trim() : null;
    const code = res.status;
    if (code >= 400) {
      return { body: { error: true, message: `MCP server returned HTTP ${code}` }, session };
    }
    const resp = await res.text().catch(() => '');
    return { body: this.normalizeMcpBody(resp), session };
  }

  /** Decode a JSON or SSE MCP body into a JSON-RPC object, normalizing errors. */
  private normalizeMcpBody(resp: string | null): Record<string, any> {
    let parsed: any;
    try {
      parsed = JSON.parse(resp ?? '');
    } catch {
      parsed = null;
    }
    if (parsed === null) {
      for (const rawLine of (resp ?? '').split('\n')) {
        const line = rawLine.trim();
        if (line.startsWith('data:')) {
          const d = line.substring(5).trim();
          if (d !== '') {
            let p: any = null;
            try {
              p = JSON.parse(d);
            } catch {
              p = null;
            }
            if (p !== null) {
              parsed = p;
              break;
            }
          }
        }
      }
    }
    if (!(parsed !== null && typeof parsed === 'object')) {
      return { ok: true }; // e.g. 202 Accepted for a notification
    }
    if (parsed.error !== undefined && parsed.error !== null) {
      return { error: true, message: phpStrval(parsed.error?.message ?? 'MCP error') };
    }
    return parsed;
  }

  /** From a parsed JSON-RPC response, return the tool result or an error (handles result.isError). */
  private interpretToolResult(res: Record<string, any>): Record<string, any> {
    if (!phpEmpty(res.error)) {
      return res;
    }
    const result = res.result ?? res;
    if (result !== null && typeof result === 'object' && !phpEmpty(result.isError)) {
      let msg = '';
      for (const c of result.content ?? []) {
        if (c && c.text !== undefined && c.text !== null) {
          msg += phpStrval(c.text);
        }
      }
      return { error: true, message: msg !== '' ? msg : 'MCP tool error' };
    }
    return result !== null && typeof result === 'object' ? result : { ok: true };
  }

  // ---- Parallel-run state (in-memory) + loader closures ----------------------

  /**
   * Atomically claim the next file index from the shared in-memory cursor.
   * Node is single-threaded so `cursor++` never races across concurrent
   * run-worker requests (mirrors PHP's flock claim, no lock needed). Returns the
   * claimed index, or null when the run is exhausted (cursor reached count).
   */
  private claimNextFile(runId: string, count: number): number | null {
    const st = ingestionRuns.get(runId);
    if (!st || st.cursor >= count) {
      return null;
    }
    return st.cursor++;
  }

  /** Drop run entries older than 2h (best-effort housekeeping; mirrors PHP's 7200s TTL). */
  private cleanupOldRuns(): void {
    const cutoff = Date.now() - 7200 * 1000;
    for (const [id, st] of ingestionRuns) {
      if (st.createdAt < cutoff) {
        ingestionRuns.delete(id);
      }
    }
  }

  /**
   * Build the two injected MCP callables the loader needs (list_files /
   * read_file against the registered UniversalFS/langfs storage). Scopes MCP
   * dispatch to the chosen storage server (by name) so the tools resolve to
   * langfs, not another server that also exposes them.
   */
  private buildLoaderClosures(
    userId: number | string,
    storageMcpId: string | null = null
  ): [(provider: string, folder: string) => Promise<any>, (provider: string, fileId: string) => Promise<any>] {
    const mcp = new MCPToolsLoader();
    let allowed: string[] | null = null;
    const loadReady: Promise<void> = (async () => {
      if (storageMcpId !== null && storageMcpId !== '') {
        const row = (await sql<any>`SELECT name FROM mcp_servers WHERE id = ${storageMcpId}`.execute(db)).rows[0];
        if (row && row.name !== undefined && row.name !== null) {
          allowed = [String(row.name)];
        }
      }
      await mcp.loadToolsForUser(String(userId), allowed);
    })();

    const listFiles = async (provider: string, folder: string): Promise<any> => {
      await loadReady;
      const args: Record<string, any> = { provider };
      if (folder !== '') {
        args.path = folder;
      }
      const res = await mcp.executeTool('list_files', args);
      if (!phpEmpty(res.error)) {
        throw new Error(phpStrval(res.message ?? 'list_files failed'));
      }
      let decoded: any = null;
      try {
        decoded = JSON.parse(phpStrval(res.result ?? ''));
      } catch {
        decoded = null;
      }
      return decoded !== null && typeof decoded === 'object' ? decoded : { files: [] };
    };

    // Read one file via langfs, which extracts text server-side:
    //  - langfs: {"content":"<text>"}              → {is_text:true}.
    //  - langfs error: {"error":true,"message":…}  → throw that message.
    // The legacy UniversalFS base64 raw-bytes path (is_text=false + local decode) was removed —
    // langfs is the only storage backend now, so a response without `content` is an error.
    const readFile = async (provider: string, fileId: string): Promise<any> => {
      await loadReady;
      const res = await mcp.executeTool('read_file', {
        provider,
        file_id: fileId,
        format: 'text', // langfs: extracted text
      });
      if (!phpEmpty(res.error)) {
        throw new Error(phpStrval(res.message ?? 'read_file failed'));
      }
      const raw = phpStrval(res.result ?? '');
      let decoded: any = null;
      try {
        decoded = JSON.parse(raw);
      } catch {
        decoded = null;
      }
      if (decoded !== null && typeof decoded === 'object') {
        if (!phpEmpty(decoded.error)) {
          throw new Error(phpStrval(decoded.message ?? 'read_file error'));
        }
        if (Object.prototype.hasOwnProperty.call(decoded, 'content')) {
          return { is_text: true, data: phpStrval(decoded.content) };
        }
      }
      throw new Error('read_file did not return {content} extracted text (langfs required).');
    };

    return [listFiles, readFile];
  }
}
