import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const WP = require('../assets/js/workflow-package.js');

// The server tool list (/mcp/servers/all-tools) names tools bare ("model_unit"); an agent node saves
// an MCP tool as "mcp_<name>" and a built-in tool unprefixed.
const have = { tools: new Map([['model_unit', ['codemap']], ['read', ['codemap']]]) };
const agent = (tools) => [{ id: 1, node_type: 'agent', config: { tools } }];

test('an MCP tool a registered server offers is not missing', () => {
    assert.deepEqual(WP.missingByNode(agent(['mcp_model_unit', 'mcp_read']), have), {});
});

test('an MCP tool no server offers is missing, named as the node saved it', () => {
    assert.deepEqual(WP.missingByNode(agent(['mcp_model_unit', 'mcp_gone']), have), { 1: ['tool:mcp_gone'] });
});

test('a built-in tool is never missing (servers do not list built-in tools)', () => {
    assert.deepEqual(WP.missingByNode(agent(['web_search']), have), {});
});
