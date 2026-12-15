import { CodeNodeEmit } from './CodeNodeEmit';
import { jsonU } from './compiler/php';

/**
 * Digital Twin Step nodes, server side. Twin of backend/src/AgentTeam/Services/TwinStep.php (and of
 * frontend/assets/js/twin-step.js): before a run each Step row is lowered into a node type the runner already executes.
 */
export const TwinStep = {
  /**
   * Python source for a tool step: the harness injects the filled args as the global ARGS.
   * call_tool takes the server's slug; mcp_servers keeps its name.
   */
  toolCode(run: any): string {
    return 'def run(input, call_tool):\n    return call_tool('
      + jsonU(CodeNodeEmit.slug(String(run?.server ?? ''))) + ', ' + jsonU(run?.tool ?? null)
      + ', ARGS)\n';
  },

  /** Lowers a workflow_nodes row; non-step rows come back unchanged. */
  lower(node: any): any {
    if ((node?.node_type ?? null) !== 'step') return node;
    const config = node.config ?? {};
    const run = config.run ?? null;
    let type = 'twin-pause';
    let extra: any = {};
    if (run !== null && typeof run === 'object' && !Array.isArray(run)) {
      switch (run.kind ?? null) {
        case 'code': {
          const { kind: _kind, ...rest } = run;
          // A Step has one output port: one exit, whatever run.exits says.
          type = 'code'; extra = { ...rest, exits: ['done'] };
          break;
        }
        case 'component':
          type = 'code'; extra = { code_component_id: run.code_component_id ?? null, args: run.args ?? null };
          break;
        case 'tool':
          type = 'code'; extra = { code: TwinStep.toolCode(run), mcp_servers: [run.server ?? null], args: run.args ?? null, exits: ['done'] };
          break;
        case 'workflow':
        case 'process':
          type = 'workflow'; extra = { workflow_id: run.workflow_id ?? null };
          break;
      }
    }
    return { ...node, node_type: type, config: { ...config, ...extra, type } };
  },

  lowerGraph(graph: any): any {
    return { ...graph, nodes: (graph?.nodes ?? []).map((n: any) => TwinStep.lower(n)) };
  },

  /** Names of the Step rows with no run (documentation steps: a person does them), in graph order. */
  undocumentedSteps(graph: any): string[] {
    const names: string[] = [];
    for (const n of graph?.nodes ?? []) {
      const run = (n.config ?? {}).run ?? null;
      if (n.node_type === 'step' && !(run !== null && typeof run === 'object' && !Array.isArray(run))) {
        const nm = String(n.config?.name ?? '').trim();
        names.push(nm === '' || nm === '0' ? `node ${n.id}` : nm);
      }
    }
    return names;
  },

  tagEnvelope(env: any | null, tag: string): { text: any; data: any; files: any } {
    const e = env ?? {};
    switch (tag) {
      case 'file': return { text: '', data: null, files: e.files ?? [] };
      case 'data': return { text: e.text ?? '', data: e.data ?? null, files: [] };
      default: return { text: '', data: null, files: [] };
    }
  },
};
