"""A node's output schema: one reading for every run, and only providers that can force it run it (PHP OutputSchemaTest)."""
import pytest
from app.contracts.output_schema_capable import OutputSchemaCapable
from app.providers.claude_provider import ClaudeProvider
from app.providers.custom_provider import CustomProvider
from app.providers.deepseek_provider import DeepSeekProvider
from app.providers.gemini_provider import GeminiProvider
from app.providers.grok_provider import GrokProvider
from app.providers.kimi_provider import KimiProvider
from app.providers.openai_provider import OpenAIProvider
from app.services import output_schema

SCHEMA = {'type': 'object', 'properties': {'title': {'type': 'string'}}, 'required': ['title']}


def test_the_builder_form_keeps_its_name_and_strictness():
    assert output_schema.normalize({'name': 'article', 'description': 'An article', 'strict': False, 'schema': SCHEMA}) == \
        {'name': 'article', 'description': 'An article', 'strict': False, 'schema': SCHEMA}


def test_a_bare_json_schema_is_named_output_and_strict():
    assert output_schema.normalize(SCHEMA) == {'name': 'output', 'description': '', 'strict': True, 'schema': SCHEMA}


def test_nothing_usable_is_no_schema():
    for v in (None, {}, 'x', {'name': 'only a name'}):
        assert output_schema.normalize(v) is None


def test_only_claude_openai_and_gemini_can_force_a_schema():
    for c in (ClaudeProvider, OpenAIProvider, GeminiProvider):
        assert issubclass(c, OutputSchemaCapable), c
    for c in (KimiProvider, GrokProvider, DeepSeekProvider, CustomProvider):
        assert not issubclass(c, OutputSchemaCapable), c


def test_the_refusal_names_the_provider_and_what_to_do():
    assert output_schema.unsupported_message('Kimi') == \
        "Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema."


class _Named:
    def __init__(self, name):
        self.name = name

    def getName(self):
        return self.name


def test_with_copilot_chosen_the_refusal_names_copilot():
    assert output_schema.refusal('claude', _Named('copilot')) == (
        "Claude runs through GitHub Copilot here, which can't apply an output schema. "
        "Remove the node's output schema, or use your own Claude, OpenAI or Gemini key instead of Copilot.")
    assert output_schema.refusal('kimi', _Named('kimi')) == output_schema.unsupported_message('kimi')
    assert output_schema.unsupported_message('openai').startswith('OpenAI can')
    assert output_schema.unsupported_message('deepseek').startswith('DeepSeek can')


class _Answers:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def chat(self, message, history, options):
        self.calls.append((message, options))
        return self.replies.pop(0)


def test_a_prose_answer_gets_one_finishing_turn_without_tools():
    schema = output_schema.normalize(SCHEMA)
    p = _Answers([{'text': '{"title":"Lunch"}', 'usage': {'input_tokens': 5, 'output_tokens': 3}}])
    out = output_schema.finish(p, {'text': 'The memo is titled Lunch.', 'usage': {'input_tokens': 10, 'output_tokens': 4}},
                               schema, {'provider': 'gemini', 'tools': [{'name': 'x'}], 'client_tools': [{'name': 'pass_on'}]})
    assert out['text'] == '{"title":"Lunch"}'
    assert out['usage'] == {'input_tokens': 15, 'output_tokens': 7}
    msg, opts = p.calls[0]
    assert msg == 'The memo is titled Lunch.' and opts['tools'] == [] and 'client_tools' not in opts
    assert opts['output_schema'] == schema


def test_json_or_a_pending_client_tool_needs_no_finishing_turn():
    p = _Answers([])
    schema = output_schema.normalize(SCHEMA)
    assert output_schema.finish(p, {'text': '{"title":"x"}'}, schema)['text'] == '{"title":"x"}'
    output_schema.finish(p, {'text': '', 'pending_client_tool_call': True}, schema)
    assert p.calls == []


def test_no_json_after_the_finishing_turn_fails_the_node():
    import pytest
    with pytest.raises(RuntimeError, match="did not give its answer in the node's output schema \"output\""):
        output_schema.finish(_Answers([{'text': 'Sorry'}]), {'text': 'prose'}, output_schema.normalize(SCHEMA))


# ---- the compilers' side (PHP OutputSchemaTest: supportedByKey, refuseUnsupported, ofNode, Copilot compile) ----

