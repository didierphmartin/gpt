import { Kysely, sql } from 'kysely';
import { db } from '../../db/pools';
import { DB } from '../../db/types';
import { agentToArray } from '../AgentRepository';
import {
  array_key_exists, array_map, copy, entries, has, in_array, intval, isEmptyArr, is_array, is_string, jsonDecodeAssoc,
  keysOf, oarr, preg_match, preg_replace, stdObj, strtolower, strval, substr, trim, truthy, values, deepCopy, empty,
  is_numeric, toObject, PhpFloat,
} from './php';
import { CodeNodeEmit } from '../CodeNodeEmit';
import { OutputSchemaCompile } from './OutputSchemaCompile';

/**
 * WorkflowGraphAnalyzer for the LangGraph compiler: the shared DSL-analysis front half, ported from
 * backend/src/AgentTeam/Services/WorkflowGraphAnalyzer.php with PHP's array shapes (keyed arrays are oarr(), so
 * numeric-looking node ids keep their insertion order and json_encode prints what PHP prints).
 *
 *  - static reachableGraph / analyzeGraph / typeOf / dispatchMenus / docNodesFromAnalyzed / docNodes /
 *    skillsFromConfig: pure, no DB.
 *  - analyze(workflowId, userId) / serverIndex(userId) / availableToolsById(userId): read the database
 *    (mcp_servers, mcp_server_tools, system_llm_settings) and the repositories.
 *
 * Every compile target (LangGraph, ADK, MAF, NOOA) reads it; src/AgentTeam/WorkflowGraphAnalyzer.ts keeps only the
 * runner's reachableGraph / typeOf.
 */

/** What analyze() reads a workflow through (WorkflowRepository.findById). */
export interface GraphAnalyzerWorkflowRepo {
  findById(id: number): Promise<any> | any;
}
/** What analyze() reads the graph through (WorkflowGraphRepository.getGraph). */
export interface GraphAnalyzerGraphRepo {
  getGraph(workflowId: number): Promise<any> | any;
}
/** What analyze() reads saved agents through (AgentRepository.findById). */
export interface GraphAnalyzerAgentRepo {
  findById(id: number): Promise<any> | any;
}

/** PHP `$x['a']['b'] ?? null`: null when any level is missing or not an array. */
function dig(x: any, ...keys: string[]): any {
  let v = x;
  for (const k of keys) {
    if (v === null || v === undefined || typeof v !== 'object' || Buffer.isBuffer(v)) return null;
    v = Array.isArray(v) ? v[Number(k)] : v[k];
  }
  return v === undefined ? null : v;
}

/** PHP `$a ?? $b ?? ...` over already-read values. */
function coalesce(...xs: any[]): any {
  for (const x of xs) if (x !== null && x !== undefined) return x;
  return null;
}

/** Edge endpoints as every DSL variant spells them. */
function edgeFrom(e: any): string {
  return strval(coalesce(dig(e, 'from'), dig(e, 'from_node_id'), dig(e, 'source'), ''));
}
function edgeTo(e: any): string {
  return strval(coalesce(dig(e, 'to'), dig(e, 'to_node_id'), dig(e, 'target'), ''));
}

/** CodeNodeEmit::slug (a server name as an identifier). */
function serverSlug(name: string): string {
  return strtolower(preg_replace('/[^a-z0-9]+/i', '_', name));
}

/** PHP `$a ?: $b` for strings: '' and '0' are falsy. */
const phpOr = (a: string, b: string): string => (a === '' || a === '0' ? b : a);

export class GraphAnalyzer {
  constructor(
    private readonly workflowRepo: GraphAnalyzerWorkflowRepo,
    private readonly graphRepo: GraphAnalyzerGraphRepo,
    private readonly agentRepo: GraphAnalyzerAgentRepo,
    private readonly ex: Kysely<DB> = db,
  ) {}

  // ------------------------------------------------------------------ pure graph analysis

  /**
   * The part of a {nodes, edges} graph a run reaches: the start node(s) and everything downstream of them.
   * A graph with no start node is returned unchanged. Other keys of the graph are kept.
   */
  static reachableGraph(graph: any): any {
    const nodes = coalesce(dig(graph, 'nodes'), []);
    const edges = coalesce(dig(graph, 'edges'), []);
    const children = new Map<string, string[]>();
    const seen = new Set<string>();
    for (const e of values(edges)) {
      const from = edgeFrom(e);
      const to = edgeTo(e);
      if (from !== '' && to !== '') {
        if (!children.has(from)) children.set(from, []);
        children.get(from)!.push(to);
      }
    }
    const queue: string[] = [];
    for (const n of values(nodes)) {
      if (GraphAnalyzer.typeOf(n) === 'start') queue.push(strval(coalesce(dig(n, 'id'), '')));
    }
    if (queue.length === 0) return graph;
    while (queue.length) {
      const id = queue.shift()!;
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      for (const c of children.get(id) ?? []) queue.push(c);
    }
    const out = copy(graph);
    out['nodes'] = values(nodes).filter((n) => seen.has(strval(coalesce(dig(n, 'id'), ''))));
    out['edges'] = values(edges).filter((e) => seen.has(edgeFrom(e)));
    return out;
  }

  // ------------------------------------------------------------------ loops

