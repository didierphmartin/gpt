"""Port of backend/tests/Unit/MafCopilotTest.php: a Microsoft Agent Framework program compiled while its user
reaches the models through GitHub Copilot starts its copilot_bridge.py once, and every chat client is an
OpenAI-compatible client on COPILOT_BASE_URL. The E2E (MAF_E2E=1) runs the compiled programs in the runner venv
against a fake OpenAI-compatible model."""
from __future__ import annotations

import re

from tests.unit.copilot_compile_support import (
    FORMS, PLAYBOOK, RELAY, assert_keys_mode_unchanged, assert_keys_snapshot, assert_stops_without_base_url,
    compile_files, probe_factory, top_level,
    e2e_answers_through_copilot_base_url, e2e_bridge_started_by_the_program,
    e2e_playbook_answers_through_copilot_base_url, python_files, require_e2e)

TARGET = 'maf'
GUARD = 'if not os.environ.get("COPILOT_BASE_URL"):'
START = 'os.environ["COPILOT_BASE_URL"] = _copilot_bridge.start_background()'


def compile_(form: str, mode: str | None) -> dict:
    return compile_files(RELAY, TARGET, form, mode)


def test_copilot_program_starts_bridge_once():
    for form, starter in (('single', None), ('modular', 'common.py'), ('a2a', 'orchestrator.py')):
        files = compile_(form, 'copilot')
        assert 'copilot_bridge.py' in files, f'{form}: the package carries the bridge'
        py = python_files(files)
        starter = starter or next(iter(py))
        counts = {p: c.count(START) for p, c in py.items() if c.count(START)}
        assert counts == ({'orchestrator.py': 1, 'common.py': 1} if form == 'a2a' else {starter: 1}), form
        code = py[starter]
        start = code.index(GUARD)
        assert code.index('load_dotenv(os.path.join(') < start, f'{form}: after the .env is read'
        assert code.count('\n' + GUARD) == 1, f'{form}: one bridge-start guard (the model arms have their own)'
        if form != 'a2a':
            assert code.index('class ProviderClients:') > start, f'{form}: before any model is built'
    a2a = compile_('a2a', 'copilot')
    orch = a2a['orchestrator.py']
    assert orch.index(START) < orch.index('class AgentSupervisor')
    assert re.search(r'subprocess\.Popen\(\[sys\.executable, "-u", path[^)]*\)', orch)
    spawn = re.search(r'subprocess\.Popen\((.*?)\)\n', orch, re.S)
    assert 'env=' not in spawn.group(1), "the agent servers get the launcher's environment"
    # A server started alone starts its own bridge, read by path from the program folder, and leaves no name
    # behind for `from common import *` (MAF's common.py exports its _ names too).
    common = a2a['common.py']
    fallback = common[common.index(GUARD):common.index(GUARD) + 900]
    fallback = fallback[:fallback.index('\nPACKAGE_DIR')]
    assert 'spec_from_file_location' in fallback
    assert 'sys.path' not in fallback
    assert 'del _importlib_util, _copilot_spec, _copilot_bridge' in fallback
    assert not re.search(r'^\s+(?!_)\w+\s*=(?!=)', fallback, re.M), 'every name it binds is _-prefixed'
    assert common.count('__all__ = [n for n in dir() if not n.startswith("__")]') == 1
    assert 'copilot_bridge' not in a2a['api.py'], 'api.py imports orchestrator, which starts it'
    for path, code in a2a.items():
        if path.startswith('servers/'):
            assert 'copilot_bridge' not in code, f'{path}: its bridge comes from common.py'


