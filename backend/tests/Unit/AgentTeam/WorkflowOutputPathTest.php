<?php

declare(strict_types=1);

use AgentTeam\Services\WorkflowOutputStorage;
use PHPUnit\Framework\TestCase;

/**
 * A workflow's output_folder is the user's own text: with `..` segments it reached any file the web server can
 * read (GET /workflows/{id}/outputs/.env returned backend/.env) and wrote anywhere it can write.
 */
final class WorkflowOutputPathTest extends TestCase
{
    private PDO $db;
    private string $base;
    private string $secret;

    protected function setUp(): void
    {
        $this->db = new PDO('sqlite::memory:');
        $this->db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $this->db->exec('CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY, name TEXT, user_id INTEGER, output_storage_enabled INTEGER, output_folder TEXT)');
        $this->db->exec('CREATE TABLE users (id INTEGER PRIMARY KEY, storage_provider TEXT, storage_folder TEXT)');
        $this->db->exec("INSERT INTO users VALUES (7, 'local', 'synergyAI')");

        $root = sys_get_temp_dir() . '/wf_out_test_' . bin2hex(random_bytes(6));
        $this->base = $root . '/outputs';
        // The outputs folder for this user exists (as after a first saved run), so `..` would resolve.
        mkdir($this->base . '/7/synergyaichatroot/synergyAI', 0700, true);
        $this->secret = $root . '/secret.env';
        file_put_contents($this->secret, 'JWT_SECRET=top');
    }

    private function storage(): WorkflowOutputStorage
    {
        return new WorkflowOutputStorage($this->db, ['workflow_outputs_path' => $this->base]);
    }

    private function workflow(?string $folder): void
    {
        $this->db->exec('DELETE FROM agent_workflows');
        $stmt = $this->db->prepare("INSERT INTO agent_workflows VALUES (1, 'Flow', 7, 1, ?)");
        $stmt->execute([$folder]);
    }

    public function testDotDotFolderCannotReadOutsideTheOutputs(): void
    {
        $this->workflow('../../..');
        $res = $this->storage()->getOutput(1, 7, 'secret.env');
        $this->assertFalse($res['success']);
        $this->assertArrayNotHasKey('content', $res);
    }

    public function testDotDotFilenameIsRefused(): void
    {
        $this->workflow(null);
        $res = $this->storage()->getOutput(1, 7, '..');
        $this->assertFalse($res['success']);
        foreach (['synergyAI/../../../..', 'a/..\\..', "a\0b"] as $folder) {
            $this->workflow($folder);
            $this->assertFalse($this->storage()->getOutput(1, 7, 'secret.env')['success'], $folder);
        }
    }

    public function testDotDotFolderCannotWriteOrList(): void
    {
        $this->workflow('../../..');
        $this->assertFalse($this->storage()->saveOutput(1, 7, ['x' => 1])['success']);
        $this->assertFalse($this->storage()->listOutputs(1, 7)['success']);
        $this->assertSame(['outputs', 'secret.env'], array_values(array_diff(scandir(dirname($this->base)), ['.', '..'])));
    }

    public function testNormalFoldersStillWork(): void
    {
        foreach (['synergyAI/outputs/workflow/', '/abs/looking/folder', 'my..notes'] as $folder) {
            $this->workflow($folder);
            $saved = $this->storage()->saveOutput(1, 7, ['answer' => 42]);
            $this->assertTrue($saved['success'], $folder);
            $read = $this->storage()->getOutput(1, 7, $saved['filename']);
            $this->assertTrue($read['success'], $folder);
            $this->assertStringContainsString('42', $read['content']);
            $this->assertCount(1, array_filter($this->storage()->listOutputs(1, 7)['files'], fn($f) => $f['name'] === $saved['filename']));
        }
    }
}