  static readonly LOOP_NEEDS = 'a loop needs a code node with an exit out of it';
  static readonly DEFAULT_MAX_LOOP_RUNS = 200;

  /** Max loop runs of a node: config.max_loop_runs truncated when >= 1, else 200. */
  static maxLoopRuns(node: any): number {
    const v = dig(node, 'config', 'max_loop_runs');
    const n = is_numeric(v) ? intval(v) : 0;
    return n >= 1 ? n : GraphAnalyzer.DEFAULT_MAX_LOOP_RUNS;
  }

  /**
   * Refuse a graph holding a workflow used as a step (WorkflowNodeGraph's entry node), for a target that cannot
   * compile Workflow nodes yet. `graph` is the expanded {nodes, edges} getGraph() returns.
   */
  static refuseWorkflowNodes(graph: any, target: string, compilesWorkflowNodes = false): void {
    // A twin's documentation steps (TwinStep: twin-pause) are done by a person: no program can run them.
    const pauses: string[] = [];
    for (const n of values(coalesce(dig(graph, 'nodes'), []))) {
      if (coalesce(dig(n, 'node_type'), '') === 'twin-pause') {
        pauses.push(phpOr(trim(strval(coalesce(dig(coalesce(dig(n, 'config'), []), 'name'), ''))), `node ${strval(dig(n, 'id'))}`));
      }
    }
    if (pauses.length) throw new Error('Not automated yet: ' + pauses.join(', '));
    // A checked (optional, model-chosen) skill has no compiled form yet: refused, never silently dropped.
    const checked: string[] = [];
    for (const n of values(coalesce(dig(graph, 'nodes'), []))) {
      const cfg = is_array(dig(n, 'config')) ? dig(n, 'config') : {};
      const dirs = GraphAnalyzer.checkedSkillsFromConfig(cfg).map((s: any) => s.dir);
      if (dirs.length) {
        const nm = phpOr(trim(strval(coalesce(dig(cfg, 'name'), dig(cfg, 'agent_name'), ''))), `node ${strval(dig(n, 'id'))}`);
        checked.push(nm + ' (' + dirs.join(', ') + ')');
      }
    }
    if (checked.length) {
      throw new Error('Optional (checked) skills are not compiled yet: ' + checked.join(', ')
        + '. Give them a step number to run them in order, or run the workflow in the editor.');
    }
    // A twin link tagged File or Trigger cuts what the next step receives; no emitter reads the tags yet.
    const names: Record<string, string> = {};
    for (const n of values(coalesce(dig(graph, 'nodes'), []))) {
      const cfg = coalesce(dig(n, 'config'), []);
      const id = strval(coalesce(dig(n, 'id'), ''));
      names[id] = phpOr(trim(strval(coalesce(dig(cfg, 'name'), coalesce(dig(cfg, 'agent_name'), '')))), `node ${id}`);
    }
    const tagged: string[] = [];
    for (const e of values(coalesce(dig(graph, 'edges'), []))) {
      let meta: any = coalesce(dig(e, 'meta'), null);
      if (typeof meta === 'string') {
        try { meta = JSON.parse(meta); } catch { meta = null; }
      }
      const tag = meta !== null && typeof meta === 'object' && !Array.isArray(meta) ? (meta.tag ?? null) : null;
      if (tag === 'file' || tag === 'trigger') {
        const from = strval(coalesce(dig(e, 'from_node_id'), coalesce(dig(e, 'from'), '')));
        const to = strval(coalesce(dig(e, 'to_node_id'), coalesce(dig(e, 'to'), '')));
        tagged.push((names[from] ?? `node ${from}`) + ' \u2192 ' + (names[to] ?? `node ${to}`) + ` (${tag})`);
      }
    }
    if (tagged.length) throw new Error('Link tags are not compiled yet: ' + tagged.join(', '));
    for (const n of values(coalesce(dig(graph, 'nodes'), []))) {
      const cfg = coalesce(dig(n, 'config'), []);
      if (!compilesWorkflowNodes && coalesce(dig(n, 'node_type'), '') === 'passthrough' && coalesce(dig(cfg, 'role'), '') === 'entry') {
        throw new Error('This workflow uses workflow "' + coalesce(dig(cfg, 'workflow_name'), '') + '" (node "'
          + coalesce(dig(cfg, 'name'), '') + '"). ' + target + ' programs cannot run Workflow nodes yet: run it in the editor or on the server.');
      }
    }
  }

  /**
   * Refuse a workflow with a loop, for a target that cannot run loops yet. `analyzed` is analyzeGraph()'s
   * result (or analyze()'s, which carries it); the loop is named by its members in order from the head.
   */
  static refuseLoops(analyzed: any, target: string): void {
    const loop = (coalesce(dig(analyzed, 'loops'), []) as any[])[0] ?? null;
    if (loop === null) return;
    const byId = coalesce(dig(analyzed, 'byId'), oarr());
    const names = (loop.members as any[]).map((m) => '"' + GraphAnalyzer.loopNameOf(byId, strval(m)) + '"');
    throw new Error('This workflow has a loop (' + names.join(' \u2192 ') + ' \u2192 back to ' + names[0] + '). '
      + target + ' programs cannot run loops yet: compile it for LangGraph, or run it in the editor.');
  }

