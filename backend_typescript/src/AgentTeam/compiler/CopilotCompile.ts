import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { CopilotConfig } from '../../Services/CopilotAccess';
import { GraphAnalyzer } from './GraphAnalyzer';
import { OutputSchemaCompile } from './OutputSchemaCompile';
import { empty, entries, is_array, isOrdered, oarr, strval, trim, truthy } from './php';

/** frontend/assets/py/copilot_bridge.py (PHP: BRIDGE, from backend/src/AgentTeam/Services). */
const BRIDGE = path.resolve(__dirname, '../../../../frontend/assets/py/copilot_bridge.py');

/** A copy of one PHP array level (PHP assigns arrays by value): a list stays a list, an ordered array keeps its order. */
function copyLevel(x: any): any {
  if (Array.isArray(x)) return [...x];
  if (isOrdered(x)) return oarr(entries(x));
  return x !== null && typeof x === 'object' ? { ...x } : x;
}

/**
 * A compile made while its user reaches the models through GitHub Copilot (spec 2026-12-13, "Compiled programs").
 * The analysis is rewritten once (apply()): every agent and playbook node uses provider `copilot` with its own
 * model, every dispatcher routes with its own model (`llm`), no decision provider is baked. The package then
 * carries a byte-identical copy of the app's bridge (copilot_bridge.py, as code_harness.py is copied), the SDK it
 * needs, and COPILOT_GITHUB_TOKEN instead of provider and router keys. `analyzed.llm_access === 'copilot'` is
 * what every emitter and package checks. A program that needs embeddings is refused: Copilot has none.
 * Mirrors backend/src/AgentTeam/Services/CopilotCompile.php.
 */
export class CopilotCompile {
  static readonly MODE = 'copilot';

  /** The bridge's file name in a package. */
  static readonly BRIDGE_FILE = 'copilot_bridge.py';

  /** The variable the program's bridge signs in with (else the machine's GitHub login). */
  static readonly TOKEN_ENV = 'COPILOT_GITHUB_TOKEN';

  /** What the bridge imports: the Copilot SDK, its HTTP server, and certifi (python.org macOS builds have no CA roots). */
  static readonly REQUIREMENTS: readonly string[] = ['microsoft-copilot-sdk', 'fastapi', 'uvicorn', 'certifi'];

  /** Node types whose program needs embeddings (the ingestion store). */
  private static readonly EMBEDDING_TYPES = ['vectorstore'];

  /**
   * The mode a compile of workflowId by callerId runs in: the mode of the user whose keys the package gets
   * (the robot for a robot-owned workflow, else the caller), 'copilot' when that user's calls go through
   * Copilot on this install, else 'keys'. Where Copilot is not offered: 'keys' without a database read.
   * @throws CopilotChoiceUnknownError the choice could not be read: never compiled with keys by default
   */
  static async mode(workflowId: number, callerId: number, cfg?: CopilotConfig): Promise<string> {
    // Loaded here, not at the top: the emitters import this file and need no database or app config.
    const { sql } = await import('kysely');
    const { db } = await import('../../db/pools');
    const { CopilotAccess } = await import('../../Services/CopilotAccess');
    const { RobotAccount } = await import('../../Services/RobotAccount');
    if (!(cfg === undefined ? CopilotAccess.isAvailable() : CopilotAccess.isAvailable(cfg))) return 'keys';
    let row: any;
    let robot: number | null;
    try {
      row = (await sql<any>`SELECT user_id FROM agent_workflows WHERE id = ${workflowId}`.execute(db)).rows[0];
      robot = await RobotAccount.id();
    } catch (e: any) {
      const { CopilotChoiceUnknownError } = await import('../../Services/CopilotAccess');
      console.error('[CopilotCompile] mode: the workflow owner could not be read: ' + (e?.message ?? e));
      throw new CopilotChoiceUnknownError(e);
    }
    const user = row !== undefined && robot !== null && Math.trunc(Number(row.user_id)) === robot ? robot : callerId;
    return (await (cfg === undefined ? CopilotAccess.isRouted(user) : CopilotAccess.isRouted(user, cfg))) ? CopilotCompile.MODE : 'keys';
  }

  static isCopilot(analyzed: any): boolean {
    return (analyzed?.['llm_access'] ?? null) === CopilotCompile.MODE;
  }

  /**
   * The analysis in Copilot mode. Reads both shapes: ADK/MAF/NOOA's (agents, playbooks, decisions) and
   * LangGraph's facts (agentData with its dispatchers' routing, playbookData). Stored models are kept.
   * The levels it changes are copies (PHP arrays are values): the caller's analysis is left as it was.
   *
   * @throws CopilotRefusedError a node needs embeddings
   */
  static apply(analyzed: any): any {
    for (const [id, node] of entries(analyzed?.['byId'] ?? [])) {
      const cfg = is_array(node?.['config'] ?? null) ? node['config'] : [];
      if (CopilotCompile.EMBEDDING_TYPES.includes(GraphAnalyzer.typeOf(node ?? []))
        || trim(strval(cfg['embedding'] ?? '')) !== '') {
        const name = strval([cfg['agent_name'] ?? '', cfg['name'] ?? ''].find((v) => truthy(v)) ?? `node ${id}`);
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { CopilotAccess, CopilotRefusedError } = require('../../Services/CopilotAccess');
        throw new CopilotRefusedError(`"${name}" needs embeddings. ` + CopilotAccess.NO_EMBEDDINGS);
      }
    }
    // The Copilot bridge cannot force an output schema: a node with one is refused, never run with it ignored.
    for (const key of ['agents', 'agentData']) {
      for (const [id, ag] of entries(analyzed?.[key] ?? [])) {
        if (is_array(ag?.['output_schema'] ?? null)) {
          const name = strval([ag['name'] ?? '', ag['display'] ?? ''].find((v) => truthy(v)) ?? `node ${id}`);
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const { CopilotRefusedError } = require('../../Services/CopilotAccess');
          throw new CopilotRefusedError(OutputSchemaCompile.copilotCompileRefusal(name));
        }
      }
    }
    const out = copyLevel(analyzed);
    out['llm_access'] = CopilotCompile.MODE;
    for (const key of ['agents', 'playbooks', 'agentData', 'playbookData']) {
      if (out[key] === undefined || out[key] === null) continue;
      out[key] = copyLevel(out[key]);
      for (const [id, rec] of entries(out[key])) {
        const r = copyLevel(rec);
        r['provider'] = CopilotCompile.MODE;
        out[key][id] = r;
      }
    }
    if (out['decisions'] !== undefined && out['decisions'] !== null) {
      out['decisions'] = copyLevel(out['decisions']);
      for (const [id, rec] of entries(out['decisions'])) {
        const r = copyLevel(rec);
        r['routing_mode'] = 'llm';
        r['decision'] = [];
        out['decisions'][id] = r;
      }
    }
    for (const [id, ad] of entries(out['agentData'] ?? [])) {
      if (!empty(ad?.['dispatch'] ?? null)) {
        ad['routing_mode'] = 'llm';
        ad['decision'] = [];
      }
    }
    return out;
  }

  /** copilot_bridge.py, byte for byte the app's frontend/assets/py/copilot_bridge.py. */
  static bridgeFile(): { path: string; code: string } {
    let code: string;
    try {
      code = readFileSync(BRIDGE, 'utf8');
    } catch {
      throw new Error('copilot bridge not found (frontend/assets/py/copilot_bridge.py)');
    }
    return { path: CopilotCompile.BRIDGE_FILE, code };
  }
}
