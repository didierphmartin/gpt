"""Port of backend/src/AgentTeam/Services/NOOAGenerator.php -- the NVIDIA OO Agents (NOOA) compiler.

Compiles a workflow DSL into a self-contained NOOA Python program. Fourth backend beside LangGraphGenerator /
ADKGenerator / MAFGenerator; reuses WorkflowGraphAnalyzer + PythonEmitHelpers and the shared Compiled* emitters.

NOOA (github.com/NVIDIA-NeMo/labs-OO-Agents, PyPI `nooa`) has no graph orchestration API -- agents are plain
Python classes and orchestration is ordinary asyncio code. The compiled file therefore emits:
  - one `class <Node>(Agent, llm=make_llm(...))` per editor agent node (_node_prompt = the node's system
    prompt, one respond() generation method the LLM fulfils via NOOA's CodeAct strategy),
  - MCP servers attached natively via nooa.mcp.MCPManager (streamable-http),
  - mandatory skill post-steps on the shared _run_skill_script machinery,
  - a driver that walks the topological layers, with asyncio.gather for the nodes of a layer the run reached
    and a verbatim text merge for the Output node (fan-in).

The emitted bytes are PHP's for the same inputs (tests/unit/test_compiled_targets_differential.py compiles the
fixtures with both and compares); the PHP nowdocs are imported from compiler_text/nooa_generator.py.
"""
from __future__ import annotations

import re

from app.agent_team.services.compiled_a2a_emit import CompiledA2AEmit
from app.agent_team.services.compiled_architecture_doc import CompiledArchitectureDoc
from app.agent_team.services.compiled_package import CompiledPackage
from app.agent_team.services.compiled_runtime_emit import CompiledRuntimeEmit
from app.agent_team.services.compiler_php import PhpObj, json_encode, json_to_python, obj, py_literal, py_str
from app.agent_team.services.compiler_text import nooa_generator as T
from app.agent_team.services.compiled_server_settings import CompiledServerSettings
from app.agent_team.services.copilot_compile import CompiledLlmAccess, CopilotCompile
from app.agent_team.services.lang_graph_package import LangGraphPackage
from app.agent_team.services.nooa_workflow_steps import NOOAWorkflowSteps
from app.agent_team.services.playbook_emit import PlaybookEmit
from app.agent_team.services.python_emit_helpers import PythonEmitHelpers
from app.agent_team.services.run_server_emitter import RunServerEmitter
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from app.support.logger import error_log
from app.support.phpcompat import php_empty, php_floatval, php_intval, php_strval

_SLUG = re.compile(r'[^a-z0-9_]+', re.IGNORECASE | re.ASCII)


def _first(*values):
    """`$a ?? $b ?? ...`: the first value that is not None."""
    for v in values:
        if v is not None:
            return v
    return None


def _name_slug(name) -> str:
    return _SLUG.sub('_', php_strval(name))


def _temp(ag: dict) -> str:
    """`$ag['temperature'] !== null ? json_encode((float) $ag['temperature']) : json_encode(0.7)`."""
    t = ag.get('temperature')
    return json_encode(php_floatval(t)) if t is not None else json_encode(0.7)


def _think(ag: dict) -> str:
    th = ag.get('thinking')
    return py_str(php_strval(th)) if th in ('on', 'off') else 'None'


def _max_tokens(ag: dict) -> int:
    return php_intval(_first(ag.get('max_tokens'), 4096)) or 4096


def _filename(analyzed: dict) -> str:
    """The single file's name: <workflow>_nooa.py."""
    return _name_slug(php_strval(analyzed['workflow']['name'])).lower() + '_nooa.py'