  /**
   * The plan a compiled program's Flow (CompiledRuntimeEmit.flowBlock) runs on, baked as JSON: only the nodes a
   * Start reaches (the editor runs nothing else), in analyzeGraph()'s order.
   *   {start: [ids], nodes: {id: {kind, name, parents, children, exit_targets: {exit: [ids]}|null,
   *    dispatch: [menu ids]|null, max_loop_runs}}, loops: [{head, from, members, exit_out}], closing: ["from>to"]}
   * nodes and exit_targets are objects (stdObj), so json_encode keeps them objects whatever the ids.
   */
  static flowPlan(analyzed: any, rawEdges: any): any {
    const byId = analyzed['byId'];
    const order = (analyzed['order'] as any[]).map(strval);
    const start = order.filter((id) => GraphAnalyzer.typeOf(byId[id]) === 'start');
    const reached = new Set<string>();
    const todo: string[] = [...start];
    while (todo.length) {
      const id = strval(todo.pop());
      if (reached.has(id)) continue;
      reached.add(id);
      for (const c of values(dig(analyzed, 'children', id) ?? [])) todo.push(strval(c));
    }
    const only = (ids: any) => values(ids).map(strval).filter((i) => reached.has(i));
    const menus = GraphAnalyzer.dispatchMenus(analyzed)['menus'];
    const nodes = oarr();
    for (const id of order) {
      if (!reached.has(id)) continue;
      const n = byId[id];
      const kind = GraphAnalyzer.typeOf(n);
      const cfg = is_array(dig(n, 'config')) ? n['config'] : [];
      const rawExits = dig(cfg, 'exits');
      let exits: string[] | null = is_array(rawExits) && !isEmptyArr(rawExits) ? values(rawExits).map(strval) : null;
      if (kind === 'code') exits ??= ['next'];
      else if (kind !== 'playbook' && kind !== 'start') exits = null;   // a Start on a Start option routes by its exits
      nodes[id] = {
        kind,
        name: GraphAnalyzer.loopNameOf(byId, id),
        parents: only(dig(analyzed, 'parents', id) ?? []),
        children: only(dig(analyzed, 'children', id) ?? []),
        exit_targets: exits === null ? null : toObject(CodeNodeEmit.exitTargets(id, exits, rawEdges, [...reached])),
        dispatch: has(menus, id) ? values(menus[id]).map((t: any) => strval(t['id'])) : null,
        max_loop_runs: GraphAnalyzer.maxLoopRuns(n),
      };
    }
    const loops: any[] = [];
    for (const l of coalesce(dig(analyzed, 'loops'), []) as any[]) {
      const head = strval(l['to']);
      if (!has(nodes, head)) continue;
      const members = (l['members'] as any[]).map(strval);
      let exitOut = '';
      const et = nodes[head]['exit_targets'];
      for (const [exit, targets] of entries<string[]>(et ?? [])) {
        if (targets.some((t) => !members.includes(t))) {
          exitOut = strval(exit);
          break;
        }
      }
      loops.push({ head, from: strval(l['from']), members, exit_out: exitOut });
    }
    const closing = keysOf(coalesce(dig(analyzed, 'closing'), [])).map(strval).filter((k) => reached.has(k.split('>')[0]));
    return { start, nodes: stdObj(nodes), loops, closing };
  }

  /** Display name of a node in messages (nameOf in workflow-loops.js). */
  private static loopNameOf(byId: any, id: string): string {
    const c = is_array(dig(byId, id, 'config')) ? byId[id]['config'] : [];
    for (const v of [dig(c, 'agent_name'), dig(c, 'name')]) {
      if (v !== null && strval(v) !== '') return strval(v);
    }
    return `node ${id}`;
  }

  /**
   * The loops of a {nodes, edges} graph, walking from every Start (WorkflowLoops.loops): a link to a node
   * still open closes a loop. Returns [{from, to, output, members, error}]; the closing link is moved to the
   * member's link back into the loop's code node, and error is LOOP_NEEDS when no member code node has a
   * link leaving the loop. Reads the raw edges, one link per edge.
   */
  static loops(graph: any): Array<{ from: string; to: string; output: string; members: string[]; error: string | null }> {
    const byId = oarr();
    for (const n of values(coalesce(dig(graph, 'nodes'), []))) {
      const id = strval(coalesce(dig(n, 'id'), ''));
      if (id !== '') byId[id] = n;
    }
    const links = new Map<string, Array<{ to: string; output: string }>>();
    for (const id of keysOf(byId)) links.set(id, []);
    for (const e of values(coalesce(dig(graph, 'edges'), []))) {
      const from = edgeFrom(e);
      const to = edgeTo(e);
      if (from === '' || to === '' || !has(byId, from) || !has(byId, to)) continue;
      links.get(from)!.push({ to, output: strval(coalesce(dig(e, 'from_port'), 'output_1')) });
    }
    const reach = (from: string): Set<string> => {
      const seen = new Set<string>([from]);
      const todo = [from];
      while (todo.length) {
        for (const l of links.get(todo.pop()!)!) {
          if (!seen.has(l.to)) {
            seen.add(l.to);
            todo.push(l.to);
          }
        }
      }
      return seen;
    };

    const state = new Map<string, string>();
    const closing: Array<{ from: string; to: string; output: string }> = [];
    const visit = (id: string): void => {
      state.set(id, 'open');
      for (const l of links.get(id)!) {
        const st = state.get(l.to) ?? null;
        if (st === 'open') closing.push({ from: id, ...l });
        else if (st === null) visit(l.to);
      }
      state.set(id, 'done');
    };
    for (const [id, n] of entries(byId)) {
      if (GraphAnalyzer.typeOf(n) === 'start' && !state.has(id)) visit(id);
    }

    const out: Array<{ from: string; to: string; output: string; members: string[]; error: string | null }> = [];
    for (const c of closing) {
      const members = [...reach(c.to)].filter((id) => reach(id).has(c.from));
      const inLoop = new Set(members);
      let gate: string | null = null;
      for (const m of members) {
        if (GraphAnalyzer.typeOf(byId[m]) !== 'code') continue;
        if (links.get(m)!.some((l) => !inLoop.has(l.to))) {
          gate = m;
          break;
        }
      }
      if (gate === null) {
        out.push({ from: c.from, to: c.to, output: c.output, members, error: GraphAnalyzer.LOOP_NEEDS });
        continue;
      }
      let entry = { from: c.from, to: c.to, output: c.output, members, error: null as string | null };
      search: for (const m of members) {
        for (const l of links.get(m)!) {
          if (l.to === gate) {
            entry = { from: m, to: gate, output: l.output, members, error: null };
            break search;
          }
        }
      }
      out.push(entry);
    }
    return out;
  }

