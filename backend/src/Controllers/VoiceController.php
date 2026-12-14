<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Controllers;

use Quantis\AIPortfolioAssistant\Exceptions\CopilotChoiceUnknownException;
use Quantis\AIPortfolioAssistant\Exceptions\CopilotRefusedException;
use PDO;
use Quantis\AIPortfolioAssistant\Services\VoiceKeys;
use Quantis\AIPortfolioAssistant\Services\UsageLogger;
use GuzzleHttp\Client;
use GuzzleHttp\Exception\GuzzleException;

/**
 * Voice Controller
 *
 * Handles voice usage tracking for Grok and Gemini Live API sessions.
 * Frontend clients report voice session usage to this endpoint.
 * Also provides secure ephemeral token generation for client-side voice connections.
 */
class VoiceController
{
    private PDO $db;
    private array $config;
    private UsageLogger $usageLogger;
    private ?Client $httpClient = null;

    public function __construct(PDO $db, array $config)
    {
        $this->db = $db;
        $this->config = $config;
        $this->usageLogger = new UsageLogger($db, true, $config['contexts_database'] ?? $config['database'] ?? null);
    }

    /**
     * Get HTTP client (lazy initialization)
     */
    protected function getHttpClient(): Client
    {
        if ($this->httpClient === null) {
            $this->httpClient = new Client([
                'timeout' => 30,
                'http_errors' => false,
            ]);
        }
        return $this->httpClient;
    }

