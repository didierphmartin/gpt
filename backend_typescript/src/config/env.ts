import dotenv from 'dotenv';
import path from 'path';

// .env lives at the project root (one level above src/ in dev, above dist/ when built).
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

function required(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`Missing required env var: ${key} (copy .env.example to .env and fill it in)`);
  return v;
}

function intEnv(key: string, fallback: number): number {
  const v = process.env[key];
  return v ? parseInt(v, 10) : fallback;
}

/**
 * Automatic sign-in of the individual edition (PHP config['auto_signin'], from GPT_AUTO_SIGNIN, which the
 * web container's entrypoint sets). GPT_AUTO_SIGNIN wins when set; otherwise it is derived by the
 * entrypoint's rule: on only when the port is published on loopback (GPT_BIND, which compose passes in).
 */
/**
 * Where the server listens: BACKEND_HOST, else this machine only (127.0.0.1). `npm run dev` on a host used to listen
 * on every network interface, and automatic sign-in trusts headers any other machine can forge. Docker sets 0.0.0.0.
 */
export function listenHostFrom(env: Record<string, string | undefined>): string {
  const host = (env.BACKEND_HOST ?? '').trim();
  return host !== '' ? host : '127.0.0.1';
}

export function autoSigninFrom(env: Record<string, string | undefined>): boolean {
  const explicit = env.GPT_AUTO_SIGNIN;
  if (explicit !== undefined && explicit !== '') return explicit === '1';
  // as docker/web/entrypoint.sh: no GPT_BIND means no automatic sign-in (compose always passes it)
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(env.GPT_BIND ?? '');
}

export interface DbConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

