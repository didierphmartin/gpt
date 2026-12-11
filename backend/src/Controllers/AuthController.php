<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Controllers;

use Firebase\JWT\JWT;
use Firebase\JWT\Key;
use PDO;
use Exception;
use Quantis\AIPortfolioAssistant\Middleware\AuthMiddleware;
use Quantis\AIPortfolioAssistant\Services\Edition;

/**
 * Authentication Controller
 *
 * Handles user authentication including:
 * - Email/password login
 * - User registration
 * - Firebase social authentication
 * - JWT token verification
 * - Logout
 */
class AuthController
{
    private PDO $db;
    private array $config;
    private string $jwtSecret;
    private int $jwtExpiry;
    private int $refreshExpiry;

    // Free trial token quota (lifetime total across all providers)
    private const FREE_TRIAL_TOKEN_QUOTA = 50000;

    public function __construct(PDO $db, array $config)
    {
        $this->db = $db;
        $this->config = $config;
        $this->jwtSecret = (string) ($config['auth']['jwt_secret'] ?? '');
        if ($this->jwtSecret === '') {
            // Fail closed: never sign/verify with a weak default secret.
            throw new \RuntimeException('JWT secret is not configured (set JWT_SECRET).');
        }
        $this->jwtExpiry = $config['auth']['jwt_expiry'] ?? 28800; // 8 hours
        $this->refreshExpiry = $config['auth']['refresh_expiry'] ?? 604800; // 7 days
        // NOTE: the subscription / app-key columns (ledger_user_id, plan,
        // app_key_hash, app_key_prefix, app_key_created_at) are part of the base
        // schema (schema/chatbot.sql). No runtime DDL here — schema changes belong
        // in a migration, not on the request path.
    }

    /**
     * Canonical plan id from any funnel ('synergy_standard', 'portfolio_premium',
     * 'standard', …) → one of free/standard/premium. Unknown → 'free'.
     * The landing pages send app-prefixed ids; without this they were silently
     * downgraded to 'free' by the old whitelist check.
     */
    private function normalizePlan(?string $plan): string
    {
        $p = strtolower(trim((string)$plan));
        if (($pos = strpos($p, '_')) !== false) {
            $p = substr($p, $pos + 1); // drop an app prefix like "synergy_"
        }
        return in_array($p, ['standard', 'premium'], true) ? $p : 'free';
    }

    /**
     * Capability role for a plan: paying customers are 'user', free-trial users
     * are 'prospect'. Roles (not plans) drive PackageResolver, so a paid user
     * left as 'prospect' only gets free-tier access.
     */
    private function roleForPlan(string $plan): string
    {
        return $plan === 'free' ? 'prospect' : 'user';
    }

    /** Plan ordering so re-auth can upgrade but never downgrade. */
    private function planRank(?string $plan): int
    {
        return ['free' => 0, 'standard' => 1, 'premium' => 2][$this->normalizePlan($plan)] ?? 0;
    }

    /** Firebase project id this backend accepts ID tokens for (token `aud`). */
    private function firebaseProjectId(): string
    {
        $fromConfig = (string) ($this->config['firebase']['project_id'] ?? '');
        if ($fromConfig !== '') {
            return $fromConfig;
        }
        $fromEnv = (string) ($_ENV['FIREBASE_PROJECT_ID'] ?? getenv('FIREBASE_PROJECT_ID') ?: '');
        return $fromEnv !== '' ? $fromEnv : 'transledgersite';
    }

    /**
     * Google's Secure Token x509 signing certs (kid => Key), cached to a temp
     * file for 1 hour (Firebase rotates these ~daily). Throws on fetch failure.
     */
    private function googleSecureTokenKeys(): array
    {
        $url = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
        $cacheFile = sys_get_temp_dir() . '/gpt_firebase_securetoken_certs.json';

        $certs = null;
        if (is_file($cacheFile) && (time() - filemtime($cacheFile) < 3600)) {
            $raw = @file_get_contents($cacheFile);
            $decoded = $raw ? json_decode($raw, true) : null;
            if (is_array($decoded) && $decoded) {
                $certs = $decoded;
            }
        }
        if ($certs === null) {
            $raw = @file_get_contents($url);
            $decoded = $raw ? json_decode($raw, true) : null;
            if (!is_array($decoded) || !$decoded) {
                throw new Exception('Unable to fetch Google secure token certificates');
            }
            $certs = $decoded;
            @file_put_contents($cacheFile, json_encode($certs));
        }

        $keys = [];
        foreach ($certs as $kid => $pem) {
            $keys[$kid] = new Key($pem, 'RS256');
        }
        return $keys;
    }

