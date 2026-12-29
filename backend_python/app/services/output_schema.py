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


def unsupported_message(provider_name: str) -> str:
    """Why a node with an output schema cannot run on this provider."""
    name = provider_name if provider_name.strip() else 'This provider'
    return (f"{name} can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, "
            "or remove its output schema.")