class NOOAGenerator(CompiledLlmAccess, CompiledServerSettings):   # keys or GitHub Copilot (CopilotCompile)
    """The package's framework requirements (CompiledPackage adds the MCP client, .env and the run server)."""
    FRAMEWORK = ['nooa[mcp]', 'mcp']
    # The compile target, as CompiledPackage reads it.
    TARGET = {'key': 'nooa', 'title': 'NVIDIA NOOA', 'framework': FRAMEWORK}

    def __init__(self, db, workflowRepo, graphRepo, agentRepo, skillsRoot: str | None = None, startDocuments=None):
        self.db = db
        self.workflowRepo = workflowRepo
        self.graphRepo = graphRepo
        self.agentRepo = agentRepo
        self.skillsRoot = skillsRoot              # the package copies the used skills from here
        self.startDocuments = startDocuments      # the package copies the Start's documents from here

    def generate(self, workflowId: int, userId: str | None = None) -> dict:
        analyzed = self._analyzeWorkflow(workflowId, userId)
        filename = _filename(analyzed)
        packageFiles = CompiledPackage.singleFiles(self._withAllDocuments(analyzed), self.TARGET, filename)
        return CompiledArchitectureDoc.attach({
            'filename': filename,
            'code': self.emitNooa(analyzed),
            'package_files': NOOAWorkflowSteps.withReadme(packageFiles, analyzed) if NOOAWorkflowSteps.has(analyzed)
            else packageFiles,
        }, analyzed, 'nooa', 'single')

    @staticmethod
    def _withAllDocuments(analyzed: dict) -> dict:
        """analyzed for the files that list what the program reads: the used workflows' Start documents included."""
        return {**analyzed, 'startDocuments': NOOAWorkflowSteps.documents(analyzed)}

    def _analyzeWorkflow(self, workflowId: int, userId: str | None, loopTarget: str = 'NVIDIA OO Agents') -> dict:
        """Everything emitNooa() needs, read from the database at compile time (the program never reads it)."""
        # A swarm is a different architecture, not a packaging choice. NOOA is excluded: at 0.0.8 it has no
        # multi-agent primitives to build one from (spec §9).
        wfForArch = self.workflowRepo.findById(workflowId)
        if wfForArch and wfForArch.getOrchestration() == 'swarm':
            raise RuntimeError(
                'This workflow is set to swarm orchestration, which NOOA cannot compile. '
                'Compile it with LangGraph, or switch the workflow to "workflow" orchestration.'
            )
        WorkflowGraphAnalyzer.refuseWorkflowNodes(self.graphRepo.getGraph(workflowId), loopTarget, True)
        analyzer = WorkflowGraphAnalyzer(self.db, self.workflowRepo, self.graphRepo, self.agentRepo)
        analyzed = analyzer.analyze(workflowId, userId)
        WorkflowGraphAnalyzer.refuseLoops(analyzed, loopTarget)
        # The README's first section and its MCP server settings (PackageDocs.head's about).
        analyzed['workflow']['description'] = wfForArch.getDescription() if wfForArch else ''
        analyzed['serverSettings'] = self._serverSettings

        # Platform default model per provider (system_llm_settings): the analyzer does NOT alias
        # 'anthropic'->'claude' or 'google'->'gemini', so a node saved with the alias provider stays empty.
        defaults: dict = {}
        try:
            for row in self.db.fetch_all('SELECT provider_key, model FROM system_llm_settings WHERE enabled = 1'):
                if not php_empty(row.get('model')):
                    defaults[php_strval(row.get('provider_key')).lower()] = php_strval(row.get('model'))
        except Exception as e:  # noqa: BLE001
            error_log('[NOOAGenerator] could not load provider default models: ' + str(e))
        for id_, ag in analyzed['agents'].items():
            if php_strval(_first(ag.get('model'), '')) == '':
                prov = php_strval(_first(ag.get('provider'), 'claude')).lower()
                canon = {'anthropic': 'claude', 'google': 'gemini'}.get(prov, prov)
                analyzed['agents'][id_]['model'] = php_strval(_first(defaults.get(canon), defaults.get(prov), ''))

        # Playbook nodes: resolved ONCE here (the #Action bindings need the MCP catalog and the analyzer).
        analyzed['playbooks'] = {}
        for pid, pnode in (analyzed.get('byId') or {}).items():
            if WorkflowGraphAnalyzer.typeOf(pnode) != 'playbook':
                continue
            PlaybookEmit.refuseLangGraphOnly(pnode, self.graphRepo.getGraph(workflowId).get('edges') or [])
            analyzed['playbooks'][php_strval(pid)] = PlaybookEmit.nodeData(
                pnode, analyzer.availableToolsById(userId), defaults, userId)

        # Code nodes, MCP server slugs (headers), decision routing, the Start's mode: CompiledRuntimeEmit's rules.
        return self._withLlmAccessApplied(CompiledRuntimeEmit.analyzeRuntime(analyzed, analyzer, self.db, self.agentRepo,
                                                  self.graphRepo.getGraph(workflowId), workflowId, userId))

    def generateA2A(self, workflowId: int, userId: str | None = None) -> dict:
        """A2A: one A2A agent server per node plus an orchestrator -- LangGraph's A2A design (CompiledA2AEmit)."""
        analyzed = self._analyzeWorkflow(workflowId, userId, 'A2A')
        NOOAWorkflowSteps.refuseA2A(analyzed)
        CompiledA2AEmit.refuse(analyzed)
        documentFiles = NOOAWorkflowSteps.packageDocuments(analyzed, self.startDocuments)
        return self.a2aPackage(analyzed, documentFiles,
                               self.skillsRoot if self.skillsRoot is not None else LangGraphPackage.defaultSkillsRoot())

    @classmethod
    def a2aPackage(cls, analyzed: dict, documentFiles: list | None = None, skillsRoot: str | None = None) -> dict:
        """The A2A package of an analysis (no database): servers/, orchestrator.py, api.py, the runtime, the package files."""
        NOOAWorkflowSteps.refuseA2A(analyzed)
        CompiledA2AEmit.refuse(analyzed)
        analyzed = dict(analyzed)
        analyzed['package'] = True
        steps = NOOAWorkflowSteps.steps(analyzed)
        runNode = (cls._withOutputSchema(T._class__A2A_RUN_NODE, 'the A2A run_node') if cls._schemaNodes(analyzed)
                   else T._class__A2A_RUN_NODE)
        if WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']:
            runNode = cls._withA2ADispatch(runNode)
        if NOOAWorkflowSteps.fillsAnyPrompt(analyzed):
            runNode = NOOAWorkflowSteps.a2aRunNode(runNode)
        runNodes = {k: runNode for k in CompiledA2AEmit.layout(analyzed)}
        files = CompiledPackage.files(cls._withAllDocuments(analyzed), skillsRoot if skillsRoot is not None else LangGraphPackage.defaultSkillsRoot(),
                                      documentFiles or [], cls.TARGET, 'a2a')
        pkg = CompiledA2AEmit.package(
            analyzed, cls.packageFiles(analyzed), runNodes, files,
            _name_slug(php_strval(analyzed['workflow']['name']).lower()) + '_nooa_a2a', 'NVIDIA NOOA')
        if not php_empty(analyzed.get('playbooks')):
            withExits = [php_strval(i) for i in analyzed['playbooks'] if cls._hasExits(analyzed, php_strval(i))]
            pkg['files'] = [{'code': cls._withPlaybookFailure(f['code'], withExits),
                             **{k: v for k, v in f.items() if k != 'code'}}
                            if f['path'] == 'orchestrator.py' else f for f in pkg['files']]
        layout = CompiledA2AEmit.layout(analyzed)
        startId = php_strval(_first(analyzed.get('startNodeId'), ''))
        outputs = cls._severalOutputs(analyzed, lambda p: p == startId or p in layout or p in steps)
        if steps:
            pkg['files'] = [{'code': NOOAWorkflowSteps.orchestrator(f['code'], analyzed, cls._a2aGraph(analyzed, layout)),
                             **{k: v for k, v in f.items() if k != 'code'}}
                            if f['path'] == 'orchestrator.py' else f for f in pkg['files']]
            pkg['files'] = NOOAWorkflowSteps.withReadme(pkg['files'], analyzed)
        if outputs:
            pkg['files'] = [{'code': cls._withSeveralOutputs(f['code'], outputs),
                             **{k: v for k, v in f.items() if k != 'code'}}
                            if f['path'] == 'orchestrator.py' else f for f in pkg['files']]
        if CopilotCompile.isCopilot(analyzed):
            # The launcher (orchestrator.py; api.py imports it) starts the bridge once. AgentSupervisor spawns the
            # agent servers with this process's environment, COPILOT_BASE_URL included, so their common.py skips
            # its own start (kept as the fallback for a server started alone).
            pkg['files'] = [{'code': cls._withCopilotBridgeStart(f['code'], 'the A2A orchestrator'),
                             **{k: v for k, v in f.items() if k != 'code'}}
                            if f['path'] == 'orchestrator.py' else f for f in pkg['files']]
        return CompiledArchitectureDoc.attach(pkg, analyzed, 'nooa', 'a2a')

    @staticmethod
    def _a2aGraph(analyzed: dict, layout: dict) -> dict:
        """The A2A orchestrator's GRAPH when a workflow is used as a step: CompiledA2AEmit's, with the steps' entries
        and exits."""
        steps = NOOAWorkflowSteps.steps(analyzed)
        startId = php_strval(_first(analyzed.get('startNodeId'), ''))
        outId = ''
        for id_, node in analyzed['byId'].items():
            if WorkflowGraphAnalyzer.typeOf(node) == 'output':
                outId = php_strval(id_)
                break
        parentsMap = analyzed.get('parents') or {}

        def eff(id_: str) -> list:
            keep = [p for p in (php_strval(p) for p in (parentsMap.get(id_) or []))
                    if p == startId or p in layout or p in steps]
            return keep or ([startId] if startId != '' else [])

        nodes: dict = {}
        layers = []
        for layer in list(analyzed['layers']):
            ids = [n for n in (php_strval(n) for n in (layer or [])) if n in layout or n in steps]
            for n in ids:
                step = steps.get(n)
                name = php_strval(step['name'] if step else layout[n]['display'])
                nodes[n] = {'kind': php_strval(step['role'] if step else layout[n]['kind']), 'name': name,
                            'parents': eff(n), **NOOAWorkflowSteps.graphFields(analyzed, n, name)}
            if ids:
                layers.append(ids)
        return {'start': startId, 'output': outId, 'output_parents': eff(outId) if outId != '' else [],
                'sinks': layers[-1] if outId == '' and layers else [], 'layers': layers, 'nodes': PhpObj(nodes),
                'exits': NOOAWorkflowSteps.exits(analyzed)}

    @staticmethod
    def _hasExits(analyzed: dict, nid: str) -> bool:
        """Does the playbook node have exits (done / failed)? Without them a failure fails the run."""
        config = (analyzed.get('byId') or {}).get(nid, {}).get('config') or {}
        return bool(isinstance(config, dict) and config.get('exits'))

    @staticmethod
    def _withPlaybookFailure(code: str, withExits: list) -> str:
        """The A2A orchestrator with a failed playbook's rule (run_node's "failed"), withExits the nodes with exits."""
        anchor = '                unrouted = res["text"]\n        return res["text"]\n'
        if code.count(anchor) != 1:
            raise RuntimeError('NOOA: the run_node of the A2A orchestrator no longer matches')
        ids = '[' + ', '.join(py_str(i) for i in withExits) + ']'
        return code.replace(anchor, T.withPlaybookFailure__rule.replace('WITH_EXITS', ids))

    @staticmethod
    def _severalOutputs(analyzed: dict, runs) -> list:
        """A workflow with several Output nodes: [[id, its parents that run], ...], by id (node ids are numbers
        held as text). With one Output or none, [] (the program is then the single-Output one). An Output with no
        such parent never runs: it does not fall back to the Start."""
        ids = [php_strval(i) for i, node in analyzed['byId'].items()
               if WorkflowGraphAnalyzer.typeOf(node) == 'output']
        if len(ids) < 2:
            return []
        ids.sort(key=lambda i: (len(i), i))
        parents = analyzed.get('parents') or {}

        return [[i, [p for p in (php_strval(p) for p in (parents.get(i) or [])) if runs(p)]] for i in ids]

    @staticmethod
    def _withSeveralOutputs(code: str, outputs: list) -> str:
        """The A2A orchestrator of a workflow with several Output nodes: the driver's rule for the run's answer."""
        start = code.find('    if GRAPH["output"]:\n')
        last = '    return merged or unrouted\n'
        end = code.find(last)
        if start == -1 or end == -1 or end < start:
            raise RuntimeError('NOOA: the Output merge of the A2A orchestrator no longer matches')
        literal = ', '.join('[' + py_str(i) + ', [' + ', '.join(py_str(p) for p in ps) + ']]' for i, ps in outputs)
        return (code[:start]
                + "    # Several Output nodes, by id: the run's answer is the first one that ran and gave a non-empty answer;\n"
                + "    # with none, why a dispatcher did not route; else empty.\n"
                + f"    outputs = [{literal}]\n" + T.withSeveralOutputs__pick + code[end + len(last):])

    @staticmethod
    def _withCopilotPlaybookArm(support: str) -> str:
        """Copilot mode: the playbook interpreter's model factory (_make_llm, in NOOA's copy of PlaybookEmit's support
        block) with its `copilot` arm -- a ChatOpenAI on the bridge, never without its base URL -- in its docstring and its error text too."""
        edits = [
            ("      glm        → ChatOpenAI on https://api.z.ai/api/paas/v4\n",
             "      glm        → ChatOpenAI on https://api.z.ai/api/paas/v4\n"
             "      copilot    → ChatOpenAI on the program's copilot_bridge.py (COPILOT_BASE_URL)\n"),
            ("        case _:\n            raise RuntimeError(\n                f\"Unknown provider {provider!r}. Supported:",
             getattr(T, 'withCopilotPlaybookArm__________case____n____________raise_RuntimeError__n________________f__Unknown_provider__provider_r___Supported_')),
            ("Supported: claude, openai, gemini, grok, deepseek, kimi, glm.\"",
             "Supported: claude, openai, gemini, grok, deepseek, kimi, glm, copilot.\""),
        ]
        for anchor, with_ in edits:
            if support.count(anchor) != 1:
                raise RuntimeError('NOOA: the playbook model factory no longer matches: ' + anchor.split('\n')[0].strip())
            support = support.replace(anchor, with_)
        return support

    @staticmethod
    def _withCopilotBridgeStart(code: str, where: str) -> str:
        """Copilot mode: code with the lines that give COPILOT_BASE_URL a value inserted right after its .env is
        read (COPILOT_GITHUB_TOKEN), before any model client is built: copilot_bridge.py, in the program folder,
        read by path and started on a free local port -- unless the environment already names one (an A2A agent
        server spawned by its launcher inherits the launcher's). Every name it binds is deleted again: the
        common.py exports its _ names too (`from common import *`)."""
        anchor = 'load_dotenv(os.path.join(_HERE, ".env"))   # this program folder only, never the runner python/.env\n'
        if code.count(anchor) != 1:
            raise RuntimeError(f"NOOA: the load_dotenv line of {where} no longer matches")
        return code.replace(anchor, anchor + T.withCopilotBridgeStart__ret)

    @staticmethod
    def _withCopilotClient(block: str) -> str:
        """Copilot mode: make_llm() with a `copilot` entry in OPENAI_COMPATIBLE. Its base URL is COPILOT_BASE_URL
        (the <PREFIX>_BASE_URL of its key variable's name), its key "copilot" (the bridge needs none, the client
        requires one). An empty COPILOT_BASE_URL stops the run: without a base the client would call OpenAI's own
        endpoint, and a Copilot program never reaches a provider directly."""
        edits = [
            ('    "glm":      ("GLM_API_KEY",      "https://api.z.ai/api/paas/v4"),\n',
             '    "glm":      ("GLM_API_KEY",      "https://api.z.ai/api/paas/v4"),\n'
             '    # GitHub Copilot: the program\'s copilot_bridge.py, at COPILOT_BASE_URL (set at program start).\n'
             '    "copilot":  ("COPILOT_API_KEY",  None),\n'),
            ('        base = os.environ.get(env_key.replace("_API_KEY", "_BASE_URL")) or base\n'
             '        if base:\n'
             '            return get_llm_client("openai/" + str(model), api_base=base,\n'
             '                                  api_key=os.environ.get(env_key), **kwargs)\n',
             getattr(T, 'withCopilotClient____________________________________api_key_os_environ_get_env_key_____kwargs__n')),
        ]
        for anchor, with_ in edits:
            if block.count(anchor) != 1:
                raise RuntimeError('NOOA: make_llm no longer matches: ' + anchor.split('\n')[0].strip())
            block = block.replace(anchor, with_)
        return block

    @staticmethod
    def _withA2ADispatch(runNode: str) -> str:
        """The A2A run_node of a workflow with a dispatcher: who chose this node, and a dispatcher's own turn."""
        anchor = '    if NODE["kind"] == "playbook":\n'
        if runNode.count(anchor) != 1:
            raise RuntimeError('NOOA: the A2A run_node no longer matches')
        return runNode.replace(anchor, T.withA2ADispatch__ret + anchor)

    @staticmethod
    def _packageCli(analyzed: dict, cliHooks: str) -> str:
        """The package's listener and CLI; with a dispatcher, its failure ends a one-off run like the single file's."""
        cli = CompiledRuntimeEmit.packageListenBlock(cliHooks)
        if not WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']:
            return cli
        anchor = '        except ErrorExitTaken as e:\n'
        if cli.count(anchor) != 1:
            raise RuntimeError("NOOA: the package CLI's error handling no longer matches")
        return cli.replace(anchor,
                           '        except RuntimeError as e:   # a dispatcher that failed (in a workflow step too): no traceback\n'
                           '            if not (isinstance(e, DispatcherFailed) or isinstance(e.__cause__, DispatcherFailed)):\n'
                           '                raise\n'
                           '            sys.exit(1 if a.quiet else "\\n=== WORKFLOW STOPPED ===\\n" + str(e))\n' + anchor)

    def generatePackage(self, workflowId: int, userId: str | None = None) -> dict:
        """The compiled package: the same script, plus the run server that makes it conversational."""
        wf = self.workflowRepo.findById(workflowId)
        name = wf.getName() if wf else 'workflow'

        analyzed = self._analyzeWorkflow(workflowId, userId)
        analyzed['package'] = True
        documentFiles = NOOAWorkflowSteps.packageDocuments(analyzed, self.startDocuments)
        workflowPy, commonPy, nodeFiles = self.packageFiles(analyzed)
        pkg = RunServerEmitter.package(
            {'code': workflowPy},
            name,
            'nooa',
            'NOOA run server (Python) -- serves the run protocol the SynergyAI frontend speaks',
            commonPy,
            True,   # api.py also runs the Start's cron / watch loop: POST /listen, GET /live
        )
        pkg['files'] = pkg['files'] + nodeFiles + CompiledPackage.files(
            self._withAllDocuments(analyzed),
            self.skillsRoot if self.skillsRoot is not None else LangGraphPackage.defaultSkillsRoot(),
            documentFiles, self.TARGET)
        if NOOAWorkflowSteps.has(analyzed):
            pkg['files'] = NOOAWorkflowSteps.withReadme(pkg['files'], analyzed)
        return CompiledArchitectureDoc.attach(pkg, analyzed, 'nooa', 'modular')

    @classmethod
    def emitNooa(cls, analyzed: dict) -> str:
        common, workflow = cls._nooaParts(analyzed)
        return '\n\n'.join(common + workflow) + '\n'

    @classmethod
    def _nooaParts(cls, analyzed: dict) -> tuple:
        """The script as [runtime parts, assembly parts]: the package's common.py and workflow.py, in the single file's order."""
        hasMcp = not php_empty(analyzed.get('usedCatalog'))
        hasSkills = any(not php_empty(ag.get('skills')) for ag in analyzed['agents'].values())
        hasDocs = bool(NOOAWorkflowSteps.documents(analyzed))
        hasSteps = NOOAWorkflowSteps.has(analyzed)
        banner = cls._banner
        hasMenus = bool(WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus'])

        copilot = CopilotCompile.isCopilot(analyzed)
        parts = [cls._withCopilotBridgeStart(cls._headerBlock(analyzed, hasMcp), 'the program header') if copilot
                 else cls._headerBlock(analyzed, hasMcp)]
        parts.append(banner('PROVIDER CLIENT FACTORY',
                            'make_llm() builds the NOOA UnifiedLLM client (litellm routing) for',
                            'each agent node. Every provider-specific detail lives here:',
                            'endpoints, credential env vars, and the hard API constraints',
                            '(kimi/deepseek/glm sampling rules). The node form Thinking',
                            'attribute is honored here. To support a new provider: add it to',
                            'OPENAI_COMPATIBLE (or a dedicated branch in make_llm).'))
        parts.append(cls._withCopilotClient(T.llmFactoryBlock__ret) if copilot else T.llmFactoryBlock__ret)
        if hasMcp or not php_empty(analyzed.get('code')) or not php_empty(analyzed.get('playbooks')) \
                or not php_empty(analyzed.get('package')):
            parts.append(banner('MCP CLIENT',
                                'HTTP JSON-RPC client for the code nodes, playbook #Actions and the',
                                'event trigger, and each server\'s headers / URL from .env',
                                '(MCP_HEADERS_<SLUG>, MCP_URL_<SLUG>), which the agents\' native',
                                'MCP connections below use too.'))
            parts.append(CompiledRuntimeEmit.mcpClientBlock(analyzed))
        if hasMcp:
            parts.append(banner('MCP SERVERS (native NOOA integration)',
                                'One MCPManager.create_from_server per server used by any node,',
                                'baked at generation time from the workflow editor config.',
                                'The returned object exposes every server tool as a method;',
                                'agent classes attach it as a class attribute (tools via self).',
                                'If a server moves, update the URL here.'))
            parts.append(cls._mcpBlock(analyzed))
        if hasDocs:
            parts.append(banner('DOCUMENT CONVERTER',
                                'Turns a start-node attachment into markdown for the prompt.'))
            parts.append(PythonEmitHelpers.documentConverterBlock())
        if hasSkills:
            parts.append(banner('SKILL RUNTIME',
                                'Runs folder-backed skills (SKILL.md + scripts) as mandatory',
                                'post-agent steps. Single-phase by design: NOOA\'s CodeAct',
                                'strategy lets the model stage content and run scripts from',
                                'generated code, so the two-phase author/stage/render split the',
                                'MAF target needs is unnecessary here. A failed step degrades',
                                'to "skill skipped" — it can never destroy the node output.'))
            parts.append(PythonEmitHelpers.skillDepsBlock())
            if analyzed.get('package'):
                parts.append('SKILLS_DIR = os.environ.get("SYNERGYAI_SKILLS_DIR") or os.path.join(PACKAGE_DIR, "skills")   # the package\'s own skills/')
            parts.append(cls._skillBlock())
        parts.append(banner('PROGRESS REPORTING',
                            'Console liveness: run banner, per-node start/done lines, a 15s',
                            'heartbeat naming in-flight nodes, and the closing RUN SUMMARY.'))
        parts.append(T.progressBlock__ret)
        if hasSteps:
            parts.append(banner('WORKFLOW STEPS',
                                'Workflows used as steps of this one, compiled in: their entry and',
                                'exit, what their nodes see as the user request, and the failures.'))
            parts.append(NOOAWorkflowSteps.runtimeBlock(NOOAWorkflowSteps.fillsAnyPrompt(analyzed)))
        schemaNodes = cls._schemaNodes(analyzed)
        if schemaNodes:
            parts.append(banner('OUTPUT SCHEMAS',
                                'A node with an output schema ends with a JSON answer matching it.',
                                'NOOA\'s own way: the generation method\'s return type. The type',
                                'carries the schema (the return_result tool shows it to the model)',
                                'and validates the value; on a mismatch NOOA hands the error back',
                                'and the model retries. The node\'s output is the answer\'s JSON.'))
            parts.append(cls._outputSchemaBlock(hasSkills))
        parts.append(banner('AGENT NODE CLASSES + FROZEN METADATA',
                            'One NOOA Agent class per editor node: _node_prompt is the node\'s',
                            'system prompt (verbatim from the form; the class docstring, which',
                            'NOOA reads as a template, only names it), respond() is the',
                            'generation method the LLM fulfils. AGENTS maps node id -> class +',
                            'the form\'s sampling settings and bound skills. To change a node:',
                            'edit the workflow in the editor and re-generate.'))
        parts.append(cls._agentsBlock(analyzed, hasMcp))
        parts.append(banner('NODE RUNNER',
                            'run_agent(): frames the node input (original request + labelled',
                            'parent outputs, date-grounded), runs the node class, then applies',
                            'each bound skill as a MANDATORY post-step.'))
        parts.append(cls._withOutputSchema(cls._runnerBlock(hasSkills), 'run_agent') if schemaNodes
                     else cls._runnerBlock(hasSkills))
        if hasMenus:
            parts.append(banner('DISPATCHER',
                                'run_dispatcher(): a dispatcher node\'s outgoing edges are a MENU,',
                                'not a fan-out. One forced route_to call names ONE child; only that',
                                'child runs, on the dispatcher\'s input plus its notes. No route, or',
                                'a model that fails, fails the run.'))
            parts.append(T.dispatcherBlock__ret)
        if not php_empty(analyzed.get('playbooks')):
            parts.append(banner('PLAYBOOK NODES',
                                'A playbook node is an interpreter, not an agent: the model',
                                're-decides each round from the running transcript, with the',
                                'native verbs, the human gates, one tool per bound #Action and',
                                'a stub per unbound one. The node output is that transcript.'))
            support = PlaybookEmit.supportBlock(False)   # _call_mcp_tool: the MCP client above
            parts.append(cls._withCopilotPlaybookArm(support) if copilot else support)
            parts.append(PlaybookEmit.runtimeBlock())
            parts.append('PLAYBOOKS = {}   # node id -> playbook, filled by workflow.py from agents/'
                         if not php_empty(analyzed.get('split')) else PlaybookEmit.metadataBlock(analyzed['playbooks']))
        if not php_empty(analyzed.get('code')):
            parts.append(banner('CODE NODES',
                                'A code node runs its own Python run(input, call_tool) through the',
                                'harness the workflow editor runs (CODE_HARNESS, a copy): no model.',
                                'CODE_NODES: each node\'s exits, MCP servers, timeout and code.'))
            parts.append(CompiledRuntimeEmit.codeHarnessBlock(not php_empty(analyzed.get('package'))))
            parts.append(CompiledRuntimeEmit.codeNodesLiteral(analyzed))
        if hasMenus:
            parts.append(banner('DECISION-MODEL ROUTING',
                                'A dispatcher whose routing names a decision model (Jev...) asks it',
                                'and runs the child it names: no LLM turn. The adapters are the',
                                'LangGraph target\'s, copied. DECISIONS: each dispatcher\'s settings.'))
            parts.append(CompiledRuntimeEmit.decisionBlock(analyzed))
        parts.append(banner('RUN EVENTS',
                            'Each node\'s start and completion (a code node\'s exit, a',
                            'dispatcher\'s route) go to GRAPH_RECORDER when the package\'s',
                            'listener set one: runs/ and GET /live, the editor\'s live canvas.'))
        parts.append(CompiledRuntimeEmit.recordingBlock(analyzed) + '\n\n\n' + CompiledRuntimeEmit.idRecordingHelpers()
                     + ('\n\n\n' + NOOAWorkflowSteps.recordingBlock(analyzed) if hasSteps else ''))
        parts.append(banner('WORKFLOW GLOBALS',
                            'Identity + the Start node prompt baked as DEFAULT_PROMPT',
                            '(CLI args override it) + output storage settings.'))
        parts.append(cls._globalsBlock(analyzed))
        workflowFrom = len(parts)   # from here on: the assembly (workflow.py in the package)
        parts.append(banner('DRIVER',
                            'GRAPH is the editor canvas as data: each node\'s kind and parents,',
                            'and the topological layers. run_workflow() walks the layers; the',
                            'nodes of a layer that the run reached run together (asyncio.gather).',
                            'A node is reached when a parent ran and, for a routing parent (a',
                            'dispatcher, a code node with several exits), its choice leads here.',
                            'The Output node merges what reached it verbatim (no model pass).'))
        parts.append(cls._mainBlock(analyzed, hasDocs))
        parts.append(cls._packageCli(analyzed, T.nooaParts__ret)
                     if not php_empty(analyzed.get('package')) else T.entryBlock__ret)
        return parts[:workflowFrom], parts[workflowFrom:]

    @classmethod
    def packageFiles(cls, analyzed: dict) -> list:
        """Agents in separate files: [workflow.py, common.py, agents/ files]. agents/<name>.py holds one node's
        NOOA Agent class (with its prompt) and its AGENTS entry, or its code / decision / playbook
        entry; common.py the runtime with empty tables; workflow.py fills them, then GRAPH and the driver."""
        analyzed = dict(analyzed)
        analyzed['split'] = True
        common, assembly = cls._nooaParts(analyzed)
        agents = cls.agentParts(analyzed)
        return CompiledRuntimeEmit.tablePackage(analyzed, common, assembly, {
            'NODE': ['AGENTS', {k: p[1] for k, p in agents.items()}],
            'CODE_NODE': ['CODE_NODES', CompiledRuntimeEmit.codeNodeLiterals(analyzed)],
            'DECISION': ['DECISIONS', {k: json_to_python(d) for k, d in (analyzed.get('decisions') or {}).items()}],
            'PLAYBOOK': ['PLAYBOOKS', {k: json_to_python(pd, True) for k, pd in (analyzed.get('playbooks') or {}).items()}],
        }, {k: p[0] for k, p in agents.items()}, 'NVIDIA NOOA', 'its NOOA Agent class and settings',
            'LLM factory, MCP, run_agent, the driver helpers')

    @classmethod
    def skillBlockForTest(cls) -> str:
        """Expose skillBlock for test/inspection (test seam, mirrors MAFGenerator)."""
        return cls._skillBlock()

    @staticmethod
    def _banner(title: str, *lines: str) -> str:
        """LangGraph-style boxed section banner (documentation standard for all targets)."""
        bar = '# ' + '=' * 62
        return '\n'.join([bar, '# ' + title] + ['# ' + ln for ln in lines] + [bar])

    # ---------- header ----------

    @staticmethod
    def _headerBlock(analyzed: dict, hasMcp: bool) -> str:
        def esc(s: str) -> str:
            # str_replace(['"""', '\\'], ["'''", '\\\\']): each search in turn over the whole string.
            return s.replace('"""', "'''").replace('\\', '\\\\')
        name = esc(php_strval(analyzed['workflow']['name']))
        docBody = esc(PythonEmitHelpers.workflowDocBlock({
            'target': 'NVIDIA OO Agents (Python) -- one NOOA Agent class per node, asyncio orchestration',
            'dispatch_supported': True,
            'workflow': analyzed['workflow'],
            'nodes': NOOAWorkflowSteps.docRows(PlaybookEmit.docNodes(analyzed), analyzed),
            'edges': [[e['from'], e['to']] for e in (analyzed.get('edges') or [])],
            'layers': analyzed.get('layers') or [],
            'data_flow': T.dataFlowDoc__ret,
            'run': {
                'deps': [CompiledPackage.PIP_REQUIREMENTS] if not php_empty(analyzed.get('package'))
                else ['# "mcp<2": nooa 0.0.8 targets the mcp 1.x SDK API (mcp 2.0 changed the client yield shape).',
                      CompiledPackage.pipInstall(NOOAGenerator._withAllDocuments(analyzed), NOOAGenerator.TARGET)],
                'usage': 'python ' + ('workflow.py' if not php_empty(analyzed.get('package')) else _filename(analyzed)) + ' "your prompt here"',
            },
            'storage': {'enabled': not php_empty(analyzed.get('outputStorageEnabled')),
                        'folder': analyzed.get('outputFolder')},
        }))
        mcpImports = '\nfrom datetime import timedelta\nfrom nooa.mcp import MCPManager' if hasMcp else ''
        return ('"""Standalone NVIDIA OO Agents (NOOA) workflow: ' + name + '\n'
                '\n'
                + docBody + '\n'
                '"""\n'
                'import asyncio\n'
                'import json\n'
                'import os\n'
                'import subprocess\n'
                'import sys\n'
                'import threading\n'
                'import time\n'
                '\n'
                'import httpx   # the MCP client (code nodes, playbook #Actions, the event trigger)\n'
                'from dotenv import load_dotenv\n'
                '\n'
                "# Provider keys and MCP headers come only from the .env in this program's folder, never from the\n"
                "# runner's python/.env. load_dotenv never overrides a variable already set; loaded before nooa is imported.\n"
                '_HERE = os.path.dirname(os.path.abspath(__file__))\n'
                'load_dotenv(os.path.join(_HERE, ".env"))   # this program folder only, never the runner python/.env\n'
                "PACKAGE_DIR = _HERE   # this program's folder: code/, skills/, start_documents/ and outputs/ are relative to it\n"
                '\n'
                'from nooa import Agent\n'
                'from nooa.unifiedllm.registry import get_llm_client' + mcpImports + '\n')

    # ---------- MCP (native MCPManager) ----------

    @staticmethod
    def _mcpBlock(analyzed: dict) -> str:
        servers = analyzed.get('usedServers') or {}
        lines = ['# Server registry (metadata only, for logs/debugging).',
                 'MCP_SERVERS = ' + json_to_python(servers, True),
                 '',
                 T.mcpEndpointFn__ret,
                 '',
                 '# One live connection per server; the value exposes each server tool as a',
                 '# method. tool_call_timeout matches the 180s the other targets allow.',
                 'MCP = {']
        for url, meta in servers.items():
            nm = php_strval(_first(meta.get('name') if isinstance(meta, dict) else None, ''))
            safeName = re.sub(r'[^A-Za-z0-9_-]+', '-', nm if nm not in ('', '0') else 'server')
            u = py_str(php_strval(url))
            lines.append('    ' + u + ': MCPManager.create_from_server(')
            lines.append('        ' + py_str(safeName) + ',')
            lines.append('        url=_mcp_endpoint(' + u + '),   # MCP_URL_<SLUG> overrides')
            lines.append('        headers=_mcp_headers(' + u + '),   # MCP_HEADERS_<SLUG> from .env')
            lines.append('        transport="streamable-http",')
            lines.append('        tool_call_timeout=timedelta(seconds=180),')
            lines.append('    ),')
        lines.append('}')
        return '\n'.join(lines)

    # ---------- skills ----------

    @staticmethod
    def _skillBlock() -> str:
        # NOOA-specific runtime on top of the shared skill FS layer.
        return PythonEmitHelpers.skillFsSyncBlock() + T.skillBlock__nooaSpecific

    # ---------- agent classes + AGENTS metadata ----------

    @staticmethod
    def _schemaNodes(analyzed: dict) -> dict:
        """The agent nodes whose output schema the program applies, by node id: {spec, skills (bool)}. A dispatcher is
        left out: its answer is its route, and a routing turn carries no schema (as in the editor)."""
        menus = WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']
        out = {}
        for id_, ag in dict(analyzed.get('agents') or {}).items():
            if not php_empty(ag.get('output_schema')) and php_strval(id_) not in menus:
                out[php_strval(id_)] = {'spec': ag['output_schema'], 'skills': not php_empty(ag.get('skills'))}
        return out

    @staticmethod
    def _schemaLiteral(spec: dict) -> str:
        """A node's schema as a Python literal ({name, description, schema}). The keywords whose value is always an
        object (or a schema) hold {} for an empty value; every other JSON object stays an object (PhpObj)."""
        maps = ('properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas')   # name -> schema
        schemas = ('items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames')

        def objects(v, inMap: bool = False):
            if isinstance(v, list):
                items = list(enumerate(v))
            elif isinstance(v, dict):
                items = list(v.items())
            else:
                return v
            out = PhpObj() if isinstance(v, dict) else {}
            for k, item in items:
                isMap = not inMap and isinstance(k, str) and k in maps
                out[k] = objects(item, isMap)
                if item == [] and (inMap or isMap or (not inMap and isinstance(k, str) and k in schemas)):
                    out[k] = PhpObj()
            return [out[i] for i in range(len(v))] if isinstance(v, list) else out

        schema = objects(_first(spec.get('schema'), []))
        if not schema:
            schema = PhpObj()
        return py_literal(PhpObj([
            ('name', php_strval(_first(spec.get('name'), 'output'))),
            ('description', php_strval(_first(spec.get('description'), ''))),
            ('schema', schema),
        ]))

    @staticmethod
    def _schemaReturnDoc(spec: dict) -> str:
        """The end of a schema node's generation docstring: what to return. No braces (NOOA expands {names} in it)."""
        desc = php_strval(_first(spec.get('description'), '')).strip(' \t\n\r\x00\x0b')
        def plain(s: str) -> str:
            return s.replace('{', '(').replace('}', ')')

        return ('Return the answer as a JSON value (not prose) matching the output schema "'
                + plain(php_strval(_first(spec.get('name'), 'output'))) + '"'
                + (' (' + plain(desc) + ')' if desc != '' else '')
                + ': the return_result tool\'s result parameter is that schema.')

    @staticmethod
    def _withOutputSchema(code: str, where: str) -> str:
        """code (run_agent, or the A2A run_node) with its two node calls through OutputSchema: the node class's
        respond() (the answer's JSON when the node has a schema and no skills) and each skill step (the last one
        carries the schema). Only for a workflow with a schema node: without one the program is unchanged."""
        code, responds = re.subn(r'text = str\(await ad\["cls"\]\(\)\.respond\((.+)\) or ""\)\n',
                                 lambda m: 'text = await OutputSchema.respond(ad, ' + m.group(1) + ')\n', code)
        if responds != 1:
            raise RuntimeError(f'NOOA: the respond() call of {where} no longer matches')
        return code.replace('text = await run_skill(', 'text = await OutputSchema.skill_step(')

    @staticmethod
    def _outputSchemaBlock(hasSkills: bool) -> str:
        """The OutputSchema runtime class: the answer type of a schema, a node's call, and its last skill step."""
        return T.outputSchemaBlock__ret_2 + ('\n\n' + T.outputSchemaBlock__ret if hasSkills else '')

    @staticmethod
    def _classNames(analyzed: dict) -> dict:
        """Python class name per agent node: CamelCased editor label, deduped, reserved/invalid names replaced by Node<id>."""
        reserved = {'Agent', 'Progress', 'SkillStepAgent', 'MCP', 'MCP_SERVERS', 'OPENAI_COMPATIBLE'}
        if NOOAGenerator._schemaNodes(analyzed):
            reserved.add('OutputSchema')   # the runtime class of a workflow with an output schema
        names: dict = {}
        used = set(reserved)
        for id_, ag in analyzed['agents'].items():
            label = php_strval(_first(ag.get('name'), ''))
            cls = ''
            for word in re.split(r'[^a-z0-9]+', label, flags=re.IGNORECASE | re.ASCII):
                if word != '':
                    cls += word[0].upper() + word[1:]
            if cls == '' or re.match(r'[0-9]', cls) or cls in reserved:
                cls = 'Node' + re.sub(r'[^A-Za-z0-9_]', '_', php_strval(id_))
            if cls in used:
                cls += '_' + re.sub(r'[^A-Za-z0-9_]', '_', php_strval(id_))
            used.add(cls)
            names[php_strval(id_)] = cls
        return names

    @classmethod
    def agentParts(cls, analyzed: dict) -> dict:
        """Each agent node's class and AGENTS entry, by node id: [class source, dict literal] (agents in separate files)."""
        a = dict(analyzed)
        a.setdefault('literalsOut', True)
        return cls._agentsBlock(a, not php_empty(analyzed.get('usedCatalog')))

    @staticmethod
    def _agentsBlock(analyzed: dict, hasMcp: bool):
        byId: dict = {}
        classNames = NOOAGenerator._classNames(analyzed)
        catalog = analyzed.get('usedCatalog') or {}
        out = []
        docById = {dn['id']: dn for dn in PlaybookEmit.docNodes(analyzed)}
        # The nodes on a dispatcher's menu: their system prompt ends with who sent them the request.
        chosen = {php_strval(t['id']) for menu in WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus'].values() for t in menu}
        # A schema node's answer type (<Class>Answer) and, with skills, its last step's class (<Class>FinalStep).
        schemaNodes = NOOAGenerator._schemaNodes(analyzed)
        taken = set(classNames.values()) | {'OutputSchema', 'SkillStepAgent'}

        def schemaName(sid: str, suffix: str) -> str:
            name = classNames[sid] + suffix
            if name in taken:
                name += '_' + re.sub(r'[^A-Za-z0-9_]', '_', sid)
            taken.add(name)
            return name

        for sid, sn in schemaNodes.items():
            sn['answer'] = schemaName(sid, 'Answer')
            sn['final'] = schemaName(sid, 'FinalStep') if sn['skills'] else None

        for id_, ag in analyzed['agents'].items():
            id_ = php_strval(id_)
            cls = classNames[id_]
            prov = php_strval(_first(ag.get('provider'), 'claude'))
            model = php_strval(_first(ag.get('model'), ''))
            maxT = _max_tokens(ag)
            temp = _temp(ag)
            think = _think(ag)
            prompt = php_strval(_first(ag.get('systemPrompt'), ''))
            if prompt.strip(' \t\n\r\x00\x0b') == '':
                prompt = 'You are a helpful agent.'

            # Selected tools (mcp_ prefix stripped) -> the servers this node needs.
            tools = []
            for t in (ag.get('tools') or []):
                t = php_strval(t)
                if t.startswith('mcp_'):
                    t = t[4:]
                if t != '':
                    tools.append(t)
            serverUrls: dict = {}
            for t in tools:
                entry = catalog.get(t) if isinstance(catalog, dict) else None
                surl = php_strval(_first(entry.get('server_url') if isinstance(entry, dict) else None, ''))
                if surl != '':
                    serverUrls[surl] = True

            lines = []
            if id_ in docById:
                lines.append(PythonEmitHelpers.nodeCommentBlock(docById[id_]))
            sn = schemaNodes.get(id_)
            if sn is not None:
                lines.append(f"{sn['answer']} = OutputSchema.answer_type(" + NOOAGenerator._schemaLiteral(sn['spec']) + ')')
                lines.append('')
                lines.append('')
            lines.append(f'class {cls}(Agent, llm=make_llm(' + py_str(prov) + ', ' + py_str(model)
                         + f', {maxT}, {temp}, {think})):')
            # NOOA reads the class docstring as a template ({expr} is evaluated, a lone brace crashes) and Python
            # dedents it: the docstring only names the attribute that holds the prompt.
            docAt = len(lines)
            if NOOAWorkflowSteps.fillsPrompt(analyzed, id_):
                lines.extend(NOOAWorkflowSteps.filledPromptLines(prompt))
            else:
                lines.append('    "{type(self)._node_prompt}"')
                lines.append('')
                lines.append('    # The system prompt, as written in the node form (the docstring above is how NOOA reads it).')
                lines.append('    _node_prompt = ' + py_str(prompt))
            if id_ in chosen:
                lines[docAt] = '    "{self._routed_prompt}"'
                lines += ['',
                          '    # When a dispatcher chose this node, its instructions end with who sent the request.',
                          '    @property',
                          '    def _routed_prompt(self) -> str:',
                          '        return self._node_prompt + ROUTED_WORDS.get()']
            if hasMcp and serverUrls:
                lines.append('')
                lines.append('    # MCP server(s) selected for this node (tools via self).')
                for i, surl in enumerate(serverUrls):
                    lines.append(f'    mcp_{i} = MCP[' + py_str(php_strval(surl)) + ']')
            doc = ("Complete this node's task on the given input, per your class instructions. "
                   'Return the complete deliverable text.')
            if tools:
                doc += (' Tools selected for this node: ' + ', '.join(tools)
                        + ' — use these via the attached MCP server(s); other server tools are out of scope.')
            ret = 'str'
            if sn is not None and sn['final'] is None:
                # No skills: this answer is the node's output, so respond() returns the schema's answer type.
                ret = sn['answer']
                doc = doc.replace('Return the complete deliverable text.', NOOAGenerator._schemaReturnDoc(sn['spec']))
            lines.append('')
            lines.append(f'    async def respond(self, prompt: str) -> {ret}:')
            lines.append('        ' + py_str(doc))
            lines.append('        ...')
            if sn is not None and sn['final'] is not None:
                # Skills: the node's LAST skill step gives its final answer, so that step's apply() carries the schema.
                lines.append('')
                lines.append('')
                lines.append(f"class {sn['final']}(SkillStepAgent):")
                lines.append(f'    # The last skill step of node {id_}: SkillStepAgent\'s instructions and tools, the node\'s output schema as its answer.')
                lines.append('')
                lines.append(f"    async def apply(self, task: str) -> {sn['answer']}:")
                lines.append('        ' + py_str('Execute the skill step described in the task. '
                                                  'If the skill defines a script that produces the deliverable, run it and list the file in '
                                                  'read_outputs: that file is the node\'s output. Otherwise: '
                                                  + NOOAGenerator._schemaReturnDoc(sn['spec'])))
                lines.append('        ...')
            out.append('\n'.join(lines))
            byId[id_] = ['\n'.join(lines)]

        # Frozen per-node metadata consumed by run_agent / run_skill.
        entries = []
        for id_, ag in analyzed['agents'].items():
            id_ = php_strval(id_)
            literal = ('{'
                       + '"name": ' + py_str(php_strval(_first(ag.get('name'), 'node ' + id_))) + ', '
                       + '"cls": ' + classNames[id_] + ', '
                       + '"provider": ' + py_str(php_strval(_first(ag.get('provider'), 'claude'))) + ', '
                       + '"model": ' + py_str(php_strval(_first(ag.get('model'), ''))) + ', '
                       + '"max_tokens": ' + str(_max_tokens(ag)) + ', '
                       + '"temperature": ' + _temp(ag) + ', '
                       + '"thinking": ' + _think(ag) + ', '
                       + '"skills": ' + json_to_python(_first(ag.get('skills'), []))
                       + (', "output_schema": ' + py_str(php_strval(_first(schemaNodes[id_]['spec'].get('name'), 'output')))
                          if id_ in schemaNodes else '')
                       + (', "final_step": ' + schemaNodes[id_]['final'] if id_ in schemaNodes and schemaNodes[id_]['final'] else '')
                       + '}')
            entries.append('    ' + py_str(id_) + ': ' + literal + ',')
            byId[id_].append(literal)
        if not php_empty(analyzed.get('literalsOut')):
            return byId
        if not php_empty(analyzed.get('split')):
            # Agents in separate files: each agents/<name>.py holds its class and entry; workflow.py fills AGENTS.
            return 'AGENTS = {}   # node id -> class and settings, filled by workflow.py from agents/'
        out.append('AGENTS = {\n' + '\n'.join(entries) + '\n}')
        return '\n\n\n'.join(out)

    # ---------- node runner ----------

    @staticmethod
    def _runnerBlock(hasSkills: bool) -> str:
        skillLoop = T.runnerBlock__ret if hasSkills else ''
        return ('async def run_agent(node_id, parent_texts, request):\n'
                '    """Run ONE agent node: framed input -> NOOA class -> mandatory skills.\n'
                '\n'
                '    parent_texts is a list of (source_name, text) tuples in canvas order.\n'
                '    The framing mirrors the other compile targets: the ORIGINAL user\n'
                '    request plus each parent\'s labelled output, so every agent sees the\n'
                '    prompt no matter how deep it sits in the graph. Date grounding keeps\n'
                '    research nodes anchored to \'now\' instead of their training era.\n'
                '    """\n'
                '    ad = AGENTS[node_id]\n'
                '    name = str(ad["name"])\n'
                '    parts = ["Current date: " + time.strftime("%Y-%m-%d") + ". Treat this as "\n'
                '             "\'now\'; prefer your tools for current data over memory.", "",\n'
                '             \'Original user request: "\' + str(request) + \'"\', "",\n'
                '             "Upstream inputs from this workflow (source material for your task):",\n'
                '             "", "---"]\n'
                '    labeled = [(src, txt) for src, txt in parent_texts if txt and src != "Start"]\n'
                '    if not labeled:\n'
                '        parts.append("(no upstream inputs -- respond to the original request directly)")\n'
                '    else:\n'
                '        for src, txt in labeled:\n'
                '            parts += ["", "### Input from " + str(src), "", str(txt), "", "---"]\n'
                '    Progress.node_start(name, f"agent {ad[\'provider\']}/{ad[\'model\'] or \'default\'} — generating…")\n'
                '    text = str(await ad["cls"]().respond("\\n".join(parts)) or "")\n'
                + skillLoop + '\n'
                '    Progress.node_done(name, len(text))\n'
                '    return text')

    # ---------- globals ----------

    @staticmethod
    def _globalsBlock(analyzed: dict) -> str:
        sp = py_str(php_strval(analyzed['startPrompt']))
        wfName = py_str(php_strval(analyzed['workflow']['name']))
        wfId = php_intval(analyzed['workflow']['id'])
        enabled = 'True' if not php_empty(analyzed.get('outputStorageEnabled')) else 'False'
        folder = py_str(php_strval(analyzed['outputFolder'])) if not php_empty(analyzed.get('outputFolder')) else 'None'
        dw = analyzed.get('defaultWatch')
        return (f'DEFAULT_PROMPT = {sp}\n'
                f'WORKFLOW_NAME = {wfName}\n'
                f'WORKFLOW_ID = {wfId}\n'
                f'OUTPUT_STORAGE_ENABLED = {enabled}\n'
                f'OUTPUT_FOLDER = {folder}\n'
                + 'START_DOCUMENTS = ' + json_to_python(_first(analyzed.get('startDocuments'), [])) + '\n'
                # The Start's mode (prompt | cron | watch), its schedule and its event trigger: the listener reads them.
                + 'START_MODE = ' + py_str(php_strval(_first(analyzed.get('startMode'), 'prompt'))) + '\n'
                + 'DEFAULT_CRON = ' + ('None' if analyzed.get('defaultCron') is None
                                       else py_str(php_strval(analyzed['defaultCron']))) + '\n'
                + 'DEFAULT_WATCH = ' + ('None' if dw is None
                                        else json_to_python({'server': dw['server'], 'tool': dw['tool'],
                                                             'args': obj(dw['args'])})))

    # ---------- driver ----------

    @classmethod
    def _mainBlock(cls, analyzed: dict, hasDocs: bool) -> str:
        startId = php_strval(_first(analyzed.get('startNodeId'), ''))
        agents = analyzed['agents'] or {}
        playbooks = analyzed.get('playbooks') or {}
        code = analyzed.get('code') or {}
        menus = WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']
        outId = ''
        for id_, node in analyzed['byId'].items():
            if WorkflowGraphAnalyzer.typeOf(node) == 'output':
                outId = php_strval(id_)
                break

        steps = NOOAWorkflowSteps.steps(analyzed)

        def kind(id_: str):
            if id_ in steps:
                return steps[id_]['role']
            if id_ in code:
                return 'code'
            if id_ in playbooks:
                return 'playbook'
            if id_ in menus and id_ in agents:
                return 'dispatcher'
            if id_ in agents:
                return 'agent'
            return None

        parentsMap = analyzed.get('parents') or {}

        def eff(id_: str) -> list:
            """A node's parents that exist at run time (Start or a runnable node); with none it reads Start."""
            keep = []
            for p in (parentsMap.get(id_) or []):
                p = php_strval(p)
                if p == startId or kind(p) is not None:
                    keep.append(p)
            return keep or ([startId] if startId != '' else [])

        nodes: dict = {}
        layers = []
        for layer in list(analyzed['layers']):
            ids = []
            for nid in (layer or []):
                nid = php_strval(nid)
                k = kind(nid)
                if k is None:
                    continue
                name = php_strval(_first((steps.get(nid) or {}).get('name'), (code.get(nid) or {}).get('display'),
                                         (playbooks.get(nid) or {}).get('display'),
                                         (agents.get(nid) or {}).get('name'), nid))
                nodes[nid] = {'kind': k, 'name': name, 'parents': eff(nid),
                              **NOOAWorkflowSteps.graphFields(analyzed, nid, name)}
                if k == 'dispatcher':
                    nodes[nid]['menu'] = [[php_strval(t['id']), php_strval(t['name'])] for t in menus[nid]]
                if k == 'playbook' and cls._hasExits(analyzed, nid):
                    nodes[nid]['exits'] = True
                ids.append(nid)
            if ids:
                layers.append(ids)
        outputs = cls._severalOutputs(analyzed, lambda p: p == startId or kind(p) is not None)
        graph = {'start': startId,
                 **({'outputs': outputs} if outputs
                    else {'output': outId, 'output_parents': eff(outId) if outId != '' else []}),
                 'sinks': layers[-1] if outId == '' and layers else [], 'layers': layers, 'nodes': PhpObj(nodes),
                 **({'exits': NOOAWorkflowSteps.exits(analyzed)} if steps else {})}

        body = []
        if hasDocs:
            # ADK-parity: attached start documents are converted to markdown and prefixed to the prompt.
            body += [
                '    if START_DOCUMENTS:',
                '        doc_parts = []',
                '        for doc in START_DOCUMENTS:',
                '            doc_name = doc.get("name", "Document")',
                '            path = doc.get("path", "")',
                '            if not path:',
                '                doc_parts.append(f"### {doc_name}\\n\\n_(no path on attachment record)_")',
                '                continue',
                '            try:',
                '                md = _convert_doc_to_markdown(path)',
                '                doc_parts.append(f"### {doc_name}\\n\\n{md}")',
                '            except Exception as e:',
                '                doc_parts.append(f"### {doc_name}\\n\\n_(conversion failed: {e})_")',
                '        if doc_parts:',
                '            prompt = ("## Attached Documents\\n\\n"',
                '                      + "\\n\\n---\\n\\n".join(doc_parts)',
                '                      + "\\n\\n---\\n\\n" + prompt)',
            ]
        body.append('    return await _run_graph(prompt)')

        return ('GRAPH = ' + json_to_python(graph) + '\n\n\n' + cls._driverBlock(bool(code), bool(menus), bool(outputs), bool(steps),
                                                               NOOAWorkflowSteps.fillsAnyPrompt(analyzed)) + '\n\n\n'
                + 'async def run_workflow(prompt: str, session: str | None = None) -> str:\n' + '\n'.join(body))

    @staticmethod
    def _driverBlock(hasCode: bool, hasDispatch: bool, severalOutputs: bool, hasSteps: bool, fillsPrompts: bool) -> str:
        """_run_graph(): walk GRAPH's layers, running the reached nodes of each together; the Output's merge is the answer."""
        py = T.driverBlock__py
        if hasSteps:
            py = NOOAWorkflowSteps.driver(py, fillsPrompts)

        # A workflow without dispatchers or code nodes gets no branch for them.
        def cut(py: str, frm: str, to: str, keep: bool) -> str:
            a = py.index(frm)
            b = py.index(to, a)
            if keep:
                return py[:a] + py[a + len(frm) + 1:b] + py[b + len(to) + 1:]
            return py[:a] + py[b + len(to) + 1:]

        head = py.index('#--END-DISPATCH--')
        route = py[:head]
        py = py[head + len('#--END-DISPATCH--\n\n\n'):]
        py = cut(py, '    #--NOTES--', '    #--END-NOTES--', hasDispatch)
        py = cut(py, '        #--ROUTED--', '        #--END-ROUTED--', hasDispatch)
        py = cut(py, '            #--DISPATCH--', '            #--END-DISPATCH-CASE--', hasDispatch)
        py = cut(py, '            #--CODE--', '            #--END-CODE--', hasCode)
        py = cut(py, '    #--ONE-OUTPUT--', '    #--END-ONE-OUTPUT--', not severalOutputs)
        py = cut(py, '    #--SEVERAL-OUTPUTS--', '    #--END-SEVERAL-OUTPUTS--', severalOutputs)
        return (route + '\n\n' if hasDispatch else '') + py
