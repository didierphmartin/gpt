"""Shared by the Copilot compile tests (ports of backend/tests/Unit/{CopilotCompile,LangGraphCopilot,AdkCopilot,
MafCopilot,NooaCopilot}Test.php): the relay workflow (Start -> Writer (claude) -> Editor (openai) -> Output) and the
playbook workflow (Start -> PB (deepseek "fake-pb", one #Request Approval) -> Output) as compiler fixtures
(tests/fixtures/compiler/copilot/, compiled by PHP through php_compile.php too), compiled in memory; the README
K-22 mask; the keys-mode snapshot check; and the opt-in E2E plumbing (the fake OpenAI-compatible model,
backend/tests/fixtures/fake_mcp_server.py's /chat/completions; no real Copilot is ever called).
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from pathlib import Path

import pytest

from tests.unit import compiler_fixtures as cf
from tests.unit.lg_support import PHP_FIXTURES, VENV

COPILOT_FIXTURES = cf.FIXTURES / 'copilot'
RELAY = COPILOT_FIXTURES / 'relay.json'
PLAYBOOK = COPILOT_FIXTURES / 'playbook_copilot.json'
BRIDGE_PATH = Path(__file__).resolve().parents[3] / 'frontend' / 'assets' / 'py' / 'copilot_bridge.py'
FORMS = ('single', 'modular', 'a2a')


def bridge() -> str:
    return BRIDGE_PATH.read_text(encoding='utf-8')


def compile_files(path, target: str, form: str, mode: str | None) -> dict:
    """path -> code of one compile of a fixture (mode None = the generator's default). The single file under its
    own name first, then (ADK/MAF/NOOA) its package files; LangGraph's single file alone, as the PHP tests take it.
    Raises on a refusal."""
    fx = cf.load(path)
    gen = cf.generator(fx, target)
    if mode is not None:
        gen.withLlmAccess(mode)
    wid, user = int(fx['workflow']['id']), str(fx.get('user_id') or '3')
    if target == 'langgraph':
        out = gen.generate(wid, user, {'a2a': form == 'a2a', 'modular': form == 'modular'})
    elif form == 'a2a':
        out = gen.generateA2A(wid, user)
    elif form == 'modular':
        out = gen.generatePackage(wid, user)
    else:
        out = gen.generate(wid, user)
    if 'files' in out:
        return {f['path']: f['code'] for f in out['files']}
    files = {out['filename']: out['code']}
    if target != 'langgraph':
        files.update({f['path']: f['code'] for f in out.get('package_files') or []})
    return files


def python_files(files: dict) -> dict:
    """The .py files of a compile, the copied bridge left out (order kept)."""
    return {p: c for p, c in files.items() if p.endswith('.py') and p != 'copilot_bridge.py'}


def first_py(files: dict) -> str:
    return next(iter(python_files(files)))


_GENERATED = re.compile(r'^(\s*Generated:).*$', re.M)
_VERSION = re.compile(r'''(WORKFLOW_VERSION = ["']\d+-)\d{8}''')


def stamp(files: dict) -> dict:
    """The compile time, and the compile date inside the A2A layout's WORKFLOW_VERSION = "<id>-YYYYMMDD"."""
    return {p: _VERSION.sub(r'\g<1>YYYYMMDD', _GENERATED.sub(r'\1', c)) for p, c in files.items()}


def without_k22(readme: str) -> str:
    """PHP's README less "What this workflow does" and the "This folder" heading (README docs, K-22 in
    docs/backend-parity-tracker.md: not in the Python README yet, before and after Copilot mode alike).
    COPILOT_README_FULL=1 keeps it whole."""
    if os.environ.get('COPILOT_README_FULL') == '1':
        return readme
    L = readme.split('\n')
    out = []
    i = 0
    while i < len(L):
        if L[i] == '## What this workflow does':
            while i < len(L) and L[i] != '## This folder':
                i += 1
        if i < len(L) and L[i] == '## This folder' and i + 1 < len(L) and L[i + 1] == '':
            i += 2
            continue
        if i < len(L):
            out.append(L[i])
        i += 1
    return '\n'.join(out)


def sha256(s: str) -> str:
    return hashlib.sha256(s.encode('utf-8')).hexdigest()


def assert_keys_snapshot(target: str, form: str, files: dict) -> None:
    """testKeysModeUnchanged's snapshot (backend/tests/fixtures/<target>_keys_before_copilot.json: PHP's sha256 of
    each keys-mode file of the relay workflow, date-normalised, taken before Copilot mode existed). README.md is
    left out: the Python README lacks "What this workflow does" (K-22), before and after Copilot mode alike."""
    want = json.loads((PHP_FIXTURES / f'{target}_keys_before_copilot.json').read_text(encoding='utf-8'))[form]
    got = {p: sha256(c) for p, c in stamp(files).items()}
    assert list(got) == list(want), f'{form}: same files, same order'
    for p in want:
        if p != 'README.md':
            assert got[p] == want[p], f'{target} {form}: {p} differs from the keys output before Copilot mode'


def assert_keys_mode_unchanged(target: str, path=RELAY) -> None:
    """keys == the default, byte for byte (stamps masked), and no Copilot text in any keys file."""
    for form in FORMS:
        default = compile_files(path, target, form, None)
        assert stamp(default) == stamp(compile_files(path, target, form, 'keys')), form
        for p, code in default.items():
            assert 'copilot' not in code.lower(), f'{form}: {p}'


# ---------- E2E: the compiled programs against a fake OpenAI-compatible model ----------

def require_e2e(flag: str) -> None:
    if os.environ.get(flag) != '1':
        pytest.skip(f'Set {flag}=1 to run.')
    if not os.path.isfile(VENV):
        pytest.skip('venv python missing')


def free_port() -> int:
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    return port


def start_fake_model(log: str):
    """The fake model server (fake_mcp_server.py <port> <log>) and its /v1 base URL."""
    port = free_port()
    proc = subprocess.Popen([VENV, str(PHP_FIXTURES / 'fake_mcp_server.py'), str(port), log],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(50):
        try:
            socket.create_connection(('127.0.0.1', port), timeout=0.1).close()
            return proc, f'http://127.0.0.1:{port}/v1'
        except OSError:
            time.sleep(0.1)
    proc.kill()
    pytest.fail('the fake model server never started listening')


def run_program(argv: list, cwd: str, env: dict) -> tuple:
    """Runs argv in cwd with env (plus PATH/HOME); returns (exit code, console)."""
    p = subprocess.run(argv, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                       env={'PATH': os.environ.get('PATH', ''), 'HOME': os.environ.get('HOME', ''),
                            'PYTHONUNBUFFERED': '1', **env})
    return p.returncode, p.stdout


def write(root: str, files: dict) -> None:
    for p, code in files.items():
        full = os.path.join(root, p)
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, 'w', encoding='utf-8') as f:
            f.write(code)


def tmpdir(prefix: str) -> str:
    d = os.path.join(tempfile.gettempdir(), prefix + secrets.token_hex(4))
    os.makedirs(d)
    return d


def stub_bridge(base: str) -> str:
    """A stand-in copilot_bridge.py that logs each start and answers the fake model's URL."""
    return ('import os\n\ndef start_background(state_dir=None):\n'
            '    with open(os.environ["BRIDGE_LOG"], "a") as f:\n        f.write(f"{os.getpid()}\\n")\n'
            f'    return {base!r}\n')


def e2e_answers_through_copilot_base_url(target: str) -> None:
    tmp = tmpdir(f'{target}copilot_')
    fake, base = start_fake_model(f'{tmp}/llm.jsonl')
    try:
        env = {'COPILOT_BASE_URL': base, 'SYNERGYAI_OUTPUT_ROOT': f'{tmp}/outputs', 'RUNS_DIR': f'{tmp}/runs',
               'A2A_BASE_PORT': str(free_port())}
        for form, entry in (('single', None), ('modular', 'workflow.py'), ('a2a', 'orchestrator.py')):
            files = compile_files(RELAY, target, form, 'copilot')
            entry = entry or next(iter(files))
            write(f'{tmp}/{form}', files)
            rc, console = run_program([VENV, entry, 'go'], f'{tmp}/{form}', env)
            print(f'\n--- {form} ---\n' + console[-1200:])
            assert rc == 0, console
            assert 'answer from gpt-5' in console, f"{form}: the Editor's own model, through COPILOT_BASE_URL"
        with open(f'{tmp}/llm.jsonl', encoding='utf-8') as f:
            models = [json.loads(line)['model'] for line in f if line.strip()]
        assert list(dict.fromkeys(models)) == ['claude-sonnet-4-5', 'gpt-5']
    finally:
        fake.kill()
        fake.wait()
        shutil.rmtree(tmp, ignore_errors=True)


def e2e_playbook_answers_through_copilot_base_url(target: str) -> None:
    """A playbook node (its approval gate answered by PLAYBOOK_GATE_MODE=auto) reaches its model through Copilot."""
    tmp = tmpdir(f'{target}copilot_')
    fake, base = start_fake_model(f'{tmp}/llm.jsonl')
    try:
        write(f'{tmp}/pb', compile_files(PLAYBOOK, target, 'modular', 'copilot'))
        rc, console = run_program([VENV, 'workflow.py', 'go'], f'{tmp}/pb', {
            'COPILOT_BASE_URL': base, 'PLAYBOOK_GATE_MODE': 'auto', 'SYNERGYAI_OUTPUT_ROOT': f'{tmp}/outputs',
            'RUNS_DIR': f'{tmp}/runs'})
        print('\n--- playbook package ---\n' + console[-800:])
        assert rc == 0, console
        assert 'answer from fake-pb after tool' in console
    finally:
        fake.kill()
        fake.wait()
        shutil.rmtree(tmp, ignore_errors=True)


def e2e_bridge_started_by_the_program(target: str) -> None:
    """Without COPILOT_BASE_URL: the A2A launcher starts the bridge once and its agent servers use it; an agent
    server started alone starts its own from the program folder."""
    tmp = tmpdir(f'{target}copilot_')
    fake, base = start_fake_model(f'{tmp}/llm.jsonl')
    try:
        for form, entry in (('single', None), ('modular', 'workflow.py'), ('a2a', 'orchestrator.py')):
            files = compile_files(RELAY, target, form, 'copilot')
            entry = entry or next(iter(files))
            files['copilot_bridge.py'] = stub_bridge(base)
            write(f'{tmp}/{form}', files)
            log = f'{tmp}/{form}_bridge.log'
            rc, console = run_program([VENV, entry, 'go'], f'{tmp}/{form}', {
                'BRIDGE_LOG': log, 'SYNERGYAI_OUTPUT_ROOT': f'{tmp}/outputs', 'RUNS_DIR': f'{tmp}/runs',
                'A2A_BASE_PORT': str(free_port())})
            print(f'\n--- {form}, bridge started by the program ---\n' + console[-1200:])
            assert rc == 0, console
            assert 'answer from gpt-5' in console, form
            with open(log, encoding='utf-8') as f:
                assert len(f.readlines()) == 1, f'{form}: one bridge for the whole run'
        # An agent server started alone (orchestrator.py --no-spawn): no COPILOT_BASE_URL, its own bridge.
        server = [p for p in compile_files(RELAY, target, 'a2a', 'copilot') if p.startswith('servers/')][0]
        log = f'{tmp}/alone_bridge.log'
        with open(f'{tmp}/alone.out', 'w') as out:
            p = subprocess.Popen([VENV, server, '--port', str(free_port())], cwd=f'{tmp}/a2a', stdout=out,
                                 stderr=subprocess.STDOUT, env={'PATH': os.environ.get('PATH', ''),
                                                                'HOME': os.environ.get('HOME', ''), 'BRIDGE_LOG': log})
        try:
            for _ in range(300):
                if os.path.isfile(log):
                    break
                time.sleep(0.1)
            assert os.path.isfile(log), Path(f'{tmp}/alone.out').read_text()
            with open(log, encoding='utf-8') as f:
                assert len(f.readlines()) == 1, 'an agent server alone starts its own bridge'
        finally:
            p.kill()
            p.wait()
    finally:
        fake.kill()
        fake.wait()
        shutil.rmtree(tmp, ignore_errors=True)


def top_level(code: str, head: str) -> str:
    """The top-level block of code starting with the line head (a def or a class), up to the next top-level line."""
    start = code.index('\n' + head) + 1
    rest = code[start:]
    m = re.compile(r'\n(?=[^\s#])').search(rest, len(head))
    return (rest[:m.start()] if m else rest) + '\n'


def probe_factory(block: str, call: str) -> dict:
    """Review M1 (twin of CopilotFactoryProbe::run): runs an emitted model factory (system python3, every client class
    recorded by a stand-in), then call with COPILOT_BASE_URL empty and set."""
    probe = ("import json, os, sys, types\nCALLS = []\n"
             "class _Rec:\n    def __init__(self, *a, **kw):\n        CALLS.append(kw)\n"
             "_m = types.ModuleType('langchain_openai'); _m.ChatOpenAI = _Rec; sys.modules['langchain_openai'] = _m\n"
             "LiteLlm = _Rec; ReasoningRoundTripClient = _Rec; AnthropicClient = _Rec\nMODEL_NAME_OVERRIDE = ''\n"
             + block + '\n'
             + f"def attempt():\n    try:\n        {call}\n        return 'built'\n    except RuntimeError as e:\n"
               "        return 'ERROR ' + str(e)\n"
             "os.environ['COPILOT_BASE_URL'] = ''\nprint(attempt())\nprint(json.dumps(CALLS))\n"
             "os.environ['COPILOT_BASE_URL'] = 'http://127.0.0.1:9/v1'\nprint(attempt())\nprint(json.dumps(CALLS))\n")
    with tempfile.NamedTemporaryFile('w', suffix='.py', prefix='copilot_probe_', delete=False) as f:
        f.write(probe)
    try:
        r = subprocess.run(['python3', f.name], capture_output=True, text=True)
    finally:
        os.unlink(f.name)
    out = (r.stdout + r.stderr).strip().split('\n')
    if r.returncode != 0 or len(out) != 4:
        raise AssertionError(f'probe failed ({r.returncode}):\n' + '\n'.join(out))
    return {'empty': out[0], 'empty_calls': json.loads(out[1]), 'set': out[2], 'set_calls': json.loads(out[3])}


def assert_stops_without_base_url(r: dict, label: str = '') -> None:
    """Empty COPILOT_BASE_URL raises and builds nothing; set, one client is built."""
    assert r['empty'].startswith('ERROR GitHub Copilot: COPILOT_BASE_URL is empty'), f"{label}: {r['empty']}"
    assert r['empty_calls'] == [], f'{label}: no client is built without the bridge'
    assert r['set'] == 'built', label
