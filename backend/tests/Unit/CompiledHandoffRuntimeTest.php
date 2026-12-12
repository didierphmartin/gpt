<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\CompiledRuntimeEmit;
use PHPUnit\Framework\TestCase;

/** The node output contract (text, data, files) as the compiled programs carry it, run with system python3. */
final class CompiledHandoffRuntimeTest extends TestCase
{
    /** Runs $snippet after the handoff block; the snippet prints one JSON value, returned decoded. */
    private function py(string $snippet): mixed
    {
        $dir = sys_get_temp_dir() . '/handoff-' . bin2hex(random_bytes(4));
        mkdir($dir);
        $file = $dir . '/t.py';
        file_put_contents($file, CompiledRuntimeEmit::handoffBlock() . "\n\nimport json as _j, tempfile as _tf\n" . $snippet . "\n");
        $out = [];
        exec('python3 ' . escapeshellarg($file) . ' 2>&1', $out, $rc);
        self::assertSame(0, $rc, implode("\n", $out));
        return json_decode(implode("\n", $out), true);
    }

    public function testConstantsAreVerbatim(): void
    {
        $r = $this->py('print(_j.dumps([list(PROTOCOLS), DATA_LIMIT, INSTRUCTION_LINE, PASS_ON_REMINDER]))');
        self::assertSame(['mcp-resource', 'node-output'], $r[0]);
        self::assertSame(262144, $r[1]);
        self::assertSame('Only what you pass with pass_on(text, data, files) reaches the next node; your reply alone is passed as text. pass_on(forward: true) passes on everything this node received (text, data, files) unchanged.', $r[2]);
        self::assertStringStartsWith('You ended your turn without calling pass_on, so nothing reaches the next node.', $r[3]);
        self::assertStringEndsWith('reply with your STOP line instead.', $r[3]);
    }

    public function testValidateTextDataSize(): void
    {
        $r = $this->py(<<<'PY'
print(_j.dumps([validate({"text": "hi"}), validate({"data": [1]}), validate({"data": {"x": "a" * 262145}}),
                validate({"data": {"a": 1}})["ok"], validate({"forward": "yes"}), validate({"forward": True}),
                validate({"text": 5}), validate({"files": "x"}), validate({"files": [3]})]))
PY);
        self::assertSame(['ok' => true, 'envelope' => ['text' => 'hi']], $r[0]);
        self::assertSame('data must be a JSON object', $r[1]['error']);
        self::assertSame('data is larger than 256 KB', $r[2]['error']);
        self::assertTrue($r[3]);
        self::assertSame('forward must be true or false', $r[4]['error']);
        self::assertSame(['ok' => true, 'envelope' => ['forward' => true]], $r[5]);
        self::assertSame('text must be a string', $r[6]['error']);
        self::assertSame('files must be an array of {name, ref, type}', $r[7]['error']);
        self::assertSame('each file must be {name, ref, type}', $r[8]['error']);
    }

    public function testValidateFiles(): void
    {
        $r = $this->py(<<<'PY'
def f(n, ref="node-output:/a"):
    return {"files": [{"name": n, "ref": ref, "type": "t"}]}
bad = [validate(f(n)).get("error", "") for n in ["../a", "/a", "a\\b", "a//b", "a/../b", ""]]
print(_j.dumps({"bad": bad, "proto": validate(f("a", "https://x/a")), "ok": validate({"files": [{"name": "d/a.txt", "ref": "node-output:/a", "type": "text/plain"}]}),
  "reserved": validate(f("data.json", "node-output:/x.json")), "reserved2": validate({"data": {"a": 1}, **f("data.json", "node-output:/x.json")}),
  "sub": validate(f("sub/data.json", "node-output:/x.json"))["ok"], "notype": validate({"files": [{"name": "a", "ref": "node-output:/a"}]})}))
PY);
        foreach ($r['bad'] as $e) {
            self::assertStringStartsWith('invalid name "', $e);
        }
        self::assertSame('unsupported protocol "https" (allowed: mcp-resource, node-output)', $r['proto']['error']);
        self::assertTrue($r['ok']['ok']);
        self::assertSame('d/a.txt', $r['ok']['envelope']['files'][0]['name']);
        self::assertMatchesRegularExpression('/data\.json.*reserved/', $r['reserved']['error']);
        self::assertMatchesRegularExpression('/data\.json.*reserved/', $r['reserved2']['error']);
        self::assertTrue($r['sub']);
        self::assertSame('', $r['notype']['envelope']['files'][0]['type']);
    }

