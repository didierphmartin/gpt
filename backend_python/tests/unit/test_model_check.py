"""Twin of backend/tests/Unit/ModelCheckTest.php: models checked before a run, on the server (spec
2026-12-15-model-preflight-design), same rules and the same texts, each naming the model and its provider."""
from __future__ import annotations

from app.agent_team.services.model_check import ModelCheck


def a(name, provider='openai', model=None, **more):
    return {'name': name, 'provider': provider or 'openai', 'model': model, 'agent_type': 'worker', 'routing_mode': None,
            **more}


def copilot(models):
    return [{'name': 'copilot', 'available': models != [], 'supported_models': models,
             'model': models[0] if models else None}]


def test_a_list_that_cannot_be_read_checks_nothing():
    assert ModelCheck.problems([a('W', 'openai', 'gpt-4o')], None) == []
    assert ModelCheck.refusal([]) == ''


def test_copilot_model_outside_the_plan():
    lst = ModelCheck.problems([a('Writer', 'openai', 'gpt-4o'), a('Plain'), a('Ok', 'openai', 'gpt-5.2')],
                              copilot(['gpt-5.2']))
    assert ModelCheck.refusal(lst) == (
        "This workflow can't run yet:\n- Writer: model \"gpt-4o\" from openai is not in your GitHub Copilot plan.")


def test_copilot_not_connected_lists_what_each_node_needs():
    lst = ModelCheck.problems([a('Writer', 'claude', 'claude-opus-4'), a('Plain')],
                              [{'name': 'copilot', 'available': False, 'supported_models': []}])
    assert ModelCheck.refusal(lst) == "\n".join([
        "This workflow can't run yet:",
        "- GitHub Copilot isn't connected. Connect it in Settings → AI models.",
        '- Writer: needs model "claude-opus-4" from claude.',
        '- Plain: needs the default model from openai.',
    ])


def test_keys_provider_not_connected():
    lst = ModelCheck.problems([a('Writer', 'claude', 'claude-opus-4'), a('Ok')],
                              [{'name': 'openai', 'available': True}, {'name': 'claude', 'available': False}])
    assert [ModelCheck.line(p) for p in lst] == [
        'Writer: model "claude-opus-4" from claude: claude is not connected. '
        'Add its key in Settings → AI models, or choose another provider.']
    # Not in the list: the role package may hide a provider that chat still runs, so it is not refused.
    assert ModelCheck.problems([a('G', 'gemini')], [{'name': 'openai', 'available': True}]) == []


def test_keys_nothing_connected():
    lst = ModelCheck.problems([a('Writer', 'openai', 'gpt-4o')], [])
    assert [ModelCheck.line(p) for p in lst] == [
        'No AI model is connected. Add a provider key or connect GitHub Copilot in Settings → AI models.',
        'Writer: needs model "gpt-4o" from openai.']


def test_a_decision_routed_dispatcher_is_not_checked():
    def d(mode):
        return a('Router', 'claude', 'x', agent_type='dispatcher', routing_mode=mode)
    keys = [{'name': 'openai', 'available': True}, {'name': 'claude', 'available': False}]
    assert ModelCheck.problems([d('jev')], keys) == []
    assert ModelCheck.problems([d(None)], keys) == []
    assert len(ModelCheck.problems([d('llm')], keys)) == 1
    assert len(ModelCheck.problems([d(None)], copilot(['gpt-5.2']))) == 1
    assert len(ModelCheck.problems([d('jev')], copilot(['gpt-5.2']))) == 1   # Copilot routes with the model
