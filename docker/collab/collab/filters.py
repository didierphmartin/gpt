"""What a guest may call, and what it sees (spec §6.3, §12.4). Pure functions.

Every API path not matched by `route()` is refused. `{id}` is always the
invite's workflow. Responses are JSON-filtered before they reach the guest;
the same node-data mask is applied to ops the room sends to guests, so a
host's edit never carries a stored secret to a guest's screen.
"""
import re

SENTINEL = "••••"
# The export's rule for secret-looking connection fields (workflow-package.js SECRET_FIELD_RE).
SECRET_FIELD_RE = re.compile(r"key|secret|token|password|passwd|credential|dsn|connection|connection_string|conn_str"
                             r"|connstr|auth|bearer|private", re.I)
OWNER_KEYS = {"owner_id", "owner_name", "user_id"}


def mask_node_data(data):
    """A copy of node data with connection secrets replaced and document paths removed."""
    if isinstance(data, list):
        return [mask_node_data(v) for v in data]
    if not isinstance(data, dict):
        return data
    out = {}
    for k, v in data.items():
        if k == "connection" and isinstance(v, dict):
            out[k] = {ck: (SENTINEL if SECRET_FIELD_RE.search(ck) and isinstance(cv, str) and cv != "" else mask_node_data(cv))
                      for ck, cv in v.items()}
        elif k == "documents" and isinstance(v, list):
            out[k] = [{dk: dv for dk, dv in d.items() if dk not in ("path", "fullPath")} if isinstance(d, dict) else d
                      for d in v]
        else:
            out[k] = mask_node_data(v)
    return out


# Workflow fields a guest neither sees nor sets: a folder on the host's disk.
HOST_ONLY_META = {"outputFolder"}


def mask_ops(ops: list) -> list:
    """Ops as a guest receives them."""
    out = []
    for op in ops:
        if isinstance(op, dict) and op.get("op") in ("node.add", "node.update") and "data" in op:
            op = {**op, "data": mask_node_data(op["data"])}
        elif isinstance(op, dict) and op.get("op") == "meta.update" and isinstance(op.get("fields"), dict):
            fields = {k: v for k, v in op["fields"].items() if k not in HOST_ONLY_META}
            if not fields:
                continue
            op = {**op, "fields": fields}
        out.append(op)
    return out


def guest_ops(ops: list) -> list:
    """Ops a guest sent, without the fields it may not set."""
    out = []
    for op in ops:
        if op.get("op") == "meta.update" and isinstance(op.get("fields"), dict):
            fields = {k: v for k, v in op["fields"].items() if k not in HOST_ONLY_META}
            if not fields:
                continue
            op = {**op, "fields": fields}
        out.append(op)
    return out


def strip_keys(obj, keys: set):
    if isinstance(obj, list):
        return [strip_keys(v, keys) for v in obj]
    if isinstance(obj, dict):
        return {k: strip_keys(v, keys) for k, v in obj.items() if k not in keys}
    return obj


def replace_key(obj, key: str, value):
    if isinstance(obj, list):
        return [replace_key(v, key, value) for v in obj]
    if isinstance(obj, dict):
        return {k: (value if k == key and v else replace_key(v, key, value)) for k, v in obj.items()}
    return obj


def guest_workflow(body, workflow_id: int):
    """GET /workflows/{id} as a guest sees it."""
    if not isinstance(body, dict):
        return body
    data = body.get("data")
    if isinstance(data, dict):
        data = {k: v for k, v in data.items() if k not in ("output_folder", "user_id", "workspace_id")}
        graph = data.get("graph")
        if isinstance(graph, dict) and isinstance(graph.get("nodes"), list):
            data["graph"] = {**graph, "nodes": [{**n, "config": mask_node_data(n.get("config"))} if isinstance(n, dict) else n
                                                for n in graph["nodes"]]}
        data = mask_node_data(data) if "documents" in data else data
        body = {**body, "data": data}
    return body


def only_this_workflow(body, workflow_id: int):
    """GET /workflows/active: the host's active workflow, only if it is this one."""
    if isinstance(body, dict) and isinstance(body.get("data"), dict):
        wf = body["data"].get("workflow_id", body["data"].get("id"))
        if str(wf) != str(workflow_id):
            return {**body, "data": None}
    return body


# (method, compiled path, filter name). Paths are relative to /api/v1.
_W = r"(?P<wf>\d+)"
RULES = [
    ("GET", rf"/workflows/{_W}", "workflow"),
    ("GET", rf"/workflows/{_W}/schedules", None),
    ("GET", rf"/workflows/{_W}/active", None),
    ("GET", r"/workflows/active", "active"),
    ("GET", rf"/workflows/{_W}/live", "stream"),
    ("GET", rf"/workflows/{_W}/executions", None),
    ("GET", r"/workflows/runs/(?P<run>[a-f0-9]{32})/events", "run-stream"),
    ("GET", r"/agents", "owners"),
    ("GET", r"/teams", "owners"),
    ("GET", r"/tools", None),
    ("GET", r"/workflow-schemas", None),
    ("GET", r"/models/catalog", None),
    ("GET", r"/providers", None),
    ("GET", r"/playbooks", None),
    ("GET", r"/code-components", None),
    ("GET", r"/robot", None),
    ("GET", r"/skills", "owners"),
    ("GET", r"/skills/store", "owners"),
    ("GET", r"/me/mcp-servers", "mcp-servers"),
    ("GET", r"/mcp/servers/all-tools", "all-tools"),
    ("POST", r"/mcp/proxy", "mcp-proxy"),
    ("GET", r"/dispatch/providers", "dispatch"),
]
RULES = [(m, re.compile("^" + p + "$"), f) for m, p, f in RULES]


def route(method: str, path: str, workflow_id: int):
    """(filter name, match) if a guest may make this call, else None."""
    for m, rx, f in RULES:
        if m != method:
            continue
        hit = rx.match(path)
        if hit is None:
            continue
        if "wf" in hit.groupdict() and int(hit.group("wf")) != int(workflow_id):
            return None
        return f, hit
    return None


def request_body(kind: str, body):
    """The request body to forward, or None to refuse."""
    if kind != "mcp-proxy":
        return body
    if not isinstance(body, dict) or body.get("method") != "tools/list" or not body.get("server_id"):
        return None
    return {k: v for k, v in body.items() if k != "server_url"}


def response_body(kind: str | None, body, workflow_id: int):
    if kind == "workflow":
        return guest_workflow(body, workflow_id)
    if kind == "active":
        return only_this_workflow(body, workflow_id)
    if kind == "owners":
        return strip_keys(body, OWNER_KEYS)
    if kind == "mcp-servers":
        return replace_key(body, "url", "(host)")
    if kind == "all-tools":
        return strip_keys(body, {"server_url", "server_user_id"})
    if kind == "dispatch":
        return strip_keys(body, {"default_url", "key_env", "url_env", "legacy_env"})
    return body
