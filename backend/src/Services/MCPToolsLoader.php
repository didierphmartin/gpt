<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Services;

use PDO;

/**
 * Loads MCP tools from database and provides execution via MCP proxy
 */
class MCPToolsLoader
{
    /** JSON Schema keywords whose value is a list: empty, they must stay [] (never {}). */
    public const SCHEMA_LIST_KEYS = ['required', 'enum', 'examples', 'anyOf', 'oneOf', 'allOf'];
    /** JSON Schema keywords whose children are keyed by NAME (argument names), never by keyword. */
    public const SCHEMA_NAME_MAPS = ['properties', 'patternProperties', 'definitions', '$defs'];

    /**
     * Turn an empty object under a list keyword back into [] through a decoded (stdClass) schema.
     * Schemas cached before that rule carry "required": {}, which Claude refuses. In a name map
     * (properties) a key is an argument's name, so an argument called "required" keeps its {}.
     */
    public static function restoreSchemaLists(mixed $node, bool $namesHere = false): mixed
    {
        if ($node instanceof \stdClass) {
            foreach (get_object_vars($node) as $k => $v) {
                if (!$namesHere && in_array($k, self::SCHEMA_LIST_KEYS, true) && $v instanceof \stdClass && !get_object_vars($v)) {
                    $node->$k = [];
                } elseif (!$namesHere && in_array($k, self::SCHEMA_NAME_MAPS, true) && $v === []) {
                    // The reverse corruption: a name map with no entry cached as [] ("properties": []), which
                    // Claude refuses ("input_schema.properties: Input should be an object").
                    $node->$k = new \stdClass();
                } else {
                    $node->$k = self::restoreSchemaLists($v, !$namesHere && in_array($k, self::SCHEMA_NAME_MAPS, true));
                }
            }
        } elseif (is_array($node)) {
            foreach ($node as $k => $v) {
                $node[$k] = self::restoreSchemaLists($v);
            }
        }
        return $node;
    }

    private PDO $pdo;
    private array $tools = [];
    private array $serverUrls = [];

    /** The result a tool of this request declared as the node output (see takeDeclaredOutput). */
    private ?array $declaredOutput = null;
    /** Read declared outputs only for a workflow node's request (chat has no node to pass them to). */
    private bool $collectDeclaredOutput = false;

    public function setCollectDeclaredOutput(bool $on): void
    {
        $this->collectDeclaredOutput = $on;
    }

    public function __construct(PDO $pdo)
    {
        $this->pdo = $pdo;
    }

