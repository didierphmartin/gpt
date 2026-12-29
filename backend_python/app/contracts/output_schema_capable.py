class OutputSchemaCapable:
    """A provider that can force its answer into a JSON Schema (options['output_schema']).

    A node with an output schema runs only on such a provider; any other fails with
    output_schema.unsupported_message(). Twin of PHP Contracts\\OutputSchemaCapable.
    """
