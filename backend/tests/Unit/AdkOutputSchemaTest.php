<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Services\ADKGenerator;
use AgentTeam\Services\WorkflowGraphAnalyzer;

/**
 * A node's output schema in the compiled ADK program: LlmAgent(output_schema=...) on a tool-less node, a
 * tool-less structuring step after a node with tools or skill steps, none on a dispatcher, nothing new without one.
 */
class AdkOutputSchemaTest extends TestCase
{
    private const PY = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';

    public const SCHEMA = ['name' => 'report', 'description' => 'A short report', 'strict' => true, 'schema' => [
        'type' => 'object',
        'properties' => ['title' => ['type' => 'string'], 'note' => ['type' => ['string', 'null']],
            'tags' => ['type' => 'array', 'items' => ['type' => 'string']], 'extra' => ['type' => 'object', 'properties' => []]],
        'required' => ['title', 'tags'], 'additionalProperties' => false]];

    /** start -> 2 Researcher (claude, MCP tool) -> 3 Writer (gemini, no tool) -> output; both with the schema. */
    public static function analyzed(?array $schema = self::SCHEMA): array
    {
        $graph = ['nodes' => [
            ['id' => '1', 'type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'GO']],
            ['id' => '2', 'type' => 'agent', 'config' => ['type' => 'agent', 'agent_name' => 'Researcher', 'provider' => 'claude', 'model' => 'claude-sonnet-4-6', 'selectedTools' => ['search']]],
            ['id' => '3', 'type' => 'agent', 'config' => ['type' => 'agent', 'agent_name' => 'Writer', 'provider' => 'gemini', 'model' => 'gemini-2.5-flash', 'selectedTools' => []]],
            ['id' => '4', 'type' => 'output', 'config' => ['type' => 'output']],
        ], 'edges' => [['from' => '1', 'to' => '2'], ['from' => '2', 'to' => '3'], ['from' => '3', 'to' => '4']]];
        $ag = fn(string $name, string $p, string $m, array $tools) => ['name' => $name, 'systemPrompt' => "You are {$name}",
            'provider' => $p, 'model' => $m, 'temperature' => null, 'max_tokens' => 1000, 'tools' => $tools, 'skill_content' => '',
            'output_schema_id' => null, 'output_schema' => $schema, 'documents' => []];
        return array_merge(WorkflowGraphAnalyzer::analyzeGraph($graph), [
            'workflow' => ['id' => 5, 'name' => 'schema_demo'], 'generated_at' => '2026-01-01 00:00:00 UTC',
            'usedServers' => ['http://localhost:9/mcp' => ['name' => 's']],
            'usedCatalog' => ['search' => ['server_url' => 'http://localhost:9/mcp', 'description' => 'Search',
                'input_schema' => ['type' => 'object', 'properties' => ['q' => ['type' => 'string']]]]],
            'startPrompt' => 'GO', 'startDocuments' => [],
            'agents' => ['2' => $ag('Researcher', 'claude', 'claude-sonnet-4-6', ['search']), '3' => $ag('Writer', 'gemini', 'gemini-2.5-flash', [])],
        ]);
    }

    public function testNoSchemaEmitsNothingNew(): void
    {
        $code = ADKGenerator::emitAdk(self::analyzed(null));
        foreach (['_StructuredAnswer', '_SchemaLlmAgent', 'output_schema=', 'node_2_schema'] as $s) {
            self::assertStringNotContainsString($s, $code);
        }
        self::assertStringContainsString("node_3 = LlmAgent(\n", $code);
    }

    public function testToolLessNodeCarriesTheSchemaOnItsOwnAgent(): void
    {
        $code = ADKGenerator::emitAdk(self::analyzed());
        self::assertStringContainsString("node_3 = _SchemaLlmAgent(\n    name=\"node_3\",", $code);
        self::assertStringContainsString('    output_schema=_StructuredAnswer.schema_for("gemini", {"type":"object","properties":{"title":{"type":"string"},'
            . '"note":{"type":["string","null"]},"tags":{"type":"array","items":{"type":"string"}},"extra":{"type":"object","properties":{}}},'
            . '"required":["title","tags"],"additionalProperties":False}),', $code, 'the JSON Schema verbatim, empty maps kept as {}');
        self::assertStringContainsString('class _SchemaLlmAgent(LlmAgent):', $code);
        self::assertStringContainsString('json.dumps(value, ensure_ascii=False)', $code);
    }

    public function testNodeWithToolsEndsWithAToolLessSchemaStep(): void
    {
        $code = ADKGenerator::emitAdk(self::analyzed());
        // The agent keeps its tools and no schema, writing its own key.
        self::assertMatchesRegularExpression('/node_2_agent = LlmAgent\(\n(?:(?!\n\)).)*tools=\[catalog\["search"\]\],(?:(?!\n\)).)*output_key="node_2_agent",\n\)/s', $code);
        self::assertDoesNotMatchRegularExpression('/node_2_agent = LlmAgent\((?:(?!\n\)).)*output_schema=/s', $code);
        // The schema step: no tools, the node's model and budget, reads the agent, writes the node key.
        self::assertStringContainsString("node_2_schema = _SchemaLlmAgent(\n    name=\"node_2_schema\",\n"
            . "    model=_make_model(\"claude\", \"claude-sonnet-4-6\", thinking=None),\n"
            . "    instruction=_StructuredAnswer.instruction(\"node_2_agent\", \"A short report\"),\n"
            . "    tools=[],\n", $code);
        self::assertStringContainsString('    generate_content_config=types.GenerateContentConfig(max_output_tokens=1000),' . "\n"
            . "    include_contents='none',\n    output_key=\"node_2\",\n)", $code);
        self::assertStringContainsString("node_2 = SequentialAgent(\n    name=\"node_2\",\n    sub_agents=[node_2_agent, node_2_schema],\n)", $code);
    }

    /** A tool-less (inline) last skill step carries the schema itself; its capture writes the node key. */
    public function testToolLessLastSkillStepCarriesTheSchema(): void
    {
        $a = self::analyzed();
        $a['agents']['3']['skills'] = [['inline' => 'Make it short']];
        $code = ADKGenerator::emitAdk($a);
        self::assertStringContainsString("node_3_agent = LlmAgent(\n", $code, 'the agent turn before the skill has no schema');
        self::assertMatchesRegularExpression('/node_3_skill_1_llm = _SchemaLlmAgent\(\n(?:(?!\n\)).)*tools=\[\],\n    output_schema=_StructuredAnswer\.schema_for\("gemini", /s', $code);
        self::assertStringContainsString('node_3_skill_1 = _SkillCaptureAgent(name="node_3_skill_1", skill_dir="", llm_key="node_3_skill_1_llm", out_key="node_3")', $code);
        self::assertStringContainsString('sub_agents=[node_3_agent, node_3_skill_1_llm, node_3_skill_1]', $code);
        self::assertStringNotContainsString('node_3_schema', $code, 'no structuring step after the skills');
    }

    /** A folder skill's last step (script tool): a produced file stays the output, else a tool-less schema turn. */
    public function testScriptSkillLastStepKeepsItsFileElseGivesTheSchemaJson(): void
    {
        $a = self::analyzed();
        $a['agents']['2']['skills'] = [['inline' => 'First'], ['dir' => 'html']];
        $code = ADKGenerator::emitAdk($a);
        self::assertStringContainsString("node_2_skill_1_llm = LlmAgent(\n", $code, 'an earlier skill step has no schema');
        self::assertStringContainsString('node_2_skill_1 = _SkillCaptureAgent(name="node_2_skill_1", skill_dir="", llm_key="node_2_skill_1_llm", out_key="node_2_skill_1")', $code);
        self::assertStringContainsString("node_2_skill_2_llm = LlmAgent(\n", $code, 'the script-tool turn keeps its tool and no schema');
        self::assertStringContainsString("node_2_skill_2_schema = _SchemaLlmAgent(\n    name=\"node_2_skill_2_schema\",\n"
            . "    model=_make_model(\"claude\", \"claude-sonnet-4-6\", thinking=None),\n"
            . "    instruction=_StructuredAnswer.instruction(\"node_2_skill_2_llm\", \"A short report\"),\n    tools=[],\n", $code);
        self::assertStringContainsString('node_2_skill_2 = _SchemaSkillCaptureAgent(name="node_2_skill_2", skill_dir="html", llm_key="node_2_skill_2_llm", out_key="node_2", sub_agents=[node_2_skill_2_schema])', $code);
        self::assertStringContainsString('sub_agents=[node_2_agent, node_2_skill_1_llm, node_2_skill_1, node_2_skill_2_llm, node_2_skill_2]', $code);
        self::assertStringContainsString('class _SchemaSkillCaptureAgent(_SkillCaptureAgent):', $code);
        self::assertStringNotContainsString('node_2_schema', $code);
        self::assertSame(0, MafParityTest::pyCompile($code)[0]);
    }

    public function testNoSkillCaptureClassWithoutSkills(): void
    {
        self::assertStringNotContainsString('_SchemaSkillCaptureAgent', ADKGenerator::emitAdk(self::analyzed()));
    }

    public function testADispatcherIgnoresItsSchema(): void
    {
        $a = AdkCodeNodeTest::wf64Analyzed();
        $before = ADKGenerator::emitAdk($a);
        foreach ($a['agents'] as $id => $_) {
            $a['agents'][$id]['output_schema'] = self::SCHEMA;
        }
        self::assertSame($before, ADKGenerator::emitAdk($a), 'a routing answer carries no schema');
    }

    public function testEveryLayoutCarriesItAndCompiles(): void
    {
        $a = self::analyzed();
        [$wf, $common, $files] = ADKGenerator::packageFiles($a);
        self::assertStringContainsString('class _SchemaLlmAgent(LlmAgent):', $common);
        $byPath = array_column($files, 'code', 'path');
        self::assertStringContainsString('node_2_schema = _SchemaLlmAgent(', $byPath['agents/researcher.py']);
        self::assertStringContainsString('node_3 = _SchemaLlmAgent(', $byPath['agents/writer.py']);
        $a2a = array_column(ADKGenerator::a2aPackage($a)['files'], 'code', 'path');
        self::assertStringContainsString('class _SchemaLlmAgent(LlmAgent):', $a2a['common.py']);
        self::assertStringContainsString('node_2_schema = _SchemaLlmAgent(', $a2a['agents/researcher.py']);
        foreach (['single' => ADKGenerator::emitAdk($a), 'workflow.py' => $wf, 'common.py' => $common]
            + $byPath + ['a2a servers/2_researcher.py' => $a2a['servers/2_researcher.py']] as $name => $py) {
            [$rc, $out] = MafParityTest::pyCompile($py);
            self::assertSame(0, $rc, "{$name}: {$out}");
        }
    }

    /**
     * Opt-in (ADK_E2E=1, runner venv): the single file and the package RUN with a fake model -- the tool agent asked
     * without a schema, the schema step and the tool-less node with it, each node output the schema's JSON text.
     */
    public function testRunsWithAFakeModel(): void
    {
        if (getenv('ADK_E2E') !== '1') {
            self::markTestSkipped('Set ADK_E2E=1 to run.');
        }
        if (!is_file(self::PY)) {
            self::markTestSkipped('venv python missing');
        }
        $dir = sys_get_temp_dir() . '/adk_schema_' . bin2hex(random_bytes(4));
        mkdir("{$dir}/single", 0777, true);
        mkdir("{$dir}/pkg/agents", 0777, true);
        $a = self::analyzed();
        file_put_contents("{$dir}/single/workflow.py", ADKGenerator::emitAdk($a));
        [$wf, $common, $files] = ADKGenerator::packageFiles($a);
        file_put_contents("{$dir}/pkg/workflow.py", $wf);
        file_put_contents("{$dir}/pkg/common.py", $common);
        foreach ($files as $f) {
            file_put_contents("{$dir}/pkg/{$f['path']}", $f['code']);
        }
        file_put_contents("{$dir}/check.py", self::FAKE_RUN);
        $b = $a;
        $b['agents']['3']['skills'] = [['dir' => 'html']];
        mkdir("{$dir}/skill", 0777, true);
        file_put_contents("{$dir}/skill/workflow.py", ADKGenerator::emitAdk($b));
        foreach (['single', 'pkg', 'skill'] as $layout) {
            exec(escapeshellarg(self::PY) . ' -I ' . escapeshellarg("{$dir}/check.py") . ' ' . escapeshellarg("{$dir}/{$layout}") . ' 2>&1', $out, $rc);
            self::assertSame(0, $rc, $layout . ":\n" . implode("\n", array_slice($out, -30)));
            self::assertContains('ALL OK', $out, $layout);
            $out = [];
        }
    }

    private const FAKE_RUN = <<<'PY'
import asyncio, importlib, json, sys
sys.path.insert(0, sys.argv[1])
mod = importlib.import_module("workflow")
from typing import AsyncGenerator
from google.adk.agents import LlmAgent
from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types
CALLS = {}
class FakeLlm(BaseLlm):
    agent: str = ""
    async def generate_content_async(self, llm_request, stream=False) -> AsyncGenerator[LlmResponse, None]:
        cfg = llm_request.config
        tools = [d.name for t in (cfg.tools or []) for d in (t.function_declarations or [])]
        CALLS[self.agent] = (cfg.response_schema is not None, tools, str(cfg.system_instruction or ""))
        text = ("```json\n" + json.dumps({"title": "Été " + self.agent, "tags": ["a"]}, ensure_ascii=False) + "\n```"
                if cfg.response_schema is not None else "Prose from " + self.agent)
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]), turn_complete=True)
def walk(a):
    yield a
    for s in getattr(a, "sub_agents", []) or []:
        yield from walk(s)
