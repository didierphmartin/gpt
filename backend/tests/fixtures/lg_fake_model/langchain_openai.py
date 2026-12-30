"""Stand-in for langchain_openai on a compiled program's PYTHONPATH (every form, A2A agent processes
included): a chat model that answers from the node's instructions, by the rules LangGraphWorkflowNodeTest
gives the server runner's stubbed agents. Each turn is appended to the file FAKE_CALLS names."""
import json, os, re

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult


class ChatOpenAI(BaseChatModel):
    model: str = "fake"
    temperature: float = 0.0
    max_tokens: int = 0
    tool_names: list = []

    @property
    def _llm_type(self) -> str:
        return "fake"

    def bind_tools(self, tools, **kwargs):
        names = [getattr(t, "name", None) or (t.get("function") or t).get("name") for t in tools]
        return self.model_copy(update={"tool_names": names})

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        system = next((m.content for m in messages if m.type == "system"), "")
        human = next((m.content for m in messages if m.type == "human"), "")
        name = re.search(r"NAME=(\w+)", system).group(1)
        if os.environ.get("FAKE_CALLS"):
            with open(os.environ["FAKE_CALLS"], "a", encoding="utf-8") as fh:
                fh.write(json.dumps({"name": name, "system": system, "input": human}) + "\n")
        route = re.search(r"ROUTE:(\w+)", system)
        if route and "route_to" in self.tool_names:
            msg = AIMessage(content="", tool_calls=[{"name": "route_to", "args": {"target": route.group(1), "notes": ""}, "id": "r1"}])
        elif "STOPNOW" in system:
            msg = AIMessage(content="Looked.\nSTOP: no data")
        else:
            asked = re.search(r"Q=(.*?)=Q", system, re.S)
            msg = AIMessage(content=name + "{" + (asked.group(1) if asked else "") + "}")
        return ChatResult(generations=[ChatGeneration(message=msg)])