def test_copilot_model_client():
    for form, factory in (('single', None), ('modular', 'common.py'), ('a2a', 'common.py')):
        py = python_files(compile_(form, 'copilot'))
        code = py[factory or next(iter(py))]
        # ProviderClients.make(): a dedicated copilot branch ahead of OPENAI_COMPATIBLE, on COPILOT_BASE_URL with the
        # key "copilot"; an empty base stops the run.
        assert 0 < code.index('        if p == "copilot":\n') < code.index('        if p in cls.OPENAI_COMPATIBLE:'), \
            f'{form}: ahead of OPENAI_COMPATIBLE'
        assert code.count('return ReasoningRoundTripClient(model=model, api_key="copilot", '
                          'base_url=os.environ["COPILOT_BASE_URL"])') == 1, form
        assert '"copilot":  ("COPILOT_API_KEY",  None),' not in code, form
        assert code.count('base_url = os.environ.get(env_key.replace("_API_KEY", "_BASE_URL")) or base_url') == 1, form
        everything = '\n'.join(py.values())
        assert '"provider": "claude"' not in everything, f'{form}: every agent reaches its model through Copilot'
        assert '"provider": "openai"' not in everything, form
        assert '"provider": "copilot", "model": "claude-sonnet-4-5"' in everything, f'{form}: models kept'
        assert '"provider": "copilot", "model": "gpt-5"' in everything, form


def test_playbook_model_client():
    files = compile_files(PLAYBOOK, TARGET, 'single', 'copilot')
    code = files[next(iter(files))]
    factory = code[code.index('def _make_llm('):]
    factory = factory[:factory.index('\ndef ', 1)]
    assert factory.count('        case "copilot":\n') == 1
    arm = factory[factory.index('        case "copilot":\n'):][:900]
    assert 0 < arm.index('if not os.environ.get("COPILOT_BASE_URL"):') < arm.index('ChatOpenAI(')
    assert 'ChatOpenAI(' in arm
    assert 'base_url=os.environ["COPILOT_BASE_URL"]' in arm
    assert 'api_key="copilot"' in arm
    assert 'PLAYBOOKS = ' in code
    assert '"provider": "deepseek"' not in code
    assert factory.count("      copilot    → ChatOpenAI on the program's copilot_bridge.py (COPILOT_BASE_URL)\n") == 1
    assert factory.count('Supported: claude, openai, gemini, grok, deepseek, kimi, glm, copilot."') == 1


def test_copilot_client_stops_without_base_url():
    """Review M1: the emitted ProviderClients.make() and playbook _make_llm, run with COPILOT_BASE_URL empty, raise and
    build no client."""
    for form, factory in (('single', None), ('modular', 'common.py'), ('a2a', 'common.py')):
        py = python_files(compile_(form, 'copilot'))
        code = py[factory or next(iter(py))]
        r = probe_factory(top_level(code, 'class ProviderClients'), "ProviderClients.make('copilot', 'gpt-5')")
        assert_stops_without_base_url(r, form)
        assert r['set_calls'] == [{'model': 'gpt-5', 'api_key': 'copilot', 'base_url': 'http://127.0.0.1:9/v1'}], form
    files = compile_files(PLAYBOOK, TARGET, 'single', 'copilot')
    r = probe_factory(top_level(files[next(iter(files))], 'def _make_llm('), "_make_llm('copilot', 'gpt-5')")
    assert_stops_without_base_url(r, 'playbook')
    assert r['set_calls'][0]['base_url'] == 'http://127.0.0.1:9/v1'


def test_keys_mode_unchanged():
    assert_keys_mode_unchanged(TARGET)
    for form in FORMS:
        assert_keys_snapshot(TARGET, form, compile_(form, None))


def test_compiled_programs_answer_through_copilot_base_url():
    require_e2e('MAF_E2E')
    e2e_answers_through_copilot_base_url(TARGET)


def test_playbook_answers_through_copilot_base_url():
    require_e2e('MAF_E2E')
    e2e_playbook_answers_through_copilot_base_url(TARGET)


def test_bridge_started_by_the_program():
    require_e2e('MAF_E2E')
    e2e_bridge_started_by_the_program(TARGET)
