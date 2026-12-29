<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Services\MAFGenerator;

/** A node's output schema in the compiled MAF program: every layout forces it, a node without one is unchanged. */
final class MafOutputSchemaTest extends TestCase
{
    private const SCHEMA = ['name' => 'answer', 'description' => 'The answer', 'strict' => true, 'schema' => [
        'type' => 'object', 'properties' => ['title' => ['type' => 'string']], 'required' => ['title'],
        'additionalProperties' => false]];

    /** start -> A -> B -> output; A has $schemaA, B none. */
    private static function analyzed(?array $schemaA, array $skillsA = [], string $provider = 'claude'): array
    {
        $agent = fn(string $name, ?array $schema, array $skills) => ['name' => $name, 'systemPrompt' => "You are {$name}.",
            'provider' => $provider, 'model' => 'm-1', 'temperature' => null, 'max_tokens' => null, 'tools' => [],
            'skill_content' => '', 'skills' => $skills, 'documents' => [], 'output_schema' => $schema];
        return [
            'workflow' => ['id' => 7, 'name' => 'Schema Flow'],
            'byId' => [
                '1' => ['id' => '1', 'type' => 'start', 'config' => []],
                '2' => ['id' => '2', 'type' => 'agent', 'config' => []],
                '3' => ['id' => '3', 'type' => 'agent', 'config' => []],
                '4' => ['id' => '4', 'type' => 'output', 'config' => []],
            ],
            'order' => ['1', '2', '3', '4'],
            'edges' => [['from' => '1', 'to' => '2'], ['from' => '2', 'to' => '3'], ['from' => '3', 'to' => '4']],
            'layers' => [['1'], ['2'], ['3'], ['4']],
            'parents' => ['2' => ['1'], '3' => ['2'], '4' => ['3']],
            'startNodeId' => '1',
            'agents' => ['2' => $agent('A', $schemaA, $skillsA), '3' => $agent('B', null, [])],
            'usedCatalog' => [], 'usedServers' => [],
            'startPrompt' => 'Go', 'startDocuments' => [],
            'outputStorageEnabled' => false, 'outputFolder' => null,
        ];
    }

    /** The program without its generation timestamp (two compiles can straddle a second). */
    private static function stable(string $code): string
    {
        return (string) preg_replace('/Generated: .*\n/', '', $code);
    }

    public function testANodeWithoutASchemaCompilesAsBefore(): void
    {
        $a = self::analyzed(null);
        $without = self::analyzed(null);
        foreach ($without['agents'] as &$ag) {
            unset($ag['output_schema']);   // the analysis before schemas reached the compilers
        }
        unset($ag);
        $code = MAFGenerator::emitMaf($a);
        self::assertSame(self::stable(MAFGenerator::emitMaf($without)), self::stable($code));
        self::assertStringNotContainsString('output_schema', $code);
        self::assertStringNotContainsString('OutputSchemas', $code);
        self::assertStringContainsString("        text = (await agent.run(self._framed_input())).text or \"\"\n"
            . "        # Mandatory post-steps: every skill bound to this node in the editor.\n"
            . "        for _skill in ad.get(\"skills\", []):\n", $code);
    }

    public function testTheSchemaReachesTheNodeAndItsTurn(): void
    {
        $code = MAFGenerator::emitMaf(self::analyzed(self::SCHEMA));
        self::assertStringContainsString('class OutputSchemas:', $code);
        self::assertStringContainsString('return {"response_format": {"type": "json_schema", "json_schema": {', $code);
        self::assertStringContainsString('return json.dumps(value, ensure_ascii=False)', $code);
        // Only A carries it, verbatim.
        self::assertStringContainsString('"thinking": None, "output_schema": {"name":"answer","description":"The answer",'
            . '"strict":True,"schema":{"type":"object","properties":{"title":{"type":"string"}},"required":["title"],'
            . '"additionalProperties":False}}},', $code);
        self::assertSame(1, substr_count($code, '"output_schema": {'));
        self::assertStringContainsString("        if _schema and not _skills:\n"
            . "            text = OutputSchemas.answer(name, await agent.run(self._framed_input(),\n"
            . "                                                               options=OutputSchemas.run_options(_schema)))\n", $code);
        self::assertSame(0, MafParityTest::pyCompile($code)[0]);
    }

