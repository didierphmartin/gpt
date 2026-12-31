<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Services\MAFGenerator;

final class MafGeneratorEmitTest extends TestCase
{
    /** Minimal analyzed shape: start -> A(claude) -> output. */
    private function analyzed(): array
    {
        return [
            'workflow' => ['id' => 7, 'name' => 'Demo Flow'],
            'byId' => [
                '1' => ['id' => '1', 'type' => 'start', 'config' => []],
                '2' => ['id' => '2', 'type' => 'agent', 'config' => []],
                '3' => ['id' => '3', 'type' => 'output', 'config' => []],
            ],
            'layers' => [['1'], ['2'], ['3']],
            'parents' => ['2' => ['1'], '3' => ['2']],
            'startNodeId' => '1',
            'agents' => [
                '2' => ['name' => 'A', 'systemPrompt' => 'You are A.', 'provider' => 'claude',
                        'model' => 'claude-sonnet-4-6', 'temperature' => null, 'max_tokens' => null,
                        'tools' => [], 'skill_content' => '', 'skills' => [], 'documents' => []],
            ],
            'usedCatalog' => [], 'usedServers' => [],
            'startPrompt' => 'Analyze example.com', 'startDocuments' => [],
            'outputStorageEnabled' => false, 'outputFolder' => null,
        ];
    }

    public function testHeaderAndImports(): void
    {
        $code = MAFGenerator::emitMaf($this->analyzed());
        $this->assertStringContainsString("from agent_framework import (\n    Agent,", $code);
        $this->assertStringContainsString("    WorkflowBuilder,\n", $code);
        $this->assertStringContainsString('from agent_framework.anthropic import AnthropicClient', $code);
        $this->assertStringContainsString('from agent_framework.openai import OpenAIChatCompletionClient', $code);
        $this->assertStringContainsString('load_dotenv(', $code);
    }

    /**
     * DeepSeek V4 in thinking mode rejects a replayed assistant tool-call turn
     * that lacks `reasoning_content` (400 "The reasoning_content in the thinking
     * mode must be passed back to the API"). agent_framework's chat-completion
     * client only round-trips OpenRouter-style `reasoning_details`, so the
     * emitted script subclasses it to capture and replay `reasoning_content`
     * (an empty string is accepted when the turn produced none).
     */
    public function testDeepSeekReasoningContentIsRoundTripped(): void
    {
        $code = MAFGenerator::emitMaf($this->analyzed());
        $this->assertStringContainsString('class ReasoningRoundTripClient(OpenAIChatCompletionClient):', $code);
        $this->assertStringContainsString('def _parse_response_from_openai(self, response, options):', $code);
        $this->assertStringContainsString('def _prepare_message_for_openai(self, message):', $code);
        $this->assertStringContainsString('"reasoning_content"', $code);
        $this->assertMatchesRegularExpression('/if m\\.get\\("role"\\) == "assistant":\\s*m\\["reasoning_content"\\]/', $code);
        $this->assertStringContainsString('return ReasoningRoundTripClient(**kwargs)', $code);
        $this->assertStringNotContainsString('return OpenAIChatCompletionClient(**kwargs)', $code);
    }

    public function testDeepSeekFlashGetsV4ThinkingRules(): void
    {
        $code = MAFGenerator::emitMaf($this->analyzed());
        $this->assertStringContainsString('elif p == "deepseek" and str(model).startswith(("deepseek-v4", "deepseek-flash")):', $code);
    }

    public function testClientFactoryUsesChatCompletionAndBaseUrls(): void
    {
        $code = MAFGenerator::emitMaf($this->analyzed());
        $this->assertStringContainsString('def make(cls, provider: str, model: str)', $code);   // ProviderClients
        $this->assertStringContainsString('AnthropicClient(model=model', $code);
        // OpenAI-compatible providers MUST use ChatCompletion (the reasoning round-trip subclass), never OpenAIChatClient
        $this->assertStringContainsString('class ReasoningRoundTripClient(OpenAIChatCompletionClient)', $code);
        $this->assertStringContainsString('kwargs = {"model": model', $code);
        $this->assertStringNotContainsString('OpenAIChatClient(', $code);
        $this->assertStringContainsString('https://api.x.ai/v1', $code);
        $this->assertStringContainsString('https://generativelanguage.googleapis.com/v1beta/openai/', $code);
    }

    public function testAgentsAndOrchestrationEmitted(): void
    {
        $code = MAFGenerator::emitMaf($this->analyzed());
        $this->assertStringContainsString('AGENTS = {', $code);
        $this->assertStringContainsString('"2": {', $code);            // agent node baked
        // one executor per canvas node, assembled by create_workflow() on WorkflowBuilder
        $this->assertStringContainsString('class AgentNodeExecutor(Executor):', $code);
        $this->assertStringContainsString('Agent(client, instructions=', $code);
        $this->assertStringContainsString('.run(', $code);
        $this->assertStringContainsString('def create_workflow():', $code);
        $this->assertStringContainsString('builder = WorkflowBuilder(start_executor=start_node, output_from=[output_node])', $code);
        $this->assertStringContainsString('async def run_workflow(prompt: str', $code);
        $this->assertStringContainsString('asyncio.run(run_workflow(', $code);
        // Parity with LangGraph build_context: every agent node sees the original prompt
        // (framed input), while the output node gets the raw merged deliverable.
        $this->assertStringContainsString('def _framed_input(self)', $code);
        $this->assertStringContainsString('Original user request:', $code);
        $this->assertStringContainsString('class OutputNodeExecutor(Executor):', $code);
        // Result API: agent-framework's WorkflowRunResult has NO .text — use get_outputs().
        $this->assertStringContainsString('_result.get_outputs()', $code);
        $this->assertStringNotContainsString('_result.text', $code);
    }