  /**
   * Pure, DB-free analysis of a {nodes, edges} graph: byId (oarr), order (Kahn), edges ({from, to}),
   * children / parents (oarr of lists), layers (longest-path levels), startNodeId.
   */
  static analyzeGraph(graph: any): any {
    const nodes = coalesce(dig(graph, 'nodes'), []);
    const edges = coalesce(dig(graph, 'edges'), []);

    const byId = oarr();
    for (const n of values(nodes)) {
      const id = strval(coalesce(dig(n, 'id'), ''));
      if (id === '') continue;
      byId[id] = n;
    }

    const norm: Array<{ from: string; to: string }> = [];
    const children = oarr<string[]>();
    const parents = oarr<string[]>();
    for (const id of keysOf(byId)) {
      children[id] = [];
      parents[id] = [];
    }
    for (const e of values(edges)) {
      const from = edgeFrom(e);
      const to = edgeTo(e);
      if (from === '' || to === '' || !has(byId, from) || !has(byId, to) || children[from].includes(to)) continue;
      norm.push({ from, to });
      children[from].push(to);
      parents[to].push(from);
    }

    // Loops: their closing links are left out of the topological sort below.
    const loops: any[] = [];
    const closing = oarr<boolean>();
    const loopHeads = oarr<any>();
    for (const l of GraphAnalyzer.loops(graph)) {
      if (l.error !== null) {
        throw new Error(GraphAnalyzer.LOOP_NEEDS + ': ' + l.members.map((m) => GraphAnalyzer.loopNameOf(byId, strval(m))).join(', '));
      }
      loops.push(l);
      closing[l.from + '>' + l.to] = true;
      loopHeads[l.to] = l;
    }

    const indeg = new Map<string, number>();
    for (const id of keysOf(byId)) indeg.set(id, parents[id].length);
    for (const key of keysOf(closing)) {
      const [cf, ct] = key.split('>', 2) as [string, string];
      if ((children[cf] ?? []).includes(ct)) indeg.set(ct, indeg.get(ct)! - 1);
    }
    const level = new Map<string, number>();
    const queue: string[] = [];
    for (const [id, d] of indeg) {
      if (d === 0) {
        queue.push(id);
        level.set(id, 0);
      }
    }
    const order: string[] = [];
    const work = new Map(indeg);
    while (queue.length) {
      const id = queue.shift()!;
      order.push(id);
      for (const c of children[id]) {
        if (has(closing, `${id}>${c}`)) continue;
        level.set(c, Math.max(level.get(c) ?? 0, (level.get(id) ?? 0) + 1));
        const w = work.get(c)! - 1;
        work.set(c, w);
        if (w === 0) queue.push(c);
      }
    }
    if (order.length !== keysOf(byId).length) {
      throw new Error('Workflow graph has a cycle that is not a loop (no code node exits it): '
        + keysOf(byId).filter((i) => !order.includes(i)).map((i) => GraphAnalyzer.loopNameOf(byId, i)).join(', '));
    }

    const byLevel = new Map<number, string[]>();
    for (const [id, lv] of level) {
      if (!byLevel.has(lv)) byLevel.set(lv, []);
      byLevel.get(lv)!.push(id);
    }
    const layers = [...byLevel.keys()].sort((a, b) => a - b).map((lv) => byLevel.get(lv)!);

    let startNodeId = '';
    for (const [id, n] of entries(byId)) {
      if (GraphAnalyzer.typeOf(n) === 'start') {
        startNodeId = id;
        break;
      }
    }

    return { byId, order, edges: norm, children, parents, layers, startNodeId, loops, closing, loopHeads };
  }

