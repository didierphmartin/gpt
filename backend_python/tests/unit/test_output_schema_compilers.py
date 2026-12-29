"""A node's output schema in the compiled programs (ports of PHP LangGraphOutputSchemaTest, AdkOutputSchemaTest,
MafOutputSchemaTest and NooaOutputSchemaTest: their emit-level checks; the runs on a fake model are PHP-side).

The analyses are those of tests/fixtures/compiler/schema_analyzed_cases.json, the same the differential test
compiles with PHP (test_output_schema_compile_differential.py), so a check here and byte-equality there cover one
input.
"""
from __future__ import annotations

import copy
import json
import re

import pytest

from app.agent_team.services.adk_generator import ADKGenerator
from app.agent_team.services.maf_generator import MAFGenerator
from app.agent_team.services.nooa_generator import NOOAGenerator
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from tests.unit import compiler_fixtures as cf
from tests.unit.test_adk_code_node import py_compile, wf64_analyzed

CASES = json.loads((cf.FIXTURES / 'schema_analyzed_cases.json').read_text(encoding='utf-8'))
SCHEMA_WORKFLOWS = cf.FIXTURES / 'schema_workflows'


def analyzed(name: str) -> dict:
    case = copy.deepcopy(CASES[name])
    a = case['analyzed']
    return {**WorkflowGraphAnalyzer.analyzeGraph(case['graph']), **a} if 'graph' in case else a


def stable(code: str) -> str:
    return re.sub(r'Generated: .*\n', '', code)


# ---------------------------------------------------------------------------------------------------- LangGraph

def _lg_files(fixture: str, mode: str, access: str = 'keys') -> dict:
    fx = cf.load(SCHEMA_WORKFLOWS / f'{fixture}.json')
    gen = cf.generator(fx)
    if access != 'keys':
        gen.withLlmAccess(access)
    r = gen.generate(int(fx['workflow']['id']), '3', {'a2a': mode == 'a2a', 'modular': mode == 'modular'})
    return {f['path']: f['code'] for f in r['files']} if 'files' in r else {'workflow.py': r['code']}


def test_langgraph_a_workflow_without_a_schema_carries_no_schema_runtime():
    fx = cf.load(SCHEMA_WORKFLOWS / 'schema_chain.json')
    for node in fx['graph']['nodes']:
        node['config'].pop('output_schema', None)
    gen = cf.generator(fx)
    for mode in ('single', 'modular', 'a2a'):
        r = gen.generate(801, '3', {'a2a': mode == 'a2a', 'modular': mode == 'modular'})
        code = '\n'.join(f['code'] for f in r['files']) if 'files' in r else r['code']
        assert 'OutputSchema' not in code, mode
        assert 'response_format' not in code, mode
        assert '"output_schema"' not in code, mode


@pytest.mark.parametrize('mode', ('single', 'modular'))
def test_langgraph_the_schema_is_frozen_into_the_node_entry(mode):
    code = '\n'.join(_lg_files('schema_chain', mode).values())
    assert ('"output_schema": {"name":"output","description":"","strict":True,"schema":{"type":"object","properties":'
            '{"verdict":{"type":"string","enum":["yes","no"]}},"required":[]}},') in code
    assert '"extra":{"type":"object","properties":{}},"any":{}}' in code   # empty objects stay {}
    assert 'class OutputSchema:' in code
    assert 'create_react_agent(self.llm, tools, response_format=fmt)' in code
    assert 'def run_step(self, skill: dict, prior: str, llm, fmt=None) -> str:' in code
    assert 'def react(self, llm, tools: list, fmt=None):' in code
    for path, py in _lg_files('schema_chain', mode).items():
        if path.endswith('.py'):
            assert py_compile(py)[0] == 0, path


def test_langgraph_an_a2a_server_carries_the_runtime_only_for_its_schema_node():
    files = _lg_files('schema_chain', 'a2a')
    nodes = {p: c for p, c in files.items() if 'NODE = {' in c}
    researcher = [c for c in nodes.values() if '"display": "Researcher"' in c]
    reader = [c for c in nodes.values() if '"display": "Reader"' in c]
    assert len(researcher) == 1 and 'class OutputSchema:' in researcher[0]
    assert 'OutputSchema' not in reader[0], 'a server whose node has no schema is unchanged'
    assert py_compile(researcher[0])[0] == 0


def test_langgraph_a_dispatcher_schema_is_not_applied():
    code = _lg_files('schema_dispatcher_only', 'single')['workflow.py']
    assert '"kind": "dispatcher"' in code
    assert '"output_schema"' not in code
    assert 'OutputSchema' not in code