    public function testParseRef(): void
    {
        $r = $this->py(<<<'PY'
print(_j.dumps([parse_ref("mcp-resource://codemap/codemap://export/t1/model.json"), parse_ref("mcp-resource://Share%20Point/x")["server"],
  parse_ref("node-output:/a/b.json"), "error" in parse_ref("ftp://x"), parse_ref("node-output:/"), parse_ref("mcp-resource://s/"),
  parse_ref("mcp-resource://%E0%A4%A/x"), parse_ref(None)]))
PY);
        self::assertSame(['protocol' => 'mcp-resource', 'server' => 'codemap', 'uri' => 'codemap://export/t1/model.json'], $r[0]);
        self::assertSame('Share Point', $r[1]);
        self::assertSame(['protocol' => 'node-output', 'path' => 'a/b.json'], $r[2]);
        self::assertTrue($r[3]);
        self::assertSame(['error' => 'invalid node-output ref "node-output:/"'], $r[4]);
        self::assertSame(['error' => 'invalid mcp-resource ref "mcp-resource://s/"'], $r[5]);
        self::assertSame(['error' => 'invalid mcp-resource ref "mcp-resource://%E0%A4%A/x"'], $r[6]);
        self::assertSame(['error' => 'unsupported protocol "" (allowed: mcp-resource, node-output)'], $r[7]);
    }

    public function testPassOnTool(): void
    {
        $t = $this->py('print(_j.dumps(PASS_ON_TOOL))');
        self::assertSame('pass_on', $t['name']);
        self::assertStringContainsString('mcp-resource', $t['description']);
        self::assertStringContainsString('node-output', $t['description']);
        self::assertSame(['forward', 'text', 'data', 'files'], array_keys($t['input_schema']['properties']));
        self::assertSame(['name', 'ref', 'type'], $t['input_schema']['properties']['files']['items']['required']);
        self::assertSame('Relative file name, e.g. "model.json".', $t['input_schema']['properties']['files']['items']['properties']['name']['description']);
    }

    public function testMergePrecedenceAndReply(): void
    {
        $r = $this->py(<<<'PY'
declared = {"summary": "S", "files": {"a.json": "{}", "b.bin": b"\x01\x02"}}
m = merge(declared, {"data": {"a": 1}}, "reply")
m2 = merge(declared, {"text": "T", "files": [{"name": "x", "ref": "node-output:/x", "type": "t", "content": "c"}]}, "reply")
print(_j.dumps([m, m2, merge(None, None, "just the reply"), merge(None, {"data": {"k": 1}}, "ignored"), merge({"summary": "", "files": {}}, None, "r"),
                merge(None, {"files": [{"name": "x", "ref": "node-output:/x", "type": "t"}]}, "r")]))
PY);
        self::assertSame(['a.json', 'b.bin'], array_column($r[0]['files'], 'name'));
        self::assertSame('node-output:/a.json', $r[0]['files'][0]['ref']);
        self::assertSame('application/json', $r[0]['files'][0]['type']);
        self::assertSame('application/octet-stream', $r[0]['files'][1]['type']);
        self::assertSame(['a' => 1], $r[0]['data']);
        self::assertSame('S', $r[0]['text']);
        self::assertArrayNotHasKey('content', $r[0]['files'][0]);   // contents travel beside the envelope
        self::assertSame('T', $r[1]['text']);
        self::assertSame(['x'], array_column($r[1]['files'], 'name'));
        self::assertArrayNotHasKey('content', $r[1]['files'][0]);
        self::assertSame(['text' => 'just the reply'], $r[2]);
        self::assertSame(['data' => ['k' => 1]], $r[3]);      // with a pass_on, the reply is never passed on
        self::assertSame([], $r[4]);
        self::assertSame(['x'], array_column($r[5]['files'], 'name'));
    }

