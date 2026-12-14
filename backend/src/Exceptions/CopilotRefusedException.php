<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Exceptions;

/**
 * A call GitHub Copilot cannot serve (embeddings, live voice), refused for a
 * user who chose Copilot. The message is written for the user
 * (CopilotAccess::NO_EMBEDDINGS / NO_VOICE): show it as is.
 */
final class CopilotRefusedException extends \RuntimeException
{
}
