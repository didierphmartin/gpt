"""Port of backend/src/AgentTeam/Services/CodeNodeExecutor.php.

Runs one code node server-side: backend/scripts/code_node_run.mjs, the harness in Pyodide (as in the editor) under
a short-lived Node with its permission model on (no fs write, no child process, fs read of the launcher, harness,
Pyodide and input files only), started with no backend variable in its environment (the Python backend runs the very
same files the PHP backend does). The node reaches the user's MCP servers it checked, with their stored headers (held
by the launcher's MCP worker, never by Python). Switched off with CODE_NODES_SERVER_SIDE=0. Node is code_nodes.node
(CODE_NODE_NODE), 22.13 or later; never python3.
"""
from __future__ import annotations

import json
import os
import subprocess
import tempfile

from app.agent_team.services.code_node_emit import CodeNodeEmit
from app.config import PHP_BACKEND
from app.support.phpcompat import php_bool, php_empty, php_strval, php_trim
from app.services.mcp_endpoint import McpEndpoint

SCRIPTS_DIR = PHP_BACKEND / 'scripts'
# The launcher and its MCP worker, read by Node from SCRIPTS_DIR (code_node_run.mjs nodeFlags).
SCRIPTS = ['code_node_run.mjs', 'code_node_mcp_worker.mjs']
HARNESS_DIR = PHP_BACKEND.parent / 'frontend' / 'assets' / 'py'
PYODIDE_DIR = PHP_BACKEND.parent / 'frontend' / 'vendor' / 'pyodide' / 'v0.27.7'
# The only variables the launcher gets: what Node itself needs to start.
CHILD_ENV = ['PATH', 'SYSTEMROOT']
# code_node_run.mjs OLD_NODE_ERROR: Node missing, or older than 22.13 (it then rejects --permission).
OLD_NODE_ERROR = 'code nodes on this server need Node.js 22.13 or later (set CODE_NODE_NODE to its path)'
# Extra seconds beyond the node's own timeout before the process is killed.
KILL_GRACE_S = 5


def _resolve(p: str) -> str:
    """Node's path.resolve: absolute (from the current folder), `.`, `..` and repeated or trailing `/` removed."""
    if not p.startswith('/'):
        p = os.getcwd() + '/' + p
    parts: list = []
    for seg in p.split('/'):
        if seg in ('', '.'):
            continue
        if seg == '..':
            if parts:
                parts.pop()
        else:
            parts.append(seg)
    return '/' + '/'.join(parts)


def _real(p: str) -> str:
    """The real path of p (macOS /tmp -> /private/tmp); p resolved when it does not exist."""
    try:
        return os.path.realpath(p, strict=True)
    except OSError:
        return _resolve(p)


def _error_result(error: str) -> dict:
    return {'ok': False, 'error': error, 'stdout': '', 'tool_calls': []}


def _object(v) -> dict:
    """PHP `(object) $array`: a list becomes an object keyed "0", "1", ..."""
    if isinstance(v, dict):
        return v
    if isinstance(v, list):
        return {str(i): x for i, x in enumerate(v)}
    return {}


