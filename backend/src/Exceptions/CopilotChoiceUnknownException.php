<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Exceptions;

/**
 * The user's GitHub Copilot choice could not be read (a database error). Fail
 * closed: the call is refused, never sent with provider keys. The message is
 * written for the user: show it as is. HTTP 503, code COPILOT_CHOICE_UNKNOWN.
 */
final class CopilotChoiceUnknownException extends \RuntimeException
{
    public const STATUS = 503;
    public const CODE = 'COPILOT_CHOICE_UNKNOWN';
    public const MESSAGE = "Couldn't read your AI-model choice (GitHub Copilot or provider keys). Try again in a moment.";

    public function __construct(?\Throwable $previous = null)
    {
        parent::__construct(self::MESSAGE, 0, $previous);
    }

    /** The controller result for this failure (index.php sends it as a 503 JSON body). */
    public function response(): array
    {
        return ['success' => false, 'error' => self::MESSAGE, 'code' => self::CODE, 'status_code' => self::STATUS];
    }
}