  /** Canonical node type: node_type, then type, then config.type (an empty value falls through); else 'agent'. */
  static typeOf(n: any): string {
    for (const t of [dig(n, 'node_type'), dig(n, 'type'), dig(n, 'config', 'type')]) {
      if (t !== null && strval(t) !== '') return strval(t);
    }
    return 'agent';
  }

  /**
   * Dispatcher menus over an analyze()-shaped array: menus (dispatcher id => [{id, name}] in edge order) and
   * routedBy (child id => its dispatcher id). Menu entries are agent, code and Workflow-entry children, as in
   * DispatchRouting::targets; a playbook is not a choice.
   */
  static dispatchMenus(analyzed: any): any {
    const byId = coalesce(dig(analyzed, 'byId'), []);
    const order = coalesce(dig(analyzed, 'order'), keysOf(byId));
    const menus = oarr();
    const routedBy = oarr();
    for (const nid0 of values(order)) {
      const nid = strval(nid0);
      const node = dig(byId, nid);
      if (!is_array(node) || !in_array(GraphAnalyzer.typeOf(node), ['agent', 'agent-template'], true)) continue;
      const cfg = is_array(dig(node, 'config')) ? node['config'] : [];
      if (strval(coalesce(dig(cfg, 'agent_type'), '')) !== 'dispatcher') continue;
      const targets: any[] = [];
      for (const e of values(coalesce(dig(analyzed, 'edges'), []))) {
        const from = strval(coalesce(dig(e, 'from'), dig(e, 'from_node_id'), ''));
        const to = strval(coalesce(dig(e, 'to'), dig(e, 'to_node_id'), ''));
        if (from !== nid || to === '') continue;
        const child = dig(byId, to);
        // A Workflow node is a branch too: its entry (WorkflowNodeGraph), as DispatchRouting has it.
        const isEntry = is_array(child) && GraphAnalyzer.typeOf(child) === 'passthrough' && dig(child, 'config', 'role') === 'entry';
        if (!is_array(child) || (!isEntry && !in_array(GraphAnalyzer.typeOf(child), ['agent', 'agent-template', 'code'], true))) continue;
        targets.push({ id: to, name: GraphAnalyzer.displayNameOf(child, analyzed, to) });
        routedBy[to] = nid;
      }
      if (targets.length) menus[nid] = targets;
    }
    return { menus, routedBy };
  }

  /** Display name for a node: the agents map first (it carries the resolved name), then config. */
  private static displayNameOf(node: any, analyzed: any, id: string): string {
    const fromAgents = strval(coalesce(dig(analyzed, 'agents', id, 'name'), ''));
    if (fromAgents !== '') return fromAgents;
    const cfg = is_array(dig(node, 'config')) ? node['config'] : [];
    for (const k of ['agent_name', 'name', 'label']) {
      if (strval(coalesce(dig(cfg, k), '')) !== '') return strval(cfg[k]);
    }
    return strval(coalesce(dig(node, 'name'), id));
  }

  /** docNodes() over an analyze()-shaped array (a hand-built one may carry only 'agents'). */
  static docNodesFromAnalyzed(analyzed: any, extra: any = [], runnable: string[] = ['start', 'agent', 'agent-template', 'output']): any[] {
    const agents = coalesce(dig(analyzed, 'agents'), []);
    let byId = coalesce(dig(analyzed, 'byId'), []);
    if (isEmptyArr(byId)) {
      byId = oarr();
      for (const [id, ag] of entries(agents)) {
        byId[id] = { id, config: { type: 'agent', agent_name: coalesce(dig(ag, 'name'), `agent_${id}`) } };
      }
    }
    const order = coalesce(dig(analyzed, 'order'), keysOf(byId));
    return GraphAnalyzer.docNodes(byId, order, coalesce(dig(analyzed, 'edges'), []), agents, extra, runnable);
  }

