<?php
/**
 * Differential oracle for the output-schema emitters: ADK / MAF / NOOA compile an ANALYSIS given as JSON (no
 * database, no analyzer DB step), as the PHP *OutputSchemaTest.php tests do.
 *
 *   php php_emit_analyzed.php <cases.json>
 *
 * cases.json: {"<case>": {"target": "adk|maf|nooa", "analyzed": {...}, "graph": {...}?}}. With "graph", the
 * analysis is WorkflowGraphAnalyzer::analyzeGraph(graph) merged with "analyzed" (AdkOutputSchemaTest's shape).
 * Prints {"<case>": {"single": code, "package": [workflow.py, common.py, files], "a2a": files} | {"error": msg}}.
 */
declare(strict_types=1);

require __DIR__ . '/php_compile_lib.php';

use AgentTeam\Services\ADKGenerator;
use AgentTeam\Services\MAFGenerator;
use AgentTeam\Services\NOOAGenerator;
use AgentTeam\Services\WorkflowGraphAnalyzer;

$cases = json_decode(file_get_contents($argv[1]), true, 512, JSON_THROW_ON_ERROR);
$out = [];
foreach ($cases as $name => $case) {
    $class = ['adk' => ADKGenerator::class, 'maf' => MAFGenerator::class, 'nooa' => NOOAGenerator::class][$case['target']];
    $a = isset($case['graph']) ? array_merge(WorkflowGraphAnalyzer::analyzeGraph($case['graph']), $case['analyzed']) : $case['analyzed'];
    $emit = ['adk' => 'emitAdk', 'maf' => 'emitMaf', 'nooa' => 'emitNooa'][$case['target']];
    $r = [];
    foreach (['single', 'package', 'a2a'] as $mode) {
        try {
            $r[$mode] = match ($mode) {
                'single' => $class::$emit($a),
                'package' => $class::packageFiles($a + ['package' => true]),
                'a2a' => $class::a2aPackage($a, [], __DIR__ . '/skills')['files'],   // the fixture skills, as php_compile.php
            };
        } catch (Throwable $e) {
            $r[$mode] = ['error' => $e->getMessage()];
        }
    }
    $out[$name] = $r;
}
echo json_encode($out, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR);