class CodeNodeExecutor:
    def __init__(self, db, config: dict):
        self.db = db
        self.config = config

    @staticmethod
    def enabled(config: dict) -> bool:
        cn = config.get('code_nodes') if isinstance(config.get('code_nodes'), dict) else {}
        v = cn.get('server_side')
        return php_bool(v if v is not None else True)

    REF_PREFIX = 'node-output:/'

    @staticmethod
    def resolveFileRef(ref: str, runFolder: str) -> str | None:
        """The absolute path of a `node-output:/<run>/<name>` file ref under the run folder; None for any other ref and
        for a path that leaves the folder (a `..` segment, or an absolute path after the prefix). A guard on the run
        folder's own layout, not a sandbox."""
        if not ref.startswith(CodeNodeExecutor.REF_PREFIX):
            return None
        rest = ref[len(CodeNodeExecutor.REF_PREFIX):]
        # A backslash or NUL is refused too: Windows takes a backslash as a separator, and NUL cuts a path short.
        if rest == '' or rest.startswith('/') or '\\' in rest or '\0' in rest or '..' in rest.split('/'):
            return None
        return runFolder.rstrip('/') + '/' + rest

    @staticmethod
    def runFolder(outputFolder: str | None, runId: str) -> str:
        """The workflow's output folder when set, else a per-run temp folder (PHP: sys_get_temp_dir())."""
        return outputFolder if outputFolder is not None and outputFolder != '' else (
            tempfile.gettempdir() + '/synergyai-runs/' + runId)

    @staticmethod
    def withFilePaths(parents: list, runFolder: str) -> list:
        """parents with an absolute `path` added to each file whose ref resolves under runFolder (the ref stays).
        The input is not changed (PHP arrays are values)."""
        out = []
        for p in parents:
            files = p.get('files') if isinstance(p, dict) else None
            if isinstance(files, (list, dict)):
                items = files.items() if isinstance(files, dict) else enumerate(files)
                newFiles = {} if isinstance(files, dict) else []
                for i, f in items:
                    ref = f.get('ref') if isinstance(f, dict) else None
                    path = CodeNodeExecutor.resolveFileRef(ref, runFolder) if isinstance(ref, str) else None
                    f = {**f, 'path': path} if path is not None else f
                    if isinstance(newFiles, dict):
                        newFiles[i] = f
                    else:
                        newFiles.append(f)
                p = {**p, 'files': newFiles}
            out.append(p)
        return out

    def run(self, node: dict, edges: list, nodeIds: list, userId: str, parents: list, userPrompt: str,
            runFolder: str | None = None) -> dict:
        if runFolder is not None:
            parents = CodeNodeExecutor.withFilePaths(parents, runFolder)
        servers = self._servers(userId)
        slugToUrl = {slug: s['url'] for slug, s in servers.items()}
        data = CodeNodeEmit.nodeData(node, edges, slugToUrl, nodeIds)
        cfg = node.get('config') if isinstance(node.get('config'), dict) else {}
        cfgArgs = cfg.get('args')
        request = {
            'source': data['source'], 'exits': data['exits'], 'timeout_s': data['timeout_s'],
            'parents': parents, 'user_prompt': userPrompt, 'name': data['display'],
            'args': _object(cfgArgs if isinstance(cfgArgs, (dict, list)) else {}),
            'arg_decls': data['arg_decls'],
            'servers': {slug: s for slug, s in servers.items() if slug in data['mcp_servers']},
        }
        return {'data': data, 'result': self._spawn(request, data['timeout_s'] + KILL_GRACE_S)}

    def _servers(self, userId: str) -> dict:
        """slug => {url, headers}: enabled global servers plus the user's own; the user's row wins a name clash."""
        rows = self.db.fetch_all(
            'SELECT name, url, headers, user_id FROM mcp_servers WHERE enabled = 1 AND (user_id IS NULL OR user_id = ?)',
            [userId]) or []
        rows = sorted(rows, key=lambda r: r.get('user_id') is not None)   # globals first, own overwrite
        out = {}
        for r in rows:
            headers = {}
            if isinstance(r.get('headers'), str):
                try:
                    decoded = json.loads(r['headers'])
                except (ValueError, TypeError):
                    decoded = None
                headers = decoded if decoded else {}
            out[CodeNodeEmit.slug(php_strval(r.get('name')))] = {'url': McpEndpoint.internal(php_strval(r.get('url'))), 'headers': _object(headers)}
        return out

    @staticmethod
    def nodeFlags(scriptDir: str, harnessDir: str, pyodideDir: str, inputPaths: list) -> list:
        """The node flags for one launch, exactly as code_node_run.mjs nodeFlags() builds them: permission mode, a
        worker (the MCP worker), no code generation from strings, and read access only to the two scripts, the
        harness folder, the Pyodide folder (real paths) and each input file as given and by its real path (Node
        checks the path string it is given). Never fs write, never child process."""
        paths = [_real(scriptDir) + '/' + s for s in SCRIPTS] + [_real(harnessDir), _real(pyodideDir)]
        for p in inputPaths:
            ab = _resolve(str(p))
            paths += [ab, _real(ab)]
        return ['--permission', '--allow-worker', '--disallow-code-generation-from-strings'] + [
            f'--allow-fs-read={p}' for p in dict.fromkeys(paths)]

    @staticmethod
    def _inputPaths(parents) -> list:
        """The host path of every parent file the launcher stages (code_node_run.mjs stageFiles: a string `path`)."""
        out = []
        for p in parents or []:
            files = p.get('files') if isinstance(p, dict) else None
            for f in (files.values() if isinstance(files, dict) else files if isinstance(files, list) else []):
                if isinstance(f, dict) and isinstance(f.get('path'), str):
                    out.append(f['path'])
        return out

    def _spawn(self, request: dict, killAfterS: int) -> dict:
        cn = self.config.get('code_nodes') if isinstance(self.config.get('code_nodes'), dict) else {}
        node = php_strval(cn.get('node') if cn.get('node') is not None else 'node')
        scripts, harness, pyodide = (os.path.realpath(d) for d in (SCRIPTS_DIR, HARNESS_DIR, PYODIDE_DIR))
        if not os.path.isfile(os.path.join(scripts, SCRIPTS[0])) or not os.path.isdir(harness) \
                or not os.path.isfile(os.path.join(pyodide, 'pyodide.mjs')):
            raise RuntimeError('code node runner files are missing (backend/scripts/code_node_run.mjs, frontend/assets/py, '
                               'frontend/vendor/pyodide/v0.27.7: run scripts/vendor-pyodide.sh)')
        flags = CodeNodeExecutor.nodeFlags(scripts, harness, pyodide, CodeNodeExecutor._inputPaths(request.get('parents')))
        for flag in flags:
            # Node splits --allow-fs-read on commas: such a path cannot be allowed as one file.
            if ',' in flag:
                path = flag[len('--allow-fs-read='):]
                return _error_result(f'code node cannot read {path}: a file path with a comma is not supported on the server')
        env = {k: os.environ[k] for k in CHILD_ENV if k in os.environ}
        cmd = [node, *flags, os.path.join(scripts, SCRIPTS[0]), harness, pyodide]
        try:
            proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        except OSError:
            # The binary did not start (missing, not executable): the Node message, as PHP's failed proc_open.
            return _error_result(OLD_NODE_ERROR)
        payload = json.dumps(request, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        try:
            stdout, stderr = proc.communicate(payload, timeout=killAfterS)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.communicate()
            return _error_result(f'code node timed out after {killAfterS}s (process killed)')
        code = proc.returncode
        out = stdout.decode('utf-8', errors='replace')
        err = stderr.decode('utf-8', errors='replace')
        try:
            result = json.loads(out)
        except ValueError:
            result = None
        if not isinstance(result, (dict, list)):
            # Node before 22.13 stops at the flags ("bad option: --permission") before the launcher runs.
            if 'bad option' in err:
                return _error_result(OLD_NODE_ERROR)
            # stderr always carries Node's SecurityWarning about --allow-worker: it is only read when there is no result.
            why = php_trim(err)
            if php_empty(why):
                why = php_trim(out)
            if php_empty(why):
                why = f'exit code {code}'
            return _error_result('code node runner failed: ' + why)
        return result