  /**
   * Uniform node descriptors for the generated-script documentation, one per node in `order`: id, type, name,
   * provider, model, temperature, max_tokens, thinking, tools, skills, dispatch, playbook, supported, parents,
   * children, prompt.
   */
  static docNodes(byId: any, order: any, edges: any, agents: any, extra: any = [], runnable: string[] = ['start', 'agent', 'agent-template', 'output']): any[] {
    const children = new Map<string, string[]>();
    const parents = new Map<string, string[]>();
    for (const e of values(edges)) {
      const f = strval(coalesce(dig(e, 'from'), dig(e, 'from_node_id'), ''));
      const t = strval(coalesce(dig(e, 'to'), dig(e, 'to_node_id'), ''));
      if (f === '' || t === '') continue;
      if (!children.has(f)) children.set(f, []);
      children.get(f)!.push(t);
      if (!parents.has(t)) parents.set(t, []);
      parents.get(t)!.push(f);
    }
    const nameOf = (id: string): string => {
      const n = coalesce(dig(byId, id), []);
      const c = is_array(dig(n, 'config')) ? n['config'] : [];
      const t = GraphAnalyzer.typeOf(n);
      if (t === 'start') return 'Start';
      if (t === 'output') return 'Output';
      const name = strval(coalesce(dig(agents, id, 'name'), dig(c, 'agent_name'), dig(c, 'name'), dig(n, 'name'), ''));
      return name !== '' ? name : `node_${id}`;
    };
    const label = (id: string): string => nameOf(id) + ` (${id})`;
    const out: any[] = [];
    for (const id0 of values(order)) {
      const id = strval(id0);
      const n = coalesce(dig(byId, id), []);
      const c = is_array(dig(n, 'config')) ? n['config'] : [];
      const t = GraphAnalyzer.typeOf(n);
      const ag = dig(agents, id);
      const agSkills = dig(ag, 'skills');
      const d: any = {
        id,
        type: t,
        name: nameOf(id),
        provider: strval(coalesce(dig(ag, 'provider'), dig(c, 'agent_provider'), dig(c, 'provider'), dig(c, 'llm_provider'), '')),
        model: strval(coalesce(dig(ag, 'model'), dig(c, 'model'), '')),
        temperature: coalesce(dig(ag, 'temperature'), dig(c, 'settings', 'temperature')),
        max_tokens: coalesce(dig(ag, 'max_tokens'), dig(c, 'settings', 'max_tokens')),
        thinking: coalesce(dig(ag, 'thinking'), dig(c, 'settings', 'thinking')),
        tools: values(coalesce(dig(ag, 'tools'), [])).map((x: any) => strval(is_array(x) ? coalesce(dig(x, 'name'), '') : x)),
        skills: array_map(
          (s: any) => coalesce(dig(s, 'dir'), has(s, 'inline') ? 'inline skill' : 'skill'),
          agSkills !== null ? agSkills : GraphAnalyzer.compilerSkills(c),
        ),
        dispatch: [],
        playbook: null,
        supported: in_array(t, runnable, true),
        parents: (parents.get(id) ?? []).map(label),
        children: (children.get(id) ?? []).map(label),
        prompt: t === 'start' ? strval(coalesce(dig(c, 'prompt'), '')) : '',
      };
      if (t === 'start' || t === 'output') {
        d.provider = '';
        d.model = '';
        d.temperature = null;
        d.max_tokens = null;
        d.thinking = null;
      }
      const x = coalesce(dig(extra, id), []);
      if (has(x, 'dispatch')) {
        d.dispatch = values(x['dispatch']);
      } else if (in_array(t, ['agent', 'agent-template'], true) && strval(coalesce(dig(c, 'agent_type'), '')) === 'dispatcher') {
        d.dispatch = (children.get(id) ?? [])
          .filter((ch) => in_array(GraphAnalyzer.typeOf(coalesce(dig(byId, ch), [])), ['agent', 'agent-template', 'code'], true)
            || (GraphAnalyzer.typeOf(coalesce(dig(byId, ch), [])) === 'passthrough' && dig(byId, ch, 'config', 'role') === 'entry'))
          .map(nameOf);
      }
      if (t === 'playbook') {
        const pb = dig(c, 'playbook');
        const text = is_string(pb) ? pb : '';
        const m: string[] = [];
        const title = preg_match('/^\\s*(?:#+\\s*|\\*\\*)?Title:\\s*(.+?)\\s*(?:\\*\\*)?$/mi', text, m) ? trim(m[1]) : '';
        const left = coalesce(dig(x, 'playbook'), []);
        const merged = oarr(entries(left));
        const right: Array<[string, any]> = [['title', title], ['writes', !empty(dig(c, 'writes_enabled'))], ['bound', null], ['unbound', null]];
        for (const [k, v] of right) if (!array_key_exists(k, merged)) merged[k] = v;
        d.playbook = merged;
      }
      out.push(d);
    }
    return out;
  }

  /**
   * A node's skills as entries, numbered ones (ascending) then checked ones: the `skills` list when the config
   * has one, else the old single `bound_skill` as step 1. Same rules as SkillPick.normalize (skill-pick.js) and
   * PHP skillEntries: an entry without a string dir_name is dropped, the first of a repeated dir_name wins,
   * `order` is a positive integer or null (checked).
   */
  static skillEntries(config: any): any[] {
    const out: any[] = [];
    const skills = dig(config, 'skills');
    if (is_array(skills)) {
      const seen = new Set<string>();
      for (const s of values(skills)) {
        const d = is_array(s) ? s['dir_name'] : undefined;
        if (typeof d !== 'string' || d === '' || seen.has(d)) continue;
        seen.add(d);
        out.push({ ...s, order: GraphAnalyzer.skillOrder(s['order']) });
      }
    } else {
      const bs = dig(config, 'bound_skill');
      if (is_array(bs) && typeof bs['dir_name'] === 'string' && bs['dir_name'] !== '') out.push({ ...bs, order: 1 });
    }
    const numbered = out.filter((e) => e.order !== null).sort((x, y) => x.order - y.order);
    return [...numbered, ...out.filter((e) => e.order === null)];
  }

  /** JS Math.floor(Number(v)) kept when positive and finite, else null (PHP skillOrder). */
  private static skillOrder(v: any): number | null {
    if (typeof v === 'boolean') v = v ? 1 : 0;
    if (v instanceof PhpFloat) v = v.v;
    if (typeof v !== 'number' && !(typeof v === 'string' && is_numeric(v))) return null;
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n > 0 && n < Number.MAX_SAFE_INTEGER ? n : null;
  }

