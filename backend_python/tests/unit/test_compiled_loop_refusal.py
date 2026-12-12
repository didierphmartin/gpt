"""Port of backend/tests/Unit/CompiledLoopRefusalTest.php: targets that cannot run loops yet name the loop and
say what to do; LangGraph's single file and modular forms compile it."""
import pytest

from app.agent_team.services.compiled_a2a_emit import CompiledA2AEmit
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer as A
from tests.unit import compiler_fixtures as cf
from tests.unit.test_workflow_graph_analyzer_loops import graph

LOOP_FIXTURE = cf.WORKFLOWS / 'loop_agents.json'


def analyzed() -> dict:
    g = graph({1: 'start', 2: 'agent', 3: 'code', 4: 'agent', 5: 'agent', 6: 'output'},
              [(1, 2), (2, 3), (2, 4), (3, 4, 1), (4, 3), (3, 5, 2), (5, 6)], {3: 'Gate', 4: 'Worker'})
    return A.analyzeGraph(g)


def loop_message(target: str) -> str:
    return ('This workflow has a loop ("Gate" → "Worker" → back to "Gate"). ' + target
            + ' programs cannot run loops yet: compile it for LangGraph, or run it in the editor.')


@pytest.mark.parametrize('target', ['Google ADK', 'Microsoft Agent Framework', 'NVIDIA OO Agents', 'A2A', 'LangGraph swarm'])
def test_refuses_with_the_loop_named(target):
    with pytest.raises(RuntimeError) as e:
        A.refuseLoops(analyzed(), target)
    assert str(e.value) == loop_message(target)


def test_a2a_emit_refuses():
    with pytest.raises(RuntimeError, match='A2A programs cannot run loops yet'):
        CompiledA2AEmit.refuse(analyzed())


def test_no_loop_no_refusal():
    A.refuseLoops({'loops': [], 'byId': {}}, 'Google ADK')


# ---- through the real generator entry points (the loop_agents fixture, in-memory sqlite) ----

def _fx(orchestration: str = 'workflow') -> dict:
    fx = cf.load(LOOP_FIXTURE)
    fx['workflow'] = dict(fx['workflow'], orchestration=orchestration)
    return fx


ENTRY_POINTS = {
    'ADK': ('adk', 'generate', None, 'Google ADK', 'workflow'),
    'MAF': ('maf', 'generate', None, 'Microsoft Agent Framework', 'workflow'),
    'NOOA': ('nooa', 'generate', None, 'NVIDIA OO Agents', 'workflow'),
    'ADK A2A': ('adk', 'generateA2A', None, 'A2A', 'workflow'),
    'MAF A2A': ('maf', 'generateA2A', None, 'A2A', 'workflow'),
    'NOOA A2A': ('nooa', 'generateA2A', None, 'A2A', 'workflow'),
    'LangGraph A2A': ('langgraph', 'generate', {'a2a': True}, 'A2A', 'workflow'),
    'LangGraph swarm': ('langgraph', 'generate', {'modular': True}, 'LangGraph swarm', 'swarm'),
}


@pytest.mark.parametrize('name', list(ENTRY_POINTS))
def test_generator_entry_points_refuse(name):
    target, method, options, expected, orchestration = ENTRY_POINTS[name]
    fx = _fx(orchestration)
    gen = cf.generator(fx, target)
    args = (44, '3') if options is None else (44, '3', options)
    with pytest.raises(RuntimeError) as e:
        getattr(gen, method)(int(fx['workflow']['id']), '3', *args[2:])
    assert str(e.value) == loop_message(expected)


@pytest.mark.parametrize('options', [{}, {'modular': True}], ids=['single file', 'modular'])
def test_langgraph_single_file_and_modular_compile_the_loop(options):
    fx = _fx()
    gen = cf.generator(fx).generate(int(fx['workflow']['id']), '3', options)
    files = {f['path']: f['code'] for f in gen['files']} if 'files' in gen else {'workflow.py': gen['code']}
    import re
    assert 'workflow.py' in files
    assert re.search(r'^FLOW_PLAN = \{', files['workflow.py'], re.M)
    assert re.search(r'"closing": \[\s*"4>3"\s*\]', files['workflow.py'])
    assert '\n  LOOP: Gate → Worker → back (max 5 passes)\n\nDATA FLOW' in files['workflow.py']
