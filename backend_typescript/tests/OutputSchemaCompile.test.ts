/**
 * A node's output schema in the compilers (ports of backend/tests/Unit/OutputSchemaTest.php's compile half,
 * LangGraphOutputSchemaTest, AdkOutputSchemaTest, MafOutputSchemaTest and NooaOutputSchemaTest -- their emission
 * and refusal assertions; the PHP tests' Python runs are not repeated, the programs being byte-identical to PHP's,
 * see OutputSchemaCompileParity). Each analysis is also emitted by PHP (php_compile.php call) and must match.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OutputSchemaCompile } from '../src/AgentTeam/compiler/OutputSchemaCompile';
import { CopilotCompile } from '../src/AgentTeam/compiler/CopilotCompile';
import { ADKGenerator } from '../src/AgentTeam/ADKGenerator';
import { MAFGenerator } from '../src/AgentTeam/MAFGenerator';
import { NOOAGenerator } from '../src/AgentTeam/NOOAGenerator';
import { LangGraphGenerator } from '../src/AgentTeam/LangGraphGenerator';
import { deepCopy, jsonDecodeAssoc, json_encode } from '../src/AgentTeam/compiler/php';
import { phpCall, phpSkipReason } from './support/phpCompiler';
import { asPhpArg } from './support/phpCmp';
import { analyzedOf, wf64Analyzed } from './support/adkAnalyses';
import { memoryGenerator } from './support/memoryFixture';
import { installSqliteDb } from './support/sqliteDb';
import * as pools from '../src/db/pools';
import { noPython, pyCompile } from './support/mafAnalyses';

const noPhp = phpSkipReason() || false;
const stamp = (s: string) => s.replace(/Generated: .*/g, 'Generated:');
/** TS emission equals PHP's for the same analysis (when PHP can run). */
function samePhp(cls: string, method: string, a: any, ts: string): void {
  if (noPhp) return;
  assert.equal(stamp(ts), stamp(phpCall(cls, method, [a])), `${cls}::${method} differs from PHP`);
}

// ---------------------------------------------------------------- OutputSchemaCompile (OutputSchemaTest)

const SCHEMA = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] };

test('the builder form keeps its name and strictness; a bare JSON Schema is named output and strict', () => {
  assert.equal(json_encode(OutputSchemaCompile.normalize(asPhpArg({ name: 'article', description: 'An article', strict: false, schema: SCHEMA }))),
    json_encode({ name: 'article', description: 'An article', strict: false, schema: SCHEMA }));
  assert.equal(json_encode(OutputSchemaCompile.normalize(asPhpArg(SCHEMA))),
    json_encode({ name: 'output', description: '', strict: true, schema: SCHEMA }));
  assert.equal(OutputSchemaCompile.normalize(asPhpArg({ name: '', schema: SCHEMA }))?.name, 'output');
});

test('nothing usable is no schema', () => {
  for (const v of [null, [], 'x', { name: 'only a name' }]) assert.equal(OutputSchemaCompile.normalize(asPhpArg(v)), null);
});

test('compilers know support by provider key', () => {
  for (const k of ['claude', 'anthropic', 'openai', 'gemini', 'google', 'Claude']) assert.equal(OutputSchemaCompile.supportedByKey(k), true, k);
  for (const k of ['kimi', 'grok', 'deepseek', 'glm', 'copilot', 'nope', '']) assert.equal(OutputSchemaCompile.supportedByKey(k), false, k);
});

test('the refusal names the provider and what to do', () => {
  assert.equal(OutputSchemaCompile.unsupportedMessage('Kimi'),
    "Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.");
  assert.ok(OutputSchemaCompile.unsupportedMessage('openai').startsWith('OpenAI can'));
  assert.ok(OutputSchemaCompile.unsupportedMessage('deepseek').startsWith('DeepSeek can'));
  assert.ok(OutputSchemaCompile.unsupportedMessage('mistral').startsWith('Mistral can'));
  assert.ok(OutputSchemaCompile.unsupportedMessage(' ').startsWith('This provider can'));
});

test('a compile refuses a schema node on a provider that cannot force it', () => {
  OutputSchemaCompile.refuseUnsupported(null, 'kimi', 'Writer');
  OutputSchemaCompile.refuseUnsupported(OutputSchemaCompile.normalize(asPhpArg(SCHEMA)), 'openai', 'Writer');
  assert.throws(() => OutputSchemaCompile.refuseUnsupported(OutputSchemaCompile.normalize(asPhpArg(SCHEMA)), 'kimi', 'Writer'),
    { message: "Node \"Writer\": Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema." });
});

