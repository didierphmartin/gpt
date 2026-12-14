"""Port of Exceptions/CopilotRefusedException.php."""


class CopilotRefusedException(RuntimeError):
    """
    A call GitHub Copilot cannot serve (embeddings, live voice), refused for a
    user who chose Copilot. The message is written for the user
    (CopilotAccess.NO_EMBEDDINGS / NO_VOICE): show it as is.
    """

    pass