  /**
   * The numbered skill steps of an agent node, in run order: [{dir, order}, ...], or the legacy inline
   * skill_content string as [{inline}] when the node has no structured skills at all. [] when it has neither.
   */
  static skillsFromConfig(config: any): any[] {
    const all = GraphAnalyzer.skillEntries(config);
    const out: any[] = all.filter((e) => e.order !== null).map((e) => ({ dir: trim(e.dir_name), order: e.order }));
    if (out.length === 0 && all.length === 0 && trim(strval(coalesce(dig(config, 'skill_content'), ''))) !== '') {
      out.push({ inline: strval(config['skill_content']) });
    }
    return out;
  }

  /** The checked (optional, model-chosen) skills of an agent node: [{dir}, ...]. */
  static checkedSkillsFromConfig(config: any): any[] {
    return GraphAnalyzer.skillEntries(config).filter((e) => e.order === null).map((e) => ({ dir: trim(e.dir_name) }));
  }

  /** skillsFromConfig() without `order`: the shape the compile generators emit. */
  static compilerSkills(config: any): any[] {
    return GraphAnalyzer.skillsFromConfig(config).map(({ order, ...rest }: any) => rest);
  }

  // ------------------------------------------------------------------ DB-backed analysis

  /**
   * The workflow's graph (what Start reaches) analysed, with the agents map, the MCP catalog and servers its
   * agents use, the Start's prompt and documents, and the Output storage setting.
   */
  async analyze(workflowId: number, userId: string | null = null): Promise<any> {
    const wf = await this.workflowRepo.findById(workflowId);
    if (!wf) throw new Error('Workflow not found');
    const graph = GraphAnalyzer.reachableGraph(await this.graphRepo.getGraph(workflowId));
    const base = GraphAnalyzer.analyzeGraph(graph);

    const agents = oarr();
    for (const id of base.order as string[]) {
      const n = base.byId[id];
      if (!in_array(GraphAnalyzer.typeOf(n), ['agent', 'agent-template'], true)) continue;
      const c = coalesce(dig(n, 'config'), []);
      const agentId = coalesce(dig(n, 'agent_id'), dig(c, 'agent_id'));
      let tools: any = coalesce(dig(c, 'selectedTools'), dig(c, 'tools'), []);
      if (!is_array(tools)) tools = [];
      if (agentId !== null && agentId !== '') {
        try {
          const agent = await this.agentRepo.findById(intval(agentId));
          if (agent !== null && agent !== undefined) {
            const agentArr = typeof agent.toArray === 'function' ? agent.toArray() : agentToArray(agent);
            const agentTools = coalesce(dig(agentArr, 'tools'));
            if (empty(tools) && is_array(agentTools)) {
              tools = [];
              for (const tool of values(agentTools)) {
                let tname: any = null;
                if (is_string(tool)) tname = tool;
                else if (is_array(tool)) tname = coalesce(dig(tool, 'name'), dig(tool, 'tool_name'));
                if (truthy(tname)) {
                  if (strval(tname).startsWith('mcp_')) tname = substr(strval(tname), 4);
                  tools.push(tname);
                }
              }
            }
          }
        } catch {
          // Swallow, as PHP does.
        }
      }
      // The node's output schema (inline, else the saved one it names); a provider that cannot force it is refused.
      const outputSchema = await OutputSchemaCompile.ofNode(c, this.ex, OutputSchemaCompile.userIdOf(userId),
        strval(coalesce(dig(c, 'agent_name'), `agent_${id}`)));
      OutputSchemaCompile.refuseUnsupported(outputSchema,
        strval(coalesce(dig(c, 'agent_provider'), dig(c, 'provider'), dig(c, 'llm_provider'), 'claude')),
        strval(coalesce(dig(c, 'agent_name'), `agent_${id}`)));
      const thinking = dig(c, 'settings', 'thinking');
      agents[id] = {
        name: strval(coalesce(dig(c, 'agent_name'), `agent_${id}`)),
        systemPrompt: strval(coalesce(dig(c, 'systemPrompt'), dig(c, 'instructions'), '')),
        provider: strval(coalesce(dig(c, 'agent_provider'), dig(c, 'provider'), dig(c, 'llm_provider'), 'claude')),
        model: strval(coalesce(dig(c, 'model'), '')),
        temperature: dig(c, 'settings', 'temperature'),
        max_tokens: dig(c, 'settings', 'max_tokens'),
        thinking: in_array(thinking, ['on', 'off'], true) ? thinking : null,
        tools: values(tools).map(strval),
        skill_content: strval(coalesce(dig(c, 'skill_content'), '')),
        skills: GraphAnalyzer.compilerSkills(c),
        output_schema_id: dig(c, 'output_schema_id'),
        // { name, description, strict, schema } or null: the node's final answer must be this JSON.
        output_schema: outputSchema,
        documents: coalesce(dig(c, 'documents'), []),
      };
    }

    const providerDefaults = new Map<string, string>();
    try {
      const rows = (await sql<any>`SELECT provider_key, model FROM system_llm_settings WHERE enabled = 1`.execute(this.ex)).rows;
      for (const r of rows) providerDefaults.set(strtolower(strval(coalesce(r.provider_key, ''))), strval(coalesce(r.model, '')));
    } catch {
      // Table missing/unreadable: leave models blank.
    }
    for (const [, ag] of entries(agents)) {
      if (strval(coalesce(ag.model, '')) === '') ag.model = providerDefaults.get(strtolower(strval(ag.provider))) ?? '';
    }

    const [usedCatalog, usedServers] = await this.buildToolCatalog(agents, userId);

    const startNode = coalesce(dig(base.byId, base.startNodeId), []);
    const name = typeof wf.getName === 'function' ? wf.getName() : wf.name;
    const storage = typeof wf.isOutputStorageEnabled === 'function' ? wf.isOutputStorageEnabled() : !!truthy(wf.outputStorageEnabled);
    const folder = typeof wf.getOutputFolder === 'function' ? wf.getOutputFolder() : (wf.outputFolder ?? null);
    return {
      ...base,
      workflow: { id: workflowId, name: truthy(name) ? name : `workflow_${workflowId}` },
      agents,
      usedCatalog,
      usedServers,
      startPrompt: strval(coalesce(dig(startNode, 'config', 'prompt'), '')),
      startDocuments: coalesce(dig(startNode, 'config', 'documents'), []),
      outputStorageEnabled: storage,
      outputFolder: folder,
    };
  }