def test_langgraph_swarm_packaging_refuses_a_schema_naming_the_node():
    with pytest.raises(RuntimeError, match=re.escape(
            'Node "Planner": an output schema is not supported by the swarm packaging yet. '
            'Remove its output schema, or turn off "Run as a swarm" in the workflow settings.')):
        _lg_files('schema_swarm', 'modular')


def test_every_compiler_refuses_a_provider_that_cannot_force_the_schema():
    fx = cf.load(SCHEMA_WORKFLOWS / 'schema_unsupported.json')
    for target in cf.TARGETS:
        for mode, r in cf.compile_python(fx, target).items():
            assert r == {'error': "Node \"Writer\": Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini "
                                  "for this node, or remove its output schema."}, (target, mode)


def test_every_compiler_refuses_a_schema_node_in_copilot_mode():
    fx = cf.load(SCHEMA_WORKFLOWS / 'schema_chain.json')
    for target in cf.TARGETS:
        for mode, r in cf.compile_python(fx, target, 'copilot').items():
            assert r['error'].startswith('Node "Researcher" has an output schema, but this program would run through '
                                         'GitHub Copilot'), (target, mode)


# ---------------------------------------------------------------------------------------------------------- ADK

def test_adk_no_schema_emits_nothing_new():
    code = ADKGenerator.emitAdk(analyzed('adk_none'))
    for s in ('_StructuredAnswer', '_SchemaLlmAgent', 'output_schema=', 'node_2_schema'):
        assert s not in code
    assert 'node_3 = LlmAgent(\n' in code


def test_adk_a_tool_less_node_carries_the_schema_on_its_own_agent():
    code = ADKGenerator.emitAdk(analyzed('adk_schema'))
    assert 'node_3 = _SchemaLlmAgent(\n    name="node_3",' in code
    assert ('    output_schema=_StructuredAnswer.schema_for("gemini", {"type":"object","properties":{"title":{"type":"string"},'
            '"note":{"type":["string","null"]},"tags":{"type":"array","items":{"type":"string"}},"extra":{"type":"object","properties":{}}},'
            '"required":["title","tags"],"additionalProperties":False}),') in code, 'the JSON Schema verbatim, empty maps kept as {}'
    assert 'class _SchemaLlmAgent(LlmAgent):' in code
    assert 'json.dumps(value, ensure_ascii=False)' in code


def test_adk_a_node_with_tools_ends_with_a_tool_less_schema_step():
    code = ADKGenerator.emitAdk(analyzed('adk_schema'))
    assert re.search(r'node_2_agent = LlmAgent\(\n(?:(?!\n\)).)*tools=\[catalog\["search"\]\],(?:(?!\n\)).)*'
                     r'output_key="node_2_agent",\n\)', code, re.S)
    assert not re.search(r'node_2_agent = LlmAgent\((?:(?!\n\)).)*output_schema=', code, re.S)
    assert ('node_2_schema = _SchemaLlmAgent(\n    name="node_2_schema",\n'
            '    model=_make_model("claude", "claude-sonnet-4-6", thinking=None),\n'
            '    instruction=_StructuredAnswer.instruction("node_2_agent", "A short report"),\n'
            '    tools=[],\n') in code
    assert ('    generate_content_config=types.GenerateContentConfig(max_output_tokens=1000),\n'
            "    include_contents='none',\n    output_key=\"node_2\",\n)") in code
    assert 'node_2 = SequentialAgent(\n    name="node_2",\n    sub_agents=[node_2_agent, node_2_schema],\n)' in code


def test_adk_a_tool_less_last_skill_step_carries_the_schema():
    code = ADKGenerator.emitAdk(analyzed('adk_inline_last'))
    assert 'node_3_agent = LlmAgent(\n' in code, 'the agent turn before the skill has no schema'
    assert re.search(r'node_3_skill_1_llm = _SchemaLlmAgent\(\n(?:(?!\n\)).)*tools=\[\],\n    '
                     r'output_schema=_StructuredAnswer\.schema_for\("gemini", ', code, re.S)
    assert ('node_3_skill_1 = _SkillCaptureAgent(name="node_3_skill_1", skill_dir="", llm_key="node_3_skill_1_llm", '
            'out_key="node_3")') in code
    assert 'sub_agents=[node_3_agent, node_3_skill_1_llm, node_3_skill_1]' in code
    assert 'node_3_schema' not in code, 'no structuring step after the skills'