    /**
     * Log voice usage from frontend clients
     *
     * Expected POST body:
     * {
     *   "provider": "gemini" | "grok",
     *   "model": "gemini-2.5-flash-native-audio-preview" | "grok-2-voice",
     *   "session_id": "optional-session-id",
     *   "audio_input_seconds": 12.5,
     *   "audio_output_seconds": 8.3,
     *   "status": "success" | "error",
     *   "error_message": "optional error message"
     * }
     */
    public function logUsage(array $request): array
    {
        try {
            $body = $request['body'] ?? [];
            $userId = $request['user_id'] ?? null;

            if (!$userId) {
                return [
                    'success' => false,
                    'error' => 'Authentication required',
                    'status_code' => 401
                ];
            }

            // Validate required fields
            $provider = $body['provider'] ?? null;
            if (!$provider || !in_array($provider, ['gemini', 'grok'])) {
                return [
                    'success' => false,
                    'error' => 'Invalid or missing provider. Must be "gemini" or "grok".',
                    'status_code' => 400
                ];
            }

            $audioInputSeconds = (float) ($body['audio_input_seconds'] ?? 0);
            $audioOutputSeconds = (float) ($body['audio_output_seconds'] ?? 0);

            if ($audioInputSeconds <= 0 && $audioOutputSeconds <= 0) {
                return [
                    'success' => false,
                    'error' => 'At least one of audio_input_seconds or audio_output_seconds must be > 0',
                    'status_code' => 400
                ];
            }

            // Determine model name
            $model = $body['model'] ?? $this->getDefaultVoiceModel($provider);

            // Log the transaction
            $transactionId = $this->usageLogger->logTransaction([
                'user_id' => $userId,
                'provider' => $provider,
                'model' => $model,
                'session_id' => $body['session_id'] ?? null,
                'prompt_tokens' => 0,
                'completion_tokens' => 0,
                'status' => $body['status'] ?? 'success',
                'error_message' => $body['error_message'] ?? null,
                'is_voice_request' => true,
                'audio_input_seconds' => $audioInputSeconds,
                'audio_output_seconds' => $audioOutputSeconds,
                'request_metadata' => [
                    'voice_session' => true,
                    'input_sample_rate' => $body['input_sample_rate'] ?? 16000,
                    'output_sample_rate' => $body['output_sample_rate'] ?? 24000,
                ],
            ]);

            // Calculate cost for response
            $cost = $this->usageLogger->calculateVoiceCost($provider, $audioInputSeconds, $audioOutputSeconds);

            return [
                'success' => true,
                'transaction_id' => $transactionId,
                'provider' => $provider,
                'model' => $model,
                'audio_duration_seconds' => $audioInputSeconds + $audioOutputSeconds,
                'audio_input_seconds' => $audioInputSeconds,
                'audio_output_seconds' => $audioOutputSeconds,
                'cost_usd' => $cost,
                'status_code' => 200
            ];

        } catch (\Exception $e) {
            error_log("❌ [VoiceController] Error logging voice usage: " . $e->getMessage());
            return [
                'success' => false,
                'error' => 'Failed to log voice usage: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * Get voice usage statistics for the current user
     */
    public function getStats(array $request): array
    {
        try {
            $userId = $request['user_id'] ?? null;

            if (!$userId) {
                return [
                    'success' => false,
                    'error' => 'Authentication required',
                    'status_code' => 401
                ];
            }

            $period = $request['query']['period'] ?? 'month';
            $provider = $request['query']['provider'] ?? null;

            // Get voice-specific stats
            $dateCondition = $this->getDateCondition($period);

            $sql = "SELECT
                COUNT(*) as total_voice_requests,
                COALESCE(SUM(audio_duration_seconds), 0) as total_audio_seconds,
                COALESCE(SUM(audio_input_seconds), 0) as total_input_seconds,
                COALESCE(SUM(audio_output_seconds), 0) as total_output_seconds,
                COALESCE(SUM(cost_usd), 0) as total_cost,
                COALESCE(AVG(audio_duration_seconds), 0) as avg_session_seconds
            FROM llm_usage_transactions
            WHERE user_id = :user_id
                AND is_voice_request = 1
                {$dateCondition}";

            $params = [':user_id' => $userId];

            if ($provider) {
                $sql .= " AND provider = :provider";
                $params[':provider'] = $provider;
            }

            $stmt = $this->db->prepare($sql);
            $stmt->execute($params);
            $stats = $stmt->fetch(PDO::FETCH_ASSOC);

            // Get breakdown by provider
            $breakdownSql = "SELECT
                provider,
                COUNT(*) as requests,
                COALESCE(SUM(audio_duration_seconds), 0) as audio_seconds,
                COALESCE(SUM(cost_usd), 0) as cost
            FROM llm_usage_transactions
            WHERE user_id = :user_id
                AND is_voice_request = 1
                {$dateCondition}
            GROUP BY provider";

            $stmt = $this->db->prepare($breakdownSql);
            $stmt->execute([':user_id' => $userId]);
            $byProvider = $stmt->fetchAll(PDO::FETCH_ASSOC);

            return [
                'success' => true,
                'period' => $period,
                'stats' => [
                    'total_voice_requests' => (int) ($stats['total_voice_requests'] ?? 0),
                    'total_audio_seconds' => round((float) ($stats['total_audio_seconds'] ?? 0), 2),
                    'total_input_seconds' => round((float) ($stats['total_input_seconds'] ?? 0), 2),
                    'total_output_seconds' => round((float) ($stats['total_output_seconds'] ?? 0), 2),
                    'total_cost' => round((float) ($stats['total_cost'] ?? 0), 6),
                    'avg_session_seconds' => round((float) ($stats['avg_session_seconds'] ?? 0), 2),
                ],
                'by_provider' => array_map(function($p) {
                    return [
                        'provider' => $p['provider'],
                        'requests' => (int) $p['requests'],
                        'audio_seconds' => round((float) $p['audio_seconds'], 2),
                        'cost' => round((float) $p['cost'], 6),
                    ];
                }, $byProvider),
                'status_code' => 200
            ];

        } catch (\Exception $e) {
            error_log("❌ [VoiceController] Error getting voice stats: " . $e->getMessage());
            return [
                'success' => false,
                'error' => 'Failed to get voice stats: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * Get default voice model name for a provider
     */
    private function getDefaultVoiceModel(string $provider): string
    {
        return match ($provider) {
            'gemini' => 'gemini-2.5-flash-native-audio-preview',
            'grok' => 'grok-2-voice',
            default => $provider . '-voice',
        };
    }

    /**
     * Get date condition for SQL queries
     */
    private function getDateCondition(string $period): string
    {
        return match ($period) {
            'day' => "AND DATE(created_at) = CURDATE()",
            'week' => "AND created_at >= DATE_SUB(CURDATE(), INTERVAL 7 DAY)",
            'month' => "AND created_at >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)",
            'year' => "AND created_at >= DATE_SUB(CURDATE(), INTERVAL 1 YEAR)",
            'all' => "",
            default => "AND created_at >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)",
        };
    }

    /**
     * Generate ephemeral token for Grok Voice (xAI Realtime API)
     *
     * This endpoint allows frontend clients to obtain a short-lived token
     * for connecting to the xAI realtime WebSocket API without exposing
     * the permanent API key in client-side code.
     *
     * POST /api/v1/voice/token
     * Body: { "provider": "grok" | "gemini" }
     *
     * Returns:
     * {
     *   "success": true,
     *   "provider": "grok",
     *   "client_secret": "ephemeral-token-here",
     *   "expires_at": "2024-01-15T12:00:00Z"
     * }
     */
    public function getEphemeralToken(array $request): array
    {
        try {
            $body = $request['body'] ?? [];
            $userId = $request['user_id'] ?? null;

            $provider = $body['provider'] ?? 'grok';

            if ($provider === 'gemini') {
                return $this->generateGeminiEphemeralToken($request);
            }
            if ($provider !== 'grok') {
                return [
                    'success' => false,
                    'error' => 'Unknown voice provider',
                    'status_code' => 400
                ];
            }

            if ($userId === null) {
                return [
                    'success' => false,
                    'error' => 'Authentication required',
                    'status_code' => 401
                ];
            }
            return $this->generateGrokEphemeralToken($request);

        } catch (CopilotRefusedException $e) {
            return ['success' => false, 'error' => $e->getMessage(), 'code' => 'COPILOT_NO_VOICE', 'status_code' => 403];
        } catch (CopilotChoiceUnknownException $e) {
            return $e->response();
        } catch (\Exception $e) {
            error_log("❌ [VoiceController] Error generating ephemeral token: " . $e->getMessage());
            return [
                'success' => false,
                'error' => 'Failed to generate ephemeral token: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /** The key this request's user voices with on $provider ('' when none or signed out). */
    private function voiceKey(array $request, string $provider): string
    {
        $userId = $request['user_id'] ?? null;
        if ($userId === null || !is_numeric($userId)) {
            return '';
        }
        return VoiceKeys::resolve($this->db, $this->config, (int) $userId, $provider);
    }

    /**
     * Mint a single-use Gemini Live token with the user's Gemini key, so the
     * browser opens a Live session without ever holding the key. The token
     * starts one session within a minute and lasts 30 minutes.
     */
    private function generateGeminiEphemeralToken(array $request): array
    {
        if (!isset($request['user_id'])) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }
        $apiKey = $this->voiceKey($request, 'gemini');
        if ($apiKey === '') {
            return [
                'success' => false,
                'error' => 'No Gemini key for voice',
                'code' => 'NO_GEMINI_KEY',
                'status_code' => 404
            ];
        }

        $now = time();
        try {
            // The key goes in a header, never the URL, so no error or log line can carry it.
            $response = $this->getHttpClient()->post('https://generativelanguage.googleapis.com/v1alpha/auth_tokens', [
                'headers' => [
                    'Content-Type' => 'application/json',
                    'x-goog-api-key' => $apiKey,
                ],
                'json' => [
                    'uses' => 1,
                    'expireTime' => gmdate('Y-m-d\TH:i:s\Z', $now + 1800),
                    'newSessionExpireTime' => gmdate('Y-m-d\TH:i:s\Z', $now + 60),
                ],
            ]);
        } catch (GuzzleException $e) {
            error_log('❌ [VoiceController] HTTP error minting a Gemini voice token');
            return [
                'success' => false,
                'error' => 'Network error while obtaining ephemeral token',
                'status_code' => 503
            ];
        }

        $statusCode = $response->getStatusCode();
        $responseBody = json_decode((string) $response->getBody(), true);
        $token = is_array($responseBody) ? (string) ($responseBody['name'] ?? '') : '';
        if ($statusCode !== 200 || !str_starts_with($token, 'auth_tokens/')) {
            $errorMessage = is_array($responseBody) ? (string) ($responseBody['error']['message'] ?? 'Unknown error') : 'Unknown error';
            error_log("❌ [VoiceController] Gemini token error: {$statusCode}");
            return [
                'success' => false,
                'error' => "Failed to obtain ephemeral token: {$errorMessage}",
                'status_code' => $statusCode !== 200 ? $statusCode : 502
            ];
        }

        return [
            'success' => true,
            'provider' => 'gemini',
            'client_secret' => $token,
            'expires_at' => gmdate('Y-m-d\TH:i:s\Z', $now + 1800),
            'model' => $this->config['gemini_voice']['model'] ?? 'gemini-2.5-flash-native-audio-preview-12-2025',
            'status_code' => 200
        ];
    }

    /**
     * Generate Grok ephemeral token by calling xAI API
     */
    private function generateGrokEphemeralToken(array $request): array
    {
        $userId = (string) $request['user_id'];
        $grokVoiceConfig = $this->config['grok_voice'] ?? [];
        $apiKey = $this->voiceKey($request, 'grok');

        if ($apiKey === '') {
            return [
                'success' => false,
                'error' => 'No Grok key for voice',
                'code' => 'NO_GROK_KEY',
                'status_code' => 404
            ];
        }

        $baseUrl = $grokVoiceConfig['base_url'] ?? 'https://api.x.ai';
        $endpoint = $grokVoiceConfig['client_secrets_endpoint'] ?? '/v1/realtime/client_secrets';

        try {
            $client = $this->getHttpClient();

            $response = $client->post($baseUrl . $endpoint, [
                'headers' => [
                    'Content-Type' => 'application/json',
                    'Authorization' => 'Bearer ' . $apiKey,
                ],
                'json' => new \stdClass(), // Empty JSON object as per xAI docs
            ]);

            $statusCode = $response->getStatusCode();
            $responseBody = json_decode($response->getBody()->getContents(), true);

            if ($statusCode !== 200) {
                $errorMessage = $responseBody['error']['message'] ?? $responseBody['error'] ?? 'Unknown error';
                error_log("❌ [VoiceController] xAI API error: {$statusCode} - {$errorMessage}");
                return [
                    'success' => false,
                    'error' => "Failed to obtain ephemeral token: {$errorMessage}",
                    'status_code' => $statusCode
                ];
            }

            // Extract the client secret from response
            // xAI API returns: { "value": "xai-realtime-client-secret-...", "expires_at": ... }
            // or nested: { "client_secret": { "secret": "...", "expires_at": "..." } }
            $clientSecret = $responseBody['client_secret'] ?? $responseBody;
            $secret = $clientSecret['value'] ?? $clientSecret['secret'] ?? $clientSecret['client_secret'] ?? null;
            $expiresAt = $clientSecret['expires_at'] ?? null;

            if (empty($secret)) {
                error_log("❌ [VoiceController] No secret in xAI response: " . json_encode($responseBody));
                return [
                    'success' => false,
                    'error' => 'Invalid response from xAI API - no secret returned',
                    'status_code' => 500
                ];
            }

            error_log("✅ [VoiceController] Generated Grok ephemeral token for user {$userId}");

            return [
                'success' => true,
                'provider' => 'grok',
                'client_secret' => $secret,
                'expires_at' => $expiresAt,
                'voice' => $grokVoiceConfig['default_voice'] ?? 'Aria',
                'status_code' => 200
            ];

        } catch (GuzzleException $e) {
            error_log("❌ [VoiceController] HTTP error calling xAI API: " . $e->getMessage());
            return [
                'success' => false,
                'error' => 'Network error while obtaining ephemeral token',
                'status_code' => 503
            ];
        }
    }

    /**
     * Get voice provider configuration (public info and whether a key exists, never a key)
     *
     * GET /api/v1/voice/config
     * Query: ?provider=grok|gemini
     */
    public function getConfig(array $request): array
    {
        $provider = $request['query']['provider'] ?? 'grok';

        $configs = [
            'grok' => [
                'provider' => 'grok',
                'name' => 'Grok Voice',
                'voices' => ['Eve', 'Ara', 'Rex', 'Sal', 'Leo'],
                'voice_descriptions' => [
                    'Eve' => 'Female, energetic and upbeat (default)',
                    'Ara' => 'Female, warm and friendly',
                    'Rex' => 'Male, confident and clear',
                    'Sal' => 'Neutral, smooth and balanced',
                    'Leo' => 'Male, authoritative and strong',
                ],
                'default_voice' => $this->config['grok_voice']['default_voice'] ?? 'Eve',
                'supports_ephemeral_token' => true,
                'websocket_url' => 'wss://api.x.ai/v1/realtime',
            ],
            'gemini' => [
                'provider' => 'gemini',
                'name' => 'Gemini Voice',
                'voices' => ['Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede'],
                'default_voice' => $this->config['gemini_voice']['default_voice'] ?? 'Zephyr',
                'model' => $this->config['gemini_voice']['model'] ?? 'gemini-2.5-flash-native-audio-preview',
                'supports_ephemeral_token' => true,
            ],
        ];

        if (!isset($configs[$provider])) {
            return [
                'success' => false,
                'error' => 'Unknown voice provider',
                'status_code' => 400
            ];
        }

        // Never a key: only whether this user has one (the mic shows only then).
        if (isset($configs[$provider])) {
            try {
                $configs[$provider]['available'] = $this->voiceKey($request, $provider) !== '';
            } catch (CopilotRefusedException $e) {
                $configs[$provider]['available'] = false;
                $configs[$provider]['unavailable_reason'] = $e->getMessage();
            }
        }

        return [
            'success' => true,
            'config' => $configs[$provider],
            'status_code' => 200
        ];
    }
}