    /**
     * Verify a Firebase ID token: RS256 signature against Google's secure-token
     * keys, plus aud/iss bound to OUR project. Returns the verified claims, or
     * null on any failure. Identity MUST be derived from the returned claims —
     * NEVER from client-supplied userData (which a caller can forge to
     * impersonate any account).
     */
    protected function verifyFirebaseIdToken(string $idToken): ?array
    {
        try {
            $keys = $this->googleSecureTokenKeys();
            $decoded = JWT::decode($idToken, $keys); // verifies RS256 + exp/iat/nbf, selects key by header kid
            $claims = (array) $decoded;

            $projectId = $this->firebaseProjectId();
            if (($claims['aud'] ?? '') !== $projectId) {
                return null;
            }
            if (($claims['iss'] ?? '') !== 'https://securetoken.google.com/' . $projectId) {
                return null;
            }
            if ((string) ($claims['sub'] ?? '') === '') {
                return null;
            }
            return $claims;
        } catch (\Throwable $e) {
            error_log('[AuthController] Firebase ID token verification failed: ' . $e->getMessage());
            return null;
        }
    }

    /** True for the robot's service row (never a person: no token, no app key). */
    private function isServiceUser(array $user): bool
    {
        return ($user['kind'] ?? 'person') === 'service';
    }

    private function isServiceUserId(int $userId): bool
    {
        $stmt = $this->db->prepare('SELECT kind FROM users WHERE id = ?');
        $stmt->execute([$userId]);
        return $stmt->fetchColumn() === 'service';
    }

    /** Connection to the login service's database (overridable seam for tests). */
    protected function loginDbConnection(array $ld): PDO
    {
        return new PDO(
            sprintf('mysql:host=%s;dbname=%s;charset=utf8mb4', $ld['host'] ?? '', $ld['database'] ?? ''),
            (string) ($ld['username'] ?? ''),
            (string) ($ld['password'] ?? ''),
            [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_TIMEOUT => 5]
        );
    }

    /**
     * HMAC pepper for user app keys. Derived from jwt_secret if no explicit
     * `auth.user_app_key_secret` is set — keeps the feature working without
     * extra config while remaining cryptographically distinct from the JWT
     * signing key. Set the explicit value in production.
     */
    private function appKeyPepper(): string
    {
        $explicit = (string) ($this->config['auth']['user_app_key_secret'] ?? '');
        return $explicit !== '' ? $explicit : hash_hmac('sha256', 'user_app_key.v1', $this->jwtSecret);
    }

    private function hashAppKey(string $key): string
    {
        return hash_hmac('sha256', $key, $this->appKeyPepper());
    }

    /** @return array{key:string,prefix:string,hash:string} */
    private function generateAppKeyMaterial(): array
    {
        $rand   = bin2hex(random_bytes(16));     // 32 hex chars = 128 bits of entropy
        $key    = 'uak_' . $rand;
        $prefix = substr($key, 0, 12);            // 'uak_' + 8 hex chars, safe to display
        return ['key' => $key, 'prefix' => $prefix, 'hash' => $this->hashAppKey($key)];
    }

    /**
     * Handle legacy action-based auth routing
     * Maps action field to appropriate method for backward compatibility
     */
    public function handleAction(array $request): array
    {
        $action = $request['body']['action'] ?? '';

        // Defense in depth: /api/v1/auth is a PUBLIC route (it also serves login/
        // register/verify), so actions that require an authenticated user are gated
        // here centrally rather than relying solely on each method's own check.
        $protectedActions = [
            'link_phone', 'unlink_phone', 'upgrade_plan',
            'generate_app_key', 'revoke_app_key',
            'admin_generate_app_key', 'admin_revoke_app_key',
        ];
        if (in_array($action, $protectedActions, true) && empty($request['user_id'])) {
            return [
                'success' => false,
                'message' => 'Authentication required',
                'status_code' => 401,
            ];
        }

        return match ($action) {
            'login' => $this->login($request),
            'register' => $this->register($request),
            'firebase' => $this->firebaseAuth($request),
            'verify' => $this->verify($request),
            'sso_exchange' => $this->ssoExchange($request),
            'logout' => $this->logout($request),
            'link_phone' => $this->linkPhone($request),
            'unlink_phone' => $this->unlinkPhone($request),
            'upgrade_plan' => $this->upgradePlan($request),
            'generate_app_key' => $this->generateAppKey($request),
            'revoke_app_key' => $this->revokeAppKey($request),
            'admin_generate_app_key' => $this->adminGenerateAppKeyForUser($request),
            'admin_revoke_app_key' => $this->adminRevokeAppKeyForUser($request),
            default => [
                'success' => false,
                'message' => 'Invalid action',
                'status_code' => 400
            ]
        };
    }

    /**
     * Handle email/password login
     */
    public function login(array $request): array
    {
        if ($refused = Edition::refuseLocalSignIn($this->config)) {
            return $refused;
        }

        $email = $request['body']['email'] ?? '';
        $password = $request['body']['password'] ?? '';

        if (empty($email) || empty($password)) {
            return [
                'success' => false,
                'message' => 'Email and password are required',
                'status_code' => 400
            ];
        }

        // Find user by email
        $stmt = $this->db->prepare("SELECT * FROM users WHERE email = ?");
        $stmt->execute([strtolower(trim($email))]);
        $user = $stmt->fetch();

        // The robot is a service row, never a person: answer as for an unknown account.
        if ($user && $this->isServiceUser($user)) {
            $user = false;
        }

        if (!$user || !password_verify($password, (string) $user['password'])) {
            return [
                'success' => false,
                'message' => 'Invalid email or password',
                'status_code' => 401
            ];
        }

        return $this->sessionFor($user);
    }