def test_adk_a_script_skill_last_step_keeps_its_file_else_gives_the_schema_json():
    code = ADKGenerator.emitAdk(analyzed('adk_script_last'))
    assert 'node_2_skill_1_llm = LlmAgent(\n' in code, 'an earlier skill step has no schema'
    assert ('node_2_skill_1 = _SkillCaptureAgent(name="node_2_skill_1", skill_dir="", llm_key="node_2_skill_1_llm", '
            'out_key="node_2_skill_1")') in code
    assert 'node_2_skill_2_llm = LlmAgent(\n' in code, 'the script-tool turn keeps its tool and no schema'
    assert ('node_2_skill_2_schema = _SchemaLlmAgent(\n    name="node_2_skill_2_schema",\n'
            '    model=_make_model("claude", "claude-sonnet-4-6", thinking=None),\n'
            '    instruction=_StructuredAnswer.instruction("node_2_skill_2_llm", "A short report"),\n    tools=[],\n') in code
    assert ('node_2_skill_2 = _SchemaSkillCaptureAgent(name="node_2_skill_2", skill_dir="html", llm_key="node_2_skill_2_llm", '
            'out_key="node_2", sub_agents=[node_2_skill_2_schema])') in code
    assert 'sub_agents=[node_2_agent, node_2_skill_1_llm, node_2_skill_1, node_2_skill_2_llm, node_2_skill_2]' in code
    assert 'class _SchemaSkillCaptureAgent(_SkillCaptureAgent):' in code
    assert 'node_2_schema' not in code
    assert py_compile(code)[0] == 0


def test_adk_no_skill_capture_class_without_skills():
    assert '_SchemaSkillCaptureAgent' not in ADKGenerator.emitAdk(analyzed('adk_schema'))


def test_adk_a_dispatcher_ignores_its_schema():
    a = wf64_analyzed()
    before = ADKGenerator.emitAdk(a)
    schema = CASES['adk_schema']['analyzed']['agents']['2']['output_schema']
    for ag in a['agents'].values():
        ag['output_schema'] = copy.deepcopy(schema)
    assert ADKGenerator.emitAdk(a) == before, 'a routing answer carries no schema'


def test_adk_every_layout_carries_it_and_compiles():
    a = analyzed('adk_schema')
    wf, common, files = ADKGenerator.packageFiles(a)
    assert 'class _SchemaLlmAgent(LlmAgent):' in common
    by_path = {f['path']: f['code'] for f in files}
    assert 'node_2_schema = _SchemaLlmAgent(' in by_path['agents/researcher.py']
    assert 'node_3 = _SchemaLlmAgent(' in by_path['agents/writer.py']
    a2a = {f['path']: f['code'] for f in ADKGenerator.a2aPackage(a, [], cf.SKILLS_ROOT)['files']}
    assert 'class _SchemaLlmAgent(LlmAgent):' in a2a['common.py']
    assert 'node_2_schema = _SchemaLlmAgent(' in a2a['agents/researcher.py']
    for name, py in {'single': ADKGenerator.emitAdk(a), 'workflow.py': wf, 'common.py': common, **by_path,
                     'a2a servers/2_researcher.py': a2a['servers/2_researcher.py']}.items():
        rc, out = py_compile(py)
        assert rc == 0, f'{name}: {out}'


# ---------------------------------------------------------------------------------------------------------- MAF

def test_maf_a_node_without_a_schema_compiles_as_before():
    a = analyzed('maf_none')
    without = analyzed('maf_none')
    for ag in without['agents'].values():
        ag.pop('output_schema', None)   # the analysis before schemas reached the compilers
    code = MAFGenerator.emitMaf(a)
    assert stable(code) == stable(MAFGenerator.emitMaf(without))
    assert 'output_schema' not in code
    assert 'OutputSchemas' not in code
    assert ('        text = (await agent.run(self._framed_input())).text or ""\n'
            '        # Mandatory post-steps: every skill bound to this node in the editor.\n'
            '        for _skill in ad.get("skills", []):\n') in code


def test_maf_the_schema_reaches_the_node_and_its_turn():
    code = MAFGenerator.emitMaf(analyzed('maf_schema'))
    assert 'class OutputSchemas:' in code
    assert 'return {"response_format": {"type": "json_schema", "json_schema": {' in code
    assert 'return json.dumps(value, ensure_ascii=False)' in code
    assert ('"thinking": None, "output_schema": {"name":"answer","description":"The answer",'
            '"strict":True,"schema":{"type":"object","properties":{"title":{"type":"string"}},"required":["title"],'
            '"additionalProperties":False}}},') in code
    assert code.count('"output_schema": {') == 1
    assert ('        if _schema and not _skills:\n'
            '            text = OutputSchemas.answer(name, await agent.run(self._framed_input(),\n'
            '                                                               options=OutputSchemas.run_options(_schema)))\n') in code
    assert py_compile(code)[0] == 0


