"""Twin of backend/tests/Unit/GraphWorkflowRunnerWorkflowNodeTest.php: the server runner runs an expanded Workflow node
(spec 2026-12-12-workflow-node-design): B between entry and exit, B's nodes seeing the node's input as their user
prompt, failures inside B named after B."""
from __future__ import annotations

import glob
import json
import os
import signal

import pytest

from app.agent_team.models.agent import Agent
from app.agent_team.models.workflow import Workflow
from app.agent_team.services import graph_workflow_runner as _gwr_module
from app.agent_team.services.graph_workflow_runner import GraphWorkflowRunner
from app.agent_team.services.workflow_node_graph import WorkflowNodeGraph
from tests.unit.test_graph_workflow_runner_core import FakeAgentRepository, FakeDb
from tests.unit.workflow_node_fixtures import g, loader, wf


@pytest.fixture(autouse=True)
def _no_glow_delay(monkeypatch):
    monkeypatch.setattr(_gwr_module, '_sleep', lambda seconds: None)


class _Repo:
    def __init__(self, start, graph):
        self.start, self.graph = start, graph

    def findStartNode(self, workflow_id):
        return self.start

    def getGraph(self, workflow_id):
        return self.graph


class _ToolsManager:
    def getToolDefinitions(self):
        return []


class _ParallelExecutor:
    """Parallel agents go through the executor's concurrent round, not AgentRunner.run: record them the same way
    (PHP overrides ParallelAgentExecutor::dispatchChunk)."""

    def __init__(self, h):
        self.h = h

    def runConcurrentRound(self, states: dict) -> dict:
        out = {}
        for k, state in states.items():
            name = state['agent'].getName()
            inp = str(state.get('input') or '')
            self.h.calls.append({'name': name, 'input': inp, 'instructions': str(state['messages'][0]['content'] or '')})
            reply = self.h.replies.get(name, lambda _i: 'ok')
            out[k] = {'success': True, 'parsed': {'text': reply(inp), 'tool_calls': [], 'usage': None}}
        return out

    def close(self):
        pass


class _AgentRunner:
    def __init__(self, h):
        self.h = h

    def run(self, agent, task, conversation_history, user_id, context):
        self.h.calls.append({'name': agent.getName(), 'input': task, 'instructions': str(agent.getInstructions() or '')})
        if agent.getAgentType() == 'dispatcher' and self.h.routeTo is not None:
            return {'success': True, 'pending_client_tool_call': True, 'usage': {'input_tokens': 1, 'output_tokens': 1},
                    'pending_tool_calls': [{'name': 'route_to', 'input': {'target': self.h.routeTo, 'notes': ''}}]}
        reply = self.h.replies.get(agent.getName(), lambda _i: 'ok')
        return {'success': True, 'text': reply(task), 'usage': {'input_tokens': 1, 'output_tokens': 1}}

    def getToolsManager(self):
        return _ToolsManager()

    def createParallelExecutor(self, record_executions):
        return _ParallelExecutor(self.h)


class H:
    """The harness: every agent call, in order; the target a dispatcher agent routes to (route_to), or None."""

    def __init__(self, runsDir):
        self.runsDir = str(runsDir)
        self.calls: list = []
        self.routeTo = None
        self.replies: dict = {}

    def runA(self, a, wfs, replies, prompt='A-PROMPT', providers='none', agents=None) -> dict:
        """Runs A with B expanded; replies: agent name => fn(input) -> str. providers: the /providers list the
        runner checks the models against (setProviderList; 'none': no list given); agents: the agent_id rows."""
        self.replies = replies
        graph = WorkflowNodeGraph.expand(a, {'id': 1, 'name': 'A', 'user_id': 7}, loader(wfs))
        start = [n for n in graph['nodes'] if n['node_type'] == 'start' and int(n['workflow_id']) == 1][0]
        runner = GraphWorkflowRunner(FakeDb(), FakeAgentRepository(agents), _AgentRunner(self), _Repo(start, graph),
                                     {'workflow_runs_dir': self.runsDir})
        if providers != 'none':
            runner.setProviderList(lambda userId: providers)
        return runner.run(Workflow({'id': 1, 'name': 'A'}), 7, {'prompt': prompt})

    def call(self, name, nth=0) -> dict:
        hits = [c for c in self.calls if c['name'] == name]
        assert len(hits) > nth, f'agent {name} call #{nth} never happened'
        return hits[nth]

    def events(self) -> list:
        out = []
        for f in glob.glob(os.path.join(self.runsDir, '*.jsonl')):
            with open(f) as fh:
                out.extend(json.loads(line) for line in fh if line.strip())
        return out


@pytest.fixture
def h(tmp_path):
    return H(tmp_path)


