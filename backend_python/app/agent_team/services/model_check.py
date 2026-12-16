"""Port of AgentTeam/Services/ModelCheck.php.

Models checked before a run (spec docs/superpowers/specs/2026-12-15-model-preflight-design.md): the server twin of
frontend/assets/js/model-check.js, same rules and texts. Every text names the model and the provider it comes from.
Nothing is replaced: problems refuse the run (GraphWorkflowRunner).

An agent is {name, provider, model (None = the default), agent_type, routing_mode}, resolved as the run resolves it;
the providers are the /providers list (ProviderController.providers), None when unreadable.
"""
from __future__ import annotations

from app.support.phpcompat import php_empty


class ModelCheck:
    COPILOT = 'copilot'
    COPILOT_OFF = "GitHub Copilot isn't connected. Connect it in Settings → AI models."
    NONE = 'No AI model is connected. Add a provider key or connect GitHub Copilot in Settings → AI models.'

    @staticmethod
    def problems(agents: list, providers: list | None) -> list:
        if providers is None:
            return []
        copilot = None
        for p in providers:
            if isinstance(p, dict) and p.get('name') == ModelCheck.COPILOT:
                copilot = p
                break
        onCopilot = copilot is not None
        checked = [a for a in agents if ModelCheck._usesLlm(a, onCopilot)]
        if onCopilot:
            offline = php_empty(copilot.get('available'))
        else:
            offline = not any(isinstance(p, dict) and not php_empty(p.get('available')) for p in providers)
        out = []
        if offline:
            out.append({'name': None, 'kind': 'copilot-off' if onCopilot else 'none', 'provider': None, 'model': None})
            for a in checked:
                out.append(ModelCheck._problem(a, 'needs'))
            return out
        for a in checked:
            model = ModelCheck._model(a)
            if onCopilot:
                supported = copilot.get('supported_models')
                if model is not None and model not in (supported if isinstance(supported, list) else []):
                    out.append(ModelCheck._problem(a, 'model'))
                continue
            # Listed but not available. A provider absent from the list is not refused: the role package may hide
            # one that chat still runs.
            for p in providers:
                if isinstance(p, dict) and p.get('name') == ModelCheck._provider(a) and php_empty(p.get('available')):
                    out.append(ModelCheck._problem(a, 'provider'))
        return out

    @staticmethod
    def line(p: dict) -> str:
        what = f'model "{p["model"]}"' if p['model'] is not None else 'the default model'
        match p['kind']:
            case 'copilot-off':
                return ModelCheck.COPILOT_OFF
            case 'none':
                return ModelCheck.NONE
            case 'needs':
                return f"{p['name']}: needs {what} from {p['provider']}."
            case 'model':
                return f"{p['name']}: {what} from {p['provider']} is not in your GitHub Copilot plan."
            case 'provider':
                return (f"{p['name']}: {what} from {p['provider']}: {p['provider']} is not connected. "
                        "Add its key in Settings → AI models, or choose another provider.")
            case _:
                return ''

    @staticmethod
    def refusal(problems: list) -> str:
        if not problems:
            return ''
        return "\n".join(["This workflow can't run yet:"] + ['- ' + ModelCheck.line(p) for p in problems])

    @staticmethod
    def _usesLlm(a: dict, onCopilot: bool) -> bool:
        """Whether the run calls this agent's LLM. On Copilot every dispatcher routes with its model (no decision
        models); on keys one with a decision routing mode, or none set (the first decision provider the plan allows),
        may not."""
        if (a.get('agent_type') or '') != 'dispatcher' or onCopilot:
            return True
        return a.get('routing_mode') == 'llm'

    @staticmethod
    def _provider(a: dict) -> str:
        p = '' if a.get('provider') is None else str(a.get('provider'))
        return p if p != '' else 'openai'

    @staticmethod
    def _model(a: dict) -> str | None:
        m = a.get('model')
        return m if isinstance(m, str) and m != '' else None

    @staticmethod
    def _problem(a: dict, kind: str) -> dict:
        return {'name': '' if a.get('name') is None else str(a.get('name')), 'kind': kind,
                'provider': ModelCheck._provider(a), 'model': ModelCheck._model(a)}
