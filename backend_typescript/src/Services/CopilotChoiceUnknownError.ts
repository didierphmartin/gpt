/**
 * The user's GitHub Copilot choice could not be read (a database error). Fail closed: the call is refused,
 * never sent with provider keys. Mirrors backend/src/Exceptions/CopilotChoiceUnknownException.php
 * (Support/Http.ts answers it with a 503).
 */
export class CopilotChoiceUnknownError extends Error {
  static readonly STATUS = 503;
  static readonly CODE = 'COPILOT_CHOICE_UNKNOWN';
  static readonly MESSAGE = "Couldn't read your AI-model choice (GitHub Copilot or provider keys). Try again in a moment.";

  constructor(readonly cause?: unknown) {
    super(CopilotChoiceUnknownError.MESSAGE);
  }

  /** The controller result for this failure (PHP response()). */
  response(): { success: false; error: string; code: string; status_code: number } {
    return { success: false, error: CopilotChoiceUnknownError.MESSAGE, code: CopilotChoiceUnknownError.CODE, status_code: CopilotChoiceUnknownError.STATUS };
  }
}