    /**
     * Load enabled MCP tools: all global servers plus the caller's user-scoped servers.
     *
     * When $allowedServerNames is a non-null array, the result is further
     * restricted to servers whose `name` column is in that list — this is how
     * role-based package allowlists gate MCP access at the chat runtime.
     * Pass null for no allowlist restriction (backward-compatible default).
     */
    public function loadToolsForUser(?string $userId = null, ?array $allowedServerNames = null): array
    {
        $this->tools = [];
        $this->serverUrls = [];

        // Master switch: if the user disabled all MCP, offer zero tools.
        $uid = ($userId !== null && $userId !== '' && is_numeric($userId)) ? (int)$userId : null;
        if ($uid !== null) {
            try {
                $ms = $this->pdo->prepare("SELECT mcp_enabled FROM user_mcp_settings WHERE user_id = ?");
                $ms->execute([$uid]);
                $row = $ms->fetch(PDO::FETCH_ASSOC);
                if ($row !== false && (int)$row['mcp_enabled'] === 0) {
                    error_log("[MCP] Master switch OFF for user {$uid} — 0 tools");
                    return $this->tools; // empty
                }
            } catch (\PDOException $e) {
                // table absent / transient => treat as enabled, continue
            }
        }

        try {
            // Fetch all enabled tools visible to this caller WITHOUT applying the
            // package allowlist in SQL. We resolve the effective per-server
            // enable in PHP below so the per-user override layer can ADD a
            // server back that the package allowlist would otherwise hide.
            if ($userId !== null && $userId !== '') {
                $sql = "SELECT t.*, s.id as server_id_col, s.url as server_url, s.name as server_name,
                               s.user_id as server_user_id, s.headers as server_headers,
                               s.transport as server_transport
                        FROM mcp_server_tools t
                        JOIN mcp_servers s ON t.server_id = s.id
                        WHERE s.enabled = 1 AND (s.user_id IS NULL OR s.user_id = ?)
                        ORDER BY s.name, t.tool_name";
                $stmt = $this->pdo->prepare($sql);
                $stmt->execute([(string)$userId]);
            } else {
                $sql = "SELECT t.*, s.id as server_id_col, s.url as server_url, s.name as server_name,
                               s.user_id as server_user_id, s.headers as server_headers,
                               s.transport as server_transport
                        FROM mcp_server_tools t
                        JOIN mcp_servers s ON t.server_id = s.id
                        WHERE s.user_id IS NULL AND s.enabled = 1
                        ORDER BY s.name, t.tool_name";
                $stmt = $this->pdo->query($sql);
            }
            $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);

            // Per-user overrides cascade on top of the package allowlist.
            // override.allowed = true  → include the server even if the package
            //                            allowlist excludes it
            // override.allowed = false → exclude the server even if the package
            //                            allowlist would grant it
            // no override              → defer to the package allowlist
            // User-private servers (s.user_id = $userId) always pass when no
            // override exists for them — owners self-manage those.
            $overridesByServerId = [];
            $userIdInt = ($userId !== null && $userId !== '' && is_numeric($userId)) ? (int)$userId : null;
            if ($userIdInt !== null) {
                $stmt = $this->pdo->prepare("SELECT server_id, allowed FROM user_mcp_overrides WHERE user_id = ?");
                $stmt->execute([$userIdInt]);
                foreach ($stmt->fetchAll(PDO::FETCH_ASSOC) as $row) {
                    $overridesByServerId[(int)$row['server_id']] = (bool)$row['allowed'];
                }
            }

            $rows = array_values(array_filter($rows, function (array $r) use ($allowedServerNames, $overridesByServerId) {
                $serverId   = (int)$r['server_id_col'];
                $isPrivate  = $r['server_user_id'] !== null;

                if (array_key_exists($serverId, $overridesByServerId)) {
                    return $overridesByServerId[$serverId];
                }
                // No override → user-private servers always pass; globals are
                // gated by the package allowlist (null = unrestricted).
                if ($isPrivate) {
                    return true;
                }
                if ($allowedServerNames === null) {
                    return true;
                }
                return in_array($r['server_name'], $allowedServerNames, true);
            }));

            foreach ($rows as $row) {
                $toolName = 'mcp_' . $row['tool_name'];
                $this->tools[$toolName] = [
                    'original_name' => $row['tool_name'],
                    'server_id' => $row['server_id'],
                    'server_url' => $row['server_url'],
                    'server_name' => $row['server_name'],
                    'server_headers' => $this->parseServerHeaders($row['server_headers'] ?? null),
                    'server_transport' => $row['server_transport'] ?? 'http',
                    'description' => $row['tool_description'],
                    'input_schema_json' => $row['input_schema'],  // Keep raw JSON to avoid {} -> [] corruption
                    'has_ui' => (bool) $row['has_ui'],
                    'ui_resource_uri' => $row['ui_resource_uri']
                ];
                $this->serverUrls[$row['server_id']] = $row['server_url'];
            }

            // Debug: Log loaded tools
            error_log("[MCP] Loaded " . count($this->tools) . " MCP tools: " . implode(', ', array_keys($this->tools)));
        } catch (\PDOException $e) {
            error_log("MCPToolsLoader: Failed to load tools: " . $e->getMessage());
        }