def test_maf_with_skills_the_last_step_is_shaped():
    code = MAFGenerator.emitMaf(analyzed('maf_inline_skill'))
    assert 'output_schema=_schema if _i == len(_skills) - 1 else None,' in code
    assert 'thinking=None,\n                       output_schema=None, node_name=""):\n' in code
    assert ('            if output_schema:\n'
            '                return OutputSchemas.answer(node_name, await agent.run(\n'
            '                    material_msg, options=OutputSchemas.run_options(output_schema)))\n') in code
    assert py_compile(code)[0] == 0


def test_maf_a_last_script_skill_step_carries_the_schema():
    code = MAFGenerator.emitMaf(analyzed('maf_script_skill'))
    assert 'doc = "NEED-SCRIPTS" if output_schema else (await author.run(material_msg)).text or ""' in code
    assert '_reply = await full.run(material_msg, **({"options": OutputSchemas.run_options(output_schema)}' in code
    assert ('                return produced[-1]\n            if output_schema:\n'
            "                # No file declared: the step's answer, the JSON its output schema asks for, is the output.\n"
            '                return OutputSchemas.answer(node_name, _reply)\n') in code, \
        'the declared file is checked before the JSON answer'
    assert py_compile(code)[0] == 0


def test_maf_a_provider_that_cannot_force_it_is_refused():
    with pytest.raises(RuntimeError, match=re.escape('Node "A": GitHub Copilot can\'t apply an output schema.')):
        MAFGenerator.emitMaf(analyzed('maf_copilot'))


def test_maf_a_dispatcher_ignores_its_schema():
    code = MAFGenerator.emitMaf(analyzed('maf_dispatcher'))
    assert 'output_schema' not in code
    assert 'OutputSchemas' not in code


def test_maf_modular_package():
    a = {**analyzed('maf_schema'), 'package': True}
    workflow, common, nodes = MAFGenerator.packageFiles(a)
    files = {f['path']: f['code'] for f in nodes}
    assert '"output_schema": {"name":"answer"' in files['agents/a.py']
    assert 'output_schema' not in files['agents/b.py']
    assert 'class OutputSchemas:' in common
    assert 'options=OutputSchemas.run_options(_schema)' in common
    assert py_compile(common)[0] == 0


def test_maf_a2a_shapes_only_the_schema_nodes_server():
    files = {f['path']: f['code'] for f in MAFGenerator.a2aPackage(analyzed('maf_schema'), [], cf.SKILLS_ROOT)['files']}
    assert 'schema: dict | None = None) -> str:' in files['servers/2_a.py']
    assert 'output_schema=schema if i == len(skills) - 1 else None,' in files['servers/2_a.py']
    assert 'schema' not in files['servers/3_b.py']
    assert 'class OutputSchemas:' in files['common.py']
    assert py_compile(files['servers/2_a.py'])[0] == 0
    plain = {f['path']: f['code'] for f in MAFGenerator.a2aPackage(analyzed('maf_none'), [], cf.SKILLS_ROOT)['files']}
    assert 'OutputSchemas' not in plain['servers/2_a.py'] + plain['common.py']


# --------------------------------------------------------------------------------------------------------- NOOA

def test_nooa_a_workflow_without_a_schema_is_unchanged():
    code = NOOAGenerator.emitNooa(analyzed('nooa_none'))
    assert 'OutputSchema' not in code
    assert 'text = str(await ad["cls"]().respond("\\n".join(parts)) or "")' in code
    assert 'text = await run_skill(_skill, text, request, ad)' in code


def test_nooa_the_nodes_respond_returns_the_schemas_answer_type():
    code = NOOAGenerator.emitNooa(analyzed('nooa_schema'))
    assert 'class OutputSchema:' in code
    assert 'return Annotated[Any, Field(description=about), WithJsonSchema(schema), AfterValidator(check)]' in code
    assert ('CAnswer = OutputSchema.answer_type({"name":"verdict","description":"A {graded} verdict","schema":'
            '{"type":"object","additionalProperties":False,') in code
    assert '"extra":{"type":"object","properties":{}}' in code
    assert '    async def respond(self, prompt: str) -> CAnswer:' in code
    assert 'output schema \\"verdict\\" (A (graded) verdict)' in code   # no braces in a docstring
    assert '"skills": [], "output_schema": "verdict"},' in code
    assert 'text = await OutputSchema.respond(ad, "\\n".join(parts))' in code
    assert code.count('-> str:\n        "Complete this node') == 2   # A and B unchanged
    assert py_compile(code)[0] == 0