test('a compiler reads the inline schema first; a dispatcher has none', async () => {
  assert.equal(json_encode(await OutputSchemaCompile.ofNode(asPhpArg({ output_schema: SCHEMA, output_schema_id: 9 }), null)),
    json_encode(OutputSchemaCompile.normalize(asPhpArg(SCHEMA))));
  assert.equal(await OutputSchemaCompile.ofNode(asPhpArg({ output_schema_id: 9 }), null), null);   // no db: nothing to look up
  assert.equal(await OutputSchemaCompile.ofNode(asPhpArg({ agent_type: 'dispatcher', output_schema: SCHEMA }), null), null);
  assert.notEqual(await OutputSchemaCompile.ofNode(asPhpArg({ agent_type: 'worker', output_schema: SCHEMA }), null), null);
});

test('empty objects in a schema stay objects wherever a schema goes', () => {
  const a = '{"type":"object","properties":{"meta":{"type":"object","properties":{}}},"required":[]}';
  assert.equal(json_encode(OutputSchemaCompile.normalize({ name: 'x', schema: jsonDecodeAssoc(a) }).schema), a);
  assert.equal(json_encode(OutputSchemaCompile.normalize(asPhpArg({ type: 'object', properties: [] })).schema), '{"type":"object","properties":{}}');
  const b = '{"type":"object","properties":{"any":{},"list":{"type":"array","items":{}},"map":{"type":"object","additionalProperties":{}},'
    + '"either":{"anyOf":[{},{"type":"string"}]}},"required":[],"additionalProperties":false}';
  assert.equal(json_encode(OutputSchemaCompile.normalize({ name: 'x', schema: jsonDecodeAssoc(b) }).schema), b);
});

test('a Copilot compile refuses a schema node for every compiler', () => {
  const schema = OutputSchemaCompile.normalize(asPhpArg(SCHEMA));
  const msg = 'Node "Writer" has an output schema, but this program would run through GitHub Copilot, which can\'t apply one. '
    + "Remove the node's output schema, or compile with your own Claude, OpenAI or Gemini key instead of Copilot.";
  for (const analyzed of [{ agents: { 5: { name: 'Writer', provider: 'claude', output_schema: schema } } },
    { agentData: { 5: { display: 'Writer', provider: 'claude', output_schema: schema } } }]) {
    assert.throws(() => CopilotCompile.apply(analyzed), { message: msg });
  }
  const plain = CopilotCompile.apply({ agents: { 5: { name: 'Writer', provider: 'claude', output_schema: null } } });
  assert.equal(plain.agents[5].provider, 'copilot');
});

// ---------------------------------------------------------------- ADK (AdkOutputSchemaTest)

const ADK_SCHEMA = { name: 'report', description: 'A short report', strict: true, schema: {
  type: 'object',
  properties: { title: { type: 'string' }, note: { type: ['string', 'null'] }, tags: { type: 'array', items: { type: 'string' } },
    extra: { type: 'object', properties: [] } },
  required: ['title', 'tags'], additionalProperties: false } };

/** start -> 2 Researcher (claude, MCP tool) -> 3 Writer (gemini, no tool) -> output; both with the schema. */
function adkAnalyzed(schema: any = ADK_SCHEMA): any {
  const graph = { nodes: [
    { id: '1', type: 'start', config: { type: 'start', prompt: 'GO' } },
    { id: '2', type: 'agent', config: { type: 'agent', agent_name: 'Researcher', provider: 'claude', model: 'claude-sonnet-4-6', selectedTools: ['search'] } },
    { id: '3', type: 'agent', config: { type: 'agent', agent_name: 'Writer', provider: 'gemini', model: 'gemini-2.5-flash', selectedTools: [] } },
    { id: '4', type: 'output', config: { type: 'output' } },
  ], edges: [{ from: '1', to: '2' }, { from: '2', to: '3' }, { from: '3', to: '4' }] };
  const ag = (name: string, p: string, m: string, tools: string[]) => ({ name, systemPrompt: `You are ${name}`, provider: p, model: m,
    temperature: null, max_tokens: 1000, tools, skill_content: '', output_schema_id: null, output_schema: schema, documents: [] });
  return analyzedOf(graph, {
    workflow: { id: 5, name: 'schema_demo' }, generated_at: '2026-01-01 00:00:00 UTC',
    usedServers: { 'http://localhost:9/mcp': { name: 's' } },
    usedCatalog: { search: { server_url: 'http://localhost:9/mcp', description: 'Search',
      input_schema: { type: 'object', properties: { q: { type: 'string' } } } } },
    startPrompt: 'GO', startDocuments: [],
    agents: { 2: ag('Researcher', 'claude', 'claude-sonnet-4-6', ['search']), 3: ag('Writer', 'gemini', 'gemini-2.5-flash', []) },
  });
}