  /** slug => {url, name} for every MCP server the user can call (CodeNodeEmit::slug of the name). */
  async serverIndex(userId: string | null = null): Promise<any> {
    const out = oarr();
    for (const t of await this.loadMcpToolsWithServers(userId)) {
      const url = strval(coalesce(t['server_url'], ''));
      const name = strval(coalesce(t['server_name'], ''));
      if (url !== '' && name !== '') out[serverSlug(name)] = { url, name };
    }
    return out;
  }

  /** Playbook binding ids ("<server slug>.<tool>") over the MCP registry. */
  async availableToolsById(userId: string | null = null): Promise<any> {
    const out = oarr();
    for (const t of await this.loadMcpToolsWithServers(userId)) {
      const surl = strval(coalesce(t['server_url'], ''));
      const tname = strval(coalesce(t['tool_name'], t['name'], ''));
      if (surl === '' || tname === '') continue;
      const slug = serverSlug(strval(coalesce(t['server_name'], '')));
      const schema = coalesce(t['input_schema']);
      out[slug + '.' + tname] = {
        server_url: surl,
        tool: tname,
        description: strval(coalesce(t['tool_description'], t['description'], '')),
        input_schema: schema === null ? stdObj({}) : schema,
      };
    }
    return out;
  }

  /** Global MCP tools plus the user's own, each row with server_name / server_url and input_schema decoded. */
  private async loadMcpToolsWithServers(userId: string | null = null): Promise<any[]> {
    const own = userId !== null && userId !== '';
    const rows = (
      await sql<any>`SELECT t.*, s.name AS server_name, s.url AS server_url
                FROM mcp_server_tools t
                JOIN mcp_servers s ON t.server_id = s.id
                WHERE s.enabled = 1 AND (s.user_id IS NULL${own ? sql` OR s.user_id = ${userId}` : sql``})`.execute(this.ex)
    ).rows;
    const out: any[] = [];
    for (const r of rows) {
      const row: any = { ...r };
      const raw = row.input_schema ?? null;
      let schema: any = null;
      if (is_string(raw) && raw !== '') schema = jsonDecodeAssoc(raw);
      else if (raw !== null && typeof raw === 'object' && !Buffer.isBuffer(raw)) schema = deepCopy(raw);   // a JSON column mysql2 parsed
      row.input_schema = schema;
      out.push(row);
    }
    return out;
  }

  /** [usedCatalog, usedServers]: the MCP catalog and servers filtered to the tools the agents use. */
  private async buildToolCatalog(agents: any, userId: string | null = null): Promise<[any, any]> {
    const mcpTools = await this.loadMcpToolsWithServers(userId);
    const serverRegistry = oarr();
    const toolCatalog = oarr();
    for (const t of mcpTools) {
      const surl = strval(coalesce(t['server_url'], ''));
      const sname = strval(coalesce(t['server_name'], ''));
      const tname = strval(coalesce(t['tool_name'], t['name'], ''));
      if (surl === '' || tname === '') continue;
      if (!has(serverRegistry, surl)) serverRegistry[surl] = { name: sname };
      const desc = coalesce(t['tool_description'], t['description'], '');
      const schema = coalesce(t['input_schema']);
      toolCatalog[tname] = { server_url: surl, description: desc, input_schema: schema === null ? stdObj({}) : schema };
    }

    const needed = new Set<string>();
    for (const ag of values(agents)) {
      for (const tool of values(coalesce(dig(ag, 'tools'), []))) {
        let tname: any = null;
        if (is_string(tool)) tname = tool;
        else if (is_array(tool)) tname = coalesce(dig(tool, 'name'), dig(tool, 'tool_name'));
        if (tname !== null && tname !== '') {
          tname = strval(tname);
          if (tname.startsWith('mcp_')) tname = substr(tname, 4);
          needed.add(tname);
        }
      }
    }

    const usedCatalog = oarr();
    for (const [k, v] of entries(toolCatalog)) if (needed.has(k)) usedCatalog[k] = v;
    const usedServers = oarr();
    for (const e of values(usedCatalog)) {
      const surl = coalesce(dig(e, 'server_url'), '');
      if (surl !== '' && has(serverRegistry, surl)) usedServers[surl] = serverRegistry[surl];
    }
    return [usedCatalog, usedServers];
  }
}