    /**
     * Individual edition: the one user's session, for a page served from this machine. Replaces the admin password
     * the container used to write into config.js, which every other site, and every machine that could reach the
     * port, could read. Three checks, each against a different caller:
     * - Host must be a loopback name. A DNS-rebinding page reaches 127.0.0.1 under a name its owner controls, and
     *   that name is what the browser sends.
     * - Sec-Fetch-Site, which browsers set and pages cannot, must be same-origin when present.
     * - Origin, when present, must be this same host.
     * A process that is not a browser can forge all three, so the entrypoint turns this on (auto_signin) only when
     * the port is published on loopback: such a process then runs on this machine, as someone who could read the
     * secrets volume anyway.
     */
    public function localSession(array $request): array
    {
        if (Edition::current($this->config) !== 'individual' || empty($this->config['auto_signin'])) {
            return ['success' => false, 'message' => 'Not found', 'status_code' => 404];
        }

        $headers = array_change_key_case($request['headers'] ?? [], CASE_LOWER);
        $host = strtolower(trim((string) ($headers['host'] ?? '')));
        $site = strtolower((string) ($headers['sec-fetch-site'] ?? 'same-origin'));
        $origin = $headers['origin'] ?? null;
        $refused = ['success' => false, 'message' => 'Automatic sign-in only works from this machine', 'status_code' => 403];
        if (!self::isLoopbackHost($host) || $site !== 'same-origin') {
            return $refused;
        }
        if ($origin !== null) {
            $o = parse_url((string) $origin);
            $originHost = strtolower(($o['host'] ?? '') . (isset($o['port']) ? ':' . $o['port'] : ''));
            if (!in_array($o['scheme'] ?? '', ['http', 'https'], true) || $originHost !== $host) {
                return $refused;
            }
        }

        // The first person with the admin role: the account bootstrap-admin.php seeded (the robot is a service row).
        $stmt = $this->db->prepare("SELECT * FROM users WHERE role = 'admin' ORDER BY id");
        $stmt->execute();
        foreach ($stmt->fetchAll() as $user) {
            if (!$this->isServiceUser($user)) {
                return $this->sessionFor($user);
            }
        }
        return ['success' => false, 'message' => 'No account to sign in yet', 'status_code' => 503];
    }

    /** localhost, 127.0.0.1 or [::1], with or without a port. */
    private static function isLoopbackHost(string $host): bool
    {
        $name = preg_replace('/:\d+$/', '', $host);
        return in_array($name, ['localhost', '127.0.0.1', '[::1]'], true);
    }

    /** Tokens and the user payload for a signed-in user; records the sign-in. */
    private function sessionFor(array $user): array
    {
        $tokens = $this->generateTokens((int)$user['id']);

        $stmt = $this->db->prepare("UPDATE users SET last_login = NOW() WHERE id = ?");
        $stmt->execute([$user['id']]);

        return [
            'success' => true,
            'message' => 'Login successful',
            'data' => [
                'user' => [
                    'id' => (int)$user['id'],
                    'email' => $user['email'],
                    'first_name' => $user['first_name'],
                    'last_name' => $user['last_name'],
                    'role' => $user['role'] ?? 'prospect',
                    'plan' => $user['plan'] ?? 'free',
                    'provider' => $user['provider'] ?? 'email',
                    'last_login' => date('Y-m-d H:i:s'),
                    'created_at' => $user['created_at'] ?? null,
                    'app_key_prefix' => $user['app_key_prefix'] ?? null,
                    'app_key_created_at' => $user['app_key_created_at'] ?? null
                ],
                'access_token' => $tokens['access_token'],
                'refresh_token' => $tokens['refresh_token'],
                'expires_in' => $this->jwtExpiry
            ],
            'status_code' => 200
        ];
    }