test('ADK: no schema emits nothing new', () => {
  const a = adkAnalyzed(null);
  const code = ADKGenerator.emitAdk(a);
  for (const s of ['_StructuredAnswer', '_SchemaLlmAgent', 'output_schema=', 'node_2_schema']) assert.ok(!code.includes(s), s);
  assert.ok(code.includes('node_3 = LlmAgent(\n'));
  samePhp('ADKGenerator', 'emitAdk', a, code);
});

test('ADK: a tool-less node carries the schema on its own agent; a node with tools ends with a tool-less schema step', () => {
  const a = adkAnalyzed();
  const code = ADKGenerator.emitAdk(a);
  assert.ok(code.includes('node_3 = _SchemaLlmAgent(\n    name="node_3",'));
  assert.ok(code.includes('    output_schema=_StructuredAnswer.schema_for("gemini", {"type":"object","properties":{"title":{"type":"string"},'
    + '"note":{"type":["string","null"]},"tags":{"type":"array","items":{"type":"string"}},"extra":{"type":"object","properties":{}}},'
    + '"required":["title","tags"],"additionalProperties":False}),'), 'the JSON Schema verbatim, empty maps kept as {}');
  assert.ok(code.includes('class _SchemaLlmAgent(LlmAgent):'));
  assert.match(code, /node_2_agent = LlmAgent\(\n(?:(?!\n\)).)*tools=\[catalog\["search"\]\],(?:(?!\n\)).)*output_key="node_2_agent",\n\)/s);
  assert.doesNotMatch(code, /node_2_agent = LlmAgent\((?:(?!\n\)).)*output_schema=/s);
  assert.ok(code.includes('node_2_schema = _SchemaLlmAgent(\n    name="node_2_schema",\n'
    + '    model=_make_model("claude", "claude-sonnet-4-6", thinking=None),\n'
    + '    instruction=_StructuredAnswer.instruction("node_2_agent", "A short report"),\n    tools=[],\n'));
  assert.ok(code.includes("    generate_content_config=types.GenerateContentConfig(max_output_tokens=1000),\n"
    + "    include_contents='none',\n    output_key=\"node_2\",\n)"));
  assert.ok(code.includes('node_2 = SequentialAgent(\n    name="node_2",\n    sub_agents=[node_2_agent, node_2_schema],\n)'));
  assert.ok(!code.includes('_SchemaSkillCaptureAgent'), 'no skill capture class without skills');
  samePhp('ADKGenerator', 'emitAdk', a, code);
});

