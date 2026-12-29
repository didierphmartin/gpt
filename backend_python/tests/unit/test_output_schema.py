"""A node's output schema: one reading for every run, and only providers that can force it run it (PHP OutputSchemaTest)."""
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