for a in walk(mod.root_agent):
    if isinstance(a, LlmAgent):
        a.model = FakeLlm(model="fake", agent=a.name)
if hasattr(mod, "node_3_skill_1"):   # node 3's last (script) skill step carries the schema
    final = asyncio.run(mod.run_workflow("hello"))
    assert json.loads(final) == {"title": "Été node_3_skill_1_schema", "tags": ["a"]}, final
    assert CALLS["node_3_skill_1_llm"][0] is False and CALLS["node_3_skill_1_llm"][1], CALLS["node_3_skill_1_llm"]
    assert CALLS["node_3_skill_1_schema"][:2] == (True, []) and "Prose from node_3_skill_1_llm" in CALLS["node_3_skill_1_schema"][2]
    CALLS.clear()
    mod._LAST_SKILL_OUTPUTS["html"] = ["<html>report</html>"]   # the skill's script produced a file
    final = asyncio.run(mod.run_workflow("hello"))
    assert final == "<html>report</html>", final
    assert "node_3_skill_1_schema" not in CALLS, "a produced file stays the output: no schema turn"
    print("ALL OK")
    sys.exit(0)
final = asyncio.run(mod.run_workflow("hello"))
assert json.loads(final) == {"title": "Été node_3", "tags": ["a"]}, final
assert "Été" in final
assert CALLS["node_2_agent"][0] is False and CALLS["node_2_agent"][1], CALLS["node_2_agent"]
assert CALLS["node_2_schema"][:2] == (True, []) and "Prose from node_2_agent" in CALLS["node_2_schema"][2]
assert CALLS["node_3"][:2] == (True, []) and '{"title": "Été node_2_schema", "tags": ["a"]}' in CALLS["node_3"][2]
print("ALL OK")
PY;
}
