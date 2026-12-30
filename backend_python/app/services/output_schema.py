"""A node's output schema, as every run reads it (twin of PHP Services\\OutputSchema)."""
from app.contracts.output_schema_capable import OutputSchemaCapable


def normalize(inline) -> dict | None:
    """The schema a node holds inline, as {name, description, strict, schema}; None when it has none.

    Takes {name, schema} (the editor's builder) or a bare JSON Schema (top-level type / properties)."""
    if not isinstance(inline, dict) or not inline:
        return None
    if isinstance(inline.get('schema'), dict):
        return {
            'name': str(inline.get('name') or 'output'),
            'description': str(inline.get('description') or ''),
            'strict': bool(inline.get('strict', True) if inline.get('strict') is not None else True),
            'schema': inline['schema'],
        }
    if 'type' in inline or 'properties' in inline:
        return {'name': 'output', 'description': '', 'strict': True, 'schema': inline}
    return None


def supported_by(provider) -> bool:
    return isinstance(provider, OutputSchemaCapable)


_LABELS = {
    'claude': 'Claude', 'anthropic': 'Claude', 'openai': 'OpenAI', 'gemini': 'Gemini', 'google': 'Gemini',
    'deepseek': 'DeepSeek', 'grok': 'Grok', 'kimi': 'Kimi', 'glm': 'GLM', 'copilot': 'GitHub Copilot',
}


def label(provider: str) -> str:
    """A provider key as people read it (claude -> Claude, openai -> OpenAI); any other name keeps its spelling, capitalised."""
    key = (provider or '').strip().lower()
    name = (provider or '').strip()
    return _LABELS.get(key, name[:1].upper() + name[1:])


def unsupported_message(provider_name: str) -> str:
    """Why a node with an output schema cannot run on this provider."""
    name = label(provider_name) if provider_name.strip() else 'This provider'
    return (f"{name} can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, "
            "or remove its output schema.")


def refusal(requested: str, provider) -> str:
    """The refusal for a run: with GitHub Copilot chosen every provider is routed to it, so the message names Copilot."""
    try:
        answering = str(provider.getName()).lower()
    except Exception:
        answering = ''
    if answering == 'copilot' and (requested or '').strip().lower() != 'copilot':
        return (f"{label(requested)} runs through GitHub Copilot here, which can't apply an output schema. "
                "Remove the node's output schema, or use your own Claude, OpenAI or Gemini key instead of Copilot.")
    return unsupported_message(requested)


FINISH_PROMPT = ('Give the answer below as JSON that follows the required output schema. '
                 'Keep its content; add nothing and leave nothing out.')


def is_json(text) -> bool:
    """The node's answer is already JSON (an object or a list), as a forced schema returns it."""
    t = str(text or '').strip()
    if not t or t[0] not in '{[':
        return False
    try:
        import json
        json.loads(t)
        return True
    except ValueError:
        return False


def finish(provider, response: dict, schema: dict, base_options: dict | None = None) -> dict:
    """A reply that ended in prose although the node has a schema: one more turn, without tools, gives that
    answer in the schema (twin of PHP OutputSchema::finish). Raises when there is still no JSON."""
    if response.get('pending_client_tool_call') or is_json(response.get('text')):
        return response
    base = base_options or {}
    options = {'system_prompt': FINISH_PROMPT, 'tools': [], 'output_schema': schema, 'memory': False}
    for k in ('provider', 'user_id', 'max_tokens', 'temperature'):
        if k in base:
            options[k] = base[k]
    done = provider.chat(str(response.get('text') or ''), [], options) or {}
    text = str(done.get('text') or '')
    if not is_json(text):
        raise RuntimeError(f"The model did not give its answer in the node's output schema \"{schema.get('name') or 'output'}\".")
    response = dict(response)
    response['text'] = text
    usage = dict(response.get('usage') or {})
    for k in ('input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens'):
        v = (done.get('usage') or {}).get(k)
        if isinstance(v, (int, float)):
            usage[k] = int(usage.get(k) or 0) + int(v)
    response['usage'] = usage
    return response


