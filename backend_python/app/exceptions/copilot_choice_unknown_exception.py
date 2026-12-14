"""Port of Exceptions/CopilotChoiceUnknownException.php."""


class CopilotChoiceUnknownException(RuntimeError):
    """
    The user's GitHub Copilot choice could not be read (a database error). Fail
    closed: the call is refused, never sent with provider keys. The message is
    written for the user: show it as is. HTTP 503, code COPILOT_CHOICE_UNKNOWN.
    """

    STATUS = 503
    CODE = 'COPILOT_CHOICE_UNKNOWN'
    MESSAGE = "Couldn't read your AI-model choice (GitHub Copilot or provider keys). Try again in a moment."

    def __init__(self, previous: BaseException | None = None):
        super().__init__(self.MESSAGE)
        self.previous = previous

    def response(self) -> dict:
        """The controller result for this failure (main.py sends it as a 503 JSON body)."""
        return {'success': False, 'error': self.MESSAGE, 'code': self.CODE, 'status_code': self.STATUS}