    /**
     * SSO for the gpt app and gpt_admin: exchange a login-microservice JWT
     * for gpt tokens. The login JWT carries only the login-service user id
     * ('sub'), so the email is resolved from the shared login DB, then mapped
     * BY EMAIL to a pre-existing gpt user. Never creates accounts. Role is
     * returned as stored — role gating is the caller's job (gpt_admin rejects
     * non-admins client-side, and every admin endpoint stays requireAdmin-gated).
     */
    public function ssoExchange(array $request): array
    {
        $loginToken = (string) ($request['body']['login_token'] ?? '');
        if ($loginToken === '') {
            return ['success' => false, 'message' => 'login_token is required', 'status_code' => 400];
        }
        $secret = (string) ($this->config['auth']['login_jwt_secret'] ?? '');
        if ($secret === '') {
            return ['success' => false, 'message' => 'SSO is not configured (LOGIN_JWT_SECRET missing)', 'status_code' => 500];
        }
        try {
            $claims = (array) JWT::decode($loginToken, new Key($secret, 'HS256'));
        } catch (\Throwable) {
            return ['success' => false, 'message' => 'Invalid SSO token', 'status_code' => 401];
        }
        // The login service was ported from gpt and (until secrets are
        // rotated separately) may share gpt's own JWT signing secret —
        // without this check a gpt-issued access token would decode fine
        // here and its 'sub' (a gpt user id) would be misread as a login-DB
        // user id. 'iss' anchors this token to the login service specifically.
        if (($claims['iss'] ?? '') !== 'login-service') {
            return ['success' => false, 'message' => 'Invalid SSO token', 'status_code' => 401];
        }
        if (($claims['type'] ?? '') !== 'access' || !isset($claims['sub'])) {
            return ['success' => false, 'message' => 'Invalid SSO token', 'status_code' => 401];
        }

        // Login JWTs carry no email — resolve it from the shared login DB.
        $ld = $this->config['login_db'] ?? [];
        try {
            $ldb = $this->loginDbConnection($ld);
            $stmt = $ldb->prepare('SELECT email, email_verified FROM users WHERE id = ?');
            $stmt->execute([(int) $claims['sub']]);
            $loginUser = $stmt->fetch(PDO::FETCH_ASSOC) ?: [];
            $email = strtolower(trim((string) ($loginUser['email'] ?? '')));
        } catch (\Throwable) {
            return ['success' => false, 'message' => 'SSO temporarily unavailable', 'status_code' => 503];
        }
        if ($email === '') {
            return ['success' => false, 'message' => 'Unknown SSO user', 'status_code' => 401];
        }
        // The login service allows registration without verifying email
        // ownership, and email is our identity anchor into gpt's user table
        // — an unverified email could belong to someone impersonating an
        // admin's address. Fail closed until the login service confirms it.
        if (empty($loginUser['email_verified'])) {
            return ['success' => false, 'message' => 'SSO account email not verified', 'status_code' => 403];
        }

        $stmt = $this->db->prepare('SELECT * FROM users WHERE email = ?');
        $stmt->execute([$email]);
        $user = $stmt->fetch();
        if ($user && $this->isServiceUser($user)) {
            $user = false;
        }
        if (!$user) {
            return ['success' => false, 'message' => "No account for $email — sign up first", 'status_code' => 403];
        }

        $tokens = $this->generateTokens((int) $user['id']);
        $stmt = $this->db->prepare('UPDATE users SET last_login = NOW() WHERE id = ?');
        $stmt->execute([$user['id']]);

        return [
            'success' => true,
            'message' => 'Login successful',
            'data' => [
                'user' => [
                    'id' => (int) $user['id'],
                    'email' => $user['email'],
                    'first_name' => $user['first_name'],
                    'last_name' => $user['last_name'],
                    'role' => $user['role'] ?? 'prospect',
                    'plan' => $user['plan'] ?? 'free',
                    'provider' => 'sso',
                    'last_login' => date('Y-m-d H:i:s'),
                    'created_at' => $user['created_at'] ?? null,
                    'app_key_prefix' => $user['app_key_prefix'] ?? null,
                    'app_key_created_at' => $user['app_key_created_at'] ?? null,
                ],
                'access_token' => $tokens['access_token'],
                'refresh_token' => $tokens['refresh_token'],
                'expires_in' => $this->jwtExpiry,
            ],
            'status_code' => 200,
        ];
    }

