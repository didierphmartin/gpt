<?php

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

/**
 * Runs an emitted model factory (system python3, every client class recorded by a stand-in) with COPILOT_BASE_URL
 * empty, then set (review M1): empty, the Copilot arm raises before any client is built (without a base the client
 * would call OpenAI's own endpoint); set, it builds one client on the bridge.
 */
final class CopilotFactoryProbe
{
    /** The top-level block of $code that starts with the line $head (a def or a class), up to the next top-level line. */
    public static function topLevel(string $code, string $head): string
    {
        $from = strpos($code, "\n" . $head);
        if ($from === false) {
            throw new \RuntimeException("no top-level {$head}");
        }
        $rest = substr($code, $from + 1);
        if (preg_match('/\n(?=[^\s#])/', $rest, $m, PREG_OFFSET_CAPTURE, strlen($head))) {
            $rest = substr($rest, 0, $m[0][1]);
        }
        return $rest . "\n";
    }

    /**
     * Runs $block, then $call (a Python expression) with COPILOT_BASE_URL empty and set.
     * @return array{empty: string, emptyCalls: array, set: string, setCalls: array}
     */
    public static function run(string $block, string $call): array
    {
        $probe = "import json, os, sys, types\nCALLS = []\n"
            . "class _Rec:\n    def __init__(self, *a, **kw):\n        CALLS.append(kw)\n"
            . "_m = types.ModuleType('langchain_openai'); _m.ChatOpenAI = _Rec; sys.modules['langchain_openai'] = _m\n"
            . "LiteLlm = _Rec; ReasoningRoundTripClient = _Rec; AnthropicClient = _Rec\nMODEL_NAME_OVERRIDE = ''\n"
            . $block . "\n"
            . "def attempt():\n    try:\n        {$call}\n        return 'built'\n    except RuntimeError as e:\n        return 'ERROR ' + str(e)\n"
            . "os.environ['COPILOT_BASE_URL'] = ''\nprint(attempt())\nprint(json.dumps(CALLS))\n"
            . "os.environ['COPILOT_BASE_URL'] = 'http://127.0.0.1:9/v1'\nprint(attempt())\nprint(json.dumps(CALLS))\n";
        $f = tempnam(sys_get_temp_dir(), 'copilot_probe_');
        file_put_contents($f, $probe);
        exec('python3 ' . escapeshellarg($f) . ' 2>&1', $out, $rc);
        unlink($f);
        if ($rc !== 0 || count($out) !== 4) {
            throw new \RuntimeException("probe failed ({$rc}):\n" . implode("\n", $out));
        }
        return ['empty' => $out[0], 'emptyCalls' => json_decode($out[1], true),
            'set' => $out[2], 'setCalls' => json_decode($out[3], true)];
    }
}
