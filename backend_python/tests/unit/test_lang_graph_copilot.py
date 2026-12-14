"""Port of backend/tests/Unit/LangGraphCopilotTest.php: a LangGraph program compiled while its user reaches the
models through GitHub Copilot starts its copilot_bridge.py once, and every model is a ChatOpenAI on
COPILOT_BASE_URL. PHP's E2E (the programs run against a fake model) is not ported: Python has no LangGraph E2E
twin, and test_copilot_compile_differential.py proves every Copilot-mode file byte-identical to PHP's."""
from __future__ import annotations

from tests.unit.copilot_compile_support import (
    RELAY, assert_keys_mode_unchanged, assert_stops_without_base_url, compile_files, probe_factory, python_files,
    top_level)

TARGET = 'langgraph'
# The bridge-start block, verbatim.
START = ('if not os.environ.get("COPILOT_BASE_URL"):\n'
         '    import copilot_bridge  # GitHub Copilot bridge, copied into this folder\n'
         '    os.environ["COPILOT_BASE_URL"] = copilot_bridge.start_background()\n')


def compile_(form: str, mode: str | None) -> dict:
    return compile_files(RELAY, TARGET, form, mode)


def test_copilot_program_starts_bridge_once():
    for form, starter in (('single', None), ('modular', 'common.py'), ('a2a', 'orchestrator.py')):
        py = python_files(compile_(form, 'copilot'))
        counts = {p: c.count(START) for p, c in py.items() if c.count(START)}
        starter = starter or next(iter(py))
        assert counts == {starter: 1}, f'{form}: the bridge starts once, in {starter}'
        code = py[starter]
        start = code.index(START)
        assert code.index('load_dotenv(os.path.join(') < start, f'{form}: after the .env is read (its COPILOT_GITHUB_TOKEN)'
        if form != 'a2a':
            assert code.index('def _make_llm(') > start, f'{form}: before any model is built'
    # A2A: the agent servers the launcher spawns inherit its environment, COPILOT_BASE_URL included; a server
    # started alone (--no-spawn, another host) has none and starts its own bridge from the program folder.
    a2a = compile_('a2a', 'copilot')
    assert ('proc = subprocess.Popen([sys.executable, "-u", path, "--port", str(port)], cwd=_HERE,'
            '\n                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)') in a2a['orchestrator.py']
    assert 'copilot_bridge.py' in a2a
    for agent in ('agents/2_writer.py', 'agents/3_editor.py'):
        code = a2a[agent]
        assert 'if not os.environ.get("COPILOT_BASE_URL"):' in code
        assert '    sys.path.insert(0, os.path.dirname(_HERE))' in code
        assert code.count('copilot_bridge.start_background()') == 1, agent
    assert 'copilot_bridge' not in a2a['api.py'], 'api.py imports orchestrator, which starts it'


def test_copilot_model_client():
    client = 'def _copilot(model, temperature, max_tokens):\n'
    for form, factory in (('single', None), ('modular', 'common.py'), ('a2a', 'agents/2_writer.py')):
        py = python_files(compile_(form, 'copilot'))
        code = py[factory or next(iter(py))]
        assert '        case "copilot":\n            return _copilot(model, temperature, max_tokens)\n' in code, form
        assert client in code, form
        fn = code[code.index(client):code.index(client) + 1000]
        assert 0 < fn.index('    if not os.environ.get("COPILOT_BASE_URL"):\n') < fn.index('return ChatOpenAI('), \
            f'{form}: an empty COPILOT_BASE_URL stops it before the client'
        assert 'return ChatOpenAI(' in fn
        assert 'base_url=os.environ["COPILOT_BASE_URL"],' in fn
        assert 'api_key="copilot",' in fn
        assert 'max_tokens=max_tokens,' in fn
        everything = '\n'.join(py.values())
        assert '"provider": "claude"' not in everything, f'{form}: every agent reaches its model through Copilot'
        assert 'claude-sonnet-4-5' in everything, f'{form}: models kept'


def test_copilot_client_stops_without_base_url():
    """Review M1: the emitted _copilot, run with COPILOT_BASE_URL empty, raises and builds no client."""
    for form, factory in (('single', None), ('modular', 'common.py'), ('a2a', 'agents/2_writer.py')):
        py = python_files(compile_(form, 'copilot'))
        code = py[factory or next(iter(py))]
        r = probe_factory(top_level(code, 'def _copilot('), "_copilot('gpt-5', 0.7, 4096)")
        assert_stops_without_base_url(r, form)
        assert r['set_calls'][0]['base_url'] == 'http://127.0.0.1:9/v1', form


def test_keys_mode_unchanged():
    assert_keys_mode_unchanged(TARGET)