    /**
     * Handle user registration
     */
    public function register(array $request): array
    {
        if ($refused = Edition::refuseLocalSignIn($this->config)) {
            return $refused;
        }

        $email = strtolower(trim($request['body']['email'] ?? ''));
        $password = $request['body']['password'] ?? '';
        $firstName = trim($request['body']['first_name'] ?? '');
        $lastName = trim($request['body']['last_name'] ?? '');
        $ledgerUserId = trim($request['body']['ledger_user_id'] ?? '');
        $plan = trim($request['body']['plan'] ?? 'free');

        // Validation
        if (empty($email) || empty($password)) {
            return [
                'success' => false,
                'message' => 'Email and password are required',
                'status_code' => 400
            ];
        }

        if (!filter_var($email, FILTER_VALIDATE_EMAIL)) {
            return [
                'success' => false,
                'message' => 'Invalid email format',
                'status_code' => 400
            ];
        }

        // Require ledger_user_id (proof of going through official registration funnel)
        if (empty($ledgerUserId)) {
            return [
                'success' => false,
                'message' => 'Registration requires a valid subscription. Please register through synergyaichat.com',
                'code' => 'LEDGER_ACCOUNT_REQUIRED',
                'status_code' => 400
            ];
        }

        // Normalize the plan (funnels send ids like 'synergy_standard') and
        // derive the capability role from it (free => prospect, paid => user).
        $plan = $this->normalizePlan($plan);
        $role = $this->roleForPlan($plan);

        // Check if email exists
        $stmt = $this->db->prepare("SELECT id FROM users WHERE email = ?");
        $stmt->execute([$email]);
        if ($stmt->fetch()) {
            return [
                'success' => false,
                'message' => 'Email already registered',
                'status_code' => 409
            ];
        }

        // Hash password
        $hashedPassword = password_hash($password, PASSWORD_BCRYPT);

        // Insert user with ledger_user_id and plan
        $stmt = $this->db->prepare("
            INSERT INTO users (email, password, first_name, last_name, role, ledger_user_id, plan, provider, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'email', NOW(), NOW())
        ");
        $stmt->execute([$email, $hashedPassword, $firstName, $lastName, $role, $ledgerUserId, $plan]);
        $userId = (int)$this->db->lastInsertId();

        // Generate tokens
        $tokens = $this->generateTokens($userId);

        return [
            'success' => true,
            'message' => 'Registration successful',
            'data' => [
                'user' => [
                    'id' => $userId,
                    'email' => $email,
                    'first_name' => $firstName,
                    'last_name' => $lastName,
                    'role' => $role,
                    'plan' => $plan,
                    'provider' => 'email',
                    'last_login' => date('Y-m-d H:i:s'),
                    'created_at' => date('Y-m-d H:i:s'),
                    'app_key_prefix' => null,
                    'app_key_created_at' => null
                ],
                'access_token' => $tokens['access_token'],
                'refresh_token' => $tokens['refresh_token'],
                'expires_in' => $this->jwtExpiry
            ],
            'status_code' => 200
        ];
    }

    /**
     * Handle Firebase social authentication
     * Supports Google, Facebook, and Phone authentication
     */
    public function firebaseAuth(array $request): array
    {
        if ($refused = Edition::refuseLocalSignIn($this->config)) {
            return $refused;
        }

        $provider = $request['body']['provider'] ?? '';
        $idToken = $request['body']['idToken'] ?? '';
        $userData = $request['body']['userData'] ?? [];

        if (empty($idToken)) {
            return [
                'success' => false,
                'message' => 'Invalid authentication data',
                'status_code' => 400
            ];
        }

        // SECURITY: verify the Firebase ID token server-side and derive identity
        // (email / phone / firebase_uid) from the VERIFIED claims. Never trust
        // client-supplied userData for identity — a caller could forge it to
        // impersonate or provision any account.
        $claims = $this->verifyFirebaseIdToken($idToken);
        if ($claims === null) {
            return [
                'success' => false,
                'message' => 'Invalid or expired authentication token',
                'status_code' => 401
            ];
        }

        $verifiedEmail = isset($claims['email']) ? strtolower(trim((string) $claims['email'])) : '';
        $verifiedPhone = isset($claims['phone_number']) ? trim((string) $claims['phone_number']) : '';
        $firebaseUid = (string) ($claims['sub'] ?? '');

        $hasEmail = $verifiedEmail !== '';
        $hasPhone = $verifiedPhone !== '';
        if (!$hasEmail && !$hasPhone) {
            return [
                'success' => false,
                'message' => 'Invalid authentication data',
                'status_code' => 400
            ];
        }

        // For phone auth, use phone number as email placeholder if no email
        $email = $hasEmail ? $verifiedEmail : strtolower($verifiedPhone) . '@phone.auth';
        $phoneNumber = $hasPhone ? $verifiedPhone : null;
        // Display-only profile fields are non-identity; client userData is fine here.
        $firstName = $userData['first_name'] ?? '';
        $lastName = $userData['last_name'] ?? '';

        // Check if user exists by email, phone, or firebase_uid
        $stmt = $this->db->prepare("SELECT * FROM users WHERE email = ? OR firebase_uid = ? OR phone = ?");
        $stmt->execute([$email, $firebaseUid, $phoneNumber]);
        $user = $stmt->fetch();
        if ($user && $this->isServiceUser($user)) {
            return [
                'success' => false,
                'message' => 'Invalid or expired authentication token',
                'status_code' => 401
            ];
        }

        // An existing account is reached by its email only when Firebase has
        // verified that address: email/password sign-up lets anyone create a
        // Firebase user for any address. The account's own Firebase user and a
        // matching (SMS-verified) phone number still sign in, and so does the
        // Firebase user scripts/firebase-auth-export.php imported for this row.
        if ($user
            && (string) ($user['firebase_uid'] ?? '') !== $firebaseUid
            && $firebaseUid !== 'local-' . $user['id']
            && !($hasPhone && ($user['phone'] ?? null) === $phoneNumber)
            && ($claims['email_verified'] ?? false) !== true) {
            return [
                'success' => false,
                'message' => 'Verify your email address first, then sign in again.',
                'code' => 'EMAIL_NOT_VERIFIED',
                'status_code' => 401
            ];
        }

        // Ledger user ID and plan from registration flow
        $ledgerUserId = trim($userData['ledger_user_id'] ?? $request['body']['ledger_user_id'] ?? '');
        $plan = $this->normalizePlan($userData['plan'] ?? $request['body']['plan'] ?? 'free');
        $role = $this->roleForPlan($plan);

        if ($user) {
            // Update last login and firebase_uid if needed
            $stmt = $this->db->prepare("
                UPDATE users
                SET last_login = NOW(),
                    firebase_uid = COALESCE(firebase_uid, ?),
                    provider = ?,
                    phone = COALESCE(phone, ?)
                WHERE id = ?
            ");
            $stmt->execute([$firebaseUid, $provider, $phoneNumber, $user['id']]);
            $userId = (int)$user['id'];

            // Apply a paid plan presented on re-auth, but only as an UPGRADE:
            // a normal login presents 'free' (must not downgrade) and admins
            // are never touched. The plan is recorded for everyone else, but
            // only a guest/prospect is promoted to 'user': custom roles are kept.
            if ($plan !== 'free'
                && ($user['role'] ?? '') !== 'admin'
                && $this->planRank($plan) > $this->planRank($user['plan'] ?? 'free')) {
                if (in_array($user['role'] ?? '', ['guest', 'prospect'], true)) {
                    $stmt = $this->db->prepare("UPDATE users SET plan = ?, role = ?, updated_at = NOW() WHERE id = ?");
                    $stmt->execute([$plan, $role, $userId]);
                    $user['role'] = $role;
                } else {
                    $stmt = $this->db->prepare("UPDATE users SET plan = ?, updated_at = NOW() WHERE id = ?");
                    $stmt->execute([$plan, $userId]);
                }
                $user['plan'] = $plan;
            }
        } else {
            // New user via social auth - require ledger_user_id
            if (empty($ledgerUserId)) {
                return [
                    'success' => false,
                    'message' => 'Registration requires a valid subscription. Please register through synergyaichat.com',
                    'code' => 'LEDGER_ACCOUNT_REQUIRED',
                    'status_code' => 400
                ];
            }

            // Create new user with ledger info
            $stmt = $this->db->prepare("
                INSERT INTO users (email, first_name, last_name, firebase_uid, provider, phone, role, ledger_user_id, plan, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())
            ");
            $stmt->execute([$email, $firstName, $lastName, $firebaseUid, $provider, $phoneNumber, $role, $ledgerUserId, $plan]);
            $userId = (int)$this->db->lastInsertId();

            // Fetch the newly created user
            $stmt = $this->db->prepare("SELECT * FROM users WHERE id = ?");
            $stmt->execute([$userId]);
            $user = $stmt->fetch();
        }

        // Generate tokens
        $tokens = $this->generateTokens($userId);

        return [
            'success' => true,
            'message' => 'Authentication successful',
            'data' => [
                'user' => [
                    'id' => $userId,
                    'email' => $user['email'],
                    'first_name' => $user['first_name'],
                    'last_name' => $user['last_name'],
                    'role' => $user['role'] ?? 'prospect',
                    'plan' => $user['plan'] ?? 'free',
                    'provider' => $user['provider'] ?? 'firebase',
                    'last_login' => date('Y-m-d H:i:s'),
                    'created_at' => $user['created_at'] ?? null,
                    'app_key_prefix' => $user['app_key_prefix'] ?? null,
                    'app_key_created_at' => $user['app_key_created_at'] ?? null
                ],
                'access_token' => $tokens['access_token'],
                'refresh_token' => $tokens['refresh_token'],
                'expires_in' => $this->jwtExpiry
            ],
            'status_code' => 200
        ];
    }

    /**
     * Verify JWT token
     */
    public function verify(array $request): array
    {
        $authHeader = $request['headers']['Authorization'] ?? $request['headers']['authorization'] ?? '';

        if (!preg_match('/Bearer\s+(.*)$/i', $authHeader, $matches)) {
            return [
                'success' => false,
                'message' => 'Authorization token required',
                'status_code' => 401
            ];
        }

        $token = $matches[1];

        try {
            $userId = AuthMiddleware::accessTokenSubject($token, $this->jwtSecret);
            if ($userId === null) {
                throw new Exception('not a gpt access token');
            }

            return [
                'success' => true,
                'message' => 'Token is valid',
                'data' => [
                    'user_id' => $userId
                ],
                'status_code' => 200
            ];
        } catch (Exception $e) {
            return [
                'success' => false,
                'message' => 'Invalid or expired token',
                'status_code' => 401
            ];
        }
    }

    /**
     * Handle logout
     */
    public function logout(array $request): array
    {
        // For stateless JWT, logout is handled client-side by removing the token
        return [
            'success' => true,
            'message' => 'Logout successful',
            'status_code' => 200
        ];
    }

    /**
     * Link phone number to existing user account
     * Called from desktop after Firebase phone linking
     */
    public function linkPhone(array $request): array
    {
        $userId = $request['user_id'] ?? null;
        $phoneNumber = $request['body']['phone_number'] ?? '';

        if (!$userId) {
            return [
                'success' => false,
                'message' => 'Authentication required',
                'status_code' => 401
            ];
        }

        if (empty($phoneNumber)) {
            return [
                'success' => false,
                'message' => 'Phone number is required',
                'status_code' => 400
            ];
        }

        // Check if phone number is already linked to another user
        $stmt = $this->db->prepare("SELECT id FROM users WHERE phone = ? AND id != ?");
        $stmt->execute([$phoneNumber, $userId]);
        if ($stmt->fetch()) {
            return [
                'success' => false,
                'message' => 'Phone number is already linked to another account',
                'status_code' => 409
            ];
        }

        // Save phone number to user's account
        $stmt = $this->db->prepare("UPDATE users SET phone = ?, updated_at = NOW() WHERE id = ?");
        $stmt->execute([$phoneNumber, $userId]);

        error_log("[AuthController] Phone linked: user_id=$userId, phone=$phoneNumber");

        return [
            'success' => true,
            'message' => 'Phone number linked successfully',
            'status_code' => 200
        ];
    }

    /**
     * Unlink phone number from user account
     */
    public function unlinkPhone(array $request): array
    {
        $userId = $request['user_id'] ?? null;

        if (!$userId) {
            return [
                'success' => false,
                'message' => 'Authentication required',
                'status_code' => 401
            ];
        }

        // Remove phone number from user's account
        $stmt = $this->db->prepare("UPDATE users SET phone = NULL, updated_at = NOW() WHERE id = ?");
        $stmt->execute([$userId]);

        error_log("[AuthController] Phone unlinked: user_id=$userId");

        return [
            'success' => true,
            'message' => 'Phone number unlinked successfully',
            'status_code' => 200
        ];
    }

    /**
     * Upgrade user's plan after payment
     */
    public function upgradePlan(array $request): array
    {
        $userId = $request['user_id'] ?? null;
        $plan = trim($request['body']['plan'] ?? '');

        if (!$userId) {
            return [
                'success' => false,
                'message' => 'Authentication required',
                'status_code' => 401
            ];
        }

        $plan = $this->normalizePlan($plan);
        if (!in_array($plan, ['standard', 'premium'], true)) {
            return [
                'success' => false,
                'message' => 'Invalid plan. Must be standard or premium.',
                'status_code' => 400
            ];
        }

        // Same rule as the Firebase paid-plan path: the plan is recorded for
        // everyone, but only a guest/prospect is promoted to the paid role.
        // Any other role (user, admin, affiliate, custom) is kept.
        $stmt = $this->db->prepare("SELECT role FROM users WHERE id = ?");
        $stmt->execute([$userId]);
        $current = $stmt->fetchColumn();
        $current = $current === false ? null : (string)$current;
        if (in_array($current, ['guest', 'prospect'], true)) {
            $role = $this->roleForPlan($plan);
            $stmt = $this->db->prepare("UPDATE users SET plan = ?, role = ?, updated_at = NOW() WHERE id = ?");
            $stmt->execute([$plan, $role, $userId]);
        } else {
            $role = $current;
            $stmt = $this->db->prepare("UPDATE users SET plan = ?, updated_at = NOW() WHERE id = ?");
            $stmt->execute([$plan, $userId]);
        }

        error_log("[AuthController] Plan upgraded: user_id=$userId, plan=$plan, role=$role");

        return [
            'success' => true,
            'message' => "Plan upgraded to $plan",
            'plan' => $plan,
            'role' => $role,
            'status_code' => 200
        ];
    }


    /**
     * Debug endpoint to check auth status (TEMPORARY)
     */
    public function debugAuth(array $request): array
    {
        return [
            'success' => true,
            'user_id' => $request['user_id'] ?? null,
            'authenticated' => $request['authenticated'] ?? false,
            'has_auth_header' => !empty($request['headers']['Authorization'] ?? $request['headers']['authorization'] ?? ''),
            'php_version' => PHP_VERSION,
            'status_code' => 200
        ];
    }

    /**
     * Generate a fresh per-user app key for the authenticated caller.
     * JWT-only by design: a request authed by an app key must NOT mint a
     * new app key (closes a self-rotation path that would let a leaked
     * key persist past a revoke). Returns the full key exactly once; only
     * its HMAC hash is persisted.
     */
    public function generateAppKey(array $request): array
    {
        $userId = $request['user_id'] ?? null;
        if (!$userId || ($request['auth_type'] ?? null) !== 'jwt') {
            return ['success' => false, 'message' => 'Authentication required', 'status_code' => 401];
        }
        if ($this->isServiceUserId((int) $userId)) {
            return ['success' => false, 'message' => 'User not found', 'status_code' => 404];
        }
        $material = $this->generateAppKeyMaterial();
        $stmt = $this->db->prepare(
            "UPDATE users SET app_key_hash = ?, app_key_prefix = ?, app_key_created_at = NOW(), updated_at = NOW() WHERE id = ?"
        );
        $stmt->execute([$material['hash'], $material['prefix'], $userId]);
        return [
            'success' => true,
            'message' => 'App key generated. Save it now — it will not be shown again.',
            'data' => [
                'app_key'            => $material['key'],
                'app_key_prefix'     => $material['prefix'],
                'app_key_created_at' => date('Y-m-d H:i:s'),
            ],
            'status_code' => 200,
        ];
    }

    /**
     * Revoke the authenticated user's app key. Idempotent.
     */
    public function revokeAppKey(array $request): array
    {
        $userId = $request['user_id'] ?? null;
        if (!$userId || ($request['auth_type'] ?? null) !== 'jwt') {
            return ['success' => false, 'message' => 'Authentication required', 'status_code' => 401];
        }
        $stmt = $this->db->prepare(
            "UPDATE users SET app_key_hash = NULL, app_key_prefix = NULL, app_key_created_at = NULL, updated_at = NOW() WHERE id = ?"
        );
        $stmt->execute([$userId]);
        return ['success' => true, 'message' => 'App key revoked.', 'status_code' => 200];
    }

    /**
     * Admin-only: generate a key for an arbitrary user. Caller must be
     * authenticated as a user with role='admin'. Returns the full key once.
     */
    public function adminGenerateAppKeyForUser(array $request): array
    {
        $callerId = $request['user_id'] ?? null;
        if (!$callerId || ($request['auth_type'] ?? null) !== 'jwt') {
            return ['success' => false, 'message' => 'Authentication required', 'status_code' => 401];
        }
        $stmt = $this->db->prepare("SELECT role FROM users WHERE id = ?");
        $stmt->execute([$callerId]);
        $caller = $stmt->fetch();
        if (!$caller || ($caller['role'] ?? '') !== 'admin') {
            return ['success' => false, 'message' => 'Admin privileges required', 'status_code' => 403];
        }
        $targetUserId = (int)($request['body']['user_id'] ?? 0);
        if ($targetUserId <= 0) {
            return ['success' => false, 'message' => 'user_id is required', 'status_code' => 400];
        }
        $stmt = $this->db->prepare("SELECT id, kind FROM users WHERE id = ?");
        $stmt->execute([$targetUserId]);
        $target = $stmt->fetch();
        if (!$target || $this->isServiceUser($target)) {
            return ['success' => false, 'message' => 'User not found', 'status_code' => 404];
        }
        $material = $this->generateAppKeyMaterial();
        $stmt = $this->db->prepare(
            "UPDATE users SET app_key_hash = ?, app_key_prefix = ?, app_key_created_at = NOW(), updated_at = NOW() WHERE id = ?"
        );
        $stmt->execute([$material['hash'], $material['prefix'], $targetUserId]);
        error_log("[AuthController] Admin user_id=$callerId generated app key for user_id=$targetUserId");
        return [
            'success' => true,
            'message' => 'App key generated for user. Save it now — it will not be shown again.',
            'data' => [
                'user_id'            => $targetUserId,
                'app_key'            => $material['key'],
                'app_key_prefix'     => $material['prefix'],
                'app_key_created_at' => date('Y-m-d H:i:s'),
            ],
            'status_code' => 200,
        ];
    }

    /**
     * Admin-only: revoke an arbitrary user's app key. Caller must be
     * authenticated as a user with role='admin'. Idempotent.
     */
    public function adminRevokeAppKeyForUser(array $request): array
    {
        $callerId = $request['user_id'] ?? null;
        if (!$callerId || ($request['auth_type'] ?? null) !== 'jwt') {
            return ['success' => false, 'message' => 'Authentication required', 'status_code' => 401];
        }
        $stmt = $this->db->prepare("SELECT role FROM users WHERE id = ?");
        $stmt->execute([$callerId]);
        $caller = $stmt->fetch();
        if (!$caller || ($caller['role'] ?? '') !== 'admin') {
            return ['success' => false, 'message' => 'Admin privileges required', 'status_code' => 403];
        }
        $targetUserId = (int)($request['body']['user_id'] ?? 0);
        if ($targetUserId <= 0) {
            return ['success' => false, 'message' => 'user_id is required', 'status_code' => 400];
        }
        $stmt = $this->db->prepare(
            "UPDATE users SET app_key_hash = NULL, app_key_prefix = NULL, app_key_created_at = NULL, updated_at = NOW() WHERE id = ?"
        );
        $stmt->execute([$targetUserId]);
        error_log("[AuthController] Admin user_id=$callerId revoked app key for user_id=$targetUserId");
        return ['success' => true, 'message' => 'App key revoked.', 'data' => ['user_id' => $targetUserId], 'status_code' => 200];
    }

    /**
     * Generate JWT access and refresh tokens
     */
    private function generateTokens(int $userId): array
    {
        $now = time();

        // Access token
        $accessPayload = [
            'iss' => 'gpt-chat',
            'iat' => $now,
            'exp' => $now + $this->jwtExpiry,
            'sub' => $userId,
            'type' => 'access'
        ];

        // Refresh token
        $refreshPayload = [
            'iss' => 'gpt-chat',
            'iat' => $now,
            'exp' => $now + $this->refreshExpiry,
            'sub' => $userId,
            'type' => 'refresh'
        ];

        return [
            'access_token' => JWT::encode($accessPayload, $this->jwtSecret, 'HS256'),
            'refresh_token' => JWT::encode($refreshPayload, $this->jwtSecret, 'HS256')
        ];
    }
}