    public function testForward(): void
    {
        $r = $this->py(<<<'PY'
a = {"text": "one", "data": {"a": 1, "b": 1}, "files": [{"name": "m.json", "ref": "node-output:/m", "type": "t"}, {"name": "k", "ref": "node-output:/k1", "type": "t"}]}
b = {"text": "", "data": {"b": 2}, "files": [{"name": "k", "ref": "node-output:/k2", "type": "t"}]}
c = {"text": "three"}
print(_j.dumps([forward([a, b, c]), forward([]), forward([{"text": "x"}])]))
PY);
        self::assertSame('one' . "\n\n" . 'three', $r[0]['text']);
        self::assertSame(['a' => 1, 'b' => 2], $r[0]['data']);
        self::assertSame(['m.json', 'k'], array_column($r[0]['files'], 'name'));
        self::assertSame('node-output:/k2', $r[0]['files'][1]['ref']);   // a name received twice keeps the last sender's file
        self::assertSame([], $r[1]);
        self::assertSame(['text' => 'x'], $r[2]);
    }

    public function testInputBlockAndCarriesParts(): void
    {
        $r = $this->py(<<<'PY'
env = {"text": "T", "data": {"a": 1}, "files": [{"name": "model.json", "ref": "node-output:/m", "type": "application/json"}, {"name": "big", "ref": "node-output:/b", "type": ""}]}
print(_j.dumps([input_block("1 · Model", env, {"model.json": 2, "big": 2048}), input_block("N", {}, {}), carries_parts({"text": "x"}), carries_parts({"text": "x", "files": []}),
                carries_parts({"data": {}}), carries_parts({"files": [{"name": "a"}]}), carries_parts(None)]))
PY);
        self::assertSame("Input from node \"1 · Model\":\nT\ndata: {\"a\":1} (also in /scratch/input/1___Model/data.json)\n"
            . 'files (in /scratch/input/1___Model/): model.json (application/json, 2 B), big (unknown, 2 KB)', $r[0]);
        self::assertSame('Input from node "N":', $r[1]);
        self::assertSame([false, false, true, true, false], array_slice($r, 2));
    }

    public function testStageForAgent(): void
    {
        $r = $this->py(<<<'PY'
e = lambda n, c: {"data": {"a": 1}, "files": [{"name": "m.json", "ref": "node-output:/" + n, "type": "application/json"}]}
s = stage_for_agent("/x", [("N", e("1", 0), {"node-output:/1": b"{}"}), ("N", {"files": [{"name": "m.json", "ref": "node-output:/2", "type": "t"}]}, {"node-output:/2": b"\xff\x00"}), ("O", {"text": "t"}, {})])
print(_j.dumps({k: (list(v) if k.endswith("m.json") else v.decode()) for k, v in s.items()}))
PY);
        self::assertSame(['/scratch/input/N/m.json', '/scratch/input/N/data.json'], array_keys($r));
        self::assertSame([255, 0], $r['/scratch/input/N/m.json']);      // the last sender with that name wins; every value is bytes
        self::assertSame('{"a":1}', $r['/scratch/input/N/data.json']);
    }