def agent(id_, name, instructions='Do it.', extra=None):
    """An inline agent node: (id, 'agent', name, config)."""
    return (id_, 'agent', name, {'agent_name': name, 'instructions': instructions, 'agent_provider': 'openai',
                                 'model': 'gpt-test', 'tools': [], **(extra or {})})


def b(instructions='Do it.'):
    """B(20): Start -> b1 -> Out, b1 with instructions."""
    return wf(20, 'B', g([(1, 'start', 'Start'), agent(2, 'b1', instructions), (3, 'output', 'Out')], [(1, 2), (2, 3)], 20))


def test_b_runs_between_entry_and_exit_and_a_continues_with_bs_answer(h):
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': 20}), agent(3, 'a3'), (4, 'output', 'Out')],
          [(1, 2), (2, 3), (3, 4)])
    out = h.runA(a, [b()], {'b1': lambda _i: 'B-ANSWER', 'a3': lambda i: f'A3 GOT: {i}'})
    assert out['success'] is True, out.get('error', '')
    assert 'A-PROMPT' in h.call('b1')['input']
    assert 'B-ANSWER' in h.call('a3')['input']
    assert str(out['output']).startswith('A3 GOT:')


def test_b_nodes_see_the_entry_input_as_user_prompt(h):
    a = g([(1, 'start', 'Start'), agent(2, 'a1'), (3, 'workflow', 'W', {'workflow_id': 20}),
           agent(4, 'a4', 'A=[user_prompt]'), (5, 'output', 'Out')], [(1, 2), (2, 3), (3, 4), (4, 5)])
    h.runA(a, [b('Q=[user_prompt]')], {'a1': lambda _i: 'FROM-A1'})
    assert h.call('b1')['instructions'].startswith('Q=FROM-A1')
    assert h.call('a4')['instructions'].startswith('A=A-PROMPT'), "B's prompt must not stick for A's nodes"


def test_the_same_b_twice_sees_each_entrys_input(h):
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W1', {'workflow_id': 20}),
           (3, 'workflow', 'W2', {'workflow_id': 20}), (4, 'output', 'Out')], [(1, 2), (2, 3), (3, 4)])
    n = [0]

    def b1(_i):
        n[0] += 1
        return f'PASS-{n[0]}'
    out = h.runA(a, [b('Q=[user_prompt]')], {'b1': b1})
    assert out['success'] is True, out.get('error', '')
    assert h.call('b1', 0)['instructions'].startswith('Q=A-PROMPT')
    assert h.call('b1', 1)['instructions'].startswith('Q=PASS-1')
    assert out['output'] == 'PASS-2'


def test_node_events_carry_host_id_and_path(h):
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': 20}), (4, 'output', 'Out')], [(1, 2), (2, 4)])
    h.runA(a, [b()], {})
    b1 = [e for e in h.events() if e.get('type') == 'node_start' and e.get('path') == ['W'] and e.get('node_type') == 'agent']
    assert b1, 'b1 node_start with path [W]'
    assert b1[0]['host_id'] == 2


def test_entry_and_exit_events_carry_their_role(h):
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': 20}), (4, 'output', 'Out')], [(1, 2), (2, 4)])
    h.runA(a, [b()], {})
    roles = [[e['type'], e.get('role')] for e in h.events() if e.get('node_type') == 'passthrough']
    assert ['node_start', 'entry'] in roles
    assert ['node_complete', 'exit'] in roles


def test_models_outside_the_copilot_plan_refuse_the_run_before_any_node(h):
    a = g([(1, 'start', 'Start'), agent(2, 'a2'), (3, 'workflow', 'W', {'workflow_id': 20}), (4, 'output', 'Out')],
          [(1, 2), (2, 3), (3, 4)])
    providers = [{'name': 'copilot', 'available': True, 'supported_models': ['gpt-5.2'], 'model': 'gpt-5.2'}]
    out = h.runA(a, [b()], {}, providers=providers)
    assert out['success'] is False
    assert out['error'] == "\n".join([
        "This workflow can't run yet:",
        '- a2: model "gpt-test" from openai is not in your GitHub Copilot plan.',
        '- W › b1: model "gpt-test" from openai is not in your GitHub Copilot plan.',
    ])
    assert h.calls == [], 'no node runs'


def test_the_refusal_lists_the_nodes_in_graph_order(h):
    # W (id 2) expands to ids past 500 000 000: its b1 still comes before a3 (id 3), as in PHP.
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': 20}), agent(3, 'a3'), (4, 'output', 'Out')],
          [(1, 2), (2, 3), (3, 4)])
    providers = [{'name': 'copilot', 'available': True, 'supported_models': ['gpt-5.2'], 'model': 'gpt-5.2'}]
    out = h.runA(a, [b()], {}, providers=providers)
    assert out['error'] == "\n".join([
        "This workflow can't run yet:",
        '- W › b1: model "gpt-test" from openai is not in your GitHub Copilot plan.',
        '- a3: model "gpt-test" from openai is not in your GitHub Copilot plan.',
    ])