    public function testStartPromptAndStorageBaked(): void
    {
        $a = $this->analyzed();
        $a['outputStorageEnabled'] = true; $a['outputFolder'] = null;
        $code = MAFGenerator::emitMaf($a);
        $this->assertStringContainsString('Analyze example.com', $code);      // start prompt baked
        $this->assertStringContainsString('OUTPUT_STORAGE_ENABLED = True', $code);
        $this->assertStringContainsString('WORKFLOW_ID = 7', $code);
    }

    public function testSkillRuntimeEmittedWhenSkillPresent(): void
    {
        $a = $this->analyzed();
        $a['agents']['2']['skills'] = [['dir' => 'html']];
        $code = MAFGenerator::emitMaf($a);
        $this->assertStringContainsString('_LAST_SKILL_OUTPUTS', $code);
        $this->assertStringContainsString('def _run_skill_script(', $code);
        $this->assertStringContainsString('SYNERGYAI_OUTPUT_DIR', $code);
        $this->assertStringContainsString('async def run_step(cls, skill', $code);   // SkillRuntime
        $this->assertStringContainsString('def make_tool(cls, dir_name: str)', $code);   // SkillRuntime's dir-scoped skill tool
        // baked into AGENTS — jsonToPython pretty-prints, so match the dir key
        $this->assertStringContainsString('"dir": "html"', $code);
        // Regression guard: MAF must NEVER pull in LangChain (the skill runtime uses
        // MAF Agents + plain-callable tools, not StructuredTool / RUN_SKILL_SCRIPT_TOOL).
        $block = MAFGenerator::skillRunnerBlockForTest();
        $this->assertStringNotContainsString('langchain', $block);
        $this->assertStringNotContainsString('StructuredTool', $block);
        $this->assertStringNotContainsString('RUN_SKILL_SCRIPT_TOOL', $block);
        $this->assertStringNotContainsString('create_model', $block);
    }

    public function testNoSkillRuntimeWhenNoSkills(): void
    {
        $code = MAFGenerator::emitMaf($this->analyzed());  // no skills, no tools
        $this->assertStringNotContainsString('def _run_skill_script(', $code);
        // Tool-free workflow: the catalog placeholder fallback is emitted (no MCP block).
        $this->assertStringContainsString('catalog = {}', $code);
        $this->assertStringNotContainsString('catalog = build_tools_from_catalog()', $code);
    }

    public function testMcpToolsEmitted(): void
    {
        $a = $this->analyzed();
        $a['usedServers'] = ['https://mcp.example/mcp' => ['url' => 'https://mcp.example/mcp']];
        $a['usedCatalog'] = ['web_search' => [
            'server_url' => 'https://mcp.example/mcp', 'tool_name' => 'web_search',
            'input_schema' => ['type'=>'object','properties'=>['q'=>['type'=>'string']],'required'=>['q']],
        ]];
        $a['agents']['2']['tools'] = ['web_search'];
        $code = MAFGenerator::emitMaf($a);
        $this->assertStringContainsString('MCP_SERVERS = {', $code);
        $this->assertStringContainsString('def _call_mcp_tool(', $code);
        $this->assertStringContainsString('def _tool_web_search(', $code);
        $this->assertStringContainsString('catalog = build_tools_from_catalog()', $code);
        $this->assertStringNotContainsString("catalog = {}", $code);   // placeholder replaced
        // Load-bearing spec property: MCP tools are bound as PLAIN callables (MAF
        // auto-wraps), never ADK's FunctionTool wrapper.
        // (a dispatcher's route_to, which has no function, is the one FunctionTool)
        $this->assertStringNotContainsString('FunctionTool(', str_replace("return FunctionTool(\n        name=\"route_to\"", '', $code));
        $this->assertStringContainsString('"web_search": _tool_web_search', $code);
    }

    /** A code node's CODE_NODES entry carries its argument declarations; its run fills ARGS from the parents' meta. */
    public function testCodeNodeCarriesArgDeclsAndPassesMeta(): void
    {
        $a = AdkCodeNodeTest::codeAnalyzed();
        $a['code']['2']['arg_decls'] = [['name' => 'folder', 'required' => true]];
        $code = MAFGenerator::emitMaf($a);
        $this->assertStringContainsString('meta=CODE_HARNESS.received_meta(parents)', $code);
        $this->assertStringContainsString('arg_decls=cfg.get("arg_decls")', $code);
        $this->assertMatchesRegularExpression('/"arg_decls": \[\s*\{\s*"name": "folder",\s*"required": True\s*\}\s*\]/', $code);
    }
}
