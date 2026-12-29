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