def test_a_linked_agent_is_checked_with_its_own_model(h):
    linked = Agent({'id': 55, 'user_id': 7, 'name': 'Linked', 'agent_type': 'worker', 'provider': 'copilot',
                    'model': 'gpt-4o', 'instructions': 'x', 'tools': [], 'settings': {}})
    a = g([(1, 'start', 'Start'), (2, 'agent', 'Linked', {'agent_name': 'Linked', 'model': 'gpt-5.2'}), (3, 'output', 'Out')],
          [(1, 2), (2, 3)])
    for n in a['nodes']:
        if int(n['id']) == 2:
            n['agent_id'] = 55
    providers = [{'name': 'copilot', 'available': True, 'supported_models': ['gpt-5.2'], 'model': 'gpt-5.2'}]
    out = h.runA(a, [], {}, providers=providers, agents=[linked])
    assert out.get('error') == (
        "This workflow can't run yet:\n- Linked: model \"gpt-4o\" from copilot is not in your GitHub Copilot plan.")


def test_a_list_that_cannot_be_read_runs_as_before(h):
    a = g([(1, 'start', 'Start'), agent(2, 'a2'), (3, 'output', 'Out')], [(1, 2), (2, 3)])
    out = h.runA(a, [], {'a2': lambda _i: 'fine'}, 'P', providers=None)
    assert out['success'] is True, out.get('error')
    assert out['output'] == 'fine'


def test_a_failed_b_node_names_the_workflow(h):
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': 20}), agent(3, 'a3'), (4, 'output', 'Out')],
          [(1, 2), (2, 3), (3, 4)])
    out = h.runA(a, [b()], {'b1': lambda _i: "Looked.\nSTOP: no data"})
    assert out['success'] is False
    assert out['output'] == 'Workflow "B" failed at "b1": STOP: no data'
    assert [c for c in h.calls if c['name'] == 'a3'] == [], "A's next node never runs"


def test_a_dispatcher_in_b_that_skips_the_output_fails_the_run(h):
    # B: Start -> d (dispatcher) -> {b_out -> Out, b_side (leaf)}; d routes to b_side.
    bb = wf(20, 'B', g([(1, 'start', 'Start'),
                        agent(2, 'd', 'Route it.', {'agent_type': 'dispatcher', 'settings': {'routing_mode': 'llm'}}),
                        agent(3, 'b_out'), agent(4, 'b_side'), (5, 'output', 'Out')], [(1, 2), (2, 3), (2, 4), (3, 5)], 20))
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': 20}), agent(3, 'a3'), (4, 'output', 'Out')],
          [(1, 2), (2, 3), (3, 4)])
    h.routeTo = 'b_side'
    out = h.runA(a, [bb], {})
    assert out['success'] is False
    assert out['output'] == 'Workflow "B" ended at "b_side" without reaching its Output'
    assert [c for c in h.calls if c['name'] == 'a3'] == []


def test_a_dispatcher_in_a_can_choose_the_workflow_node(h):
    """Review fix: an A dispatcher sees the Workflow node by its name and can choose it."""
    a = g([(1, 'start', 'Start'),
           agent(2, 'd', 'Route it.', {'agent_type': 'dispatcher', 'settings': {'routing_mode': 'llm'}}),
           agent(3, 'x'), (4, 'workflow', 'W', {'workflow_id': 20}), (5, 'output', 'Out')],
          [(1, 2), (2, 3), (2, 4), (3, 5), (4, 5)])
    h.routeTo = 'W'
    out = h.runA(a, [b()], {'b1': lambda _i: 'B-ANSWER'})
    assert out['success'] is True, out.get('error', '')
    assert 'W' in h.call('d')['instructions'], 'W is on the menu'
    assert [c for c in h.calls if c['name'] == 'x'] == []
    assert out['output'] == 'B-ANSWER'


def test_a_workflow_node_beside_parallel_agents_after_start_runs(h):
    """Review fix: a Workflow node beside two agents right after Start runs (it used to be dropped, the Output
    waited forever)."""
    def too_long(*_):   # PHP set_time_limit(20)
        raise TimeoutError('the run never ended (the Output waited forever)')
    previous = signal.signal(signal.SIGALRM, too_long)
    signal.alarm(20)
    a = g([(1, 'start', 'Start'), agent(2, 'p1'), agent(3, 'p2'), (4, 'workflow', 'W', {'workflow_id': 20}),
           (5, 'output', 'Out')], [(1, 2), (1, 3), (1, 4), (2, 5), (3, 5), (4, 5)])
    try:
        out = h.runA(a, [b()], {'b1': lambda _i: 'B-ANSWER'})
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)
    assert out['success'] is True, out.get('error', '')
    assert 'B-ANSWER' in str(out['output'])


