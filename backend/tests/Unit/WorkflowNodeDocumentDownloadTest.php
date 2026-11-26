<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Controllers\WorkflowController;
use AgentTeam\Services\StartDocumentStore;
use PDO;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Tests\Unit\AgentTeam\RobotSchema;

/** The controller with its document store pointed at a temp folder (no universalFS, no real database). */
final class DocWorkflowController extends WorkflowController
{
    public static string $root = '';
    protected function nodeDocumentStore(int $userId): StartDocumentStore
    {
        return new StartDocumentStore('user_' . $userId, fn() => null, self::$root);
    }
}

final class WorkflowNodeDocumentDownloadTest extends TestCase
{
    private PDO $db;
    private string $root;
    private int $nodeId;

    protected function setUp(): void
    {
        $this->db = new PDO('sqlite::memory:');
        RobotSchema::create($this->db);
        $this->root = sys_get_temp_dir() . '/nodedoc_' . bin2hex(random_bytes(4));
        $dir = $this->root . '/synergyaichatroot/user_2/workflow_docs/75';
        mkdir($dir, 0777, true);
        file_put_contents($dir . '/doc_1_memo.docx', "PK\x03\x04bytes");
        DocWorkflowController::$root = $this->root;
        $this->nodeId = (int) $this->db->query("SELECT id FROM workflow_nodes WHERE workflow_id = 75 AND node_type = 'output'")->fetchColumn();
        $cfg = ['type' => 'output', 'documents' => [[
            'id' => 'doc_1', 'name' => 'memo.docx', 'path' => 'workflow_docs/75/doc_1_memo.docx',
            'mimeType' => 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ]]];
        $this->db->prepare('UPDATE workflow_nodes SET config = ? WHERE id = ?')->execute([json_encode($cfg), $this->nodeId]);
    }

    protected function tearDown(): void
    {
        $it = new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator($this->root, \FilesystemIterator::SKIP_DOTS), \RecursiveIteratorIterator::CHILD_FIRST);
        foreach ($it as $f) {
            $f->isDir() ? rmdir($f->getPathname()) : unlink($f->getPathname());
        }
        rmdir($this->root);
    }

    private function get(int $user, string $docId = 'doc_1'): array
    {
        $wf = new DocWorkflowController($this->db, ['edition' => 'corporate']);
        return $wf->downloadNodeDocument(['user_id' => $user, 'params' => ['id' => 75, 'nodeId' => $this->nodeId, 'docId' => $docId]]);
    }

    public function test_owner_gets_the_bytes_and_the_stored_mime_type(): void
    {
        $r = $this->get(2);
        $this->assertSame(200, $r['status_code']);
        $this->assertSame("PK\x03\x04bytes", $r['raw_body']);
        $this->assertSame('application/vnd.openxmlformats-officedocument.wordprocessingml.document', $r['headers']['Content-Type']);
    }

    public function test_another_user_gets_404(): void
    {
        $r = $this->get(1);
        $this->assertSame([false, 404], [$r['success'], $r['status_code']]);
        $this->assertArrayNotHasKey('raw_body', $r);
    }

    public function test_unknown_doc_gets_404(): void
    {
        $this->assertSame(404, $this->get(2, 'doc_nope')['status_code']);
    }
}