    public function testStageForCodeWritesRealFiles(): void
    {
        $r = $this->py(<<<'PY'
d = _tf.mkdtemp()
taken = set()
files = stage_for_code(d, "1 · Model", "3", {"files": [{"name": "sub/a.txt", "ref": "node-output:/a", "type": "text/plain"}], "data": {"x": 1}}, {"node-output:/a": b"hello"}, taken)
import os
print(_j.dumps({"files": files, "d": d, "text": open(files[0]["path"], "rb").read().decode(), "taken": sorted(taken), "data_json": os.path.exists(d + "/input/1___Model/data.json"),
   "none": stage_for_code(d, "Z", "4", {"text": "t"}, {}, taken), "taken2": sorted(taken)}))
PY);
        $p = $r['d'] . '/input/1___Model/sub/a.txt';
        self::assertSame([['name' => 'sub/a.txt', 'ref' => 'node-output:/a', 'type' => 'text/plain', 'path' => $p]], $r['files']);
        self::assertSame('hello', $r['text']);
        self::assertSame(['1___Model'], $r['taken']);
        self::assertFalse($r['data_json']);
        self::assertSame([], $r['none']);
        self::assertSame(['1___Model'], $r['taken2']);   // a sender with no files takes no folder
    }

    public function testStagedFolderCollision(): void
    {
        $r = $this->py(<<<'PY'
d = _tf.mkdtemp()
taken = set()
env = lambda ref: {"files": [{"name": "a.json", "ref": ref, "type": "application/json"}]}
f1 = stage_for_code(d, "Reader", "5", env("node-output:/A"), {"node-output:/A": b"A"}, taken)
f2 = stage_for_code(d, "Reader", "9", env("node-output:/B"), {"node-output:/B": b"B"}, taken)
print(_j.dumps({"d": d, "p": [f1[0]["path"], f2[0]["path"]], "c": [open(f1[0]["path"]).read(), open(f2[0]["path"]).read()], "taken": sorted(taken)}))
PY);
        self::assertSame([$r['d'] . '/input/Reader/a.json', $r['d'] . '/input/Reader_9/a.json'], $r['p']);
        self::assertSame(['A', 'B'], $r['c']);
        self::assertSame(['Reader', 'Reader_9'], $r['taken']);
    }

    public function testStagedDataJsonSurvivesSkillRuntimeStageInputs(): void
    {
        $head = "from __future__ import annotations\nimport os, sys, subprocess, threading, json, re, time, asyncio, shutil\n"
            . "from functools import cached_property\ndef node_print(line):\n    pass\nPACKAGE_DIR = '.'\n";
        $dir = sys_get_temp_dir() . '/handoff-si-' . bin2hex(random_bytes(4));
        mkdir($dir);
        $py = $head . CompiledRuntimeEmit::handoffBlock() . "\n" . \AgentTeam\Services\LangGraphRuntime::skillRuntimeBlock(true) . <<<'PY'

rt = SkillRuntime("skills", "out", sys.argv[1])
data = {"a": "l1\nl2\nl3\nl4\nl5\nl6\nl7", "q": 'say "hi"'}
staged = stage_for_agent(sys.argv[1], [("N", {"data": data, "files": [{"name": "m.json", "ref": "node-output:/m", "type": "application/json"}]},
                                       {"node-output:/m": json.dumps({"k": "1\n2\n3\n4\n5\n6\n7"}, separators=(",", ":")).encode()})])
rt._stage_inputs(staged, sys.argv[1] + "/out")
back = json.load(open(sys.argv[1] + "/input/N/data.json"))
m = json.load(open(sys.argv[1] + "/input/N/m.json"))
print("RESULT " + json.dumps([back == data, m == {"k": "1\n2\n3\n4\n5\n6\n7"}]))
PY;
        file_put_contents("$dir/p.py", $py);
        $out = [];
        exec('python3 ' . escapeshellarg("$dir/p.py") . ' ' . escapeshellarg($dir) . ' 2>&1', $out, $rc);
        self::assertSame(0, $rc, implode("\n", $out));
        self::assertContains('RESULT [true, true]', $out, implode("\n", $out));
        exec('rm -rf ' . escapeshellarg($dir));
    }

