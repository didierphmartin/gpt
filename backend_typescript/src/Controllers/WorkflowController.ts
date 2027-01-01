import { CopilotChoiceUnknownError } from '../Services/CopilotChoiceUnknownError';
import { CopilotCompile } from '../AgentTeam/compiler/CopilotCompile';
import fs from 'fs';
import { isDuplicateKey } from '../Support/DbErrors';
import path from 'path';
import { Request, Response } from 'express';
import { sql } from 'kysely';
import { db } from '../db/pools';
import { Ctx, ControllerResult, buildCtx } from '../Support/Http';
import {
  WorkflowRepository,
  Workflow,
  hydrateWorkflow,
  workflowToArray,
  workflowToApiArray,
  validateSteps,
  phpEmpty,
  phpBool,
  phpIsArray,
  phpIntval,
  normalizeOrchestration,
  normalizeKind,
} from '../AgentTeam/WorkflowRepository';
import { AgentRepository } from '../AgentTeam/AgentRepository';
import { LangGraphGenerator } from '../AgentTeam/LangGraphGenerator';
import { StartDocumentStore } from '../AgentTeam/compiler/StartDocumentStore';
import { zipFiles } from '../AgentTeam/compiler/ZipWriter';
import { ADKGenerator } from '../AgentTeam/ADKGenerator';
import { MAFGenerator } from '../AgentTeam/MAFGenerator';
import { NOOAGenerator } from '../AgentTeam/NOOAGenerator';
import { GraphWorkflowRunner } from '../AgentTeam/GraphWorkflowRunner';
import { WorkflowRunner } from '../AgentTeam/WorkflowRunner';
import { StreamContext } from '../AgentTeam/StreamContext';
import { SkillToolBridge } from '../AgentTeam/SkillToolBridge';
import { WorkflowRunLog } from '../AgentTeam/WorkflowRunLog';
import { WorkflowOutputStorage } from '../AgentTeam/WorkflowOutputStorage';
import { WorkflowRefResolver, UnresolvedRefsException } from '../AgentTeam/WorkflowRefResolver';
import { PlaybookNodeRunner } from '../AgentTeam/PlaybookNodeRunner';
import { ActiveWorkflowService } from '../AgentTeam/ActiveWorkflowService';
import { LiveFeed, LiveStream } from '../AgentTeam/LiveFeed';
import { config as appConfig } from '../config/env';
import { PlaybookSource } from '../AgentTeam/PlaybookSource';
import { PlaybookOutcome } from '../AgentTeam/PlaybookOutcome';
import { PlaybookStore } from '../Playbook/PlaybookStore';
import { phpStr } from '../Playbook/php';
import { RobotOwnership, lockedResponse } from '../Services/RobotOwnership';
import { RobotAccount } from '../Services/RobotAccount';
import { RobotPolicy } from '../Services/RobotPolicy';
import { RobotSkillPolicy } from '../Services/RobotSkillPolicy';
import { SkillStore } from '../Services/SkillStore';
import { PrivateSkillsRefused, PrivateSkill } from '../Services/SkillErrors';
import { SkillsRoot } from '../AgentTeam/compiler/LangGraphPackage';
import { WorkflowOwnerTransfer, WorkflowTransferError } from '../AgentTeam/WorkflowOwnerTransfer';

/**
 * Mirrors src/AgentTeam/Controllers/WorkflowController.php — the management CRUD slice plus the
 *   start/agent/output execution endpoints:
 *   index, create, show, update, destroy, toggle, duplicate, executions, generatePython, generateAdk, run, runStream,
 *   listOutputs, getOutput (WorkflowOutputStorage — see that file's class doc for the
 *   universalFS-vs-local-fallback porting decision), saveDocumentMetadata, listNodeDocuments,
 *   deleteNodeDocument, uploadNodeDocument (multipart via multer memoryStorage; file bytes are
 *   written to local disk under storage/node-documents/ — see the method doc for the universalFS
 *   divergence).
 *
 * Also runByName (POST /workflows/run) and live (GET /workflows/{id}/live, the live overlay's SSE).
 *
 * `executions` only needs a plain SELECT from agent_workflow_executions (mirrored in
 * WorkflowRepository.getExecutionHistory) — the WorkflowRunner is NOT pulled in.
 */
export class WorkflowController {
  private workflowRepository = new WorkflowRepository();
  private graphRepository = this.workflowRepository.graphRepository;

  private getUserId(ctx: Ctx): number {
    return Number(ctx.user_id ?? 0);
  }

  private getWorkflowId(ctx: Ctx): number {
    return phpIntval(ctx.params?.id ?? 0);
  }

  /** Robot ownership rules (PHP keeps one per request; this controller is a singleton, so one per use). */
  protected ownership(): RobotOwnership {
    return new RobotOwnership(appConfig);
  }

  private skillPolicy(): RobotSkillPolicy {
    return RobotSkillPolicy.fromEnv(appConfig);
  }

  /**
   * Where a compile reads the skills from: null = the skills folder (LangGraphPackage.defaultSkillsRoot()); in
   * the Docker app the skill store, with the workflow owner's visibility (the robot's for a robot workflow).
   */
  private async compileSkillsRoot(workflowId: number): Promise<SkillsRoot | null> {
    const store = SkillStore.fromEnv(appConfig);
    if (store === null) return null;
    const r = (await sql<any>`SELECT user_id FROM agent_workflows WHERE id = ${workflowId}`.execute(db)).rows[0];
    const owner = phpIntval(r?.user_id ?? 0);
    const asRobot = owner === (await RobotAccount.id());
    return store.compileResolver(owner, asRobot);
  }

  /** The private skills a robot-owned workflow binds (the robot can only use public ones), else []. */
  private async robotPrivateSkills(workflowId: number): Promise<PrivateSkill[]> {
    const r = (await sql<any>`SELECT user_id FROM agent_workflows WHERE id = ${workflowId}`.execute(db)).rows[0];
    return r && phpIntval(r.user_id) === (await RobotAccount.id()) ? this.skillPolicy().privateSkills(workflowId) : [];
  }

  /** The 423 a locked (running robot) workflow answers to every edit. */
  static lockedResponse(name: string): ControllerResult {
    return lockedResponse(name);
  }

  /** The 423 body when this workflow is robot-owned and active, else null. */
  private async lockedGuard(workflowId: number): Promise<ControllerResult | null> {
    if (!(await this.ownership().isLocked(workflowId))) return null;
    const r = (await sql<any>`SELECT name FROM agent_workflows WHERE id = ${workflowId}`.execute(db)).rows[0];
    return WorkflowController.lockedResponse(String(r?.name ?? ''));
  }

  /** GET /workflows?kind=twin lists twins; no (or an unknown) kind lists workflows only. */
  private kindFilter(ctx: Ctx): string {
    const k = String((ctx.query as any)?.kind ?? 'workflow');
    return k === 'twin' ? 'twin' : 'workflow';
  }

  /** GET /api/v1/workflows */
  async index(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }

    try {
      const robotFor = await this.ownership().robotFor(userId);
      const workflows = await this.workflowRepository.findByUser(userId, false, robotFor, this.kindFilter(ctx));

      const ids = workflows.map((w) => w.id as number);
      const realtimeIds = await this.graphRepository.findRealtimeWorkflowIds(ids);
      const realtimeSet = new Set(realtimeIds);

      // Robot marks and locks for the whole list in at most one query (no per-row lookups on a remote DB):
      // robot rows are listed only for a caller who may use the robot.
      const robotIds = robotFor === null ? [] : workflows.filter((w) => w.userId === robotFor).map((w) => w.id as number);
      const lockedSet = new Set<number>();
      if (robotIds.length > 0) {
        const rows = (await sql<any>`SELECT workflow_id FROM active_workflows WHERE workflow_id IN (${sql.join(robotIds)})`.execute(db)).rows;
        for (const r of rows) lockedSet.add(Number(r.workflow_id));
      }
      const robotSet = new Set(robotIds);

      return {
        success: true,
        data: workflows.map((workflow) => {
          const arr = workflowToApiArray(workflow);
          arr.is_robot = robotSet.has(workflow.id as number);
          arr.locked = lockedSet.has(workflow.id as number);
          arr.runtime_mode = realtimeSet.has(workflow.id as number) ? 'realtime' : 'batch';
          return arr;
        }),
        count: workflows.length,
        status_code: 200,
      };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /** POST /api/v1/workflows */
  async create(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const body: any = ctx.body ?? {};

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }

    if (phpEmpty(body.name)) {
      return { success: false, error: 'Workflow name is required', status_code: 400 };
    }

    const hasGraph = !phpEmpty(body.definition?.nodes) || !phpEmpty(body.graph?.nodes);
    const hasSteps = !phpEmpty(body.steps) && phpIsArray(body.steps);

    // Names -> ids before anything is inserted: an unknown name must not leave an empty workflow behind.
    let resolved: { nodes: any[]; edges: any[] } | null = null;
    if (hasGraph) {
      const graphData = body.definition ?? body.graph ?? {};
      try {
        resolved = await new WorkflowRefResolver().resolve(userId, graphData.nodes ?? graphData.steps ?? [], graphData.edges ?? [],
          await this.ownership().robotFor(userId), phpStr(body.name));
      } catch (e: any) {
        if (!(e instanceof UnresolvedRefsException)) throw e;
        return { success: false, error: 'unknown references', error_code: 'unknown_references', missing: e.missing, status_code: 422 };
      }
    }

    try {
      const workflow = hydrateWorkflow({});
      workflow.userId = userId;
      workflow.name = body.name;
      workflow.description = body.description ?? '';
      workflow.triggers = body.triggers ?? [];
      workflow.variables = body.variables ?? [];
      workflow.enabled = body.enabled ?? true;
      workflow.workspaceId = body.workspace_id ?? null;
      workflow.outputStorageEnabled = phpBool(body.output_storage_enabled ?? false);
      workflow.outputFolder = body.output_folder ?? null;
      workflow.orchestration = normalizeOrchestration(body.orchestration ?? 'workflow');
      workflow.kind = normalizeKind(body.kind ?? 'workflow');

      if (hasSteps) {
        workflow.steps = body.steps;

        const errors = validateSteps(workflow.steps);
        if (errors.length > 0) {
          return {
            success: false,
            error: 'Invalid workflow steps',
            validation_errors: errors,
            status_code: 400,
          };
        }
      } else {
        workflow.steps = [];
      }

      let created = await this.workflowRepository.create(workflow);

      if (hasGraph && resolved !== null) {
        await this.graphRepository.saveGraph(created.id as number, resolved.nodes, resolved.edges);

        created = (await this.workflowRepository.findById(created.id as number, true))!;
      }

      return {
        success: true,
        data: workflowToArray(created),
        message: 'Workflow created successfully',
        status_code: 201,
      };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /**
   * GET /api/v1/workflows/{id}/generate-python
   * Generate a standalone LangGraph Python program from the workflow (mirrors
   * WorkflowController::generatePython).
   *
   * Query parameters:
   *   - ?a2a=1: multi-file A2A manifest {root, files: [{path, code}, ...], architecture} (always JSON).
   *   - ?modular=1: multi-file "agents in separate files" package, same manifest shape (a2a wins if both).
   *   - ?download=1: single-file mode only, the raw Python (text/x-python).
   *   - ?format=zip: the same generation as one zip "<workflow>_<mode>.zip" (wins over download=1).
   * Otherwise: {success, data: {filename, code, architecture}}.
   */
  async generatePython(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    const q: any = ctx.query ?? {};
    const download = (q.download ?? '0') === '1';
    const zip = (q.format ?? '') === 'zip';

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }

    try {
      if (!(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }

      const priv = await this.robotPrivateSkills(workflowId);
      if (priv.length > 0) return RobotSkillPolicy.refusal(priv);

      const agentRepo = new AgentRepository();
      // A packaged Start document is copied only from this user's own document storage (where
      // uploadNodeDocument writes it: the local node-documents root, see its PORTING DIVERGENCE note).
      const docStore = new StartDocumentStore(await this.getUserStorageFolder(userId), null, WorkflowController.NODE_DOCS_LOCAL_ROOT);
      const gen = new LangGraphGenerator(this.workflowRepository, this.graphRepository, agentRepo, await this.compileSkillsRoot(workflowId), docStore);
      const a2a = (q.a2a ?? '0') === '1';
      // A2A wins if both are set: the two are mutually exclusive in the editor's form.
      const modular = !a2a && (q.modular ?? '0') === '1';
      // Keys or GitHub Copilot: the choice of the user whose keys the package gets (the robot's for a robot workflow).
      const llmAccess = await CopilotCompile.mode(workflowId, phpIntval(userId));
      gen.withServerSettings(ctx.body?.server_settings ?? []);   // POST: the editor's MCP server settings for the README
      gen.withLlmAccess(llmAccess);
      const result: any = await gen.generate(workflowId, String(userId), { a2a, modular });
      // The editor writes COPILOT_GITHUB_TOKEN instead of provider keys into a Copilot package's .env.
      result.llm_access = llmAccess;
      if (zip) {
        return WorkflowController.langGraphZipResponse(result, a2a ? 'a2a' : modular ? 'modular' : 'single');
      }
      if (a2a || modular) {
        // Multi-file output: always JSON (the editor writes the folder itself).
        return { success: true, data: result, status_code: 200 };
      }

      if (download) {
        return {
          success: true,
          raw_body: result.code,
          headers: {
            'Content-Type': 'text/x-python; charset=utf-8',
            'Content-Disposition': 'attachment; filename="' + result.filename + '"',
            'X-LLM-Access': result.llm_access,
          },
          status_code: 200,
        };
      }

      return { success: true, data: result, status_code: 200 };
    } catch (e: any) {
      if (e instanceof CopilotChoiceUnknownError) return e.response();
      console.error('[WorkflowController] generatePython failed: ' + (e?.message ?? e));
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /**
   * The Export download (mirrors WorkflowController::langGraphZipResponse): one generation result as a zip
   * whose entries all sit under one folder -- the result's root for a package, the script's own name for a
   * single file -- with ARCHITECTURE.md beside the code and, for a single file, the requirements.txt,
   * .env.example and README.md it carries under 'package_files'. Named "<workflow>_<mode>.zip".
   */
  static langGraphZipResponse(result: any, mode: string): ControllerResult {
    let folder: string;
    let files: Array<{ path: string; code: string; encoding?: string }>;
    if (result.files !== undefined) {
      folder = result.root;
      files = result.files;
    } else {
      folder = String(result.filename).replace(/\.py$/, '');
      files = [{ path: result.filename, code: result.code }];
      if ((result.architecture ?? null) !== null) {
        // none for an ingestion pipeline
        files.push({ path: 'ARCHITECTURE.md', code: result.architecture });
      }
      // requirements.txt, .env.example, README.md: the script reads the .env beside it.
      files.push(...(result.package_files ?? []));
    }
    // "dispatcher_demo_modular_swarm" / "dispatcher_demo_langgraph" -> "dispatcher_demo"
    const slug = folder.replace(/_(langgraph|modular|a2a|adk|maf|nooa)(_a2a)?(_swarm)?$/, '');
    const bytes = zipFiles(
      files.map((f) => ({
        name: `${folder}/${f.path}`,
        // A binary file (a skill's image, a Start document) travels base64-encoded.
        data: (f.encoding ?? '') === 'base64' ? Buffer.from(f.code, 'base64') : Buffer.from(f.code, 'utf8'),
      })),
    );
    return {
      success: true,
      raw_body: bytes,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${slug}_${mode}.zip"`,
        'Content-Length': String(bytes.length),
      },
      status_code: 200,
    };
  }

  /**
   * GET /api/v1/workflows/{id}/generate-adk | generate-maf | generate-nooa (mirrors WorkflowController::generateAdk /
   * generateMaf / generateNooa). The workflow compiled for Google ADK, Microsoft Agent Framework or NVIDIA NOOA, in
   * the code structure the query names (as generate-python): ?modular=1 (or ?package=1) agents in separate files --
   * a package {root, files}; ?a2a=1 one A2A agent server per node + an orchestrator {root, files}; else a single
   * file {filename, code}, raw with ?download=1. ?format=zip returns the structure as one zip.
   */
  async generateAdk(ctx: Ctx): Promise<ControllerResult> {
    return this.compiledTargetResponse(ctx, ADKGenerator, 'adk');
  }

  async generateMaf(ctx: Ctx): Promise<ControllerResult> {
    return this.compiledTargetResponse(ctx, MAFGenerator, 'maf');
  }

  async generateNooa(ctx: Ctx): Promise<ControllerResult> {
    return this.compiledTargetResponse(ctx, NOOAGenerator, 'nooa');
  }

  /** The shared body of generate-adk / -maf / -nooa: the generator class differs, nothing else. */
  private async compiledTargetResponse(ctx: Ctx, Generator: new (...args: any[]) => any, target: string): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    const q: any = ctx.query ?? {};
    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }
    const mode = (q.a2a ?? '0') === '1' ? 'a2a' : (q.modular ?? '0') === '1' || !phpEmpty(q.package ?? null) ? 'modular' : 'single';
    const zip = (q.format ?? '') === 'zip';
    try {
      if (!(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }
      const priv = await this.robotPrivateSkills(workflowId);
      if (priv.length > 0) return RobotSkillPolicy.refusal(priv);
      // A packaged Start document is copied only from this user's own document storage.
      const gen = new Generator(
        this.workflowRepository,
        this.graphRepository,
        new AgentRepository(),
        await this.compileSkillsRoot(workflowId),
        new StartDocumentStore(await this.getUserStorageFolder(userId), null, WorkflowController.NODE_DOCS_LOCAL_ROOT),
      );
      // Keys or GitHub Copilot: the choice of the user whose keys the package gets (the robot's for a robot workflow).
      const llmAccess = await CopilotCompile.mode(workflowId, phpIntval(userId));
      gen.withServerSettings(ctx.body?.server_settings ?? []);   // POST: the README's MCP server settings
      gen.withLlmAccess(llmAccess);
      const result: any = mode === 'a2a' ? await gen.generateA2A(workflowId, String(userId))
        : mode === 'modular' ? await gen.generatePackage(workflowId, String(userId))
        : await gen.generate(workflowId, String(userId));
      // The editor writes COPILOT_GITHUB_TOKEN instead of provider keys into a Copilot package's .env.
      result.llm_access = llmAccess;
      if (zip) {
        return WorkflowController.langGraphZipResponse(result, `${target}_${mode}`);
      }
      if (mode === 'single' && (q.download ?? '0') === '1') {
        return {
          success: true,
          raw_body: result.code,
          headers: {
            'Content-Type': 'text/x-python; charset=utf-8',
            'Content-Disposition': 'attachment; filename="' + result.filename + '"',
            'X-LLM-Access': result.llm_access,
          },
          status_code: 200,
        };
      }
      return { success: true, data: result, status_code: 200 };
    } catch (e: any) {
      if (e instanceof CopilotChoiceUnknownError) return e.response();
      console.error(`[WorkflowController] generate-${target} (${mode}) failed: ` + (e?.message ?? e));
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /** GET /api/v1/workflows/{id} */
  async show(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    const query: any = ctx.query ?? {};

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }

    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }

    try {
      if (!(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }

      const includeGraph = (query.include_graph ?? 'true') !== 'false';
      const workflow = await this.workflowRepository.findById(workflowId, includeGraph);

      if (!workflow) {
        return { success: false, error: 'Workflow not found', status_code: 404 };
      }

      const own = this.ownership();
      return {
        success: true,
        data: { ...workflowToArray(workflow), is_robot: await own.isRobotOwned(workflowId), locked: await own.isLocked(workflowId) },
        status_code: 200,
      };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /** PUT /api/v1/workflows/{id} */
  async update(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    const body: any = ctx.body ?? {};

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }

    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }

    try {
      if (!(await this.workflowRepository.isOwner(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }
      const locked = await this.lockedGuard(workflowId);
      if (locked) return locked;

      const workflow = await this.workflowRepository.findById(workflowId);

      if (!workflow) {
        return { success: false, error: 'Workflow not found', status_code: 404 };
      }

      // PHP isset() == present AND not null.
      const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
      const isset = (k: string) => has(k) && body[k] !== null;

      if (isset('name')) workflow.name = body.name;
      if (isset('description')) workflow.description = body.description;
      if (isset('steps')) workflow.steps = body.steps;
      if (isset('triggers')) workflow.triggers = body.triggers;
      if (isset('variables')) workflow.variables = body.variables;
      if (isset('enabled')) workflow.enabled = phpBool(body.enabled);
      if (isset('workspace_id')) workflow.workspaceId = body.workspace_id;
      if (isset('output_storage_enabled')) workflow.outputStorageEnabled = phpBool(body.output_storage_enabled);
      if (has('output_folder')) workflow.outputFolder = body.output_folder; // array_key_exists — null allowed
      // Orchestration is a property of the workflow, not of a build: the live
      // interpreter and every compile target read the same value.
      if (isset('orchestration')) workflow.orchestration = normalizeOrchestration(body.orchestration);
      // Kind stays as stored unless the payload names one (an editor save may omit it).
      if (isset('kind')) workflow.kind = normalizeKind(body.kind);

      const hasGraph = !phpEmpty(body.definition?.nodes) || !phpEmpty(body.graph?.nodes);

      if (isset('steps') && !hasGraph) {
        const errors = validateSteps(workflow.steps);
        if (errors.length > 0) {
          return {
            success: false,
            error: 'Invalid workflow steps',
            validation_errors: errors,
            status_code: 400,
          };
        }
      }

      // Names are unique per owner (uq_workflows_user_name): a robot workflow renamed onto another robot workflow's name.
      if (isset('name') && (await this.nameTaken(workflow.userId as number, phpStr(body.name), workflowId))) {
        return WorkflowController.nameTakenResponse(phpStr(body.name));
      }

      // Links resolve against the workflow's OWNER (and the robot's rows when the owner is the robot or may use
      // it), never the editor's own rows; a robot workflow may link only what the robot can use. Checked before
      // anything is written.
      let resolved: { nodes: any[]; edges: any[] } | null = null;
      if (hasGraph) {
        const graphData = body.definition ?? body.graph ?? {};
        const nodes = graphData.nodes ?? graphData.steps ?? [];
        const edges = graphData.edges ?? [];
        const owner = workflow.userId as number;
        const own = this.ownership();
        const refs = new WorkflowRefResolver();
        resolved = await refs.resolve(owner, nodes, edges, await own.linkRobotFor(owner), workflow.name, Number(workflowId));
        if (owner === (await own.robotId())) {
          const foreign = await refs.foreignToRobot(owner, resolved.nodes);
          if (foreign.length > 0) throw new UnresolvedRefsException(foreign);
        }
      }

      let updated: Workflow;
      try {
        updated = await this.workflowRepository.update(workflow);
      } catch (e: any) {
        // lost a race for the name (MySQL duplicate key, SQLSTATE 23000)
        if (isset('name') && isDuplicateKey(e)) {
          return WorkflowController.nameTakenResponse(phpStr(body.name));
        }
        throw e;
      }

      if (resolved !== null) {
        await this.graphRepository.saveGraph(workflowId, resolved.nodes, resolved.edges);
        updated = (await this.workflowRepository.findById(workflowId, true))!;
      }

      return {
        success: true,
        data: workflowToArray(updated),
        message: 'Workflow updated successfully',
        status_code: 200,
      };
    } catch (e: any) {
      if (e instanceof UnresolvedRefsException) {
        return { success: false, error: 'unknown references', error_code: 'unknown_references', missing: e.missing, status_code: 422 };
      }
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /** Another workflow of this owner already has the name. */
  private async nameTaken(ownerId: number, name: string, workflowId: number): Promise<boolean> {
    const r = await sql<any>`SELECT 1 AS one FROM agent_workflows WHERE user_id = ${ownerId} AND name = ${name} AND id <> ${workflowId}`.execute(db);
    return r.rows.length > 0;
  }

  private static nameTakenResponse(name: string): ControllerResult {
    return { success: false, error_code: 'name_taken', error: `A workflow named "${name}" already exists.`, status_code: 409 };
  }

  /** DELETE /api/v1/workflows/{id} */
  async destroy(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }

    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }

    try {
      if (!(await this.workflowRepository.isOwner(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }
      const locked = await this.lockedGuard(workflowId);
      if (locked) return locked;

      await this.workflowRepository.delete(workflowId);

      return { success: true, message: 'Workflow deleted successfully', status_code: 200 };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /** POST /api/v1/workflows/{id}/toggle */
  async toggle(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }

    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }

    try {
      if (!(await this.workflowRepository.isOwner(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }
      const locked = await this.lockedGuard(workflowId);
      if (locked) return locked;

      await this.workflowRepository.toggleEnabled(workflowId);
      const workflow = (await this.workflowRepository.findById(workflowId))!;

      return {
        success: true,
        data: workflowToApiArray(workflow),
        message: workflow.enabled ? 'Workflow enabled' : 'Workflow disabled',
        status_code: 200,
      };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /** POST /api/v1/workflows/{id}/duplicate */
  async duplicate(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    const body: any = ctx.body ?? {};

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }

    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }

    try {
      if (!(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }

      const newName = body.name ?? null;
      const duplicated = await this.workflowRepository.duplicate(workflowId, userId, newName);

      if (!duplicated) {
        return { success: false, error: 'Failed to duplicate workflow', status_code: 500 };
      }

      return {
        success: true,
        data: { id: duplicated.id, name: duplicated.name },
        message: 'Workflow duplicated successfully',
        status_code: 201,
      };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /**
   * PUT /api/v1/workflows/{id}/owner  body {owner: 'robot', confirm: bool}
   * confirm false: what the transfer would do (WorkflowOwnerTransfer.preview); true: move it to the robot.
   */
  async owner(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    const body: any = ctx.body ?? {};
    if (userId <= 0) return { success: false, error: 'Authentication required', status_code: 401 };
    if ((body.owner ?? null) !== 'robot') {
      return { success: false, error: "owner must be 'robot'", error_code: 'invalid', status_code: 422 };
    }
    if (await new RobotPolicy(appConfig).canUse(userId)) {
      await RobotAccount.ensure(); // before ownership() reads the robot's id
    }
    try {
      const transfer = new WorkflowOwnerTransfer(this.ownership(), this.skillPolicy());
      const preview = await transfer.preview(userId, workflowId);
      const locked = await this.lockedGuard(workflowId);
      if (locked) return locked;
      const data = (body.confirm ?? false) === true ? await transfer.toRobot(userId, workflowId) : preview;
      return { success: true, data, status_code: 200 };
    } catch (e) {
      if (e instanceof PrivateSkillsRefused) return RobotSkillPolicy.refusal(e.skills);
      if (!(e instanceof WorkflowTransferError)) throw e;
      return {
        success: false,
        error: e.message,
        error_code: e.kind,
        status_code: e.status,
        ...(e.clashes.length > 0 ? { clashes: e.clashes } : {}),
      };
    }
  }

  /** GET /api/v1/workflows/{id}/executions */
  async executions(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    const query: any = ctx.query ?? {};

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }

    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }

    try {
      if (!(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }

      const limit = query.limit !== undefined && query.limit !== null ? phpIntval(query.limit) : 50;
      const offset = query.offset !== undefined && query.offset !== null ? phpIntval(query.offset) : 0;

      // WorkflowRunner not ported — plain DB read of agent_workflow_executions only.
      const executions = await this.workflowRepository.getExecutionHistory(workflowId, limit, offset);

      return {
        success: true,
        data: executions,
        count: executions.length,
        status_code: 200,
      };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /** GET /api/v1/workflows/{id}/outputs — list all stored outputs for a workflow. */
  async listOutputs(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }

    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }

    try {
      if (!(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }

      const outputStorage = new WorkflowOutputStorage();
      const result = await outputStorage.listOutputs(workflowId, await this.ownership().runAs(userId, workflowId));

      return { ...result, status_code: 200 };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /** GET /api/v1/workflows/{id}/outputs/{filename} — get a specific workflow output file. */
  async getOutput(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    const filename = ctx.params.filename ?? '';

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }

    if (!workflowId || phpEmpty(filename)) {
      return { success: false, error: 'Workflow ID and filename are required', status_code: 400 };
    }

    try {
      if (!(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }

      const outputStorage = new WorkflowOutputStorage();
      const result = await outputStorage.getOutput(workflowId, await this.ownership().runAs(userId, workflowId), filename);

      return { ...result, status_code: result.success ? 200 : 404 };
    } catch (e: any) {
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /**
   * GET /api/v1/workflows/runs/{runId}/events — read back the persisted JSONL for a workflow run
   * (written by WorkflowRunLog during GraphWorkflowRunner.run/run-stream). Mirrors
   * WorkflowController::runEvents(): auth gate, 32-hex runId validation (also enforced by the route's
   * param regex), 404 when the log file doesn't exist.
   */
  async runEvents(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    if (!userId) {
      return { error: 'Authentication required', status_code: 401 };
    }

    const runId = String(ctx.params?.runId ?? '');
    if (!/^[a-f0-9]{32}$/.test(runId)) {
      return { error: 'Invalid runId', status_code: 400 };
    }

    const log = new WorkflowRunLog(WorkflowRunLog.defaultDir({}));
    const events = log.read(runId);
    if (events === null) {
      return { error: 'Run not found', status_code: 404 };
    }

    return { run_id: runId, events, status_code: 200 };
  }

  /**
   * POST /api/v1/workflows/tool-result — browser posts a client-side skill result back.
   * Mirrors WorkflowController::toolResult(): auth gate, 32-char-hex tool_call_id validation, then
   * SkillToolBridge.writeResult(id, WHOLE body). No DB, no per-user check beyond auth — the
   * tool_call_id is 32-char random hex (~128 bits) so a forged POST can't collide with a real
   * pending call.
   */
  /** Test seam: the runner a playbook node runs on. */
  playbookRunnerFactory: () => PlaybookNodeRunner = () => new PlaybookNodeRunner();

  /**
   * POST /api/v1/workflows/playbook-node/run — the editor runs one playbook node (attended: gates go
   * to the person at the editor), streamed as SSE: every interpreter event as `data:`, then
   * `event: done` with {output, run_id, status, gate, exit} or `event: error`. A from-input node reads
   * the robot's published copy named by the job; a linked node reads its playbook_id for its owner.
   * Mirrors WorkflowController::runPlaybookNode.
   */
  async runPlaybookNode(req: Request, res: Response): Promise<void> {
    const ctx = buildCtx(req);
    const userId = Math.trunc(Number(ctx.user_id ?? 0)) || 0;
    const body: any = ctx.body ?? {};
    // A locked robot workflow's node does not run (checked after access: runAs is the caller's otherwise). Read
    // before the headers go out: the refusal is a 423.
    const workflowId = phpIntval(body.workflow_id ?? 0);
    const lockedName = userId && workflowId > 0 ? await this.ownership().lockedRunName(userId, workflowId) : null;

    res.status(userId && lockedName !== null ? 423 : 200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') (res as any).flushHeaders();

    const write = (s: string) => {
      if (!res.writableEnded) res.write(s);
    };
    const sseCallback = (event: Record<string, any>) => write('data: ' + JSON.stringify(event) + '\n\n');
    const finish = (event: string, data: any) => {
      write(`event: ${event}\n` + 'data: ' + JSON.stringify(data) + '\n\n');
      if (!res.writableEnded) res.end();
    };

    if (!userId) {
      finish('error', { error: 'Authentication required' });
      return;
    }

    if (lockedName !== null) {
      finish('error', WorkflowController.lockedResponse(lockedName));
      return;
    }

    const nodeConfig: Record<string, any> = body.node_config !== null && typeof body.node_config === 'object' && !Array.isArray(body.node_config)
      ? { ...body.node_config } : {};
    const prompt = String(body.prompt ?? '');
    // The first parent's text names the playbook and the job (as on the server engine); the prompt when absent.
    const parentText = typeof body.parent_text === 'string' ? body.parent_text : prompt;

    try {
      const fromInput = PlaybookSource.isFromInput(nodeConfig);
      let reason: string | null = null;
      let result: Record<string, any> = {};
      if (fromInput) {
        // The playbook is named by the job in the request text (the robot's published copy).
        const src = await PlaybookSource.fromInput(userId, nodeConfig, parentText);
        if (src.ok) {
          nodeConfig.playbook = src.text;
          delete nodeConfig.playbook_id;
        } else {
          reason = src.reason;
        }
      } else if (nodeConfig.playbook_id !== undefined && nodeConfig.playbook_id !== null) {
        // A node linked to the collection sends playbook_id; the text is read here, for its owner.
        const pb = await new PlaybookStore().get(userId, phpIntval(nodeConfig.playbook_id), await this.ownership().robotFor(userId));
        if (pb === null) throw new Error(`Playbook #${nodeConfig.playbook_id} not found`);
        nodeConfig.playbook = pb.text;
      }
      const hasExits = Array.isArray(nodeConfig.exits) ? nodeConfig.exits.length > 0
        : nodeConfig.exits !== null && typeof nodeConfig.exits === 'object' && Object.keys(nodeConfig.exits).length > 0;
      let transcript = '';
      if (reason === null) {
        try {
          // Attended: gates go to the person at the editor. A robot workflow's node (workflow_id)
          // takes its tools from the robot's MCP servers; the run and its gates stay the caller's.
          const mcpUser = workflowId > 0 ? await this.ownership().runAs(userId, workflowId) : userId;
          result = await this.playbookRunnerFactory().run(userId, nodeConfig, prompt, sseCallback, false, mcpUser);
          transcript = String(result.output ?? '');
          reason = PlaybookOutcome.reason(String(result.status ?? ''), result.gate ?? null);
        } catch (e) {
          if (!hasExits) throw e;
          reason = PlaybookOutcome.errorReason(e);
        }
      }
      const out = PlaybookOutcome.nodeResult(reason, transcript, fromInput || hasExits ? PlaybookSource.jobLine(parentText) : null);
      result.exit = out.exit;
      // An old one-output node keeps its transcript as it was (no failure line, no exit routing).
      if (hasExits || fromInput) result.output = out.text;
      finish('done', result);
    } catch (e: any) {
      finish('error', { error: e?.message ?? String(e) });
    }
  }

  async toolResult(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    if (!userId) {
      return { error: 'Authentication required', status_code: 401 };
    }

    const body: any = ctx.body ?? {};
    const toolCallId = String(body.tool_call_id ?? '');
    if (toolCallId === '' || !/^[a-f0-9]{32}$/.test(toolCallId)) {
      return { error: 'Invalid tool_call_id', status_code: 400 };
    }

    // Pass the WHOLE body — it carries { tool_call_id, success, output, log_messages?, outputs?, error? }.
    SkillToolBridge.writeResult(toolCallId, body);
    return { success: true };
  }

  /**
   * POST /api/v1/workflows/{id}/run — execute a workflow (JSON, non-streaming).
   * Mirrors WorkflowController::run(): validation order, app-key scope gate, graph-vs-steps branch,
   * and the status_code = success ? 200 : 500 convention.
   */
  /**
   * POST /api/v1/workflows/run — run the caller's workflow named body.workflow (exact name), as run() does.
   * Mirrors WorkflowController::runByName.
   */
  async runByName(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const body: any = ctx.body ?? {};
    const name = String(body.workflow ?? '').replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, '');
    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (name === '') {
      return { success: false, error: 'A "workflow" name is required', status_code: 400 };
    }
    let row = (await sql<any>`SELECT id FROM agent_workflows WHERE user_id = ${userId} AND name = ${name} LIMIT 1`.execute(db)).rows[0];
    const robot = await this.ownership().robotFor(userId);
    if (!row && robot !== null) {
      row = (await sql<any>`SELECT id FROM agent_workflows WHERE user_id = ${robot} AND name = ${name} LIMIT 1`.execute(db)).rows[0];
    }
    if (!row) {
      return { success: false, error: `No workflow named "${name}" found for this account`, status_code: 404 };
    }
    return this.run({ ...ctx, params: { ...(ctx.params ?? {}), id: String(phpIntval(row.id)) } });
  }

  /** Test seam: the live overlay's clock, sleep and connection length. */
  liveClock = { now: () => Date.now() / 1000, sleep: (s: number) => new Promise<void>((r) => setTimeout(r, s * 1000)), maxSeconds: 50.0 };

  /**
   * GET /api/v1/workflows/{id}/live — the live overlay: the workflow's run events after ?cursor, the user's
   * active row every 5 s, a ping every 15 s, then "bye" with the cursor (LiveFeed + LiveStream).
   * Mirrors WorkflowController::live.
   */
  async live(req: Request, res: Response): Promise<void> {
    const ctx = buildCtx(req);
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') (res as any).flushHeaders();
    let aborted = false;
    req.on?.('close', () => { aborted = true; });
    const emit = (event: string, data: Record<string, any>) => {
      if (res.writableEnded) return;
      res.write(event === 'ping' ? ': ping\n\n' : `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      if (!userId || !workflowId || !(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
        emit('error', { error: userId ? 'Workflow not found or access denied' : 'Authentication required' });
        return;
      }
      const log = new WorkflowRunLog(WorkflowRunLog.defaultDir(appConfig));
      const active = new ActiveWorkflowService();
      const activeOwner = await this.ownership().runAs(userId, workflowId);
      const cursor = typeof ctx.query?.cursor === 'string' ? ctx.query.cursor : null;
      await LiveStream.run(
        (c) => LiveFeed.next(log, workflowId, c),
        // a person's own row (whichever workflow it is, as GET /workflows/active); a robot workflow's own row of the robot's several
        activeOwner === userId ? () => active.get(userId) : () => active.forWorkflow(workflowId),
        emit,
        this.liveClock.sleep,
        this.liveClock.now,
        () => aborted || res.writableEnded,
        cursor === '' ? null : cursor,
        this.liveClock.maxSeconds,
      );
    } finally {
      if (!res.writableEnded) res.end();
    }
  }

  async run(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    const body: any = ctx.body ?? {};

    if (!userId) {
      return { success: false, error: 'Authentication required', status_code: 401 };
    }
    if (!workflowId) {
      return { success: false, error: 'Workflow ID is required', status_code: 400 };
    }

    // App-key auth is scope-gated (inert under the TS middleware, which never sets auth_type=app_key).
    if (ctx.auth_type === 'app_key') {
      const scopes: any[] = (ctx as any).app_key_scopes ?? [];
      const scopeAllowed = scopes.includes('workflows:run') || scopes.includes(`workflows:run:${workflowId}`);
      if (!scopeAllowed) {
        return {
          success: false,
          error: 'App key not authorized for this workflow (missing scope workflows:run)',
          status_code: 403,
        };
      }
    }

    try {
      if (!(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
        return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
      }
      const priv = await this.robotPrivateSkills(workflowId);
      if (priv.length > 0) return RobotSkillPolicy.refusal(priv);
      const locked = await this.lockedGuard(workflowId);
      if (locked) return locked;

      const workflow = await this.workflowRepository.findById(workflowId);
      if (!workflow) {
        return { success: false, error: 'Workflow not found', status_code: 404 };
      }
      if (!workflow.enabled) {
        return { success: false, error: 'Workflow is disabled', status_code: 400 };
      }

      // A swarm is a conversation, not a run: one active agent at a time,
      // control moving by handoff, and state held between prompts. This
      // endpoint walks the graph topologically, so it would execute Start's
      // fan-out concurrently — the DAG reading of a canvas that means
      // something else entirely. v1(a) implements the swarm in the editor's
      // interpreter only, so refuse here rather than silently running the
      // wrong architecture.
      if (workflow.orchestration === 'swarm') {
        return {
          success: false,
          error: 'This workflow is set to swarm orchestration, which runs as a conversation in the editor. Open it and click Start.',
          status_code: 400,
        };
      }

      const inputVariables = body.variables ?? body.inputs ?? {};

      const hasGraphNodes = await this.graphRepository.getNodes(workflowId);
      const isGraphWorkflow = hasGraphNodes.length > 0;

      // Run the workflow with the appropriate runner: a robot workflow runs (and is recorded) as the robot
      const runAs = await this.ownership().runAs(userId, workflowId);
      let result: Record<string, any>;
      if (isGraphWorkflow) {
        result = await new GraphWorkflowRunner().setProviderList(GraphWorkflowRunner.providerListFor()).run(workflow, runAs, inputVariables);
      } else {
        result = await new WorkflowRunner().run(workflow, runAs, inputVariables);
      }

      result.status_code = result.success ? 200 : 500;
      return result as ControllerResult;
    } catch (e: any) {
      if (e instanceof CopilotChoiceUnknownError) return e.response();
      return { success: false, error: e?.message ?? '', status_code: 500 };
    }
  }

  /**
   * A run-stream run is attended only when the request body sets `attended: true`: the caller can answer a twin's
   * documentation step (client_tool_call twin_pause). Otherwise such a step stops the run at once.
   */
  static runIsAttended(body: Record<string, any>): boolean {
    return (body?.attended ?? false) === true;
  }

  /**
   * POST /api/v1/workflows/{id}/run-stream — execute a workflow with SSE streaming.
   * Raw Express handler (mirrors WorkflowController::runStream). Sets SSE headers, emits node/workflow
   * frames through a StreamContext whose callback writes plain `data: <json>\n\n`, and terminates with
   * `data: [DONE]\n\n`. Validation failures are emitted as SSE `{type:'error'}` frames (NOT HTTP
   * status codes), exactly as PHP does after the headers are already sent.
   */
  async runStream(req: Request, res: Response): Promise<void> {
    const ctx = buildCtx(req);
    const userId = this.getUserId(ctx);
    const workflowId = this.getWorkflowId(ctx);
    const body: any = ctx.body ?? {};

    // SSE headers (mirror PHP runStream).
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') (res as any).flushHeaders();

    const sseCallback = (event: Record<string, any>) => {
      if (!res.writableEnded) res.write('data: ' + JSON.stringify(event) + '\n\n');
    };
    const done = () => {
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n');
        res.end();
      }
    };

    if (!userId) {
      sseCallback({ type: 'error', error: 'Authentication required' });
      done();
      return;
    }
    if (!workflowId) {
      sseCallback({ type: 'error', error: 'Workflow ID is required' });
      done();
      return;
    }

    try {
      if (!(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
        sseCallback({ type: 'error', error: 'Workflow not found or access denied' });
        done();
        return;
      }
      const priv = await this.robotPrivateSkills(workflowId);
      if (priv.length > 0) {
        sseCallback({ type: 'error', error: RobotSkillPolicy.MESSAGE, code: 'private_skills', skills: priv });
        done();
        return;
      }
      const locked = await this.lockedGuard(workflowId);
      if (locked) {
        sseCallback({ type: 'error', error: locked.error });
        done();
        return;
      }

      const workflow = await this.workflowRepository.findById(workflowId);
      if (!workflow) {
        sseCallback({ type: 'error', error: 'Workflow not found' });
        done();
        return;
      }
      if (!workflow.enabled) {
        sseCallback({ type: 'error', error: 'Workflow is disabled' });
        done();
        return;
      }

      // See run(): a swarm cannot be walked topologically, and running it
      // as a DAG would execute Start's fan-out concurrently instead of
      // handing one conversation between agents.
      if (workflow.orchestration === 'swarm') {
        sseCallback({
          type: 'error',
          error: 'This workflow is set to swarm orchestration, which runs as a conversation in the editor. Open it and click Start.',
        });
        done();
        return;
      }

      const inputVariables = body.variables ?? body.inputs ?? {};

      // Inline browser-shipped skill/document bundles. Accepted for contract parity; their CONTENT is
      // ignored for 2a (no skill agents — see GraphWorkflowRunner deferrals).
      const clientSkills = body.client_skills && typeof body.client_skills === 'object' ? body.client_skills : {};
      const inlineDocuments = body.inline_documents && typeof body.inline_documents === 'object' ? body.inline_documents : {};
      const scratchFiles = Array.isArray(body.scratch_files) ? body.scratch_files : [];

      const hasGraphNodes = await this.graphRepository.getNodes(workflowId);
      const isGraphWorkflow = hasGraphNodes.length > 0;

      if (isGraphWorkflow) {
        const validationErrors = await this.graphRepository.validateGraph(workflowId);
        if (validationErrors.length > 0) {
          sseCallback({ type: 'error', error: 'Invalid workflow: ' + validationErrors.join(', ') });
          done();
          return;
        }

        // A robot workflow runs (and is recorded) as the robot. The stream context keeps the caller: the browser at
        // the editor answers its client tools.
        const streamContext = new StreamContext(sseCallback, userId);
        const runner = new GraphWorkflowRunner().setStreamContext(streamContext).setProviderList(GraphWorkflowRunner.providerListFor());
        // Unattended unless the caller says it can answer a twin_pause (GraphWorkflowRunner.setAttended).
        runner.setAttended(WorkflowController.runIsAttended(body));
        await runner.run(workflow, await this.ownership().runAs(userId, workflowId), inputVariables, clientSkills, inlineDocuments, scratchFiles);
      } else {
        // Old-style (steps) workflow — no streaming support.
        sseCallback({ type: 'info', message: 'Step-based workflow - running without streaming' });
        const result = await new WorkflowRunner().run(workflow, await this.ownership().runAs(userId, workflowId), inputVariables);
        sseCallback({
          type: 'workflow_complete',
          success: result.success ?? false,
          output: result.output ?? null,
          node_outputs: result.node_outputs ?? [],
        });
      }
    } catch (e: any) {
      if (e instanceof CopilotChoiceUnknownError) sseCallback({ type: 'error', error: e.message, code: CopilotChoiceUnknownError.CODE });
      else sseCallback({ type: 'error', error: e?.message ?? 'Unknown error' });
    }

    done();
  }

  // ---- Node documents (attached to workflow_nodes.config['documents']) --------------------
  // Faithful mirror of WorkflowController.php saveDocumentMetadata / listNodeDocuments /
  // deleteNodeDocument. Files themselves live in the browser's local FS (storage:'local'); the
  // backend only stores the metadata inside the node's config. The remote/universalFS delete branch
  // is NOT ported (documents are saved storage:'local'; deletion of local files is the browser's job).

  /** POST /api/v1/workflows/:id/nodes/:nodeId/documents/metadata */
  async saveDocumentMetadata(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = phpIntval(ctx.params.id);
    const nodeId = phpIntval(ctx.params.nodeId);
    if (!userId) return { status_code: 401, success: false, error: 'Authentication required' };
    if (!workflowId || !nodeId) return { status_code: 400, success: false, error: 'Workflow ID and Node ID are required' };
    if (!(await this.workflowRepository.isOwner(userId, workflowId, await this.ownership().robotFor(userId)))) {
      return { status_code: 404, success: false, error: 'Workflow not found or access denied' };
    }
    const locked = await this.lockedGuard(workflowId);
    if (locked) return locked;
    const node = await this.graphRepository.getNode(nodeId);
    if (!node || phpIntval(node.workflow_id) !== workflowId) return { status_code: 404, success: false, error: 'Node not found' };

    const docData = ctx.body?.document ?? null;
    if (!docData || phpEmpty(docData.id) || phpEmpty(docData.name)) {
      return { status_code: 400, success: false, error: 'Document metadata required (id, name)' };
    }
    const document = {
      id: docData.id,
      name: docData.name,
      path: docData.path ?? null,
      localUri: docData.localUri ?? null,
      mimeType: docData.mimeType ?? 'application/octet-stream',
      size: docData.size ?? 0,
      storage: 'local',
      addedAt: docData.addedAt ?? new Date().toISOString(),
    };
    // getNode may return config as [] (empty); coerce to an object so the documents key persists.
    let config: any = node.config;
    if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
    if (!Array.isArray(config.documents)) config.documents = [];
    config.documents.push(document);
    await this.graphRepository.updateNode(nodeId, {
      config,
      node_type: node.node_type,
      agent_id: node.agent_id,
      pos_x: node.pos_x,
      pos_y: node.pos_y,
    });
    return { status_code: 201, success: true, document, message: 'Document metadata saved' };
  }

  /** GET /api/v1/workflows/:id/nodes/:nodeId/documents */
  async listNodeDocuments(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = phpIntval(ctx.params.id);
    const nodeId = phpIntval(ctx.params.nodeId);
    if (!userId) return { status_code: 401, success: false, error: 'Authentication required' };
    if (!workflowId || !nodeId) return { status_code: 400, success: false, error: 'Workflow ID and Node ID are required' };
    if (!(await this.workflowRepository.canUserAccess(userId, workflowId, await this.ownership().robotFor(userId)))) {
      return { status_code: 404, success: false, error: 'Workflow not found or access denied' };
    }
    const node = await this.graphRepository.getNode(nodeId);
    if (!node || phpIntval(node.workflow_id) !== workflowId) return { status_code: 404, success: false, error: 'Node not found' };
    const documents = (node.config && node.config.documents) || [];
    return { success: true, documents, count: documents.length };
  }

  /** DELETE /api/v1/workflows/:id/nodes/:nodeId/documents/:docId */
  async deleteNodeDocument(ctx: Ctx): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = phpIntval(ctx.params.id);
    const nodeId = phpIntval(ctx.params.nodeId);
    const docId = ctx.params.docId ?? '';
    if (!userId) return { status_code: 401, success: false, error: 'Authentication required' };
    if (!workflowId || !nodeId || phpEmpty(docId)) {
      return { status_code: 400, success: false, error: 'Workflow ID, Node ID, and Document ID are required' };
    }
    if (!(await this.workflowRepository.isOwner(userId, workflowId, await this.ownership().robotFor(userId)))) {
      return { status_code: 404, success: false, error: 'Workflow not found or access denied' };
    }
    const locked = await this.lockedGuard(workflowId);
    if (locked) return locked;
    const node = await this.graphRepository.getNode(nodeId);
    if (!node || phpIntval(node.workflow_id) !== workflowId) return { status_code: 404, success: false, error: 'Node not found' };

    let config: any = node.config;
    if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
    const documents = Array.isArray(config.documents) ? config.documents : [];
    const updated = documents.filter((d: any) => d.id !== docId);
    if (updated.length === documents.length) return { status_code: 404, success: false, error: 'Document not found' };

    config.documents = updated;
    await this.graphRepository.updateNode(nodeId, {
      config,
      node_type: node.node_type,
      agent_id: node.agent_id,
      pos_x: node.pos_x,
      pos_y: node.pos_y,
    });
    return { success: true, message: 'Document deleted successfully' };
  }

  // ---- uploadNodeDocument (multipart) ------------------------------------------------------
  // Constants mirror the PHP WorkflowController NODE DOCUMENT ATTACHMENT section.

  private static readonly DOC_ROOT_FOLDER = 'synergyaichatroot';
  private static readonly MAX_DOC_FILE_SIZE = 1024 * 1024; // 1MB

  private static readonly ALLOWED_DOC_MIME_TYPES = [
    'text/plain', 'text/markdown', 'text/csv', 'text/html', 'text/css',
    'application/json', 'application/xml', 'application/pdf',
    'image/png', 'image/jpeg', 'image/gif', 'image/webp',
    'text/x-python', 'text/x-php', 'application/javascript',
    'application/x-httpd-php', 'text/x-java', 'text/x-c', 'text/x-c++',
  ];

  /** Local disk root for uploaded node documents (see uploadNodeDocument doc). */
  private static readonly NODE_DOCS_LOCAL_ROOT = path.resolve(__dirname, '../../storage/node-documents');

  /**
   * POST /api/v1/workflows/:id/nodes/:nodeId/documents — upload a document to attach to a
   * workflow node. Mirrors WorkflowController.php uploadNodeDocument.
   *
   * Takes raw (req, res) — like runStream — because multer memoryStorage puts the file on
   * req.file, which the handle(ctx) wrapper does not carry. Response envelope/status codes follow
   * the same status_code convention as handle().
   *
   * PORTING DIVERGENCE (same rationale as WorkflowOutputStorage.ts): PHP stores the bytes through
   * the universalFS PHP adapter (AdapterFactory->connect('Synergyaichat', provider), root_path
   * resolved from universalfs' remote credential store) — a same-process PHP library with no
   * network surface reachable from Node. This port writes the file to local disk at
   * storage/node-documents/<fullPath> instead, where <fullPath> is the exact
   * `synergyaichatroot/{userFolder}/workflow_docs/{workflowId}/{docId}_{filename}` path PHP hands
   * the adapter — so the document metadata recorded in workflow_nodes.config (path/fullPath) is
   * byte-identical to PHP's. PHP's 503 'Storage system (UniversalFS) not available' branch is
   * consequently unreachable here (local disk is always "available"; write failures land in the
   * same catch-all 500 as PHP's adapter exceptions).
   */
  async uploadNodeDocument(req: Request, res: Response): Promise<void> {
    let result: ControllerResult;
    try {
      result = await this.doUploadNodeDocument(buildCtx(req), (req as any).file);
    } catch (e: any) {
      // Mirrors handle()'s catch for errors thrown outside PHP's own try block (repo lookups etc.).
      console.error('[controller error]', e);
      result = { success: false, error: e?.message ?? 'Internal error', status_code: 500 };
    }
    const { status_code = 200, ...body } = result;
    res.status(status_code).json(body);
  }

  private async doUploadNodeDocument(
    ctx: Ctx,
    file?: { buffer: Buffer; originalname?: string; size?: number },
  ): Promise<ControllerResult> {
    const userId = this.getUserId(ctx);
    const workflowId = phpIntval(ctx.params.id);
    const nodeId = phpIntval(ctx.params.nodeId);

    if (!userId) return { success: false, error: 'Authentication required', status_code: 401 };
    if (!workflowId || !nodeId) {
      return { success: false, error: 'Workflow ID and Node ID are required', status_code: 400 };
    }
    if (!(await this.workflowRepository.isOwner(userId, workflowId, await this.ownership().robotFor(userId)))) {
      return { success: false, error: 'Workflow not found or access denied', status_code: 404 };
    }
    const locked = await this.lockedGuard(workflowId);
    if (locked) return locked;
    const node = await this.graphRepository.getNode(nodeId);
    if (!node || phpIntval(node.workflow_id) !== workflowId) {
      return { success: false, error: 'Node not found', status_code: 404 };
    }

    // PHP: empty($_FILES['file']) || error !== UPLOAD_ERR_OK. With multer memoryStorage a missing
    // part leaves req.file undefined (PHP's 'No file uploaded' message); transport-level upload
    // failures are rejected by multer before the handler runs, so PHP's per-error-code
    // getUploadErrorMessage() table has no Node equivalent.
    if (!file || !file.buffer) {
      return { success: false, error: 'No file uploaded', status_code: 400 };
    }

    const size = file.size ?? file.buffer.length;
    if (size > WorkflowController.MAX_DOC_FILE_SIZE) {
      return { success: false, error: 'File exceeds 1MB limit', status_code: 400 };
    }

    const mimeType = this.detectDocMimeType(file.buffer, file.originalname ?? '');
    if (!this.isAllowedDocMimeType(mimeType)) {
      return { success: false, error: `File type not allowed: ${mimeType}`, status_code: 400 };
    }

    try {
      const docId = this.generateDocId();
      const filename = this.sanitizeDocFilename(file.originalname ?? 'file');
      const userFolder = await this.getUserStorageFolder(userId);

      // Storage path: synergyaichatroot/{user_folder}/workflow_docs/{workflowId}/{docId}_{filename}
      const storagePath = `workflow_docs/${workflowId}/${docId}_${filename}`;
      const fullPath = `${WorkflowController.DOC_ROOT_FOLDER}/${userFolder}/${storagePath}`;

      // PHP: adapter->mkdir (errors ignored) + adapter->writeStream. Local-disk equivalent.
      const diskPath = path.join(WorkflowController.NODE_DOCS_LOCAL_ROOT, fullPath);
      fs.mkdirSync(path.dirname(diskPath), { recursive: true });
      fs.writeFileSync(diskPath, file.buffer);

      // NOTE: no `storage` key, matching PHP — deleteNodeDocument treats absent storage as 'remote'.
      const document = {
        id: docId,
        name: filename,
        path: storagePath,
        fullPath,
        mimeType,
        size,
        addedAt: new Date().toISOString(),
      };

      // getNode may return config as [] (empty); coerce to an object so the documents key persists.
      let config: any = node.config;
      if (!config || typeof config !== 'object' || Array.isArray(config)) config = {};
      if (!Array.isArray(config.documents)) config.documents = [];
      config.documents.push(document);
      await this.graphRepository.updateNode(nodeId, {
        config,
        node_type: node.node_type,
        agent_id: node.agent_id,
        pos_x: node.pos_x,
        pos_y: node.pos_y,
      });

      return { success: true, document, message: 'Document uploaded successfully', status_code: 201 };
    } catch (e: any) {
      console.error('[WorkflowController] uploadNodeDocument error: ' + (e?.message ?? e));
      return { success: false, error: 'Failed to upload document: ' + (e?.message ?? ''), status_code: 500 };
    }
  }

  /** Mirrors PHP uniqid('doc_', true): 13 hex chars (seconds + microseconds) + '.' + 8-digit entropy. */
  private generateDocId(): string {
    const ms = Date.now();
    const sec = Math.floor(ms / 1000);
    const usec = (ms % 1000) * 1000 + Math.floor(Math.random() * 1000);
    const hex = sec.toString(16).padStart(8, '0') + usec.toString(16).padStart(5, '0');
    const entropy = String(Math.floor(Math.random() * 100000000)).padStart(8, '0');
    return `doc_${hex}.${entropy}`;
  }

  /** Mirrors PHP getUserStorageFolder: users.storage_folder, defaulting to "user_{id}". */
  private async getUserStorageFolder(userId: number): Promise<string> {
    const r = await sql`SELECT storage_folder FROM users WHERE id = ${userId}`.execute(db);
    const row = r.rows?.[0] as { storage_folder?: string | null } | undefined;
    return row?.storage_folder ?? `user_${userId}`;
  }

  /**
   * Mirrors PHP detectMimeType (finfo + extension fallback). Node has no bundled libmagic, so this
   * approximates finfo: sniff the binary signatures in the allowlist, otherwise fall to the
   * extension map (PHP only consults extensions when finfo says octet-stream, so extension-typed
   * text files — e.g. .md → text/markdown vs finfo's text/plain — may record a more specific,
   * equally-allowed MIME than PHP), and finally treat NUL-free content as text/plain.
   */
  private detectDocMimeType(buf: Buffer, originalName: string): string {
    const sniffed = this.sniffDocMagic(buf);
    if (sniffed) return sniffed;
    const guess = this.guessMimeTypeFromExtension(originalName);
    if (guess !== 'application/octet-stream') return guess;
    return this.looksLikeText(buf) ? 'text/plain' : 'application/octet-stream';
  }

  /** Binary magic signatures for the types in the allowlist (the subset finfo would recognise). */
  private sniffDocMagic(b: Buffer): string | null {
    if (b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf'; // %PDF
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif'; // GIF8
    if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    return null;
  }

  private looksLikeText(b: Buffer): boolean {
    const probe = b.subarray(0, 1024);
    return !probe.includes(0);
  }

  /** Mirrors PHP guessMimeTypeFromExtension (exact match table). */
  private guessMimeTypeFromExtension(filename: string): string {
    const ext = path.extname(filename).replace(/^\./, '').toLowerCase();
    switch (ext) {
      case 'txt': return 'text/plain';
      case 'md': return 'text/markdown';
      case 'html': case 'htm': return 'text/html';
      case 'css': return 'text/css';
      case 'js': return 'application/javascript';
      case 'json': return 'application/json';
      case 'xml': return 'application/xml';
      case 'pdf': return 'application/pdf';
      case 'png': return 'image/png';
      case 'jpg': case 'jpeg': return 'image/jpeg';
      case 'gif': return 'image/gif';
      case 'webp': return 'image/webp';
      case 'csv': return 'text/csv';
      case 'php': return 'text/x-php';
      case 'py': return 'text/x-python';
      case 'java': return 'text/x-java';
      case 'c': case 'h': return 'text/x-c';
      case 'cpp': case 'hpp': return 'text/x-c++';
      case 'sql': return 'application/sql';
      case 'yaml': case 'yml': return 'text/yaml';
      default: return 'application/octet-stream';
    }
  }

  /** Mirrors PHP isAllowedMimeType: any text/* or image/*, else the explicit allowlist. */
  private isAllowedDocMimeType(mimeType: string): boolean {
    if (mimeType.startsWith('text/')) return true;
    if (mimeType.startsWith('image/')) return true;
    return WorkflowController.ALLOWED_DOC_MIME_TYPES.includes(mimeType);
  }

  /** Mirrors PHP sanitizeFilename: basename, [^a-zA-Z0-9._-] → _, cap at 100 (90-char stem + ext). */
  private sanitizeDocFilename(filename: string): string {
    let name = path.basename(filename);
    name = name.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (name.length > 100) {
      const parsed = path.parse(name);
      const ext = parsed.ext.replace(/^\./, '');
      name = parsed.name.slice(0, 90) + '.' + ext;
    }
    return name;
  }
}

// Silence unused-import warnings for the type used only structurally.
export type { Workflow };