def test_compilers_know_support_by_provider_key():
    for k in ('claude', 'anthropic', 'openai', 'gemini', 'google', 'Claude'):
        assert output_schema.supported_by_key(k), k
    for k in ('kimi', 'grok', 'deepseek', 'glm', 'nope', ''):
        assert not output_schema.supported_by_key(k), k


def test_a_compile_refuses_a_schema_node_on_a_provider_that_cannot_force_it():
    import pytest
    output_schema.refuse_unsupported(None, 'kimi', 'Writer')   # no schema: nothing to refuse
    output_schema.refuse_unsupported(output_schema.normalize(SCHEMA), 'openai', 'Writer')
    with pytest.raises(RuntimeError) as e:
        output_schema.refuse_unsupported(output_schema.normalize(SCHEMA), 'kimi', 'Writer')
    assert str(e.value) == ("Node \"Writer\": Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, "
                            "or remove its output schema.")


def test_a_compiler_reads_the_inline_schema_first():
    assert output_schema.of_node({'output_schema': SCHEMA, 'output_schema_id': 9}) == output_schema.normalize(SCHEMA)
    assert output_schema.of_node({'output_schema_id': 9}) is None   # no db: nothing to look up


def test_a_dispatcher_has_no_schema_for_a_compiler():
    assert output_schema.of_node({'agent_type': 'dispatcher', 'output_schema': SCHEMA}) is None


def test_a_compiler_reads_a_saved_schema_of_the_user():
    class Saved:
        def __init__(self, uid):
            self.uid = uid

        def getUserId(self):
            return self.uid

        def toOutputSchema(self):
            return {'name': 'saved', 'description': 'd', 'strict': False, 'schema': SCHEMA}

    import app.agent_team.services.workflow_schema_repository as repo
    original = repo.WorkflowSchemaRepository.findById
    try:
        repo.WorkflowSchemaRepository.findById = lambda self, id_: Saved(3) if id_ == 9 else None
        assert output_schema.of_node({'output_schema_id': '9'}, object(), 3)['name'] == 'saved'
        msg = ('Node "Writer": saved output schema #{} was not found among your schemas. '
               "Pick another one in the node's form, or remove it.")
        for id_, uid in ((9, 4), (42, 3)):   # someone else's, and a missing one: the compile is refused
            with pytest.raises(RuntimeError) as e:
                output_schema.of_node({'output_schema_id': id_}, object(), uid, 'Writer')
            assert str(e.value) == msg.format(id_)
        assert output_schema.of_node({'agent_type': 'dispatcher', 'output_schema_id': 42}, object(), 3, 'Router') is None
    finally:
        repo.WorkflowSchemaRepository.findById = original


def test_a_compiled_schema_keeps_empty_objects_as_objects():
    from app.agent_team.services.compiler_php import py_literal
    got = output_schema.of_node({'output_schema': {'type': 'object', 'required': [],
                                                   'properties': {'meta': {'type': 'object', 'properties': {}}, 'any': {}}}})
    assert py_literal(got['schema']) == '{"type":"object","required":[],"properties":{"meta":{"type":"object","properties":{}},"any":{}}}'
    # an empty list where PHP's normalize restores {} (a saved schema that went through php_array) is {} too
    got = output_schema.of_node({'output_schema': {'type': 'object', 'properties': [], 'items': []}})
    assert py_literal(got['schema']) == '{"type":"object","properties":{},"items":{}}'


def test_a_copilot_compile_refuses_a_schema_node_for_every_compiler():
    import pytest
    from app.agent_team.services.copilot_compile import CopilotCompile
    from app.exceptions import CopilotRefusedException
    schema = output_schema.normalize(SCHEMA)
    for analyzed in ({'agents': {5: {'name': 'Writer', 'provider': 'claude', 'output_schema': schema}}},
                     {'agentData': {5: {'display': 'Writer', 'provider': 'claude', 'output_schema': schema}}}):
        with pytest.raises(CopilotRefusedException) as e:
            CopilotCompile.apply(analyzed)
        assert str(e.value) == ('Node "Writer" has an output schema, but this program would run through GitHub Copilot, '
                                "which can't apply one. Remove the node's output schema, or compile with your own Claude, "
                                'OpenAI or Gemini key instead of Copilot.')
    plain = CopilotCompile.apply({'agents': {5: {'name': 'Writer', 'provider': 'claude', 'output_schema': None}}})
    assert plain['agents'][5]['provider'] == 'copilot'
