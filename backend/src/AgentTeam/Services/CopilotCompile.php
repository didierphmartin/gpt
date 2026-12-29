<?php

declare(strict_types=1);

namespace AgentTeam\Services;

use PDO;
use Quantis\AIPortfolioAssistant\Exceptions\CopilotChoiceUnknownException;
use Quantis\AIPortfolioAssistant\Exceptions\CopilotRefusedException;
use Quantis\AIPortfolioAssistant\Services\CopilotAccess;
use Quantis\AIPortfolioAssistant\Services\RobotAccount;
use RuntimeException;

/**
 * A compile made while its user reaches the models through GitHub Copilot (spec 2026-12-13, "Compiled programs").
 * The analysis is rewritten once (apply()): every agent and playbook node uses provider `copilot` with its own
 * model, every dispatcher routes with its own model (`llm`), no decision provider is baked. The package then
 * carries a byte-identical copy of the app's bridge (copilot_bridge.py, as code_harness.py is copied), the SDK it
 * needs, and COPILOT_GITHUB_TOKEN instead of provider and router keys. `$analyzed['llm_access'] === 'copilot'` is
 * what every emitter and package checks. A program that needs embeddings is refused: Copilot has none.
 */
final class CopilotCompile
{
    public const MODE = 'copilot';

    /** The bridge's file name in a package. */
    public const BRIDGE_FILE = 'copilot_bridge.py';

    /** The variable the program's bridge signs in with (else the machine's GitHub login). */
    public const TOKEN_ENV = 'COPILOT_GITHUB_TOKEN';

    /** What the bridge imports: the Copilot SDK, its HTTP server, and certifi (python.org macOS builds have no CA roots). */
    public const REQUIREMENTS = ['microsoft-copilot-sdk', 'fastapi', 'uvicorn', 'certifi'];

    private const BRIDGE = __DIR__ . '/../../../../frontend/assets/py/copilot_bridge.py';

    /** Node types whose program needs embeddings (the ingestion store). */
    private const EMBEDDING_TYPES = ['vectorstore'];

    /**
     * The mode a compile of $workflowId by $callerId runs in: the mode of the user whose keys the package gets
     * (the robot for a robot-owned workflow, else the caller), 'copilot' when that user's calls go through
     * Copilot on this install, else 'keys'. Where Copilot is not offered: 'keys' without a database read.
     *
     * @throws CopilotChoiceUnknownException the choice could not be read: never compiled with keys by default
     */
    public static function mode(PDO $db, array $config, int $workflowId, int $callerId): string
    {
        if (!CopilotAccess::isAvailable($config)) {
            return 'keys';
        }
        try {
            $st = $db->prepare('SELECT user_id FROM agent_workflows WHERE id = ?');
            $st->execute([$workflowId]);
            $owner = $st->fetchColumn();
            $robot = RobotAccount::id($db);
        } catch (\PDOException $e) {
            error_log('[CopilotCompile] mode: the workflow owner could not be read: ' . $e->getMessage());
            throw new CopilotChoiceUnknownException($e);
        }
        $user = $owner !== false && $robot !== null && (int) $owner === $robot ? $robot : $callerId;
        return CopilotAccess::isRouted($db, $config, $user) ? self::MODE : 'keys';
    }

    public static function isCopilot(array $analyzed): bool
    {
        return ($analyzed['llm_access'] ?? null) === self::MODE;
    }

    /**
     * The analysis in Copilot mode. Reads both shapes: ADK/MAF/NOOA's (agents, playbooks, decisions) and
     * LangGraph's facts (agentData with its dispatchers' routing, playbookData). Stored models are kept.
     *
     * @throws CopilotRefusedException a node needs embeddings
     */
    public static function apply(array $analyzed): array
    {
        foreach ((array) ($analyzed['byId'] ?? []) as $id => $node) {
            $cfg = is_array($node['config'] ?? null) ? $node['config'] : [];
            if (in_array(WorkflowGraphAnalyzer::typeOf((array) $node), self::EMBEDDING_TYPES, true)
                || trim((string) ($cfg['embedding'] ?? '')) !== '') {
                $name = (string) (($cfg['agent_name'] ?? '') ?: ($cfg['name'] ?? '') ?: "node {$id}");
                throw new CopilotRefusedException("\"{$name}\" needs embeddings. " . CopilotAccess::NO_EMBEDDINGS);
            }
        }
        // The Copilot bridge cannot force an output schema: a node with one is refused, never run with it ignored.
        foreach (['agents', 'agentData'] as $key) {
            foreach ((array) ($analyzed[$key] ?? []) as $id => $ag) {
                if (is_array($ag['output_schema'] ?? null)) {
                    $name = (string) (($ag['name'] ?? '') ?: ($ag['display'] ?? '') ?: "node {$id}");
                    throw new CopilotRefusedException(\Quantis\AIPortfolioAssistant\Services\OutputSchema::copilotCompileRefusal($name));
                }
            }
        }
        $analyzed['llm_access'] = self::MODE;
        foreach (['agents', 'playbooks', 'agentData', 'playbookData'] as $key) {
            foreach (array_keys((array) ($analyzed[$key] ?? [])) as $id) {
                $analyzed[$key][$id]['provider'] = self::MODE;
            }
        }
        foreach (array_keys((array) ($analyzed['decisions'] ?? [])) as $id) {
            $analyzed['decisions'][$id]['routing_mode'] = 'llm';
            $analyzed['decisions'][$id]['decision'] = [];
        }
        foreach ((array) ($analyzed['agentData'] ?? []) as $id => $ad) {
            if (!empty($ad['dispatch'])) {
                $analyzed['agentData'][$id]['routing_mode'] = 'llm';
                $analyzed['agentData'][$id]['decision'] = [];
            }
        }
        return $analyzed;
    }

    /** copilot_bridge.py, byte for byte the app's frontend/assets/py/copilot_bridge.py. */
    public static function bridgeFile(): array
    {
        $code = file_get_contents(self::BRIDGE);
        if ($code === false) {
            throw new RuntimeException('copilot bridge not found (frontend/assets/py/copilot_bridge.py)');
        }
        return ['path' => self::BRIDGE_FILE, 'code' => $code];
    }
}
