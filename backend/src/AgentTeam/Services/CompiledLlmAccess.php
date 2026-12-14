<?php

declare(strict_types=1);

namespace AgentTeam\Services;

/**
 * How a compiled program reaches the models, set by the caller before generate*(): 'keys' (the providers' API
 * keys, the default) or 'copilot' (CopilotCompile::mode(): the user whose keys the compile writes chose GitHub
 * Copilot). Each generator passes its analysis through withLlmAccessApplied() right after analysing.
 */
trait CompiledLlmAccess
{
    private string $llmAccess = 'keys';

    public function withLlmAccess(string $mode): static
    {
        $this->llmAccess = $mode;
        return $this;
    }

    /** The analysis in this compile's mode: CopilotCompile::apply() in Copilot mode, else unchanged. */
    private function withLlmAccessApplied(array $analyzed): array
    {
        return $this->llmAccess === CopilotCompile::MODE ? CopilotCompile::apply($analyzed) : $analyzed;
    }
}