    /**
     * Two passes staging the same sender's files (an agent pass restages them before each script, code nodes stage
     * theirs) while a script reads them: a reader never sees a file half written.
     */
    public function testConcurrentStagingNeverShowsAHalfWrittenFile(): void
    {
        $head = "from __future__ import annotations\nimport os, sys, subprocess, threading, json, re, time, asyncio, shutil\n"
            . "from functools import cached_property\ndef node_print(line):\n    print(line)\nPACKAGE_DIR = '.'\n";
        $dir = sys_get_temp_dir() . '/handoff-race-' . bin2hex(random_bytes(4));
        mkdir($dir);
        $py = $head . CompiledRuntimeEmit::handoffBlock() . "\n" . \AgentTeam\Services\LangGraphRuntime::skillRuntimeBlock(true) . <<<'PY'

root = sys.argv[1]
rt = SkillRuntime("skills", "out", root)
big = lambda c: {"v": c * 2000000}
agent = [stage_for_agent(root, [("N", {"data": big(c), "files": [{"name": "m.json", "ref": "r", "type": "application/json"}]},
                                 {"r": json.dumps(big(c)).encode()})]) for c in "AB"]
code_env = {"files": [{"name": "m.json", "ref": "r", "type": "application/json"}]}
stop, bad, reads = threading.Event(), [], [0]

def write(i):
    for n in range(40):
        rt._stage_inputs(agent[(i + n) % 2], root + "/out")
        stage_for_code(root + "/code", "N", "1", code_env, {"r": json.dumps(big("AB"[(i + n) % 2])).encode()}, set())

def read():
    while not stop.is_set():
        for p in (root + "/input/N/data.json", root + "/input/N/m.json", root + "/code/input/N/m.json"):
            try:
                with open(p, "rb") as fh:
                    raw = fh.read()
            except FileNotFoundError:
                continue
            try:
                json.loads(raw)
                reads[0] += 1
            except ValueError:
                bad.append((p, len(raw)))

r = threading.Thread(target=read)
r.start()
ws = [threading.Thread(target=write, args=(i,)) for i in range(2)]
for w in ws:
    w.start()
for w in ws:
    w.join()
stop.set()
r.join()
left = [n for n in os.listdir(root + "/input/N") + os.listdir(root + "/code/input/N") if n.startswith(".staging-")]
print("RESULT " + json.dumps({"bad": bad[:3], "reads": reads[0] > 0, "left": left}))
PY;
        file_put_contents("$dir/p.py", $py);
        $out = [];
        exec('python3 ' . escapeshellarg("$dir/p.py") . ' ' . escapeshellarg($dir) . ' 2>&1', $out, $rc);
        exec('rm -rf ' . escapeshellarg($dir));
        self::assertSame(0, $rc, implode("\n", $out));
        self::assertContains('RESULT {"bad": [], "reads": true, "left": []}', $out, implode("\n", $out));
    }

    public function testIsStopIsTheReplysLastNonEmptyLine(): void
    {
        $r = $this->py('print(_j.dumps([is_stop("ok\nSTOP: validate: failed\n\n"), is_stop("STOP: x\nfine"), is_stop("  STOP: y  "), is_stop(""), is_stop(None), is_stop("STOPPED")]))');
        self::assertSame(['STOP: validate: failed', null, 'STOP: y', null, null, null], $r);
    }

    public function testBothLangGraphFormsEmbedTheBlockOnce(): void
    {
        $block = CompiledRuntimeEmit::handoffBlock();
        self::assertStringContainsString('def stage_for_code(', $block);
        $src = file_get_contents(__DIR__ . '/../../src/AgentTeam/Services/LangGraphGenerator.php');
        // the single file, common.py, the A2A orchestrator.py (whose WorkflowGraph uses it too) and each A2A agent file
        // (whose Node classes use it)
        self::assertSame(4, substr_count($src, 'CompiledRuntimeEmit::handoffBlock()'));
    }
}
