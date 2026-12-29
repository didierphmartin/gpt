<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Contracts;

/**
 * A provider that can force its answer into a JSON Schema (options['output_schema']).
 * A node with an output schema runs only on such a provider; any other fails with OutputSchema::unsupportedMessage().
 */
interface OutputSchemaCapable
{
}