def test_nooa_with_skills_the_last_step_carries_the_schema():
    code = NOOAGenerator.emitNooa(analyzed('nooa_skills'))
    assert '-> CAnswer:\n        "Complete this node' not in code
    assert 'class CFinalStep(SkillStepAgent):' in code
    assert '    async def apply(self, task: str) -> CAnswer:' in code
    assert '"output_schema": "verdict", "final_step": CFinalStep}' in code
    assert 'async def skill_step(skill, prior, request, ad) -> str:' in code
    assert 'text = await OutputSchema.skill_step(_skill, text, request, ad)' in code
    assert py_compile(code)[0] == 0


def test_nooa_a_file_the_last_script_step_produced_stays_the_output():
    code = NOOAGenerator.emitNooa(analyzed('nooa_skills'))
    assert ('            step_dir = OutputSchema.step_dir.get()\n'
            '            if step_dir and _LAST_SKILL_OUTPUTS.get(step_dir):\n'
            '                return value') in code
    assert ('        except RuntimeError:\n'
            '            if not (dir_name and _LAST_SKILL_OUTPUTS.get(dir_name)):\n'
            '                raise') in code
    assert ('        if produced:\n'
            "            print(f\"  [skill] deliverable: file produced by the '{dir_name}' script\", flush=True)\n"
            '            return produced[-1]\n'
            '        return answer\n') in code
    assert ("list the file in read_outputs: that file is the node's output. Otherwise: Return the answer as a JSON value"
            in code)


def test_nooa_agents_in_files_hold_the_answer_type_beside_the_class():
    a = {**analyzed('nooa_skills'), 'package': True}
    workflow_py, common_py, nodes = NOOAGenerator.packageFiles(a)
    files = {f['path']: f['code'] for f in nodes}
    assert 'class OutputSchema:' in common_py
    assert 'text = await OutputSchema.skill_step(_skill, text, request, ad)' in common_py
    assert 'CAnswer = OutputSchema.answer_type(' in files['agents/c.py']
    assert 'class CFinalStep(SkillStepAgent):' in files['agents/c.py']
    assert 'OutputSchema' not in files['agents/a.py']
    for py in (workflow_py, common_py, *files.values()):
        assert py_compile(py)[0] == 0


def test_nooa_each_a2a_server_runs_its_node_through_output_schema():
    files = {f['path']: f['code'] for f in NOOAGenerator.a2aPackage(analyzed('nooa_schema'), [], cf.SKILLS_ROOT)['files']}
    assert 'text = await OutputSchema.respond(ad, request_text)' in files['servers/4_c.py']
    assert 'text = await OutputSchema.skill_step(skill, text, request_text, ad)' in files['servers/4_c.py']
    assert 'class OutputSchema:' in files['common.py']
    for p in ('servers/4_c.py', 'common.py', 'agents/c.py'):
        assert py_compile(files[p])[0] == 0, p
    a = analyzed('nooa_none')
    a['agents']['4']['skills'] = []
    plain = {f['path']: f['code'] for f in NOOAGenerator.a2aPackage(a, [], cf.SKILLS_ROOT)['files']}
    assert 'text = str(await ad["cls"]().respond(request_text) or "")' in plain['servers/4_c.py']


def test_nooa_empty_objects_come_back_as_objects_and_empty_lists_stay_lists():
    assert ('"schema":{"type":"object","required":[],"properties":{"required":{},"list":{"type":"array","items":{}}}}'
            in NOOAGenerator.emitNooa(analyzed('nooa_empty_objects')))


def test_nooa_a_dispatchers_schema_is_left_out():
    a = wf64_analyzed()   # node 2 is a dispatcher
    with_ = copy.deepcopy(a)
    with_['agents']['2']['output_schema'] = copy.deepcopy(CASES['nooa_schema']['analyzed']['agents']['4']['output_schema'])
    assert stable(NOOAGenerator.emitNooa(a)) == stable(NOOAGenerator.emitNooa(with_))


def test_nooa_an_answer_type_name_never_shadows_a_node_class():
    code = NOOAGenerator.emitNooa(analyzed('nooa_name_clash'))
    assert 'class CAnswer(Agent' in code
    assert 'CAnswer_4 = OutputSchema.answer_type(' in code
    assert 'async def respond(self, prompt: str) -> CAnswer_4:' in code
