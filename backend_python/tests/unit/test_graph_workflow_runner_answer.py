"""Port of backend/tests/Unit/GraphWorkflowRunnerAnswerTest.php: the answer is the first Output, by id, that ran."""
from app.agent_team.services.graph_workflow_runner import GraphWorkflowRunner


def test_the_first_output_by_id_answers_whatever_the_order_they_ran():
    assert GraphWorkflowRunner.firstOutputThatRan({9: 'from 9', 8: 'from 8'}) == 'from 8'


def test_an_output_that_ran_without_an_answer_does_not_count():
    assert GraphWorkflowRunner.firstOutputThatRan({8: '', 9: 'from 9'}) == 'from 9'


def test_with_no_answer_the_first_reached_is_empty_and_with_none_reached_there_is_none():
    assert GraphWorkflowRunner.firstOutputThatRan({9: '', 8: ''}) == ''
    assert GraphWorkflowRunner.firstOutputThatRan({}) is None