export const config = {
  port: intEnv('PORT', 3001),
  // Address the server listens on: see listenHostFrom.
  host: listenHostFrom(process.env),

  // Which edition this backend runs as (PHP config['edition'] from GPT_EDITION):
  // 'individual', 'corporate', or '' (hosted). The container entrypoint sets it.
  edition: process.env.GPT_EDITION ?? '',

  // GitHub Copilot is offered on the individual edition only (the bridge holds one sign-in for the
  // install). Developer opt-in elsewhere: COPILOT_DEV_SHARED_SIGNIN=1 (every user shares that sign-in).
  // PHP config['copilot_dev_shared_signin']; the bridge URL comes from COPILOT_BRIDGE_URL (CopilotAccess).
  copilot_dev_shared_signin: process.env.COPILOT_DEV_SHARED_SIGNIN === '1',

  // The individual edition's automatic sign-in (PHP config['auto_signin']): see autoSigninFrom.
  autoSignin: autoSigninFrom(process.env),

  // Main app DB (PHP env DB_*).
  database: {
    host: required('DB_HOST'),
    port: intEnv('DB_PORT', 3306),
    database: required('DB_NAME'),
    user: required('DB_USER'),
    password: required('DB_PASS'),
  } as DbConfig,

  // Contexts DB (PHP env CTX_DB_*). PHP controllers receive THIS connection as their PDO
  // ($config['contexts_database'] ?? $config['database']), so the slice's user/prompt
  // queries run against it.
  contextsDatabase: {
    host: required('CTX_DB_HOST'),
    port: intEnv('CTX_DB_PORT', 3306),
    database: required('CTX_DB_NAME'),
    user: required('CTX_DB_USER'),
    password: required('CTX_DB_PASS'),
  } as DbConfig,

  auth: {
    jwtSecret: required('JWT_SECRET'),
    // PHP auth.api_keys_secret: seals stored provider keys (ApiKeyCrypto v2). Empty = keys are written in
    // the legacy format (sha256(JWT_SECRET) CBC), as before.
    apiKeysSecret: process.env.API_KEYS_SECRET ?? '',
    jwtExpiry: 28800, // 8h access TTL (matches PHP auth.jwt_expiry / expires_in)
    refreshExpiry: 604800, // 7d refresh TTL
    appKeySecret: process.env.APP_KEY_SECRET ?? '', // unused in this slice (no app-key auth yet)
    // Login-microservice SSO (PHP auth.login_jwt_secret): the secret the login service signs its
    // JWTs with. Empty = the sso_exchange action answers 500 'SSO is not configured'.
    loginJwtSecret: process.env.LOGIN_JWT_SECRET ?? '',
  },

  // The login service's database (PHP config['login_db']): sso_exchange resolves the login user's
  // email here, and on a corporate install LoginAccounts writes the credential rows.
  loginDb: {
    host: process.env.LOGIN_DB_HOST ?? process.env.DB_HOST ?? '',
    port: intEnv('LOGIN_DB_PORT', 3306),
    database: process.env.LOGIN_DB_NAME ?? 'netfo587_login',
    user: process.env.LOGIN_DB_USER ?? '',
    password: process.env.LOGIN_DB_PASS ?? '',
  } as DbConfig,

  // The same database as the gpt_admin Login card reads it (PHP config['login_database']): no
  // host/name fallbacks, so an unset LOGIN_DB_* means 'not configured'.
  loginDatabase: {
    host: process.env.LOGIN_DB_HOST ?? '',
    port: intEnv('LOGIN_DB_PORT', 3306),
    database: process.env.LOGIN_DB_NAME ?? '',
    user: process.env.LOGIN_DB_USER ?? '',
    password: process.env.LOGIN_DB_PASS ?? '',
  } as DbConfig,

  // The video-edit usage database read by the Video Editor admin pages (PHP
  // config['video_editor_database'] from VE_DB_*). Optional: unset means 'not reachable'.
  videoEditorDatabase: {
    host: process.env.VE_DB_HOST ?? '',
    port: intEnv('VE_DB_PORT', 3306),
    database: process.env.VE_DB_NAME ?? '',
    user: process.env.VE_DB_USER ?? '',
    password: process.env.VE_DB_PASS ?? '',
  } as DbConfig,

  // Scheduler cron token (PHP config['scheduler']['token']). Guards POST /api/v1/scheduler/run for
  // unauthenticated cron/external callers.
  scheduler: {
    token: process.env.SCHEDULER_TOKEN ?? '',
  },

  // Other origins allowed to call this backend from a browser (comma-separated, exact origins), on top of a page
  // on this computer (see CorsMiddleware). Empty: none.
  corsAllowedOrigins: (process.env.CORS_ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean),

  firebase: {
    // Public project id used as the ID-token `aud`/`iss` audience. Default matches the
    // frontend's firebase config (projectId: "transledgersite").
    projectId: process.env.FIREBASE_PROJECT_ID ?? 'transledgersite',
  },

  modelCatalogPath:
    process.env.MODEL_CATALOG_PATH ?? path.resolve(__dirname, '../../resources/model_catalog.json'),

  // Grok Voice (xAI Realtime API) — used for secure ephemeral token generation, keeps the API key
  // server-side. Mirrors config/ai_config.php 'grok_voice' (lines 117-124). PHP hardcodes base_url;
  // GROK_VOICE_BASE_URL is an optional override that defaults to the same value.
  grok_voice: {
    api_key: process.env.GROK_VOICE_API_KEY ?? '',
    base_url: process.env.GROK_VOICE_BASE_URL ?? 'https://api.x.ai',
    client_secrets_endpoint: '/v1/realtime/client_secrets',
    default_voice: 'Eve',
  },

  // Gemini Voice (Google Live API) — the server's last-resort Gemini voice key (GeminiVoiceKey);
  // the browser only gets a single-use Live token from /voice/token. Mirrors config/ai_config.php
  // 'gemini_voice'.
  gemini_voice: {
    api_key: process.env.GEMINI_VOICE_API_KEY ?? '',
    model: 'gemini-2.5-flash-native-audio-preview-12-2025',
    default_voice: 'Zephyr',
  },
};
