"""Port of backend/src/AgentTeam/Services/CopilotCompile.php (+ the CompiledLlmAccess trait as a mixin).

A compile made while its user reaches the models through GitHub Copilot (spec 2026-12-13, "Compiled programs").
The analysis is rewritten once (apply()): every agent and playbook node uses provider `copilot` with its own
model, every dispatcher routes with its own model (`llm`), no decision provider is baked. The package then
carries a byte-identical copy of the app's bridge (copilot_bridge.py, as code_harness.py is copied), the SDK it
needs, and COPILOT_GITHUB_TOKEN instead of provider and router keys. `analyzed['llm_access'] == 'copilot'` is
what every emitter and package checks. A program that needs embeddings is refused: Copilot has none.
"""
from __future__ import annotations

import os

from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from app.exceptions import CopilotRefusedException
from app.support.logger import error_log
from app.support.phpcompat import php_bool, php_empty, php_intval, php_items, php_strval, php_trim

# frontend/assets/py/copilot_bridge.py, the app's bridge.
BRIDGE_PATH = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', '..', 'frontend', 'assets', 'py',
    'copilot_bridge.py'))


class CopilotCompile:
    MODE = 'copilot'

    # The bridge's file name in a package.
    BRIDGE_FILE = 'copilot_bridge.py'

    # The variable the program's bridge signs in with (else the machine's GitHub login).
    TOKEN_ENV = 'COPILOT_GITHUB_TOKEN'

    # What the bridge imports: the Copilot SDK, its HTTP server, and certifi (python.org macOS builds have no CA roots).
    REQUIREMENTS = ['microsoft-copilot-sdk', 'fastapi', 'uvicorn', 'certifi']

    # Node types whose program needs embeddings (the ingestion store).
    EMBEDDING_TYPES = ['vectorstore']

    @classmethod
    def mode(cls, db, config: dict, workflowId: int, callerId: int) -> str:
        """The mode a compile of workflowId by callerId runs in: the mode of the user whose keys the package gets
        (the robot for a robot-owned workflow, else the caller), 'copilot' when that user's calls go through
        Copilot on this install, else 'keys'. Where Copilot is not offered: 'keys' without a database read.
        Raises CopilotChoiceUnknownException when the choice could not be read: never compiled with keys by default."""
        from app.exceptions import CopilotChoiceUnknownException
        from app.services.copilot_access import CopilotAccess
        from app.services.robot_account import RobotAccount
        if not CopilotAccess.isAvailable(config):
            return 'keys'
        try:
            row = db.fetch_one('SELECT user_id FROM agent_workflows WHERE id = ?', [workflowId])
            robot = RobotAccount.id(db)
        except Exception as e:  # noqa: BLE001 — PHP catches PDOException
            error_log('[CopilotCompile] mode: the workflow owner could not be read: ' + str(e))
            raise CopilotChoiceUnknownException(e) from e
        owner = None if row is None else row['user_id']
        user = robot if owner is not None and robot is not None and php_intval(owner) == robot else callerId
        return cls.MODE if CopilotAccess.isRouted(db, config, user) else 'keys'

    @classmethod
    def isCopilot(cls, analyzed: dict) -> bool:
        return (analyzed or {}).get('llm_access') == cls.MODE

    @classmethod
    def apply(cls, analyzed: dict) -> dict:
        """The analysis in Copilot mode. Reads both shapes: ADK/MAF/NOOA's (agents, playbooks, decisions) and
        LangGraph's facts (agentData with its dispatchers' routing, playbookData). Stored models are kept.
        The levels it changes are copies (PHP arrays are values): the caller's analysis is left as it was.

        Raises CopilotRefusedException when a node needs embeddings."""
        from app.services.copilot_access import CopilotAccess
        for nid, node in php_items(analyzed.get('byId')):
            node = node if isinstance(node, dict) else {}
            cfg = node.get('config') if isinstance(node.get('config'), dict) else {}
            if (WorkflowGraphAnalyzer.typeOf(node) in cls.EMBEDDING_TYPES
                    or php_trim(php_strval(cfg.get('embedding') if cfg.get('embedding') is not None else '')) != ''):
                name = next((php_strval(v) for v in (cfg.get('agent_name'), cfg.get('name')) if php_bool(v)),
                            f'node {php_strval(nid)}')
                raise CopilotRefusedException(f'"{name}" needs embeddings. ' + CopilotAccess.NO_EMBEDDINGS)
        # The Copilot bridge cannot force an output schema: a node with one is refused, never run with it ignored.
        from app.services.output_schema import copilot_compile_refusal
        for key in ('agents', 'agentData'):
            for nid, ag in php_items(analyzed.get(key)):
                if isinstance(ag, dict) and isinstance(ag.get('output_schema'), dict):
                    name = next((php_strval(v) for v in (ag.get('name'), ag.get('display')) if php_bool(v)),
                                f'node {php_strval(nid)}')
                    raise CopilotRefusedException(copilot_compile_refusal(name))
        out = dict(analyzed)
        out['llm_access'] = cls.MODE
        for key in ('agents', 'playbooks', 'agentData', 'playbookData'):
            if out.get(key) is not None:
                out[key] = cls._eachCopied(out[key], {'provider': cls.MODE})
        if out.get('decisions') is not None:
            out['decisions'] = cls._eachCopied(out['decisions'], {'routing_mode': 'llm', 'decision': []})
        for nid, ad in php_items(out.get('agentData')):
            if not php_empty(ad.get('dispatch') if isinstance(ad, dict) else None):
                ad['routing_mode'] = 'llm'
                ad['decision'] = []
        return out

    @staticmethod
    def _eachCopied(level, values: dict):
        """level (a dict or a list) copied, each entry a copy with values set."""
        if isinstance(level, dict):
            return {k: {**(v if isinstance(v, dict) else {}), **values} for k, v in level.items()}
        if isinstance(level, list):
            return [{**(v if isinstance(v, dict) else {}), **values} for v in level]
        return level

    @classmethod
    def bridgeFile(cls) -> dict:
        """copilot_bridge.py, byte for byte the app's frontend/assets/py/copilot_bridge.py."""
        try:
            with open(BRIDGE_PATH, encoding='utf-8', newline='') as f:
                code = f.read()
        except OSError:
            raise RuntimeError('copilot bridge not found (frontend/assets/py/copilot_bridge.py)')
        return {'path': cls.BRIDGE_FILE, 'code': code}


class CompiledLlmAccess:
    """Port of the CompiledLlmAccess trait: how a compiled program reaches the models, set by the caller before
    generate*(): 'keys' (the providers' API keys, the default) or 'copilot' (CopilotCompile.mode(): the user
    whose keys the compile writes chose GitHub Copilot). Each generator passes its analysis through
    _withLlmAccessApplied() right after analysing."""

    _llmAccess = 'keys'

    def withLlmAccess(self, mode: str):
        self._llmAccess = mode
        return self

    def _withLlmAccessApplied(self, analyzed: dict) -> dict:
        """The analysis in this compile's mode: CopilotCompile.apply() in Copilot mode, else unchanged."""
        return CopilotCompile.apply(analyzed) if self._llmAccess == CopilotCompile.MODE else analyzed