def test_b_start_documents_do_not_enter_user_prompt(h):
    """Review fix: [user_prompt] inside B is what W received, without B's Start documents."""
    bb = wf(20, 'B', g([(1, 'start', 'Start', {'documents': [{'storage': 'local', 'id': 'd1', 'name': 'guide.md'}]}),
                        agent(2, 'b1', 'Q=[user_prompt]'), (3, 'output', 'Out')], [(1, 2), (2, 3)], 20))
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': 20}), (4, 'output', 'Out')], [(1, 2), (2, 4)])
    h.runA(a, [bb], {})
    call = h.call('b1')
    assert call['instructions'].startswith('Q=A-PROMPT')
    assert 'guide.md' not in call['instructions']
    assert 'guide.md' in call['input'], "the documents still reach B's first node"


def test_a_nested_entry_falls_back_to_the_enclosing_input(h):
    """Review fix: a nested workflow falls back to its enclosing workflow's input, not A's prompt."""
    c = wf(30, 'C', g([(1, 'start', 'Start'), agent(2, 'c1', 'Q=[user_prompt]'), (3, 'output', 'Out')], [(1, 2), (2, 3)], 30))
    bb = wf(20, 'B', g([(1, 'start', 'Start'), agent(2, 'b0'), (3, 'workflow', 'V', {'workflow_id': 30}), (4, 'output', 'Out')],
                       [(1, 2), (2, 3), (3, 4)], 20))
    a = g([(1, 'start', 'Start'), agent(2, 'a1'), (3, 'workflow', 'W', {'workflow_id': 20}), (4, 'output', 'Out')],
          [(1, 2), (2, 3), (3, 4)])
    h.runA(a, [bb, c], {'a1': lambda _i: 'FROM-A1', 'b0': lambda _i: ''})
    assert h.call('c1')['instructions'].startswith('Q=FROM-A1')


def test_parallel_nodes_in_b_see_the_entry_input_and_a_gets_its_prompt_back(h):
    """Review coverage: B's first nodes run in parallel; each sees W's input, and A's later node sees A's prompt again."""
    bb = wf(20, 'B', g([(1, 'start', 'Start'), agent(2, 'b1', 'Q=[user_prompt]'), agent(3, 'b2', 'Q=[user_prompt]'),
                        (4, 'output', 'Out')], [(1, 2), (1, 3), (2, 4), (3, 4)], 20))
    a = g([(1, 'start', 'Start'), agent(2, 'a1'), (3, 'workflow', 'W', {'workflow_id': 20}),
           agent(4, 'a4', 'A=[user_prompt]'), (5, 'output', 'Out')], [(1, 2), (2, 3), (3, 4), (4, 5)])
    out = h.runA(a, [bb], {'a1': lambda _i: 'FROM-A1'})
    assert out['success'] is True, out.get('error', '')
    assert 'Q=FROM-A1' in h.call('b1')['instructions']
    assert 'Q=FROM-A1' in h.call('b2')['instructions']
    assert h.call('a4')['instructions'].startswith('A=A-PROMPT')


def test_the_entry_passes_on_its_lone_senders_data_and_files(tmp_path):
    """Spec "The node passes on" / entry: what the Workflow node received, data and files too, not only its text."""
    runner = GraphWorkflowRunner(FakeDb(), FakeAgentRepository(None), None, None, {'workflow_runs_dir': str(tmp_path)})
    entry = {'id': 500000001, 'node_type': 'passthrough', 'config': {'role': 'entry', 'name': 'W'}}
    files = [{'name': 'a.pdf', 'ref': 'node-output:/r/a.pdf', 'type': 'application/pdf'}]
    runner.graphNodes = {5: {'id': 5, 'node_type': 'code', 'config': {'name': 'Pick'}}, 500000001: entry}
    runner.nodeOutputs = {5: {'output': 'picked', 'agent_name': 'Pick',
                              'envelope': {'text': 'picked', 'data': {'k': 1}, 'files': files}}}
    out = runner._executePassthroughNode(entry, [{'from_node_id': 5, 'to_node_id': 500000001}], [5], 'A-PROMPT')
    assert out['output'] == 'picked'
    assert out.get('envelope') == {'text': 'picked', 'data': {'k': 1}, 'files': files}
