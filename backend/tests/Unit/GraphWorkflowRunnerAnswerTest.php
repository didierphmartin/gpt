<?php
declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\GraphWorkflowRunner;
use PHPUnit\Framework\TestCase;

/** A run's answer is the first Output node, by id, that ran and answered (the editor's and every compile target's rule). */
final class GraphWorkflowRunnerAnswerTest extends TestCase
{
    public function testTheFirstOutputByIdAnswersWhateverTheOrderTheyRan(): void
    {
        self::assertSame('from 8', GraphWorkflowRunner::firstOutputThatRan([9 => 'from 9', 8 => 'from 8']));
    }

    public function testAnOutputThatRanWithoutAnAnswerDoesNotCount(): void
    {
        self::assertSame('from 9', GraphWorkflowRunner::firstOutputThatRan([8 => '', 9 => 'from 9']));
    }

    public function testWithNoAnswerTheFirstReachedIsEmptyAndWithNoneReachedThereIsNone(): void
    {
        self::assertSame('', GraphWorkflowRunner::firstOutputThatRan([9 => '', 8 => '']));
        self::assertNull(GraphWorkflowRunner::firstOutputThatRan([]));
    }
}