        return $this->tools;
    }

    /**
     * Get tool definitions in Claude/OpenAI format
     */
    public function getToolDefinitions(): array
    {
        $definitions = [];

        foreach ($this->tools as $toolName => $tool) {
            // Decode JSON without 'true' flag to preserve {} as stdClass (not [])
            // This avoids the {} -> [] corruption that breaks Claude API
            $schema = self::restoreSchemaLists(json_decode($tool['input_schema_json'] ?? '{"type":"object","properties":{}}'));

            $definitions[] = [
                'name' => $toolName,
                'description' => "[MCP:{$tool['server_name']}] " . ($tool['description'] ?: $tool['original_name']),
                'input_schema' => $schema
            ];
        }

        return $definitions;
    }

    /**
     * Check if a tool is an MCP tool
     */
    public function isMCPTool(string $toolName): bool
    {
        return isset($this->tools[$toolName]) || isset($this->tools['mcp_' . $toolName]);
    }

    /**
     * Execute an MCP tool by calling the MCP server
     */
    public function executeTool(string $toolName, array $arguments): array
    {
        // Handle both prefixed and non-prefixed names
        $prefixedName = str_starts_with($toolName, 'mcp_') ? $toolName : 'mcp_' . $toolName;

        if (!isset($this->tools[$prefixedName])) {
            return [
                'error' => true,
                'message' => "MCP tool '{$toolName}' not found"
            ];
        }

        $tool = $this->tools[$prefixedName];
        $serverUrl = $tool['server_url'];
        $originalName = $tool['original_name'];

        // Call the MCP server (returns both formatted and raw result)
        $callResult = $this->callMCPServer(
            $serverUrl,
            $originalName,
            $arguments,
            $tool['server_headers'] ?? [],
            $tool['server_transport'] ?? 'http'
        );
        $result = $callResult['formatted'];
        $rawResult = $callResult['raw'];

        // A tool may declare files it produced as the workflow node's output
        // (_meta["synergyai/node_output"]). They are read here and handed back
        // through takeDeclaredOutput(); the LLM only sees the tool's text.
        $declared = is_array($rawResult) ? ($rawResult['_meta']['synergyai/node_output'] ?? null) : null;
        if (is_array($declared)) {
            // A failed tool declares nothing (its error is the output); outside a workflow node nothing is read.
            if ($this->collectDeclaredOutput && empty($rawResult['isError'])) {
                $this->declaredOutput = $this->readDeclaredOutput($tool, $declared);
            }
            unset($result['_meta']['synergyai/node_output'], $rawResult['_meta']['synergyai/node_output']);
            if (isset($result['_meta']) && $result['_meta'] === []) unset($result['_meta']);
        }

        error_log("🔧 [MCP] Tool execution for: {$originalName}");
        error_log("🔧 [MCP] Tool has_ui flag: " . ($tool['has_ui'] ? 'true' : 'false'));
        error_log("🔧 [MCP] Formatted result: " . json_encode($result));

        // Check for UI info in the result (viewUUID indicates tool has dynamic UI)
        $hasViewUUID = isset($result['_meta']['viewUUID']);

        // If tool has UI (either static or dynamic via viewUUID), include UI info
        // ALWAYS include UI info for tools with has_ui=true, even on errors
        if ($tool['has_ui'] || $hasViewUUID) {
            $result['_mcp_ui'] = [
                'has_ui' => true,
                'tool_name' => $originalName,
                'server_url' => $serverUrl,
                'server_name' => $tool['server_name'],
                'resource_uri' => $tool['ui_resource_uri'] ?? null,
                'view_uuid' => $result['_meta']['viewUUID'] ?? null,
                'arguments' => $arguments,  // Pass arguments so UI can use them
                'tool_result' => $rawResult,  // Pass raw result for ui/notifications/tool-result
                'has_error' => isset($result['error']) && $result['error'] === true
            ];

            error_log("🖼️ [MCP] Tool has UI: {$originalName}, viewUUID: " . ($result['_meta']['viewUUID'] ?? 'none'));
            error_log("🖼️ [MCP] Arguments passed: " . json_encode($arguments));
            error_log("🖼️ [MCP] Tool result (raw): " . substr(json_encode($rawResult), 0, 500));
        } else {
            error_log("⚠️ [MCP] Tool {$originalName} does NOT have UI flag set");
        }

        return $result;
    }

    /**
     * The node output a tool declared during this request, then forgotten:
     * ['summary', 'view', 'files' => [['path', 'mimeType', 'uri', 'text' | 'bytes_base64']], 'server' => server name],
     * ['error' => message] when a declared file could not be read, or null.
     */
    public function takeDeclaredOutput(): ?array
    {
        $out = $this->declaredOutput;
        $this->declaredOutput = null;
        return $out;
    }

    private function readDeclaredOutput(array $tool, array $declared): array
    {
        $files = [];
        foreach ((array) ($declared['files'] ?? []) as $f) {
            $path = (string) ($f['path'] ?? '');
            $parts = explode('/', $path);
            if ($path === '' || $path[0] === '/' || str_contains($path, '\\') || array_intersect($parts, ['', '.', '..']) !== []) {
                return ['error' => "declared output {$path} has an invalid path"];
            }
            try {
                $c = $this->readResource($tool['server_url'], (string) ($f['uri'] ?? ''),
                    $tool['server_headers'] ?? [], $tool['server_transport'] ?? 'http');
            } catch (\RuntimeException $e) {
                return ['error' => "declared output {$path} could not be read: " . $e->getMessage()];
            }
            // The uri is kept so the next node can name the file by ref (mcp-resource://<server>/<uri>).
            $files[] = ['path' => $path, 'mimeType' => $c['mimeType'] ?? ($f['mimeType'] ?? 'text/plain'), 'uri' => (string) ($f['uri'] ?? '')]
                + (isset($c['text']) ? ['text' => $c['text']] : ['bytes_base64' => $c['bytes_base64']]);
        }
        // The view (for people) is read like a file but kept apart: shown with the node, never passed on.
        $view = null;
        if (is_array($declared['view'] ?? null) && !empty($declared['view']['uri'])) {
            try {
                $c = $this->readResource($tool['server_url'], (string) $declared['view']['uri'],
                    $tool['server_headers'] ?? [], $tool['server_transport'] ?? 'http');
                $view = ['path' => (string) ($declared['view']['path'] ?? 'view'), 'mimeType' => $c['mimeType']]
                    + (isset($c['text']) ? ['text' => $c['text']] : ['bytes_base64' => $c['bytes_base64']]);
            } catch (\RuntimeException $e) {
                $view = null;              // a missing view never fails the node: the files are the output
            }
        }
        return ['summary' => (string) ($declared['summary'] ?? ''), 'view' => $view, 'files' => $files,
                'server' => (string) ($tool['server_name'] ?? '')];
    }

    /**
     * MCP resources/read: ['mimeType', 'text'] or ['mimeType', 'bytes_base64'] (from a blob).
     * Throws \RuntimeException with the server's message when it cannot be read.
     */
    public function readResource(string $serverUrl, string $uri, array $extraHeaders = [], string $transport = 'http'): array
    {
        $request = ['jsonrpc' => '2.0', 'id' => time(), 'method' => 'resources/read', 'params' => ['uri' => $uri]];
        $headers = array_merge(['Content-Type: application/json', 'Accept: application/json, text/event-stream, */*'], $extraHeaders);
        $failure = 'MCP server unreachable';
        foreach (McpEndpoint::candidates($serverUrl, $transport) as $mcpUrl) {
            [$response, $httpCode, $error] = $this->postJsonRpc($mcpUrl, (string) json_encode($request), $headers);
            if ($error) { $failure = "MCP connection failed: $error"; continue; }
            $reply = $this->parseResponse((string) $response);
            if (!McpEndpoint::isJsonRpcReply($reply)) { $failure = "MCP server returned HTTP $httpCode"; continue; }
            if (isset($reply['error'])) {
                throw new \RuntimeException((string) ($reply['error']['message'] ?? 'resources/read failed'));
            }
            $c = $reply['result']['contents'][0] ?? null;
            if (!is_array($c)) throw new \RuntimeException('no contents');
            return isset($c['text'])
                ? ['mimeType' => $c['mimeType'] ?? 'text/plain', 'text' => (string) $c['text']]
                : ['mimeType' => $c['mimeType'] ?? 'application/octet-stream', 'bytes_base64' => (string) ($c['blob'] ?? '')];
        }
        throw new \RuntimeException($failure);
    }

    /**
     * Execute a tool and return the raw MCP result ({content, structuredContent?, isError?}),
     * for code nodes, which need structuredContent and isError (executeTool's formatted
     * result keeps only the text). Never throws; failures are ['error' => true, 'message'].
     */
    public function executeToolRaw(string $toolName, array $arguments): array
    {
        $prefixedName = str_starts_with($toolName, 'mcp_') ? $toolName : 'mcp_' . $toolName;
        if (!isset($this->tools[$prefixedName])) {
            return ['error' => true, 'message' => "MCP tool '{$toolName}' not found"];
        }
        $tool = $this->tools[$prefixedName];
        $call = $this->callMCPServer($tool['server_url'], $tool['original_name'], $arguments,
            $tool['server_headers'] ?? [], $tool['server_transport'] ?? 'http');
        $raw = $call['raw'] ?? null;
        if (!is_array($raw)) {
            return ['error' => true, 'message' => (string) ($call['formatted']['message'] ?? 'MCP call failed')];
        }
        if (isset($raw['error']) && !isset($raw['content'])) {   // a JSON-RPC error object, not a tool result
            $msg = is_array($raw['error']) ? ($raw['error']['message'] ?? 'MCP error') : (string) $raw['error'];
            return ['error' => true, 'message' => (string) $msg];
        }
        return ['error' => false, 'raw' => $call['raw_object'] ?? $raw];
    }

    /**
     * Call an MCP server to execute a tool
     */
    private function callMCPServer(string $serverUrl, string $toolName, array $arguments, array $extraHeaders = [], string $transport = 'http'): array
    {
        // The stored server_url is used byte-for-byte — NEVER rtrim the
        // trailing slash. Apache 301-redirects a directory-style URL (e.g.
        // "http://host/server/") requested without its trailing slash, and
        // curl does not follow redirects by default, so the JSON-RPC
        // response ends up being the redirect's HTML body, which fails to
        // parse. Several registered servers legitimately have trailing-slash
        // URLs, so this must not be "fixed" by re-adding an rtrim.
        //
        // Endpoint rule shared with the proxy (McpEndpoint): the stored URL
        // as given first, then with "/mcp" in its path; for SSE transport a
        // trailing "/sse" is really the "/mcp" JSON-RPC endpoint.

        // Ensure empty arguments is an object {} not array []
        // MCP servers expect "arguments" to be a record/object
        $args = empty($arguments) ? new \stdClass() : $arguments;

        // Build JSON-RPC request
        $request = [
            'jsonrpc' => '2.0',
            'id' => time(),
            'method' => 'tools/call',
            'params' => [
                'name' => $toolName,
                'arguments' => $args
            ]
        ];

        $baseHeaders = [
            'Content-Type: application/json',
            'Accept: application/json, text/event-stream, */*'
        ];
        $headers = array_merge($baseHeaders, $extraHeaders);

        $parsed = null;
        $failure = 'MCP server unreachable';
        foreach (McpEndpoint::candidates($serverUrl, $transport) as $mcpUrl) {
            [$response, $httpCode, $error] = $this->postJsonRpc($mcpUrl, (string) json_encode($request), $headers);

            if ($error) {
                $failure = "MCP connection failed: $error";
                continue;
            }

            // Parse response (may be JSON or SSE)
            $reply = $this->parseResponse((string) $response);
            if (McpEndpoint::isJsonRpcReply($reply)) {
                $parsed = $reply;
                break;
            }
            $failure = $httpCode >= 400 ? "MCP server returned HTTP $httpCode" : 'Failed to parse MCP response';
        }

        if ($parsed === null) {
            return [
                'formatted' => [
                    'error' => true,
                    'message' => $failure
                ],
                'raw' => null
            ];
        }

        // Check for JSON-RPC error
        if (isset($parsed['error'])) {
            return [
                'formatted' => [
                    'error' => true,
                    'message' => $parsed['error']['message'] ?? 'MCP tool execution failed'
                ],
                'raw' => null
            ];
        }

        // Extract result
        $result = $parsed['result'] ?? $parsed;

        // Return both formatted (for AI) and raw (for UI) results
        return [
            'formatted' => $this->formatToolResult($result),
            'raw' => $result,  // Original MCP result with content/structuredContent
            // The same result with JSON objects kept as objects (an empty {} stays {} when
            // re-encoded); executeToolRaw hands this one on, the code node's call_tool needs it.
            'raw_object' => $this->resultObject((string) $response),
        ];
    }

    /** POST one JSON-RPC request: [body (false on transport failure), HTTP status, curl error]. */
    protected function postJsonRpc(string $url, string $payload, array $headers): array
    {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $payload,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 180,  // Increased for larger operations
            CURLOPT_CONNECTTIMEOUT => 15,
        ]);
        $response = curl_exec($ch);
        $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $error = curl_error($ch);
        curl_close($ch);
        return [$response, $httpCode, $error];
    }

    /**
     * The JSON-RPC result decoded with objects kept as objects: an array at the top level
     * (what the raw callers index), stdClass below it. Null when the body does not parse.
     */
    private function resultObject(string $response): ?array
    {
        $parsed = $this->parseResponse($response, false);
        if (!$parsed instanceof \stdClass) {
            return null;
        }
        $result = $parsed->result ?? $parsed;
        return $result instanceof \stdClass ? get_object_vars($result) : null;
    }

    /**
     * Parse response (JSON or SSE format)
     */
    private function parseResponse(string $response, bool $assoc = true): array|\stdClass|null
    {
        // Try JSON first
        $decoded = json_decode($response, $assoc);
        if ($decoded !== null) {
            return $decoded;
        }

        // Try SSE format
        $lines = explode("\n", $response);
        foreach ($lines as $line) {
            $line = trim($line);
            if (str_starts_with($line, 'data:')) {
                $data = trim(substr($line, 5));
                if (!empty($data)) {
                    $parsed = json_decode($data, $assoc);
                    if ($parsed !== null) {
                        return $parsed;
                    }
                }
            }
        }

        return null;
    }

    /**
     * Format MCP tool result for AI consumption
     */
    private function formatToolResult(array $result): array
    {
        // MCP tools return content array with type/text items
        if (isset($result['content']) && is_array($result['content'])) {
            $textParts = [];
            foreach ($result['content'] as $item) {
                if (isset($item['type']) && $item['type'] === 'text' && isset($item['text'])) {
                    $textParts[] = $item['text'];
                } elseif (isset($item['text'])) {
                    $textParts[] = $item['text'];
                }
            }

            if (!empty($textParts)) {
                return [
                    'result' => implode("\n", $textParts),
                    '_meta' => $result['_meta'] ?? null
                ];
            }
        }

        // Return as-is if already formatted
        if (isset($result['result'])) {
            return $result;
        }

        // Wrap raw result
        return ['result' => json_encode($result)];
    }

    /**
     * Get loaded tools
     */
    public function getTools(): array
    {
        return $this->tools;
    }

    /**
     * Check if any MCP tools are loaded
     */
    public function hasTools(): bool
    {
        return !empty($this->tools);
    }

    /**
     * Parse stored JSON headers into CURLOPT_HTTPHEADER strings.
     */
    private function parseServerHeaders(?string $json): array
    {
        if ($json === null || $json === '') return [];
        $decoded = json_decode($json, true);
        if (!is_array($decoded)) return [];
        $out = [];
        foreach ($decoded as $name => $value) {
            if (!is_string($name) || $name === '') continue;
            if (!is_scalar($value)) continue;
            $name = preg_replace('/[\r\n:]/', '', $name);
            $value = preg_replace('/[\r\n]/', '', (string)$value);
            $out[] = $name . ': ' . $value;
        }
        return $out;
    }
}
