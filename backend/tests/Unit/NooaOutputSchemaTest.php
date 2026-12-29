<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Services\NOOAGenerator;

/** A node's output schema in the compiled NOOA program: the generation method's return type, in every layout. */
final class NooaOutputSchemaTest extends TestCase
{
    private const SPEC = ['name' => 'verdict', 'description' => 'A {graded} verdict', 'strict' => true, 'schema' => [
        'type' => 'object', 'additionalProperties' => false, 'required' => ['grade', 'extra'],
        'properties' => ['grade' => ['type' => 'integer', 'maximum' => 5],
                         'extra' => ['type' => 'object', 'properties' => []]]]];

    /** start -> (A || B) -> C -> output; C has the schema (and, with $skills, two skills). */
    private static function diamond(bool $skills = false, bool $schema = true): array
    {
        $ag = fn(string $n, string $p) => ['name' => $n, 'systemPrompt' => $n, 'provider' => $p, 'model' => 'm',
            'temperature' => null, 'max_tokens' => null, 'tools' => [], 'skill_content' => '', 'skills' => [],
            'documents' => []];
        $a = [
            'workflow' => ['id' => 9, 'name' => 'Diamond'],
            'byId' => ['1' => ['id' => '1', 'type' => 'start', 'config' => []],
                       '2' => ['id' => '2', 'type' => 'agent', 'config' => []],
                       '3' => ['id' => '3', 'type' => 'agent', 'config' => []],
                       '4' => ['id' => '4', 'type' => 'agent', 'config' => []],
                       '5' => ['id' => '5', 'type' => 'output', 'config' => []]],
            'order' => ['1', '2', '3', '4', '5'],
            'layers' => [['1'], ['2', '3'], ['4'], ['5']],
            'parents' => ['2' => ['1'], '3' => ['1'], '4' => ['2', '3'], '5' => ['4']],
            'edges' => [['from' => '1', 'to' => '2'], ['from' => '1', 'to' => '3'], ['from' => '2', 'to' => '4'],
                        ['from' => '3', 'to' => '4'], ['from' => '4', 'to' => '5']],
            'startNodeId' => '1',
            'agents' => ['2' => $ag('A', 'claude'), '3' => $ag('B', 'openai'), '4' => $ag('C', 'gemini')],
            'usedCatalog' => [], 'usedServers' => [], 'startPrompt' => 'go', 'startDocuments' => [],
            'outputStorageEnabled' => false, 'outputFolder' => null,
        ];
        if ($skills) {
            $a['agents']['4']['skills'] = [['inline' => 'Draft it.'], ['inline' => 'Grade it.']];
        }
        if ($schema) {
            $a['agents']['4']['output_schema'] = self::SPEC;
        }
        return $a;
    }

    private static function noStamp(string $code): string
    {
        return (string) preg_replace('/Generated: .*/', 'Generated:', $code);
    }

    public function testAWorkflowWithoutASchemaIsUnchanged(): void
    {
        $code = NOOAGenerator::emitNooa(self::diamond(true, false));
        self::assertStringNotContainsString('OutputSchema', $code);
        self::assertStringContainsString('text = str(await ad["cls"]().respond("\n".join(parts)) or "")', $code);
        self::assertStringContainsString('text = await run_skill(_skill, text, request, ad)', $code);
    }

    public function testTheNodesRespondReturnsTheSchemasAnswerType(): void
    {
        $code = NOOAGenerator::emitNooa(self::diamond());
        self::assertStringContainsString('class OutputSchema:', $code);
        self::assertStringContainsString('return Annotated[Any, Field(description=about), WithJsonSchema(schema), AfterValidator(check)]', $code);
        // the schema, with its empty "properties" an object again
        self::assertStringContainsString('CAnswer = OutputSchema.answer_type({"name":"verdict","description":"A {graded} verdict","schema":{"type":"object","additionalProperties":False,', $code);
        self::assertStringContainsString('"extra":{"type":"object","properties":{}}', $code);
        self::assertStringContainsString('    async def respond(self, prompt: str) -> CAnswer:', $code);
        self::assertStringContainsString('output schema \"verdict\" (A (graded) verdict)', $code);   // no braces in a docstring
        self::assertStringContainsString('"skills": [], "output_schema": "verdict"},', $code);
        self::assertStringContainsString('text = await OutputSchema.respond(ad, "\n".join(parts))', $code);
        self::assertSame(2, substr_count($code, '-> str:' . "\n" . '        "Complete this node'));   // A and B unchanged
        self::assertSame(0, MafParityTest::pyCompile($code)[0]);
    }

