"""Port of backend/src/AgentTeam/Controllers/AgentController.php (812 lines).

Agent Controller

REST API controller for agent CRUD and execution.

Endpoints:
- GET    /api/v1/agents           - List agents
- POST   /api/v1/agents           - Create agent
- GET    /api/v1/agents/{id}      - Get agent
- PUT    /api/v1/agents/{id}      - Update agent
- DELETE /api/v1/agents/{id}      - Delete agent
- POST   /api/v1/agents/{id}/run  - Run agent
- POST   /api/v1/agents/{id}/chat - Run agent (streaming)
- GET    /api/v1/agents/tools     - List available tools

@see docs/agentDesign.md

Phase 5, Task 2: `run` (PHP 373-430) and `chat` (PHP 436-509) are now fully
ported, along with the constructor (PHP 40-67) that builds the AgentRunner.
Routing them in app/routes.py is guarded — see the `run`/`chat` docstrings.
"""
from __future__ import annotations

import sqlite3

import pymysql

from app.exceptions import CopilotChoiceUnknownException
from app.agent_team.models.agent import Agent
from app.agent_team.services.agent_repository import AgentRepository
from app.agent_team.services.agent_runner import AgentRunner
from app.agent_team.services.stream_context import StreamContext
from app.ai_portfolio_assistant import AIPortfolioAssistant
from app.services.copilot_access import CopilotAccess
from app.services.llm_provider_resolver import LLMProviderResolver
from app.services.mcp_tools_loader import MCPToolsLoader
from app.support.logger import error_log
from app.support.phpcompat import (
    is_php_array,
    php_bool,
    php_empty,
    php_intval,
    php_strval,
    php_trim,
    php_values,
)

AGENT_TYPES = ('standard', 'manager', 'worker', 'dispatcher', 'playbook')
VISIBILITIES = ('personal', 'workspace', 'public')