# ---------------------------------------------------------------------------
# The compilers' side (twin of OutputSchema::supportedByKey / ofNode / refuseUnsupported / copilotCompileRefusal)
# ---------------------------------------------------------------------------

# Keywords whose value is a JSON object of names, each mapped to a sub-schema.
_NAME_MAPS = ('properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas')
# Keywords whose value is one sub-schema (an empty one, {}, means "anything").
_SUB_SCHEMAS = ('items', 'additionalProperties', 'additionalItems', 'not', 'if', 'then', 'else',
                'contains', 'propertyNames', 'unevaluatedProperties', 'unevaluatedItems')


def _objects(value):
    """A schema as the compilers emit it: every JSON object stays a JSON object (compiler_php.PhpObj; a plain
    empty dict there encodes as PHP's []), and an empty list where PHP's OutputSchema::objects() restores {} (a
    name map or a sub-schema, e.g. from a saved schema that went through php_array) is {} too."""
    from app.agent_team.services.compiler_php import PhpObj
    if isinstance(value, list):
        return [_objects(v) for v in value]
    if not isinstance(value, dict):
        return value
    out = PhpObj()
    for k, v in value.items():
        if v == [] and (k in _NAME_MAPS or k in _SUB_SCHEMAS):
            out[k] = PhpObj()
        else:
            out[k] = _objects(v)
    return out


def supported_by_key(provider: str) -> bool:
    """By provider key (the agent form's provider), for compilers that hold no provider instance."""
    from app.providers.provider_request_factory import ProviderRequestFactory
    cls = ProviderRequestFactory._providerClasses.get(str(provider or '').strip().lower())
    return cls is not None and issubclass(cls, OutputSchemaCapable)


def of_node(config: dict, db=None, user_id: int | None = None, node_name: str = 'node') -> dict | None:
    """A node's schema for a compiler: its inline schema, else the saved one it names (output_schema_id, the
    user's own). None for a dispatcher, whose answer is its route. The schema's objects are compiler_php.PhpObj,
    so the emitted literal is PHP's byte for byte."""
    config = config if isinstance(config, dict) else {}
    if str(config.get('agent_type') or '') == 'dispatcher':
        return None   # a dispatcher's answer is its route: its schema is never applied
    found = normalize(config.get('output_schema'))
    if found is None and config.get('output_schema_id') and db is not None:
        from app.agent_team.services.workflow_schema_repository import WorkflowSchemaRepository
        from app.support.phpcompat import php_intval
        schema = WorkflowSchemaRepository(db).findById(php_intval(config['output_schema_id']))
        if schema and (user_id is None or schema.getUserId() == user_id):
            found = normalize(schema.toOutputSchema())
        else:
            raise RuntimeError(missing_saved_message(node_name, config['output_schema_id']))
    if found is None:
        return None
    return {**found, 'schema': _objects(found['schema'])}


def missing_saved_message(node_name: str, id_) -> str:
    """Why a compile stops on a node naming a saved output schema that is not found among the user's."""
    from app.support.phpcompat import php_strval
    return (f'Node "{node_name}": saved output schema #{php_strval(id_)} was not found among your schemas. '
            "Pick another one in the node's form, or remove it.")


def refuse_unsupported(schema: dict | None, provider: str, node_name: str) -> None:
    """A compile refuses a node with an output schema on a provider that cannot force it, as a run fails it."""
    if schema is not None and not supported_by_key(provider):
        raise RuntimeError(f'Node "{node_name}": ' + unsupported_message(provider))


def copilot_compile_refusal(node_name: str) -> str:
    """A compile in GitHub Copilot mode refuses a node with an output schema: the bridge cannot apply it."""
    return (f'Node "{node_name}" has an output schema, but this program would run through GitHub Copilot, '
            "which can't apply one. Remove the node's output schema, or compile with your own Claude, OpenAI or "
            "Gemini key instead of Copilot.")