    public function testWithSkillsTheLastStepCarriesTheSchema(): void
    {
        $code = NOOAGenerator::emitNooa(self::diamond(true));
        self::assertStringNotContainsString('-> CAnswer:' . "\n" . '        "Complete this node', $code);
        self::assertStringContainsString("class CFinalStep(SkillStepAgent):", $code);
        self::assertStringContainsString('    async def apply(self, task: str) -> CAnswer:', $code);
        self::assertStringContainsString('"output_schema": "verdict", "final_step": CFinalStep}', $code);
        self::assertStringContainsString('async def skill_step(skill, prior, request, ad) -> str:', $code);
        self::assertStringContainsString('text = await OutputSchema.skill_step(_skill, text, request, ad)', $code);
        self::assertSame(0, MafParityTest::pyCompile($code)[0]);
    }

    public function testAgentsInFilesHoldTheAnswerTypeBesideTheClass(): void
    {
        $a = self::diamond(true);
        $a['package'] = true;
        [$workflowPy, $commonPy, $nodes] = NOOAGenerator::packageFiles($a);
        $files = array_column($nodes, 'code', 'path');
        self::assertStringContainsString('class OutputSchema:', $commonPy);
        self::assertStringContainsString('text = await OutputSchema.skill_step(_skill, text, request, ad)', $commonPy);
        self::assertStringContainsString('CAnswer = OutputSchema.answer_type(', $files['agents/c.py']);
        self::assertStringContainsString('class CFinalStep(SkillStepAgent):', $files['agents/c.py']);
        self::assertStringNotContainsString('OutputSchema', $files['agents/a.py']);
        foreach ([$workflowPy, $commonPy, ...array_values($files)] as $py) {
            self::assertSame(0, MafParityTest::pyCompile($py)[0]);
        }
    }

    public function testEachA2AServerRunsItsNodeThroughOutputSchema(): void
    {
        $pkg = NOOAGenerator::a2aPackage(self::diamond());
        $files = array_column($pkg['files'], 'code', 'path');
        self::assertStringContainsString('text = await OutputSchema.respond(ad, request_text)', $files['servers/4_c.py']);
        self::assertStringContainsString('text = await OutputSchema.skill_step(skill, text, request_text, ad)', $files['servers/4_c.py']);
        self::assertStringContainsString('class OutputSchema:', $files['common.py']);
        foreach (['servers/4_c.py', 'common.py', 'agents/c.py'] as $p) {
            self::assertSame(0, MafParityTest::pyCompile($files[$p])[0], $p);
        }
        $plain = array_column(NOOAGenerator::a2aPackage(self::diamond(false, false))['files'], 'code', 'path');
        self::assertStringContainsString('text = str(await ad["cls"]().respond(request_text) or "")', $plain['servers/4_c.py']);
    }

    public function testEmptyObjectsComeBackAsObjectsAndEmptyListsStayLists(): void
    {
        $a = self::diamond();
        $a['agents']['4']['output_schema']['schema'] = ['type' => 'object', 'required' => [],
            'properties' => ['required' => [], 'list' => ['type' => 'array', 'items' => []]]];
        self::assertStringContainsString('"schema":{"type":"object","required":[],"properties":{"required":{},"list":{"type":"array","items":{}}}}',
            NOOAGenerator::emitNooa($a));
    }

    public function testADispatchersSchemaIsLeftOut(): void
    {
        $a = AdkCodeNodeTest::wf64Analyzed();   // node 2 is a dispatcher
        $with = $a;
        $with['agents']['2']['output_schema'] = self::SPEC;
        self::assertSame(self::noStamp(NOOAGenerator::emitNooa($a)), self::noStamp(NOOAGenerator::emitNooa($with)));
    }

    public function testAnAnswerTypeNameNeverShadowsANodeClass(): void
    {
        $a = self::diamond();
        $a['agents']['2']['name'] = 'C Answer';   // class CAnswer
        $code = NOOAGenerator::emitNooa($a);
        self::assertStringContainsString('class CAnswer(Agent', $code);
        self::assertStringContainsString('CAnswer_4 = OutputSchema.answer_type(', $code);
        self::assertStringContainsString('async def respond(self, prompt: str) -> CAnswer_4:', $code);
    }
}
