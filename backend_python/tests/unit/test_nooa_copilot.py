"""Port of backend/tests/Unit/NooaCopilotTest.php: an NVIDIA NOOA program compiled while its user reaches the
models through GitHub Copilot starts its copilot_bridge.py once, and every model is an OpenAI-compatible client
on COPILOT_BASE_URL -- never a provider's own endpoint. The E2E (NOOA_E2E=1) runs the compiled programs in the
runner venv against a fake OpenAI-compatible model."""
from __future__ import annotations

import json
import os
import re
import subprocess
import tempfile

from tests.unit.copilot_compile_support import (
    FORMS, PLAYBOOK, RELAY, assert_keys_mode_unchanged, assert_keys_snapshot, compile_files,
    e2e_answers_through_copilot_base_url, e2e_bridge_started_by_the_program,
    e2e_playbook_answers_through_copilot_base_url, python_files, require_e2e)

TARGET = 'nooa'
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
        assert code.count(GUARD) == 1, f'{form}: one guard'
        if form != 'a2a':
            assert code.index('from nooa import Agent') > start, f'{form}: before nooa is imported'
            assert code.index('def make_llm(') > start, f'{form}: before any model is built'
    a2a = compile_('a2a', 'copilot')
    orch = a2a['orchestrator.py']
    assert orch.index(START) < orch.index('class AgentSupervisor')
    assert re.search(r'subprocess\.Popen\(\[sys\.executable, "-u", path[^)]*\)', orch)
    spawn = re.search(r'subprocess\.Popen\((.*?)\)\n', orch, re.S)
    assert 'env=' not in spawn.group(1), "the agent servers get the launcher's environment"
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
        assert code.count('    "copilot":  ("COPILOT_API_KEY",  None),') == 1, form
        assert code.count('        if p == "copilot" and not base:') == 1, form
        assert code.count('api_key="copilot" if p == "copilot" else os.environ.get(env_key), **kwargs)') == 1, form
        everything = '\n'.join(py.values())
        assert '"provider": "claude"' not in everything, f'{form}: every agent reaches its model through Copilot'
        assert '"provider": "openai"' not in everything, form
        assert everything.count('llm=make_llm("copilot", "claude-sonnet-4-5", 4096, 0.7, None)') == 1, f'{form}: model and form values kept'
        assert everything.count('llm=make_llm("copilot", "gpt-5", 4096, 0.7, None)') == 1, form


def test_copilot_client_never_reaches_a_provider_directly():
    """The emitted make_llm, run (NOOA's get_llm_client recorded by a stand-in): a copilot model goes to
    COPILOT_BASE_URL with the key "copilot" and the form's settings; with COPILOT_BASE_URL empty it raises and never
    builds a client (it would fall back to OpenAI's own endpoint)."""
    py = python_files(compile_('single', 'copilot'))
    code = next(iter(py.values()))
    frm = code.index('OPENAI_COMPATIBLE = {')
    end = code.index('\n    raise RuntimeError(f"Unknown provider {provider!r} for model {model!r}")\n', code.index('def make_llm('))
    block = code[frm:end] + "\n    raise RuntimeError('unknown provider')\n"
    probe = ("import json, os\nCALLS = []\ndef get_llm_client(model, **kw):\n    CALLS.append([model, kw])\n    return 'client'\n"
             + block + '\n'
             + "os.environ['COPILOT_BASE_URL'] = 'http://127.0.0.1:9/v1'\n"
             + "make_llm('copilot', 'gpt-5', 4096, 0.7, None)\n"
             + "os.environ['COPILOT_BASE_URL'] = ''\n"
             + "try:\n    make_llm('copilot', 'gpt-5', 4096, 0.7, None)\n    print('NO ERROR')\nexcept RuntimeError as e:\n    print('ERROR', e)\n"
             + 'print(json.dumps(CALLS))\n')
    fd, f = tempfile.mkstemp(prefix='nooacopilot_probe_', suffix='.py')
    with os.fdopen(fd, 'w') as fh:
        fh.write(probe)
    try:
        p = subprocess.run(['python3', f], capture_output=True, text=True)
    finally:
        os.unlink(f)
    assert p.returncode == 0, p.stdout + p.stderr
    out = p.stdout.splitlines()
    assert out[0].startswith('ERROR GitHub Copilot: COPILOT_BASE_URL is empty')
    assert json.loads(out[1]) == [['openai/gpt-5', {'api_base': 'http://127.0.0.1:9/v1', 'api_key': 'copilot',
                                                    'max_tokens': 4096, 'temperature': 0.7}]], 'one client, on the bridge; none without it'


def test_playbook_model_client():
    files = compile_files(PLAYBOOK, TARGET, 'single', 'copilot')
    code = files[next(iter(files))]
    factory = code[code.index('def _make_llm('):]
    factory = factory[:factory.index('\ndef ', 1)]
    assert factory.count('        case "copilot":\n') == 1
    arm = factory[factory.index('        case "copilot":\n'):][:900]
    arm = arm[:arm.index('        case ', 10)]
    assert 'ChatOpenAI(' in arm
    assert arm.index('if not os.environ.get("COPILOT_BASE_URL"):') < arm.index('ChatOpenAI('), \
        'an empty COPILOT_BASE_URL stops it before any client is built'
    assert 'base_url=os.environ["COPILOT_BASE_URL"]' in arm
    assert 'api_key="copilot"' in arm
    assert 'PLAYBOOKS = ' in code
    assert '"provider": "deepseek"' not in code
    assert factory.count("      copilot    → ChatOpenAI on the program's copilot_bridge.py (COPILOT_BASE_URL)\n") == 1
    assert factory.count('Supported: claude, openai, gemini, grok, deepseek, kimi, glm, copilot."') == 1


def test_keys_mode_unchanged():
    assert_keys_mode_unchanged(TARGET)
    for form in FORMS:
        assert_keys_snapshot(TARGET, form, compile_(form, None))


def test_compiled_programs_answer_through_copilot_base_url():
    require_e2e('NOOA_E2E')
    e2e_answers_through_copilot_base_url(TARGET)


def test_playbook_answers_through_copilot_base_url():
    require_e2e('NOOA_E2E')
    e2e_playbook_answers_through_copilot_base_url(TARGET)


def test_bridge_started_by_the_program():
    require_e2e('NOOA_E2E')
    e2e_bridge_started_by_the_program(TARGET)