test('ADK: a tool-less last skill step carries the schema; a script skill keeps its file else gives the schema JSON', () => {
  const a = adkAnalyzed();
  a['agents']['3']['skills'] = asPhpArg([{ inline: 'Make it short' }]);
  a['agents']['2']['skills'] = asPhpArg([{ inline: 'First' }, { dir: 'html' }]);
  const code = ADKGenerator.emitAdk(a);
  assert.ok(code.includes('node_3_agent = LlmAgent(\n'));
  assert.match(code, /node_3_skill_1_llm = _SchemaLlmAgent\(\n(?:(?!\n\)).)*tools=\[\],\n    output_schema=_StructuredAnswer\.schema_for\("gemini", /s);
  assert.ok(code.includes('node_3_skill_1 = _SkillCaptureAgent(name="node_3_skill_1", skill_dir="", llm_key="node_3_skill_1_llm", out_key="node_3")'));
  assert.ok(code.includes('sub_agents=[node_3_agent, node_3_skill_1_llm, node_3_skill_1]'));
  assert.ok(!code.includes('node_3_schema'));
  assert.ok(code.includes('node_2_skill_1_llm = LlmAgent(\n'));
  assert.ok(code.includes('node_2_skill_2_schema = _SchemaLlmAgent(\n    name="node_2_skill_2_schema",\n'
    + '    model=_make_model("claude", "claude-sonnet-4-6", thinking=None),\n'
    + '    instruction=_StructuredAnswer.instruction("node_2_skill_2_llm", "A short report"),\n    tools=[],\n'));
  assert.ok(code.includes('node_2_skill_2 = _SchemaSkillCaptureAgent(name="node_2_skill_2", skill_dir="html", llm_key="node_2_skill_2_llm", out_key="node_2", sub_agents=[node_2_skill_2_schema])'));
  assert.ok(code.includes('sub_agents=[node_2_agent, node_2_skill_1_llm, node_2_skill_1, node_2_skill_2_llm, node_2_skill_2]'));
  assert.ok(code.includes('class _SchemaSkillCaptureAgent(_SkillCaptureAgent):'));
  assert.ok(!code.includes('node_2_schema'));
  if (!noPython()) assert.equal(pyCompile(code)[0], 0);
  samePhp('ADKGenerator', 'emitAdk', a, code);
});

test('ADK: a dispatcher ignores its schema', () => {
  const a = wf64Analyzed();
  const before = ADKGenerator.emitAdk(a);
  for (const id of Object.keys(a['agents'])) a['agents'][id]['output_schema'] = asPhpArg(ADK_SCHEMA);
  assert.equal(ADKGenerator.emitAdk(a), before, 'a routing answer carries no schema');
});

test('ADK: every layout carries it', async () => {
  const a = adkAnalyzed();
  const [, common, files] = ADKGenerator.packageFiles(deepCopy(a));
  assert.ok(common.includes('class _SchemaLlmAgent(LlmAgent):'));
  const byPath = Object.fromEntries(files.map((f) => [f.path, f.code]));
  assert.ok(byPath['agents/researcher.py'].includes('node_2_schema = _SchemaLlmAgent('));
  assert.ok(byPath['agents/writer.py'].includes('node_3 = _SchemaLlmAgent('));
  const a2a = Object.fromEntries((await ADKGenerator.a2aPackage(deepCopy(a))).files.map((f: any) => [f.path, f.code]));
  assert.ok(a2a['common.py'].includes('class _SchemaLlmAgent(LlmAgent):'));
  assert.ok(a2a['agents/researcher.py'].includes('node_2_schema = _SchemaLlmAgent('));
});

// ---------------------------------------------------------------- MAF (MafOutputSchemaTest)

const MAF_SCHEMA = { name: 'answer', description: 'The answer', strict: true, schema: {
  type: 'object', properties: { title: { type: 'string' } }, required: ['title'], additionalProperties: false } };

/** start -> A -> B -> output; A has schemaA, B none. */
function mafAnalyzed(schemaA: any, skillsA: any[] = [], provider = 'claude', withKey = true): any {
  const agent = (name: string, schema: any, skills: any[]) => ({ name, systemPrompt: `You are ${name}.`, provider, model: 'm-1',
    temperature: null, max_tokens: null, tools: [], skill_content: '', skills, documents: [], ...(withKey ? { output_schema: schema } : {}) });
  return asPhpArg({
    workflow: { id: 7, name: 'Schema Flow' },
    byId: { 1: { id: '1', type: 'start', config: [] }, 2: { id: '2', type: 'agent', config: [] },
      3: { id: '3', type: 'agent', config: [] }, 4: { id: '4', type: 'output', config: [] } },
    order: ['1', '2', '3', '4'],
    edges: [{ from: '1', to: '2' }, { from: '2', to: '3' }, { from: '3', to: '4' }],
    layers: [['1'], ['2'], ['3'], ['4']],
    parents: { 2: ['1'], 3: ['2'], 4: ['3'] },
    startNodeId: '1',
    agents: { 2: agent('A', schemaA, skillsA), 3: agent('B', null, []) },
    usedCatalog: [], usedServers: [], startPrompt: 'Go', startDocuments: [], outputStorageEnabled: false, outputFolder: null,
  });
}

test('MAF: a node without a schema compiles as before', () => {
  const code = MAFGenerator.emitMaf(mafAnalyzed(null));
  assert.equal(stamp(MAFGenerator.emitMaf(mafAnalyzed(null, [], 'claude', false))), stamp(code));
  assert.ok(!code.includes('output_schema'));
  assert.ok(!code.includes('OutputSchemas'));
  assert.ok(code.includes('        text = (await agent.run(self._framed_input())).text or ""\n'
    + '        # Mandatory post-steps: every skill bound to this node in the editor.\n'
    + '        for _skill in ad.get("skills", []):\n'));
});

test('MAF: the schema reaches the node and its turn', () => {
  const a = mafAnalyzed(MAF_SCHEMA);
  const code = MAFGenerator.emitMaf(a);
  assert.ok(code.includes('class OutputSchemas:'));
  assert.ok(code.includes('return {"response_format": {"type": "json_schema", "json_schema": {'));
  assert.ok(code.includes('"thinking": None, "output_schema": {"name":"answer","description":"The answer",'
    + '"strict":True,"schema":{"type":"object","properties":{"title":{"type":"string"}},"required":["title"],'
    + '"additionalProperties":False}}},'));
  assert.equal(code.split('"output_schema": {').length - 1, 1);
  assert.ok(code.includes('        if _schema and not _skills:\n'
    + '            text = OutputSchemas.answer(name, await agent.run(self._framed_input(),\n'
    + '                                                               options=OutputSchemas.run_options(_schema)))\n'));
  if (!noPython()) assert.equal(pyCompile(code)[0], 0);
  samePhp('MAFGenerator', 'emitMaf', a, code);
});

test('MAF: with skills the last step is shaped; a last script step carries the schema on its one turn', () => {
  const inline = mafAnalyzed(MAF_SCHEMA, [{ dir: '', inline: 'Shorten it.' }]);
  let code = MAFGenerator.emitMaf(inline);
  assert.ok(code.includes('output_schema=_schema if _i == len(_skills) - 1 else None,'));
  assert.ok(code.includes('thinking=None,\n                       output_schema=None, node_name=""):\n'));
  assert.ok(code.includes('            if output_schema:\n'
    + '                return OutputSchemas.answer(node_name, await agent.run(\n'
    + '                    material_msg, options=OutputSchemas.run_options(output_schema)))\n'));
  samePhp('MAFGenerator', 'emitMaf', inline, code);
  const script = mafAnalyzed(MAF_SCHEMA, [{ dir: '', inline: 'x' }, { dir: 'pdf-report' }]);
  code = MAFGenerator.emitMaf(script);
  assert.ok(code.includes('doc = "NEED-SCRIPTS" if output_schema else (await author.run(material_msg)).text or ""'));
  assert.ok(code.includes('_reply = await full.run(material_msg, **({"options": OutputSchemas.run_options(output_schema)}'));
  assert.ok(code.includes('                return produced[-1]\n            if output_schema:\n'
    + "                # No file declared: the step's answer, the JSON its output schema asks for, is the output.\n"
    + '                return OutputSchemas.answer(node_name, _reply)\n'));
  if (!noPython()) assert.equal(pyCompile(code)[0], 0);
  samePhp('MAFGenerator', 'emitMaf', script, code);
});

test('MAF: a provider that cannot force it is refused; a dispatcher ignores its schema', () => {
  assert.throws(() => MAFGenerator.emitMaf(mafAnalyzed(MAF_SCHEMA, [], 'copilot')), /^Error: Node "A": GitHub Copilot can't apply an output schema\./);
  const a = mafAnalyzed(MAF_SCHEMA);
  a['byId']['2']['config'] = asPhpArg({ agent_type: 'dispatcher' });
  const code = MAFGenerator.emitMaf(a);
  assert.ok(!code.includes('output_schema'));
  assert.ok(!code.includes('OutputSchemas'));
});

test('MAF: the modular package and the A2A servers', async () => {
  const [, common, nodes] = MAFGenerator.packageFiles(mafAnalyzed(MAF_SCHEMA));
  const files = Object.fromEntries(nodes.map((f) => [f.path, f.code]));
  assert.ok(files['agents/a.py'].includes('"output_schema": {"name":"answer"'));
  assert.ok(!files['agents/b.py'].includes('output_schema'));
  assert.ok(common.includes('class OutputSchemas:'));
  assert.ok(common.includes('options=OutputSchemas.run_options(_schema)'));
  const a2a = Object.fromEntries((await MAFGenerator.a2aPackage(mafAnalyzed(MAF_SCHEMA))).files.map((f: any) => [f.path, f.code]));
  assert.ok(a2a['servers/2_a.py'].includes('schema: dict | None = None) -> str:'));
  assert.ok(a2a['servers/2_a.py'].includes('output_schema=schema if i == len(skills) - 1 else None,'));
  assert.ok(!a2a['servers/3_b.py'].includes('schema'));
  assert.ok(a2a['common.py'].includes('class OutputSchemas:'));
  const plain = Object.fromEntries((await MAFGenerator.a2aPackage(mafAnalyzed(null))).files.map((f: any) => [f.path, f.code]));
  assert.ok(!(plain['servers/2_a.py'] + plain['common.py']).includes('OutputSchemas'));
});

// ---------------------------------------------------------------- NOOA (NooaOutputSchemaTest)

const SPEC = { name: 'verdict', description: 'A {graded} verdict', strict: true, schema: {
  type: 'object', additionalProperties: false, required: ['grade', 'extra'],
  properties: { grade: { type: 'integer', maximum: 5 }, extra: { type: 'object', properties: [] } } } };

/** start -> (A || B) -> C -> output; C has the schema (and, with skills, two skills). */
function diamond(skills = false, schema = true): any {
  const ag = (n: string, p: string) => ({ name: n, systemPrompt: n, provider: p, model: 'm', temperature: null, max_tokens: null,
    tools: [], skill_content: '', skills: [], documents: [] });
  const a: any = {
    workflow: { id: 9, name: 'Diamond' },
    byId: { 1: { id: '1', type: 'start', config: [] }, 2: { id: '2', type: 'agent', config: [] }, 3: { id: '3', type: 'agent', config: [] },
      4: { id: '4', type: 'agent', config: [] }, 5: { id: '5', type: 'output', config: [] } },
    order: ['1', '2', '3', '4', '5'],
    layers: [['1'], ['2', '3'], ['4'], ['5']],
    parents: { 2: ['1'], 3: ['1'], 4: ['2', '3'], 5: ['4'] },
    edges: [{ from: '1', to: '2' }, { from: '1', to: '3' }, { from: '2', to: '4' }, { from: '3', to: '4' }, { from: '4', to: '5' }],
    startNodeId: '1',
    agents: { 2: ag('A', 'claude'), 3: ag('B', 'openai'), 4: ag('C', 'gemini') },
    usedCatalog: [], usedServers: [], startPrompt: 'go', startDocuments: [], outputStorageEnabled: false, outputFolder: null,
  };
  if (skills) a.agents[4].skills = [{ inline: 'Draft it.' }, { inline: 'Grade it.' }];
  if (schema) a.agents[4].output_schema = SPEC;
  return asPhpArg(a);
}

test('NOOA: a workflow without a schema is unchanged', () => {
  const code = NOOAGenerator.emitNooa(diamond(true, false));
  assert.ok(!code.includes('OutputSchema'));
  assert.ok(code.includes('text = str(await ad["cls"]().respond("\\n".join(parts)) or "")'));
  assert.ok(code.includes('text = await run_skill(_skill, text, request, ad)'));
});

test("NOOA: the node's respond() returns the schema's answer type", () => {
  const a = diamond();
  const code = NOOAGenerator.emitNooa(a);
  assert.ok(code.includes('class OutputSchema:'));
  assert.ok(code.includes('return Annotated[Any, Field(description=about), WithJsonSchema(schema), AfterValidator(check)]'));
  assert.ok(code.includes('CAnswer = OutputSchema.answer_type({"name":"verdict","description":"A {graded} verdict","schema":{"type":"object","additionalProperties":False,'));
  assert.ok(code.includes('"extra":{"type":"object","properties":{}}'));
  assert.ok(code.includes('    async def respond(self, prompt: str) -> CAnswer:'));
  assert.ok(code.includes('output schema \\"verdict\\" (A (graded) verdict)'));
  assert.ok(code.includes('"skills": [], "output_schema": "verdict"},'));
  assert.ok(code.includes('text = await OutputSchema.respond(ad, "\\n".join(parts))'));
  assert.equal(code.split('-> str:\n        "Complete this node').length - 1, 2);
  if (!noPython()) assert.equal(pyCompile(code)[0], 0);
  samePhp('NOOAGenerator', 'emitNooa', a, code);
});

test('NOOA: with skills the last step carries the schema, and a file the last script step produced stays the output', () => {
  const a = diamond(true);
  const code = NOOAGenerator.emitNooa(a);
  assert.ok(!code.includes('-> CAnswer:\n        "Complete this node'));
  assert.ok(code.includes('class CFinalStep(SkillStepAgent):'));
  assert.ok(code.includes('    async def apply(self, task: str) -> CAnswer:'));
  assert.ok(code.includes('"output_schema": "verdict", "final_step": CFinalStep}'));
  assert.ok(code.includes('async def skill_step(skill, prior, request, ad) -> str:'));
  assert.ok(code.includes('text = await OutputSchema.skill_step(_skill, text, request, ad)'));
  assert.ok(code.includes('            step_dir = OutputSchema.step_dir.get()\n'
    + '            if step_dir and _LAST_SKILL_OUTPUTS.get(step_dir):\n'
    + '                return value'));
  assert.ok(code.includes('        if produced:\n'
    + "            print(f\"  [skill] deliverable: file produced by the '{dir_name}' script\", flush=True)\n"
    + '            return produced[-1]\n'
    + '        return answer\n'));
  assert.ok(code.includes("list the file in read_outputs: that file is the node's output. Otherwise: Return the answer as a JSON value"));
  if (!noPython()) assert.equal(pyCompile(code)[0], 0);
  samePhp('NOOAGenerator', 'emitNooa', a, code);
});

test('NOOA: agents in files hold the answer type beside the class; each A2A server runs its node through OutputSchema', async () => {
  const a = diamond(true);
  a['package'] = true;
  const [, commonPy, nodes] = NOOAGenerator.packageFiles(a);
  const files = Object.fromEntries(nodes.map((f) => [f.path, f.code]));
  assert.ok(commonPy.includes('class OutputSchema:'));
  assert.ok(commonPy.includes('text = await OutputSchema.skill_step(_skill, text, request, ad)'));
  assert.ok(files['agents/c.py'].includes('CAnswer = OutputSchema.answer_type('));
  assert.ok(files['agents/c.py'].includes('class CFinalStep(SkillStepAgent):'));
  assert.ok(!files['agents/a.py'].includes('OutputSchema'));
  const srv = Object.fromEntries((await NOOAGenerator.a2aPackage(diamond())).files.map((f: any) => [f.path, f.code]));
  assert.ok(srv['servers/4_c.py'].includes('text = await OutputSchema.respond(ad, request_text)'));
  assert.ok(srv['servers/4_c.py'].includes('text = await OutputSchema.skill_step(skill, text, request_text, ad)'));
  assert.ok(srv['common.py'].includes('class OutputSchema:'));
  const plain = Object.fromEntries((await NOOAGenerator.a2aPackage(diamond(false, false))).files.map((f: any) => [f.path, f.code]));
  assert.ok(plain['servers/4_c.py'].includes('text = str(await ad["cls"]().respond(request_text) or "")'));
});

test('NOOA: empty objects come back as objects and empty lists stay lists', () => {
  const a = diamond();
  a['agents']['4']['output_schema']['schema'] = asPhpArg({ type: 'object', required: [],
    properties: { required: [], list: { type: 'array', items: [] } } });
  const code = NOOAGenerator.emitNooa(a);
  assert.ok(code.includes('"schema":{"type":"object","required":[],"properties":{"required":{},"list":{"type":"array","items":{}}}}'));
  samePhp('NOOAGenerator', 'emitNooa', a, code);
});

test("NOOA: a dispatcher's schema is left out; an answer type name never shadows a node class", () => {
  const w = wf64Analyzed();
  const with_ = deepCopy(w);
  with_['agents']['2']['output_schema'] = asPhpArg(SPEC);
  assert.equal(stamp(NOOAGenerator.emitNooa(with_)), stamp(NOOAGenerator.emitNooa(w)));
  const a = diamond();
  a['agents']['2']['name'] = 'C Answer';
  const code = NOOAGenerator.emitNooa(a);
  assert.ok(code.includes('class CAnswer(Agent'));
  assert.ok(code.includes('CAnswer_4 = OutputSchema.answer_type('));
  assert.ok(code.includes('async def respond(self, prompt: str) -> CAnswer_4:'));
  samePhp('NOOAGenerator', 'emitNooa', a, code);
});

// ---------------------------------------------------------------- LangGraph (LangGraphOutputSchemaTest)

const LG_SCHEMA = { name: 'memo', strict: true, schema: { type: 'object',
  properties: { title: { type: 'string' }, done: { type: 'boolean' } }, required: ['title'] } };

function lgAgent(name: string, extra: Record<string, any> = {}): any {
  return { type: 'agent-template', agent_name: name, agent_type: 'standard', instructions: `You are ${name}.`,
    agent_provider: 'claude', model: 'claude-sonnet-4-5', tools: [], settings: { temperature: 0.7, max_tokens: 4096 }, ...extra };
}

function lgChain(agents: any[]): any {
  const nodes: any[] = [{ id: '1', node_type: 'start', config: { type: 'start', prompt: 'go' } }];
  const edges: any[] = [];
  let prev = '1';
  agents.forEach((cfg, i) => {
    const id = String(i + 2);
    nodes.push({ id, node_type: 'agent', config: cfg });
    edges.push({ from: prev, to: id, from_port: 'output_1' });
    prev = id;
  });
  nodes.push({ id: '9', node_type: 'output', config: { type: 'output' } });
  edges.push({ from: prev, to: '9', from_port: 'output_1' });
  return { nodes, edges };
}

/** All of a LangGraph compile's text (single / modular / a2a), or the refusal. */
async function lgFiles(graph: any, form: string, orchestration = 'workflow'): Promise<string> {
  const { gen, cleanup } = memoryGenerator({ workflow: { id: 44, name: 'Schema run', user_id: '3', orchestration }, user_id: '3', graph,
    sql: ["INSERT INTO system_llm_settings (provider_key, model, enabled) VALUES ('claude', 'claude-sonnet-4-5', 1)"] }, LangGraphGenerator);
  try {
    const r = await gen.generate(44, '3', { modular: form === 'modular', a2a: form === 'a2a' });
    return r.files ? r.files.map((f: any) => f.code).join('\n') : r.code;
  } finally {
    cleanup();
  }
}

test('LangGraph: a workflow without a schema carries no schema runtime', async () => {
  for (const form of ['single', 'modular', 'a2a']) {
    const all = await lgFiles(lgChain([lgAgent('Maker')]), form);
    for (const s of ['OutputSchema', 'response_format', '"output_schema"']) assert.ok(!all.includes(s), `${form}: ${s}`);
  }
});

test('LangGraph: the schema is frozen into the node entry', async () => {
  for (const form of ['single', 'modular']) {
    const all = await lgFiles(lgChain([lgAgent('Maker', { output_schema: LG_SCHEMA })]), form);
    assert.ok(all.includes('"output_schema": {"name":"memo","description":"","strict":True,"schema":{"type":"object",'
      + '"properties":{"title":{"type":"string"},"done":{"type":"boolean"}},"required":["title"]}},'), form);
    assert.ok(all.includes('class OutputSchema:'));
    assert.ok(all.includes('create_react_agent(self.llm, tools, response_format=fmt)'));
    assert.ok(all.includes('def run_step(self, skill: dict, prior: str, llm, fmt=None) -> str:'));
    assert.ok(all.includes('def react(self, llm, tools: list, fmt=None):'));
  }
});

test('LangGraph: only the A2A server whose node has a schema carries the schema runtime', async () => {
  const { gen, cleanup } = memoryGenerator({ workflow: { id: 44, name: 'Schema run', user_id: '3' }, user_id: '3',
    graph: lgChain([lgAgent('Maker', { output_schema: LG_SCHEMA }), lgAgent('Reader')]) }, LangGraphGenerator);
  try {
    const files = (await gen.generate(44, '3', { a2a: true })).files.map((f: any) => f.code as string);
    const maker = files.filter((c: string) => c.includes('"display": "Maker"') && c.includes('NODE = {'));
    const reader = files.filter((c: string) => c.includes('"display": "Reader"') && c.includes('NODE = {'));
    assert.equal(maker.length, 1);
    assert.ok(maker[0].includes('class OutputSchema:'));
    assert.ok(!reader[0].includes('OutputSchema'), 'a server whose node has no schema is unchanged');
  } finally {
    cleanup();
  }
});

test("LangGraph: a dispatcher's schema is not applied", async () => {
  const graph = { nodes: [
    { id: '1', node_type: 'start', config: { type: 'start', prompt: 'go' } },
    { id: '2', node_type: 'agent', config: lgAgent('Router', { agent_type: 'dispatcher', output_schema: LG_SCHEMA }) },
    { id: '3', node_type: 'agent', config: lgAgent('Billing') },
    { id: '4', node_type: 'agent', config: lgAgent('Support') },
  ], edges: [{ from: '1', to: '2', from_port: 'output_1' }, { from: '2', to: '3', from_port: 'output_1' }, { from: '2', to: '4', from_port: 'output_1' }] };
  const all = await lgFiles(graph, 'single');
  assert.ok(all.includes('"kind": "dispatcher"'));
  assert.ok(!all.includes('"output_schema"'));
  assert.ok(!all.includes('OutputSchema'));
});

test('LangGraph: swarm packaging refuses a schema, naming the node', async () => {
  const graph = { nodes: [
    { id: '1', node_type: 'start', config: { type: 'start', prompt: 'go' } },
    { id: '2', node_type: 'agent', config: lgAgent('Planner', { output_schema: LG_SCHEMA }) },
    { id: '3', node_type: 'agent', config: lgAgent('Booker') },
  ], edges: [{ from: '1', to: '2', from_port: 'output_1' }, { from: '1', to: '3', from_port: 'output_1' }] };
  await assert.rejects(lgFiles(graph, 'modular', 'swarm'), { message: 'Node "Planner": an output schema is not supported by the swarm packaging yet. '
    + 'Remove its output schema, or turn off "Run as a swarm" in the workflow settings.' });
});

test('LangGraph: a schema node on a provider that cannot force it is refused', async () => {
  await assert.rejects(lgFiles(lgChain([lgAgent('Cheap', { agent_provider: 'kimi', output_schema: LG_SCHEMA })]), 'single'),
    { message: "Node \"Cheap\": Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema." });
});

test('a saved schema that is not found refuses the compile; a dispatcher is never refused', async () => {
  const d = installSqliteDb();
  d.exec('CREATE TABLE workflow_schemas (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, description TEXT, schema_json TEXT, strict INTEGER, created_at TEXT, updated_at TEXT)');
  d.prepare('INSERT INTO workflow_schemas (id, user_id, name, description, schema_json, strict) VALUES (?, ?, ?, ?, ?, ?)')
    .run(9, 7, 'memo', 'A memo', JSON.stringify(SCHEMA), 1);
  assert.notEqual(await OutputSchemaCompile.ofNode(asPhpArg({ output_schema_id: 9 }), pools.db, 7, 'Writer'), null);
  for (const [id, uid] of [[42, 7], [9, 8]]) {   // missing, and another user's
    await assert.rejects(OutputSchemaCompile.ofNode(asPhpArg({ output_schema_id: id }), pools.db, uid, 'Writer'),
      { message: `Node "Writer": saved output schema #${id} was not found among your schemas. Pick another one in the node's form, or remove it.` });
  }
  assert.equal(await OutputSchemaCompile.ofNode(asPhpArg({ agent_type: 'dispatcher', output_schema_id: 42 }), pools.db, 7, 'Router'), null);
});