    public function testWithSkillsTheLastStepIsShaped(): void
    {
        $code = MAFGenerator::emitMaf(self::analyzed(self::SCHEMA, [['dir' => '', 'inline' => 'Shorten it.']]));
        self::assertStringContainsString('output_schema=_schema if _i == len(_skills) - 1 else None,', $code);
        self::assertStringContainsString("thinking=None,\n                       output_schema=None, node_name=\"\"):\n", $code);
        self::assertStringContainsString("            if output_schema:\n"
            . "                return OutputSchemas.answer(node_name, await agent.run(\n"
            . "                    material_msg, options=OutputSchemas.run_options(output_schema)))\n", $code);
        self::assertSame(0, MafParityTest::pyCompile($code)[0]);
    }

    /** A last script step carries the schema on its one turn; a file its script declares stays the output. */
    public function testALastScriptSkillStepCarriesTheSchema(): void
    {
        $code = MAFGenerator::emitMaf(self::analyzed(self::SCHEMA, [['dir' => '', 'inline' => 'x'], ['dir' => 'pdf-report']]));
        self::assertStringContainsString('doc = "NEED-SCRIPTS" if output_schema else (await author.run(material_msg)).text or ""', $code);
        self::assertStringContainsString('_reply = await full.run(material_msg, **({"options": OutputSchemas.run_options(output_schema)}', $code);
        $declared = strpos($code, "                return produced[-1]\n            if output_schema:\n"
            . "                # No file declared: the step's answer, the JSON its output schema asks for, is the output.\n"
            . "                return OutputSchemas.answer(node_name, _reply)\n");
        self::assertNotFalse($declared, 'the declared file is checked before the JSON answer');
        self::assertSame(0, MafParityTest::pyCompile($code)[0]);
    }

    public function testAProviderThatCannotForceItIsRefused(): void
    {
        $this->expectExceptionMessage('Node "A": GitHub Copilot can\'t apply an output schema.');
        MAFGenerator::emitMaf(self::analyzed(self::SCHEMA, [], 'copilot'));
    }

    public function testADispatcherIgnoresItsSchema(): void
    {
        $a = self::analyzed(self::SCHEMA);
        $a['byId']['2']['config'] = ['agent_type' => 'dispatcher'];
        $code = MAFGenerator::emitMaf($a);
        self::assertStringNotContainsString('output_schema', $code);
        self::assertStringNotContainsString('OutputSchemas', $code);
    }

    public function testModularPackage(): void
    {
        $a = self::analyzed(self::SCHEMA) + ['package' => true];
        [$workflow, $common, $nodes] = MAFGenerator::packageFiles($a);
        $files = array_column($nodes, 'code', 'path');
        self::assertStringContainsString('"output_schema": {"name":"answer"', $files['agents/a.py']);
        self::assertStringNotContainsString('output_schema', $files['agents/b.py']);
        self::assertStringContainsString('class OutputSchemas:', $common);
        self::assertStringContainsString('options=OutputSchemas.run_options(_schema)', $common);
        self::assertSame(0, MafParityTest::pyCompile($common)[0]);
    }

    public function testA2AShapesOnlyTheSchemaNodesServer(): void
    {
        $files = array_column(MAFGenerator::a2aPackage(self::analyzed(self::SCHEMA))['files'], 'code', 'path');
        self::assertStringContainsString('schema: dict | None = None) -> str:', $files['servers/2_a.py']);
        self::assertStringContainsString("output_schema=schema if i == len(skills) - 1 else None,", $files['servers/2_a.py']);
        self::assertStringNotContainsString('schema', $files['servers/3_b.py']);
        self::assertStringContainsString('class OutputSchemas:', $files['common.py']);
        self::assertSame(0, MafParityTest::pyCompile($files['servers/2_a.py'])[0]);
        // Without a schema, every server is the plain one.
        $plain = array_column(MAFGenerator::a2aPackage(self::analyzed(null))['files'], 'code', 'path');
        self::assertStringNotContainsString('OutputSchemas', $plain['servers/2_a.py'] . $plain['common.py']);
    }
}