class AgentController:
    def __init__(self, db, config):
        """PHP 40-67."""
        self.db = db
        self.config = config

        # Create repository
        self.repository = AgentRepository(db)

        # Create AIPortfolioAssistant to get LLMManager and ToolsManager.
        # DB-overlay first so the assistant registers all providers from
        # system_llm_settings (the file no longer carries provider blocks).
        # The user is not known yet: a run calls _followUser() with its user.
        self.assistant = None
        self._buildRunner(LLMProviderResolver.applyDbSettings(db, config))

    def _buildRunner(self, config: dict) -> None:
        self.config = config
        # Python-only: kept as an attribute (rather than a dropped local)
        # so `run`/`chat` can close its provider httpx.Client(s) in
        # `finally` once the runner stack is done with it — PHP has no
        # equivalent since Guzzle clients die with the request. A rebuilt
        # runner closes the assistant it replaces.
        if self.assistant is not None:
            self.assistant.close()
        self.assistant = AIPortfolioAssistant(config)
        self.assistant.setDatabase(self.db)
        self.runner = AgentRunner(
            self.assistant.getLLMManager(),
            self.assistant.getToolsManager(),
            MCPToolsLoader(self.db),
            self.db,
            config,
        )

    def _followUser(self, userId) -> None:
        """The runner follows the user: rebuilt on a GitHub Copilot config when they chose it."""
        config = CopilotAccess.apply(self.db, self.config, php_intval(userId))
        if config is not self.config:
            self._buildRunner(config)

    # ========================================================================
    # GET /api/v1/agents — List agents accessible to the current user
    # ========================================================================

    def index(self, request) -> dict:
        """PHP 73-104."""
        userId = self.getUserId(request)
        query = request.get('query') if request.get('query') is not None else {}

        filters = {
            'agent_type': query.get('type'),
            'provider': query.get('provider'),
            'visibility': query.get('visibility'),
            'search': query.get('search'),
            'category': query.get('category'),
            'limit': php_intval(query['limit']) if query.get('limit') is not None else 100,
            'offset': php_intval(query['offset']) if query.get('offset') is not None else 0,
        }

        # Remove null filters (PHP: array_filter($filters, fn($v) => $v !== null))
        filters = {k: v for k, v in filters.items() if v is not None}

        robotId = self._robotFor(userId)
        agents = self.repository.findAccessibleByUser(userId, filters, robotId)
        total = self.repository.countAccessible(userId, robotId)

        return {
            'success': True,
            'data': [a.toApiArray() for a in agents],
            'meta': {
                'total': total,
                'count': len(agents),
                'limit': filters['limit'] if filters.get('limit') is not None else 100,
                'offset': filters['offset'] if filters.get('offset') is not None else 0,
            },
        }

    # ========================================================================
    # POST /api/v1/agents — Create a new agent
    # ========================================================================

    def create(self, request) -> dict:
        """PHP 110-168."""
        userId = self.getUserId(request)
        data = request.get('body') if request.get('body') is not None else {}

        if php_empty(data.get('name')):
            return self.error('Name is required', 400)

        agentType = data.get('agent_type') if data.get('agent_type') is not None else 'standard'
        if agentType not in AGENT_TYPES:
            return self.error('Invalid agent_type. Must be: standard, manager, worker, dispatcher, or playbook', 400)

        visibility = data.get('visibility') if data.get('visibility') is not None else 'personal'
        if visibility not in VISIBILITIES:
            return self.error('Invalid visibility. Must be: personal, workspace, or public', 400)

        tools = data.get('tools') if data.get('tools') is not None else []
        instructions = data.get('instructions') if data.get('instructions') is not None else ''
        # Playbook agents link to the collection (playbook_id); the text lives there.
        # Tools are derived from the linked playbook's bound #Actions (PlaybookAgentTools).
        # Only a playbook agent has a playbook; any other type ignores playbook_id.
        playbookId = data.get('playbook_id') if agentType == 'playbook' else None
        if playbookId is not None:
            pb = self._findPlaybook(userId, php_intval(playbookId))
            if pb is None:
                return self.error('Playbook #' + str(php_intval(playbookId)) + ' not found', 404)
            instructions = ''
            tools = self._playbookAgentToolsForUser(userId, pb['text'])
        elif agentType == 'playbook' and php_trim(php_strval(instructions)) != '':
            # Not yet migrated: a playbook agent still carrying its own text (removed by the migration, Task 7).
            tools = self._playbookAgentToolsForUser(userId, php_strval(instructions))

        agent = Agent({
            'user_id': userId,
            'team_id': data.get('team_id'),
            'category': data.get('category'),
            'name': data['name'],
            'description': data.get('description') if data.get('description') is not None else '',
            'agent_type': agentType,
            'parent_agent_id': data.get('parent_agent_id'),
            'can_delegate_to': data.get('can_delegate_to') if data.get('can_delegate_to') is not None else [],
            'display_order': data.get('display_order') if data.get('display_order') is not None else 0,
            'provider': data.get('provider') if data.get('provider') is not None else 'claude',
            'model': data.get('model'),
            'instructions': instructions,
            'playbook_id': php_intval(playbookId) if playbookId is not None else None,
            'tools': tools,
            'visibility': visibility,
            'settings': data.get('settings') if data.get('settings') is not None else [],
        })

        try:
            created = self.repository.create(agent)
            return {
                'success': True,
                'data': created.toArray(),
                'message': f"Agent '{created.getName()}' created successfully",
            }
        except Exception as e:  # noqa: BLE001 -- mirrors PHP `catch (\Exception $e)`
            return self.error(f'Failed to create agent: {e}', 500)

    # ========================================================================
    # GET /api/v1/agents/{id} — Get a specific agent
    # ========================================================================

    def show(self, request, id: int = 0) -> dict:
        """PHP 174-197."""
        userId = self.getUserId(request)
        agentId = php_intval(id)

        if not self.repository.canUserAccess(userId, agentId, self._robotFor(userId)):
            return self.error('Agent not found', 404)

        agent = self.repository.findById(agentId)

        query = request.get('query') if request.get('query') is not None else {}
        includeStats = (query.get('include_stats') if query.get('include_stats') is not None else False) == 'true'
        data = agent.toArray()

        if includeStats:
            data['stats'] = self.repository.getAgentStats(agentId)

        return {'success': True, 'data': data}

    # ========================================================================
    # PUT /api/v1/agents/{id} — Update an agent
    # ========================================================================

    def update(self, request, id: int = 0) -> dict:
        """PHP 203-278."""
        userId = self.getUserId(request)
        agentId = php_intval(id)
        data = request.get('body') if request.get('body') is not None else {}

        # Check ownership (only owner can update; a robot agent is also editable by robot-permitted users, by id)
        if not self.repository.isOwner(userId, agentId, self._robotFor(userId)):
            return self.error('Agent not found or access denied', 404)

        agent = self.repository.findById(agentId)

        # Names are unique per owner: a robot agent renamed onto another robot agent's name.
        if data.get('name') is not None:
            holder = self.repository.findOwnedByName(php_strval(data['name']), agent.getUserId())
            if holder is not None and holder.getId() != agentId:
                return self._nameTaken(php_strval(data['name']))

        # Update fields (isset -> `is not None`; array_key_exists -> `in data`)
        if data.get('name') is not None:
            agent.setName(data['name'])
        if data.get('description') is not None:
            agent.setDescription(data['description'])
        if 'team_id' in data:
            agent.setTeamId(data['team_id'])
        if 'category' in data:
            agent.setCategory(data['category'])
        if data.get('agent_type') is not None:
            agent.setAgentType(data['agent_type'])
        if data.get('parent_agent_id') is not None:
            agent.setParentAgentId(data['parent_agent_id'])
        if data.get('can_delegate_to') is not None:
            agent.setCanDelegateTo(data['can_delegate_to'])
        if data.get('provider') is not None:
            agent.setProvider(data['provider'])
        if data.get('model') is not None:
            agent.setModel(data['model'])
        if data.get('instructions') is not None:
            agent.setInstructions(data['instructions'])
        if data.get('tools') is not None:
            agent.setTools(data['tools'])
        if data.get('display_order') is not None:
            agent.setDisplayOrder(php_intval(data['display_order']))
        if data.get('visibility') is not None:
            agent.setVisibility(data['visibility'])
        if data.get('enabled') is not None:
            agent.setEnabled(php_bool(data['enabled']))
        if data.get('settings') is not None:
            agent.setSettings(data['settings'])

        # Only a playbook agent has a playbook; a linked agent keeps its text in the collection only.
        if 'playbook_id' in data and data['playbook_id'] is not None and agent.getAgentType() == 'playbook':
            # a robot agent links only the robot's playbooks (it runs as the robot); a person's, theirs or the robot's
            robotId = self._robotFor(userId)
            pb = (self._findPlaybook(robotId, php_intval(data['playbook_id']), robotId)
                  if robotId is not None and agent.getUserId() == robotId
                  else self._findPlaybook(userId, php_intval(data['playbook_id']), robotId))
            if pb is None:
                return self.error('Playbook #' + str(php_intval(data['playbook_id'])) + ' not found', 404)
            agent.setPlaybookId(php_intval(data['playbook_id']))
        elif 'playbook_id' in data and data['playbook_id'] is None:
            agent.setPlaybookId(None)
        if agent.getAgentType() != 'playbook':
            agent.setPlaybookId(None)
        if agent.getPlaybookId() is not None:
            agent.setInstructions('')

        try:
            # Playbook agents: keep the tool selection in step with the text.
            if agent.getAgentType() == 'playbook':
                text = php_strval(agent.getInstructions())
                if agent.getPlaybookId() is not None:
                    pb = self._findPlaybook(php_intval(agent.getUserId()), agent.getPlaybookId())
                    text = pb['text'] if pb is not None else ''
                if php_trim(text) != '':
                    agent.setTools(self._playbookAgentToolsForUser(agent.getUserId(), text))
            updated = self.repository.update(agent)

            return {
                'success': True,
                'data': updated.toArray(),
                'message': f"Agent '{updated.getName()}' updated successfully",
            }
        except (pymysql.err.IntegrityError, sqlite3.IntegrityError) as e:   # PDOException SQLSTATE 23000
            if data.get('name') is not None:
                return self._nameTaken(php_strval(data['name']))   # lost a race for the name
            return self.error(f'Failed to update agent: {e}', 500)
        except Exception as e:  # noqa: BLE001
            return self.error(f'Failed to update agent: {e}', 500)

    # ========================================================================
    # DELETE /api/v1/agents/{id} — Delete an agent
    # ========================================================================

    def destroy(self, request, id: int = 0) -> dict:
        """PHP 284-307."""
        userId = self.getUserId(request)
        agentId = php_intval(id)

        if not self.repository.isOwner(userId, agentId, self._robotFor(userId)):
            return self.error('Agent not found or access denied', 404)

        agent = self.repository.findById(agentId)
        agentName = agent.getName()

        try:
            self.repository.delete(agentId)
            return {'success': True, 'message': f"Agent '{agentName}' deleted successfully"}
        except Exception as e:  # noqa: BLE001
            return self.error(f'Failed to delete agent: {e}', 500)

    # ========================================================================
    # GET /api/v1/agents/categories — List the user's distinct container/category names.
    # ========================================================================

    def listCategories(self, request) -> dict:
        """PHP 313-322."""
        userId = self.getUserId(request)
        categories = self.repository.findDistinctCategories(userId)
        return {
            'success': True,
            'data': categories,
            'meta': {'count': len(categories)},
        }

    # ========================================================================
    # PUT /api/v1/agents/categories/rename — Rename a container across all of the user's agents.
    # Body: { old_name: string, new_name: string }
    # ========================================================================

    def renameCategory(self, request) -> dict:
        """PHP 329-346."""
        userId = self.getUserId(request)
        data = request.get('body') if request.get('body') is not None else {}
        old = php_trim(php_strval(data.get('old_name') if data.get('old_name') is not None else ''))
        new = php_trim(php_strval(data.get('new_name') if data.get('new_name') is not None else ''))
        if old == '' or new == '':
            return self.error('old_name and new_name are required', 400)
        if old == new:
            return {'success': True, 'data': {'affected': 0}}
        affected = self.repository.renameCategory(userId, old, new)
        return {
            'success': True,
            'data': {'affected': affected, 'old_name': old, 'new_name': new},
        }

    # ========================================================================
    # DELETE /api/v1/agents/categories — Clears the named container.
    # Body or query: { name: string }
    # ========================================================================

    def deleteCategory(self, request) -> dict:
        """PHP 353-367."""
        userId = self.getUserId(request)
        body = request.get('body') if request.get('body') is not None else {}
        query = request.get('query') if request.get('query') is not None else {}
        name = php_trim(php_strval(
            body['name'] if body.get('name') is not None else (
                query['name'] if query.get('name') is not None else '')
        ))
        if name == '':
            return self.error('name is required', 400)
        affected = self.repository.clearCategory(userId, name)
        return {'success': True, 'data': {'affected': affected, 'name': name}}

    # ========================================================================
    # GET /api/v1/agents/tools — List all available tools that can be assigned to agents
    # ========================================================================

    def listTools(self, request) -> dict:
        """PHP 515-574. Composes AIPortfolioAssistant + MCPToolsLoader exactly
        like ToolsController.list() (app/controllers/tools_controller.py),
        close()-in-finally included.

        DEVIATION (parity, not a fix): PHP's AgentController never calls
        MCPToolsLoader::loadToolsForUser() before reading getToolDefinitions()
        here (AgentController.php:517-539) — nor does AgentRunner's constructor
        (AgentRunner.php:55-66) — so the loader's internal `$this->tools` stays
        empty and `mcp` is always `[]` on live PHP today (verified against
        /api/v1/agents/tools on the running PHP backend: counts == {'builtin':
        21, 'mcp': 0, 'delegation': 3, 'total': 24}). We reproduce that by
        instantiating (and closing) the loader without loading tools into it —
        NOT by copying ToolsController's loadToolsForUser() call, which would
        populate mcp_tools and break parity.
        """
        config = LLMProviderResolver.applyDbSettings(self.db, self.config)
        assistant = AIPortfolioAssistant(config)
        assistant.setDatabase(self.db)

        builtinTools: list = []
        try:
            toolsManager = assistant.getToolsManager()
            for tool in toolsManager.getToolDefinitions():
                builtinTools.append({
                    'name': tool['name'],
                    'description': tool.get('description') if tool.get('description') is not None else '',
                    'type': 'builtin',
                })
        finally:
            try:
                assistant.close()
            except Exception as closeErr:  # noqa: BLE001
                error_log(f"[AgentController] assistant.close() failed: {closeErr}")

        mcpTools: list = []
        mcpLoader = None
        try:
            mcpLoader = MCPToolsLoader(self.db)
            for tool in mcpLoader.getToolDefinitions():
                mcpTools.append({
                    'name': tool['name'],
                    'description': tool.get('description') if tool.get('description') is not None else '',
                    'type': 'mcp',
                    'server': tool.get('server_name'),
                })
        finally:
            if mcpLoader is not None:
                try:
                    mcpLoader.close()
                except Exception as closeErr:  # noqa: BLE001
                    error_log(f"[AgentController] mcpLoader.close() failed: {closeErr}")

        # Add delegation tools
        delegationTools = [
            {
                'name': 'delegate_to_agent',
                'description': 'Delegate a task to a specialized sub-agent',
                'type': 'delegation',
            },
            {
                'name': 'list_available_agents',
                'description': 'List agents that can be delegated to',
                'type': 'delegation',
            },
            {
                'name': 'run_agents_parallel',
                'description': 'Run multiple agents in parallel',
                'type': 'delegation',
            },
        ]

        return {
            'success': True,
            'tools': {
                'builtin': builtinTools,
                'mcp': mcpTools,
                'delegation': delegationTools,
            },
            'counts': {
                'builtin': len(builtinTools),
                'mcp': len(mcpTools),
                'delegation': len(delegationTools),
                'total': len(builtinTools) + len(mcpTools) + len(delegationTools),
            },
        }

    # ========================================================================
    # GET /api/v1/agents/{id}/executions — Get execution history for an agent
    # ========================================================================

    def executions(self, request, id: int = 0) -> dict:
        """PHP 580-605. Query built inline from AgentRunner::getExecutionHistory
        (AgentRunner.php:853-861) — the rest of AgentRunner (LLM/tool execution)
        is Phase 5, out of scope here."""
        userId = self.getUserId(request)
        agentId = php_intval(id)
        query = request.get('query') if request.get('query') is not None else {}

        if not self.repository.canUserAccess(userId, agentId):
            return self.error('Agent not found', 404)

        limit = php_intval(query['limit']) if query.get('limit') is not None else 50
        offset = php_intval(query['offset']) if query.get('offset') is not None else 0

        executions = self.db.fetch_all(
            "SELECT * FROM agent_executions\n"
            "             WHERE agent_id = ?\n"
            "             ORDER BY started_at DESC\n"
            "             LIMIT ? OFFSET ?",
            [agentId, limit, offset],
        )

        return {
            'success': True,
            'data': executions,
            'meta': {
                'count': len(executions),
                'limit': limit,
                'offset': offset,
            },
        }

    # ========================================================================
    # POST /api/v1/agents/{id}/duplicate — Duplicate an agent
    # ========================================================================

    def duplicate(self, request, id: int = 0) -> dict:
        """PHP 611-639."""
        userId = self.getUserId(request)
        agentId = php_intval(id)
        data = request.get('body') if request.get('body') is not None else {}

        if not self.repository.canUserAccess(userId, agentId, self._robotFor(userId)):
            return self.error('Agent not found', 404)

        newName = data.get('name')

        try:
            duplicated = self.repository.duplicate(agentId, userId, newName)

            if not duplicated:
                return self.error('Failed to duplicate agent', 500)

            return {
                'success': True,
                'data': duplicated.toArray(),
                'message': 'Agent duplicated successfully',
            }
        except Exception as e:  # noqa: BLE001
            return self.error(f'Failed to duplicate agent: {e}', 500)

    # ========================================================================
    # POST /api/v1/agents/{id}/move-up — Move an agent up in display order within its team
    # ========================================================================

    def moveUp(self, request, id: int = 0) -> dict:
        """PHP 645-673."""
        userId = self.getUserId(request)
        agentId = php_intval(id)

        if not self.repository.isOwner(userId, agentId, self._robotFor(userId)):
            return self.error('Agent not found or access denied', 404)

        try:
            success = self.repository.moveAgentUp(agentId)

            if not success:
                return self.error('Cannot move agent up (already at top or not in a team)', 400)

            agent = self.repository.findById(agentId)
            teamAgents = self.repository.findByTeamId(agent.getTeamId())

            return {
                'success': True,
                'message': 'Agent moved up successfully',
                'agents': [a.toApiArray() for a in teamAgents],
            }
        except Exception as e:  # noqa: BLE001
            return self.error(f'Failed to move agent: {e}', 500)

    # ========================================================================
    # POST /api/v1/agents/{id}/move-down — Move an agent down in display order within its team
    # ========================================================================

    def moveDown(self, request, id: int = 0) -> dict:
        """PHP 679-707."""
        userId = self.getUserId(request)
        agentId = php_intval(id)

        if not self.repository.isOwner(userId, agentId, self._robotFor(userId)):
            return self.error('Agent not found or access denied', 404)

        try:
            success = self.repository.moveAgentDown(agentId)

            if not success:
                return self.error('Cannot move agent down (already at bottom or not in a team)', 400)

            agent = self.repository.findById(agentId)
            teamAgents = self.repository.findByTeamId(agent.getTeamId())

            return {
                'success': True,
                'message': 'Agent moved down successfully',
                'agents': [a.toApiArray() for a in teamAgents],
            }
        except Exception as e:  # noqa: BLE001
            return self.error(f'Failed to move agent: {e}', 500)

    # ========================================================================
    # POST /api/v1/agents/reorder — Reorder agents within a team
    # Body: { team_id: int, agent_ids: int[] }
    #
    # NOTE: Manager agents are always enforced at position 0 (top of stack).
    # If the submitted order places a manager elsewhere, the order will be
    # adjusted and a message will be returned.
    # ========================================================================

    def reorder(self, request) -> dict:
        """PHP 718-776."""
        userId = self.getUserId(request)
        data = request.get('body') if request.get('body') is not None else {}

        if php_empty(data.get('team_id')):
            return self.error('team_id is required', 400)

        agentIdsRaw = data.get('agent_ids')
        if php_empty(agentIdsRaw) or not is_php_array(agentIdsRaw):
            return self.error('agent_ids array is required', 400)

        teamId = php_intval(data['team_id'])
        agentIds = [php_intval(a) for a in php_values(agentIdsRaw)]

        # Verify user owns all agents in the list
        for agentId in agentIds:
            if not self.repository.isOwner(userId, agentId):
                return self.error(f'Access denied for agent ID: {agentId}', 403)

        try:
            result = self.repository.updateAgentOrder(agentIds, teamId)

            if not result.get('success'):
                return self.error(result.get('error') if result.get('error') is not None else 'Failed to reorder agents', 500)

            # Get agents with pipeline info
            teamAgentsWithInfo = self.repository.findByTeamIdWithPipelineInfo(teamId)

            # Format response
            agents = []
            for item in teamAgentsWithInfo:
                agentData = item['agent'].toApiArray()
                agentData['pipeline_position'] = item['pipeline_position']
                agentData['pipeline_label'] = item['pipeline_label']
                agentData['can_reorder'] = item['can_reorder']
                agents.append(agentData)

            response = {
                'success': True,
                'message': 'Agents reordered successfully',
                'agents': agents,
            }

            # Notify if order was adjusted (manager moved back to top)
            if result.get('reordered'):
                response['notice'] = result.get('message')
                response['enforced'] = True

            return response
        except Exception as e:  # noqa: BLE001
            return self.error(f'Failed to reorder agents: {e}', 500)

    # ========================================================================
    # POST /api/v1/agents/{id}/run — Execute an agent (non-streaming)
    # ========================================================================

    def run(self, request, id: int = 0) -> dict:
        """PHP 373-430. Routed at `POST /api/v1/agents/{id:\\d+}/run` in
        app/routes.py, at PHP's position (routes.php:419)."""
        userId = self.getUserId(request)
        agentId = php_intval(id)
        data = request.get('body') if request.get('body') is not None else {}

        try:
            # App-key auth is scope-gated. A JWT-authed user reaches the
            # ownership check below unrestricted; an app key must explicitly
            # carry `agents:run` or `agents:run:<id>` in its scopes. ($userId is
            # already the app key's bound user — set by the middleware — so the
            # canUserAccess() ownership check still holds.)
            if request.get('auth_type') == 'app_key':
                scopes = request.get('app_key_scopes') if request.get('app_key_scopes') is not None else []
                scopeAllowed = 'agents:run' in scopes or f'agents:run:{agentId}' in scopes
                if not scopeAllowed:
                    return self.error('App key not authorized for this agent (missing scope agents:run)', 403)

            # Check access
            if not self.repository.canUserAccess(userId, agentId):
                return self.error('Agent not found', 404)

            agent = self.repository.findById(agentId)

            # Check if agent is enabled
            if not agent.isEnabled():
                return self.error('Agent is disabled', 400)

            # Get input
            input_ = data.get('input') if data.get('input') is not None else (
                data.get('message') if data.get('message') is not None else '')
            if php_empty(php_trim(php_strval(input_))):
                return self.error('Input message is required', 400)

            # Get conversation history
            conversationHistory = data.get('conversation_history') if data.get('conversation_history') is not None else []

            # Get optional tools filter
            toolsFilter = data.get('tools')
            if toolsFilter is not None and not is_php_array(toolsFilter):
                return self.error('tools must be an array of tool names', 400)

            # Execute agent with optional tools filter
            self._followUser(userId)
            response = self.runner.run(
                agent,
                input_,
                conversationHistory,
                userId,
                {'tools_filter': toolsFilter},
            )

            return response
        finally:
            # Python-only cleanup — see __init__'s comment on self.assistant.
            try:
                self.assistant.close()
            except Exception as closeErr:  # noqa: BLE001
                error_log(f"[AgentController] assistant.close() failed: {closeErr}")

    # ========================================================================
    # POST /api/v1/agents/{id}/chat — Execute an agent with streaming (SSE)
    # ========================================================================

    def chat(self, request, id: int = 0):
        """PHP 436-509. Streams through the shared 2a SSE bridge
        (`request['sse']` / `SseStream` — see app/support/sse.py), using
        `SseStream.send_data()` / `format_sse_data_frame()` rather than the
        named-event `send()`/`format_sse_frame()` every OTHER ported
        streaming controller method uses (e.g. chat_controller.py's
        `sendEvent(event, data)` pattern). PHP's own callback here is a bare
        `echo "data: " . json_encode($event) . "\n\n"` (AgentController.php:
        486) — NO `event:` line, unlike ChatController's `$sendEvent`
        helper (`ChatController.php:1055-1056`, `event: {$event}\n` first)
        — so this port matches that literal wire format byte-for-byte
        instead of reusing the named-event framing. PHP's trailing
        `echo "data: [DONE]\n\n"` (AgentController.php:507) is reproduced by
        an explicit `sse.send_data('[DONE]')` call after `streamRun`
        returns, below.

        Routed at `POST /api/v1/agents/{id:\\d+}/chat` in app/routes.py, at
        PHP's position (routes.php:420).
        """
        userId = self.getUserId(request)
        agentId = php_intval(id)
        data = request.get('body') if request.get('body') is not None else {}

        try:
            # Check access
            if not self.repository.canUserAccess(userId, agentId):
                return self.error('Agent not found', 404)

            agent = self.repository.findById(agentId)

            # Check if enabled
            if not agent.isEnabled():
                return self.error('Agent is disabled', 400)

            # Get input
            input_ = data.get('input') if data.get('input') is not None else (
                data.get('message') if data.get('message') is not None else '')
            if php_empty(php_trim(php_strval(input_))):
                return self.error('Input message is required', 400)

            # Get conversation history
            conversationHistory = data.get('conversation_history') if data.get('conversation_history') is not None else []

            # Get optional tools filter
            toolsFilter = data.get('tools')
            if toolsFilter is not None and not is_php_array(toolsFilter):
                return self.error('tools must be an array of tool names', 400)

            # SSE headers / output buffering / connection-abort handling are
            # done by main.py's StreamingResponse bridge (spec §3) — PHP's
            # explicit header()/ob_end_clean() calls (which PHP fires earlier,
            # right after the input check) have no Python counterpart: this
            # bridge doesn't send anything until `sse.send()` is first called,
            # so grabbing the object here (after validation, instead of before
            # it like PHP) is behaviorally identical and lets every validation
            # failure above return a plain JSON error response.
            # The runner follows the user (GitHub Copilot or provider keys) before the stream starts, so a
            # choice that cannot be read is a plain 503, never a run with provider keys.
            try:
                self._followUser(userId)
            except CopilotChoiceUnknownException as e:
                return e.response()

            sse = request['sse']

            # Create SSE callback for streaming events — bare `data:` frame, no
            # `event:` line (PHP AgentController.php:485-490's raw echo, see
            # docstring above).
            def sseCallback(event) -> None:
                sse.send_data(event)

            # Create stream context for agent activity events
            streamContext = StreamContext(sseCallback, userId)
            self.runner.setStreamContext(streamContext)

            # Execute with streaming (pass tools filter via context)
            self.runner.streamRun(
                agent,
                input_,
                conversationHistory,
                userId,
                sseCallback,
                {'tools_filter': toolsFilter},
            )

            # PHP AgentController.php:507: echo "data: [DONE]\n\n"; flush();
            sse.send_data('[DONE]')

            return None
        finally:
            # Python-only cleanup — see __init__'s comment on self.assistant.
            try:
                self.assistant.close()
            except Exception as closeErr:  # noqa: BLE001
                error_log(f"[AgentController] assistant.close() failed: {closeErr}")

    # ========================================================================
    # Helper Methods
    # ========================================================================

    def getUserId(self, request) -> int:
        """PHP 782-785."""
        return php_intval(request.get('user_id') if request.get('user_id') is not None else 0)

    def _findPlaybook(self, userId: int, id: int, robotId: int | None = None):
        """PHP findPlaybook: the user's playbook row (or the robot's shared one with robotId), or None."""
        from app.playbook.playbook_store import PlaybookStore
        return PlaybookStore(self.db).get(userId, id, robotId)

    def _robotFor(self, userId: int) -> int | None:
        """The robot's id when the caller may use the robot (its agents are shared), else None."""
        from app.services.robot_ownership import RobotOwnership
        return RobotOwnership(self.db, self.config).robotFor(userId)

    def _nameTaken(self, name: str) -> dict:
        return {'error_code': 'name_taken', **self.error(f'An agent named "{name}" already exists.', 409)}

    def _playbookAgentToolsForUser(self, user_id: int, text: str) -> list:
        """Port of PlaybookAgentTools::forUser (backend/src/AgentTeam/Services/
        PlaybookAgentTools.php:42-53) — "never throws, returns [] on any
        failure" when the playbook registry/analyzer is unavailable.

        Phase 5, Task 2 ruling (2): wired to the real
        `app.agent_team.services.playbook_agent_tools.PlaybookAgentTools.forUser`
        (Task 4's module, running concurrently) via a LAZY import so this
        file doesn't hard-depend on Task 4 landing first. `PlaybookAgentTools.
        forUser` itself already never throws (catches internally and returns
        []); the try/except here only guards the import itself, reproducing
        PHP's same "any failure -> error_log + []" fallback
        (PlaybookAgentTools.php:49-52: catch \\Throwable) for that one
        additional failure mode.
        """
        try:
            from app.agent_team.services.playbook_agent_tools import PlaybookAgentTools
        except Exception as e:  # noqa: BLE001
            error_log(f'[PlaybookAgentTools] registry unavailable: {e}')
            return []
        return PlaybookAgentTools.forUser(self.db, user_id, text)

    def error(self, message: str, status: int = 400) -> dict:
        """PHP 792-804. index.php reads the HTTP status from `status_code`, not
        `status` — `status` is kept in the JSON body for any existing readers."""
        return {
            'success': False,
            'error': message,
            'status': status,
            'status_code': status,
        }
