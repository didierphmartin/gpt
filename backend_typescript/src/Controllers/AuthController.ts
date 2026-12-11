import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { db } from '../db/pools';
import { config } from '../config/env';
import { Ctx, ControllerResult } from '../Support/Http';
import { sql } from 'kysely';
import { isServiceUser } from '../Services/RobotAccount';
import { Edition } from '../Services/Edition';
import { SqlConn, connectSql } from '../Services/LoginDb';
import { DbConfig } from '../config/env';
import { phpEmpty } from '../Playbook/php';
import { AuthMiddleware } from '../Middleware/AuthMiddleware';

/** debugAuth reports PHP_VERSION; mirrored constant (XAMPP's PHP), like backend_python. */
export const PHP_VERSION = '8.2.4';

/** The part of the config AuthController reads beyond the JWT settings. */
export type AuthConfig = {
  edition?: string | null;
  /** PHP config['auto_signin']: the individual edition's automatic sign-in (local-session) is on. */
  autoSignin?: boolean | null;
  auth: { loginJwtSecret?: string };
  loginDb?: DbConfig;
};

/** A paid plan presented on re-sign-in promotes only a guest/prospect to 'user': custom roles are kept. */
export function promotesOnPlanUpgrade(role: string | null | undefined): boolean {
  return role === 'guest' || role === 'prospect';
}

/** POST /auth/upgrade-plan follows the same rule: only a guest/prospect is promoted; any other role is kept. */
export function roleAfterPlanUpgrade(current: string | null | undefined, plan: string): string | null {
  if (promotesOnPlanUpgrade(current)) return plan === 'free' ? 'prospect' : 'user';
  return current ?? null;
}

/** Mirrors src/Controllers/AuthController.php (JWT, app-key, and Firebase helpers folded in). */
export class AuthController {
  constructor(private readonly cfg: AuthConfig = config) {}

  /** Connection to the login service's database (overridable seam for tests). */
  protected async loginDbConnection(ld: DbConfig | undefined): Promise<SqlConn> {
    if (!ld) throw new Error('login_db is not configured');
    return connectSql(ld);
  }

  // ---- helpers --------------------------------------------------------------

  private nowString(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  private normalizePlan(plan: unknown): string {
    let p = String(plan ?? '').toLowerCase().trim();
    const i = p.indexOf('_');
    if (i !== -1) p = p.slice(i + 1);
    return p === 'standard' || p === 'premium' ? p : 'free';
  }

  private roleForPlan(plan: string): string {
    return plan === 'free' ? 'prospect' : 'user';
  }

  private planRank(plan: unknown): number {
    return ({ free: 0, standard: 1, premium: 2 } as Record<string, number>)[this.normalizePlan(plan)] ?? 0;
  }

  private isValidEmail(email: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  }

  private generateTokens(userId: number) {
    const secret = config.auth.jwtSecret;
    const access_token = jwt.sign({ iss: 'gpt-chat', sub: userId, type: 'access' }, secret, { algorithm: 'HS256', expiresIn: config.auth.jwtExpiry });
    const refresh_token = jwt.sign({ iss: 'gpt-chat', sub: userId, type: 'refresh' }, secret, { algorithm: 'HS256', expiresIn: config.auth.refreshExpiry });
    return { access_token, refresh_token, expires_in: config.auth.jwtExpiry };
  }

  private appKeyPepper(): string {
    const explicit = process.env.USER_APP_KEY_SECRET ?? '';
    if (explicit !== '') return explicit;
    return crypto.createHmac('sha256', config.auth.jwtSecret).update('user_app_key.v1').digest('hex');
  }

  private hashAppKey(fullKey: string): string {
    return crypto.createHmac('sha256', this.appKeyPepper()).update(fullKey).digest('hex');
  }

  private generateAppKeyMaterial(): { key: string; prefix: string; hash: string } {
    const rand = crypto.randomBytes(16).toString('hex');
    const key = 'uak_' + rand;
    return { key, prefix: key.slice(0, 12), hash: this.hashAppKey(key) };
  }

  private firebaseProjectId(): string {
    return config.firebase.projectId;
  }

  private certCache: { certs: Record<string, string>; fetchedAt: number } | null = null;

  private async googleSecureTokenCerts(): Promise<Record<string, string>> {
    if (this.certCache && Date.now() - this.certCache.fetchedAt < 3_600_000) return this.certCache.certs;
    const url = process.env.FIREBASE_CERTS_URL ?? 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
    const res = await fetch(url);
    if (!res.ok) throw new Error(`secure-token cert fetch failed: ${res.status}`);
    const certs = (await res.json()) as Record<string, string>;
    this.certCache = { certs, fetchedAt: Date.now() };
    return certs;
  }

  private async verifyFirebaseIdToken(idToken: string): Promise<any | null> {
    try {
      const decoded = jwt.decode(idToken, { complete: true });
      if (!decoded || typeof decoded === 'string') return null;
      const kid = decoded.header.kid;
      if (!kid || decoded.header.alg !== 'RS256') return null;
      const certs = await this.googleSecureTokenCerts();
      const cert = certs[kid];
      if (!cert) return null;
      const projectId = this.firebaseProjectId();
      const payload = jwt.verify(idToken, cert, {
        algorithms: ['RS256'],
        audience: projectId,
        issuer: 'https://securetoken.google.com/' + projectId,
      }) as any;
      if (!payload || typeof payload === 'string' || !payload.sub) return null;
      return payload;
    } catch (e: any) {
      console.error('[firebase] ID token verification failed:', e?.message ?? e);
      return null;
    }
  }

  // ---- endpoints ------------------------------------------------------------

  async login(ctx: Ctx): Promise<ControllerResult> {
    const refused = Edition.refuseLocalSignIn(this.cfg);
    if (refused) return refused;

    const { email, password } = ctx.body;
    if (phpEmpty(email) || phpEmpty(password)) return { status_code: 400, success: false, message: 'Email and password are required' };

    const lookup = String(email).trim().toLowerCase();
    let user = await db.selectFrom('users').selectAll().where('email', '=', lookup).executeTakeFirst();
    // The robot is a service row, never a person: answer as for an unknown account.
    if (user && isServiceUser(user)) user = undefined;
    if (!user || !user.password) return { status_code: 401, success: false, message: 'Invalid email or password' };

    const ok = await bcrypt.compare(String(password), user.password.replace(/^\$2y\$/, '$2b$'));
    if (!ok) return { status_code: 401, success: false, message: 'Invalid email or password' };

    return this.sessionFor(user);
  }

  /**
   * POST /api/v1/auth/local-session — PHP AuthController::localSession. Individual edition: the one
   * user's session, for a page served from this machine. Three checks, each against a different caller:
   * - Host must be a loopback name. A DNS-rebinding page reaches 127.0.0.1 under a name its owner
   *   controls, and that name is what the browser sends.
   * - Sec-Fetch-Site, which browsers set and pages cannot, must be same-origin when present.
   * - Origin, when present, must be this same host.
   * A process that is not a browser can forge all three, so this is on (autoSignin) only when the port is
   * published on loopback: such a process then runs on this machine.
   */
  async localSession(ctx: Ctx): Promise<ControllerResult> {
    if (Edition.current(this.cfg) !== 'individual' || !this.cfg.autoSignin) {
      return { success: false, message: 'Not found', status_code: 404 };
    }

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(ctx.headers ?? {})) {
      if (v !== undefined) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
    }
    const host = (headers['host'] ?? '').trim().toLowerCase();
    const site = (headers['sec-fetch-site'] ?? 'same-origin').toLowerCase();
    const origin = headers['origin'];
    const refused = { success: false, message: 'Automatic sign-in only works from this machine', status_code: 403 };
    if (!AuthController.isLoopbackHost(host) || site !== 'same-origin') return refused;
    if (origin !== undefined) {
      const o = AuthController.originParts(origin);
      if (o === null || !['http', 'https'].includes(o.scheme) || o.hostPort.toLowerCase() !== host) return refused;
    }

    // The first person with the admin role: the account the bootstrap seeded (the robot is a service row).
    const admins = await db.selectFrom('users').selectAll().where('role', '=', 'admin').orderBy('id').execute();
    for (const user of admins) {
      if (!isServiceUser(user)) return this.sessionFor(user);
    }
    return { success: false, message: 'No account to sign in yet', status_code: 503 };
  }

  /** localhost, 127.0.0.1 or [::1], with or without a port. */
  static isLoopbackHost(host: string): boolean {
    return ['localhost', '127.0.0.1', '[::1]'].includes(host.replace(/:\d+$/, ''));
  }

  /**
   * An Origin's scheme and host[:port], as PHP parse_url() splits them (the port kept as written, even
   * the scheme's default), or null when it has no scheme://authority.
   */
  private static originParts(origin: string): { scheme: string; hostPort: string } | null {
    const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)/.exec(origin);
    if (!m) return null;
    const authority = m[2].slice(m[2].lastIndexOf('@') + 1);
    const hp = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(authority);
    if (!hp) return null;
    if (hp[2] !== undefined && hp[2] !== '' && parseInt(hp[2], 10) > 65535) return null; // parse_url() fails
    const port = hp[2] !== undefined && hp[2] !== '' ? ':' + String(parseInt(hp[2], 10)) : '';
    return { scheme: m[1], hostPort: hp[1] + port };
  }

  /** Tokens and the user payload for a signed-in user; records the sign-in (PHP sessionFor). */
  private async sessionFor(user: any): Promise<ControllerResult> {
    const last = this.nowString();
    await db.updateTable('users').set({ last_login: last }).where('id', '=', user.id).execute();
    const tokens = this.generateTokens(user.id);

    return {
      success: true,
      message: 'Login successful',
      data: {
        user: {
          id: user.id, email: user.email, first_name: user.first_name, last_name: user.last_name,
          role: user.role ?? 'prospect', plan: user.plan ?? 'free', provider: user.provider ?? 'email',
          last_login: last, created_at: user.created_at ?? null,
          app_key_prefix: user.app_key_prefix ?? null, app_key_created_at: user.app_key_created_at ?? null,
        },
        access_token: tokens.access_token, refresh_token: tokens.refresh_token, expires_in: tokens.expires_in,
      },
    };
  }

  verify(ctx: Ctx): ControllerResult {
    const header = (ctx.headers['authorization'] ?? ctx.headers['Authorization']) as string | undefined;
    const m = header ? /Bearer\s+(.*)$/i.exec(header) : null;
    if (!m) return { status_code: 401, success: false, message: 'Authorization token required' };
    try {
      const userId = AuthMiddleware.accessTokenSubject(m[1], config.auth.jwtSecret);
      if (userId === null) throw new Error('not a gpt access token');
      return { success: true, message: 'Token is valid', data: { user_id: userId } };
    } catch {
      return { status_code: 401, success: false, message: 'Invalid or expired token' };
    }
  }

  logout(_ctx: Ctx): ControllerResult {
    return { success: true, message: 'Logout successful' };
  }

  /**
   * SSO for the gpt app and gpt_admin: exchange a login-microservice JWT for gpt tokens. The login
   * JWT carries only the login-service user id ('sub'), so the email is resolved from the shared
   * login DB, then mapped BY EMAIL to a pre-existing gpt user. Never creates accounts. Role is
   * returned as stored — role gating is the caller's job (gpt_admin rejects non-admins
   * client-side, and every admin endpoint stays requireAdmin-gated).
   */
  async ssoExchange(ctx: Ctx): Promise<ControllerResult> {
    const loginToken = String(ctx.body?.login_token ?? '');
    if (loginToken === '') {
      return { success: false, message: 'login_token is required', status_code: 400 };
    }
    const secret = String(this.cfg.auth?.loginJwtSecret ?? '');
    if (secret === '') {
      return { success: false, message: 'SSO is not configured (LOGIN_JWT_SECRET missing)', status_code: 500 };
    }
    let claims: Record<string, any>;
    try {
      const decoded = jwt.verify(loginToken, secret, { algorithms: ['HS256'] });
      if (decoded === null || typeof decoded !== 'object') throw new Error('not an object');
      claims = decoded as Record<string, any>;
    } catch {
      return { success: false, message: 'Invalid SSO token', status_code: 401 };
    }
    // The login service was ported from gpt and (until secrets are rotated separately) may share
    // gpt's own JWT signing secret — without this check a gpt-issued access token would decode
    // fine here and its 'sub' (a gpt user id) would be misread as a login-DB user id. 'iss'
    // anchors this token to the login service specifically.
    if ((claims.iss ?? '') !== 'login-service') {
      return { success: false, message: 'Invalid SSO token', status_code: 401 };
    }
    if ((claims.type ?? '') !== 'access' || claims.sub === undefined || claims.sub === null) {
      return { success: false, message: 'Invalid SSO token', status_code: 401 };
    }

    // Login JWTs carry no email — resolve it from the shared login DB.
    let loginUser: Record<string, any>;
    let email: string;
    try {
      const ldb = await this.loginDbConnection(this.cfg.loginDb);
      const sub = typeof claims.sub === 'number' ? Math.trunc(claims.sub) : parseInt(String(claims.sub), 10) || 0;
      loginUser = (await ldb.select('SELECT email, email_verified FROM users WHERE id = ?', [sub]))[0] ?? {};
      email = String(loginUser.email ?? '').trim().toLowerCase();
    } catch {
      return { success: false, message: 'SSO temporarily unavailable', status_code: 503 };
    }
    if (email === '') {
      return { success: false, message: 'Unknown SSO user', status_code: 401 };
    }
    // The login service allows registration without verifying email ownership, and email is our
    // identity anchor into gpt's user table — an unverified email could belong to someone
    // impersonating an admin's address. Fail closed until the login service confirms it.
    const verified = loginUser.email_verified;
    if (verified === undefined || verified === null || verified === 0 || verified === '0' || verified === '' || verified === false) {
      return { success: false, message: 'SSO account email not verified', status_code: 403 };
    }

    let user = await db.selectFrom('users').selectAll().where('email', '=', email).executeTakeFirst();
    if (user && isServiceUser(user)) user = undefined;
    if (!user) {
      return { success: false, message: `No account for ${email} — sign up first`, status_code: 403 };
    }

    const tokens = this.generateTokens(user.id);
    await sql`UPDATE users SET last_login = NOW() WHERE id = ${user.id}`.execute(db);

    return {
      success: true,
      message: 'Login successful',
      data: {
        user: {
          id: Number(user.id), email: user.email, first_name: user.first_name, last_name: user.last_name,
          role: user.role ?? 'prospect', plan: user.plan ?? 'free', provider: 'sso',
          last_login: this.nowString(), created_at: user.created_at ?? null,
          app_key_prefix: user.app_key_prefix ?? null, app_key_created_at: user.app_key_created_at ?? null,
        },
        access_token: tokens.access_token, refresh_token: tokens.refresh_token, expires_in: tokens.expires_in,
      },
      status_code: 200,
    };
  }

  async register(ctx: Ctx): Promise<ControllerResult> {
    const refused = Edition.refuseLocalSignIn(this.cfg);
    if (refused) return refused;

    const email = String(ctx.body.email ?? '').trim().toLowerCase();
    const password = ctx.body.password;
    const firstName = String(ctx.body.first_name ?? '').trim();
    const lastName = String(ctx.body.last_name ?? '').trim();
    const ledgerUserId = String(ctx.body.ledger_user_id ?? '').trim();

    if (!email || !password) return { status_code: 400, success: false, message: 'Email and password are required' };
    if (!this.isValidEmail(email)) return { status_code: 400, success: false, message: 'Invalid email format' };
    if (!ledgerUserId)
      return {
        status_code: 400, success: false,
        message: 'Registration requires a valid subscription. Please register through synergyaichat.com',
        code: 'LEDGER_ACCOUNT_REQUIRED',
      };

    const plan = this.normalizePlan(ctx.body.plan ?? 'free');
    const role = this.roleForPlan(plan);

    const existing = await db.selectFrom('users').select('id').where('email', '=', email).executeTakeFirst();
    if (existing) return { status_code: 409, success: false, message: 'Email already registered' };

    const hashed = await bcrypt.hash(String(password), 10);
    const res = await db
      .insertInto('users')
      .values({ email, password: hashed, first_name: firstName, last_name: lastName, role, ledger_user_id: ledgerUserId, plan, provider: 'email' } as any)
      .executeTakeFirst();

    const userId = Number(res.insertId);
    const now = this.nowString();
    const tokens = this.generateTokens(userId);

    return {
      success: true,
      message: 'Registration successful',
      data: {
        user: {
          id: userId, email, first_name: firstName, last_name: lastName, role, plan, provider: 'email',
          last_login: now, created_at: now, app_key_prefix: null, app_key_created_at: null,
        },
        access_token: tokens.access_token, refresh_token: tokens.refresh_token, expires_in: tokens.expires_in,
      },
    };
  }

  async linkPhone(ctx: Ctx): Promise<ControllerResult> {
    if (!ctx.user_id) return { status_code: 401, success: false, message: 'Authentication required' };
    const phone = ctx.body.phone_number;
    if (!phone) return { status_code: 400, success: false, message: 'Phone number is required' };

    const other = await db.selectFrom('users').select('id').where('phone', '=', phone).where('id', '!=', ctx.user_id).executeTakeFirst();
    if (other) return { status_code: 409, success: false, message: 'Phone number is already linked to another account' };

    await db.updateTable('users').set({ phone }).where('id', '=', ctx.user_id).execute();
    return { success: true, message: 'Phone number linked successfully' };
  }

  async unlinkPhone(ctx: Ctx): Promise<ControllerResult> {
    if (!ctx.user_id) return { status_code: 401, success: false, message: 'Authentication required' };
    await db.updateTable('users').set({ phone: null }).where('id', '=', ctx.user_id).execute();
    return { success: true, message: 'Phone number unlinked successfully' };
  }

  async upgradePlan(ctx: Ctx): Promise<ControllerResult> {
    if (!ctx.user_id) return { status_code: 401, success: false, message: 'Authentication required' };
    const plan = this.normalizePlan(ctx.body.plan);
    if (plan !== 'standard' && plan !== 'premium') return { status_code: 400, success: false, message: 'Invalid plan. Must be standard or premium.' };
    const current = (await db.selectFrom('users').select('role').where('id', '=', ctx.user_id).executeTakeFirst())?.role ?? null;
    const role = roleAfterPlanUpgrade(current, plan);
    if (promotesOnPlanUpgrade(current)) {
      await db.updateTable('users').set({ plan, role: role as any }).where('id', '=', ctx.user_id).execute();
    } else {
      await db.updateTable('users').set({ plan }).where('id', '=', ctx.user_id).execute();
    }
    return { success: true, message: `Plan upgraded to ${plan}`, plan, role };
  }

  private async isServiceUserId(userId: number): Promise<boolean> {
    return isServiceUser(await db.selectFrom('users').select('kind').where('id', '=', userId).executeTakeFirst());
  }

  /**
   * GET /api/v1/debug/auth (PHP debugAuth): what the auth middleware established for this request.
   * php_version mirrors PHP's PHP_VERSION (XAMPP's PHP), as the Python twin does.
   */
  debugAuth(ctx: Ctx): ControllerResult {
    const h = ctx.headers?.['Authorization'] ?? ctx.headers?.['authorization'] ?? '';
    return {
      success: true,
      user_id: ctx.user_id ?? null,
      authenticated: ctx.authenticated ?? false,
      has_auth_header: Array.isArray(h) ? h.length > 0 : h !== '' && h !== '0',
      php_version: PHP_VERSION,
      status_code: 200,
    };
  }

  private requireJwt(ctx: Ctx): ControllerResult | null {
    if (!ctx.user_id || ctx.auth_type !== 'jwt') return { status_code: 401, success: false, message: 'Authentication required' };
    return null;
  }

  async generateAppKey(ctx: Ctx): Promise<ControllerResult> {
    const guard = this.requireJwt(ctx);
    if (guard) return guard;
    if (await this.isServiceUserId(ctx.user_id!)) return { status_code: 404, success: false, message: 'User not found' };
    const { key, prefix, hash } = this.generateAppKeyMaterial();
    const now = this.nowString();
    await db.updateTable('users').set({ app_key_hash: hash, app_key_prefix: prefix, app_key_created_at: now }).where('id', '=', ctx.user_id!).execute();
    return {
      success: true,
      message: 'App key generated. Save it now — it will not be shown again.',
      data: { app_key: key, app_key_prefix: prefix, app_key_created_at: now },
    };
  }

  async revokeAppKey(ctx: Ctx): Promise<ControllerResult> {
    const guard = this.requireJwt(ctx);
    if (guard) return guard;
    await db.updateTable('users').set({ app_key_hash: null, app_key_prefix: null, app_key_created_at: null }).where('id', '=', ctx.user_id!).execute();
    return { success: true, message: 'App key revoked.' };
  }

  private async requireAdmin(ctx: Ctx): Promise<ControllerResult | null> {
    const guard = this.requireJwt(ctx);
    if (guard) return guard;
    const caller = await db.selectFrom('users').select('role').where('id', '=', ctx.user_id!).executeTakeFirst();
    if (!caller || caller.role !== 'admin') return { status_code: 403, success: false, message: 'Admin privileges required' };
    return null;
  }

  async adminGenerateAppKeyForUser(ctx: Ctx): Promise<ControllerResult> {
    const guard = await this.requireAdmin(ctx);
    if (guard) return guard;
    const targetUserId = parseInt(String(ctx.body.user_id ?? 0), 10) || 0;
    if (targetUserId <= 0) return { status_code: 400, success: false, message: 'user_id is required' };
    const target = await db.selectFrom('users').select(['id', 'kind']).where('id', '=', targetUserId).executeTakeFirst();
    if (!target || isServiceUser(target)) return { status_code: 404, success: false, message: 'User not found' };
    const { key, prefix, hash } = this.generateAppKeyMaterial();
    const now = this.nowString();
    await db.updateTable('users').set({ app_key_hash: hash, app_key_prefix: prefix, app_key_created_at: now }).where('id', '=', targetUserId).execute();
    return {
      success: true,
      message: 'App key generated for user. Save it now — it will not be shown again.',
      data: { user_id: targetUserId, app_key: key, app_key_prefix: prefix, app_key_created_at: now },
    };
  }

  async adminRevokeAppKeyForUser(ctx: Ctx): Promise<ControllerResult> {
    const guard = await this.requireAdmin(ctx);
    if (guard) return guard;
    const targetUserId = parseInt(String(ctx.body.user_id ?? 0), 10) || 0;
    if (targetUserId <= 0) return { status_code: 400, success: false, message: 'user_id is required' };
    await db.updateTable('users').set({ app_key_hash: null, app_key_prefix: null, app_key_created_at: null }).where('id', '=', targetUserId).execute();
    return { success: true, message: 'App key revoked.', data: { user_id: targetUserId } };
  }

  /** POST /api/v1/auth/firebase — verifies the ID token, derives identity from verified claims. */
  async firebaseAuth(ctx: Ctx): Promise<ControllerResult> {
    const refused = Edition.refuseLocalSignIn(this.cfg);
    if (refused) return refused;

    const provider = ctx.body.provider ?? '';
    const idToken = ctx.body.idToken ?? '';
    const userData = ctx.body.userData ?? {};

    if (phpEmpty(idToken)) return { status_code: 400, success: false, message: 'Invalid authentication data' };

    const claims = await this.verifyFirebaseIdToken(String(idToken));
    if (!claims) return { status_code: 401, success: false, message: 'Invalid or expired authentication token' };

    const verifiedEmail = claims.email ? String(claims.email).trim().toLowerCase() : '';
    const verifiedPhone = claims.phone_number ? String(claims.phone_number).trim() : '';
    const firebaseUid = String(claims.sub ?? '');
    const hasEmail = verifiedEmail !== '';
    const hasPhone = verifiedPhone !== '';
    if (!hasEmail && !hasPhone) return { status_code: 400, success: false, message: 'Invalid authentication data' };

    const email = hasEmail ? verifiedEmail : verifiedPhone.toLowerCase() + '@phone.auth';
    const phoneNumber: string | null = hasPhone ? verifiedPhone : null;
    const firstName = userData.first_name ?? '';
    const lastName = userData.last_name ?? '';

    const ledgerUserId = String(userData.ledger_user_id ?? ctx.body.ledger_user_id ?? '').trim();
    const plan = this.normalizePlan(userData.plan ?? ctx.body.plan ?? 'free');
    const role = this.roleForPlan(plan);

    const existing = await db
      .selectFrom('users')
      .selectAll()
      .where((eb) => {
        const ors = [eb('email', '=', email), eb('firebase_uid', '=', firebaseUid)];
        if (phoneNumber !== null) ors.push(eb('phone', '=', phoneNumber));
        return eb.or(ors);
      })
      .executeTakeFirst();
    if (existing && isServiceUser(existing)) {
      return { status_code: 401, success: false, message: 'Invalid or expired authentication token' };
    }

    // An existing account is reached by its email only when Firebase has verified that address:
    // email/password sign-up lets anyone create a Firebase user for any address. The account's own
    // Firebase user and a matching (SMS-verified) phone number still sign in, and so does the
    // Firebase user scripts/firebase-auth-export.php imported for this row.
    if (
      existing &&
      String(existing.firebase_uid ?? '') !== firebaseUid &&
      firebaseUid !== 'local-' + existing.id &&
      !(hasPhone && (existing.phone ?? null) === phoneNumber) &&
      (claims.email_verified ?? false) !== true
    ) {
      return {
        status_code: 401,
        success: false,
        message: 'Verify your email address first, then sign in again.',
        code: 'EMAIL_NOT_VERIFIED',
      };
    }

    let userId: number;
    let respUser: any;

    if (existing) {
      const newFirebaseUid = existing.firebase_uid ?? firebaseUid;
      const newPhone = existing.phone ?? phoneNumber;
      await db.updateTable('users').set({ last_login: this.nowString(), firebase_uid: newFirebaseUid, provider: provider as any, phone: newPhone }).where('id', '=', existing.id).execute();
      userId = existing.id;
      let rPlan = existing.plan ?? 'free';
      let rRole = existing.role ?? 'prospect';
      // Apply a paid plan presented on re-auth, but only as an UPGRADE: a normal login presents 'free' (must not
      // downgrade) and admins are never touched. The plan is recorded for everyone else, but only a guest/prospect
      // is promoted to 'user': custom roles are kept.
      if (plan !== 'free' && (existing.role ?? '') !== 'admin' && this.planRank(plan) > this.planRank(existing.plan ?? 'free')) {
        if (promotesOnPlanUpgrade(existing.role)) {
          await db.updateTable('users').set({ plan, role }).where('id', '=', existing.id).execute();
          rRole = role;
        } else {
          await db.updateTable('users').set({ plan }).where('id', '=', existing.id).execute();
        }
        rPlan = plan;
      }
      respUser = { ...existing, plan: rPlan, role: rRole };
    } else {
      if (!ledgerUserId)
        return {
          status_code: 400, success: false,
          message: 'Registration requires a valid subscription. Please register through synergyaichat.com',
          code: 'LEDGER_ACCOUNT_REQUIRED',
        };
      const ins = await db
        .insertInto('users')
        .values({ email, first_name: firstName, last_name: lastName, firebase_uid: firebaseUid, provider: provider as any, phone: phoneNumber, role: role as any, ledger_user_id: ledgerUserId, plan } as any)
        .executeTakeFirst();
      userId = Number(ins.insertId);
      respUser = await db.selectFrom('users').selectAll().where('id', '=', userId).executeTakeFirst();
    }

    const tokens = this.generateTokens(userId);
    return {
      success: true,
      message: 'Authentication successful',
      data: {
        user: {
          id: userId, email: respUser.email, first_name: respUser.first_name, last_name: respUser.last_name,
          role: respUser.role ?? 'prospect', plan: respUser.plan ?? 'free', provider: respUser.provider ?? 'firebase',
          last_login: this.nowString(), created_at: respUser.created_at ?? null,
          app_key_prefix: respUser.app_key_prefix ?? null, app_key_created_at: respUser.app_key_created_at ?? null,
        },
        access_token: tokens.access_token, refresh_token: tokens.refresh_token, expires_in: tokens.expires_in,
      },
    };
  }

  /** POST /api/v1/auth — legacy action dispatcher (gates protected actions centrally). */
  async handleAction(ctx: Ctx): Promise<ControllerResult> {
    const action = ctx.body?.action ?? '';
    const protectedActions = ['link_phone', 'unlink_phone', 'upgrade_plan', 'generate_app_key', 'revoke_app_key', 'admin_generate_app_key', 'admin_revoke_app_key'];
    if (protectedActions.includes(action) && !ctx.user_id) {
      return { status_code: 401, success: false, message: 'Authentication required' };
    }
    switch (action) {
      case 'login': return this.login(ctx);
      case 'register': return this.register(ctx);
      case 'firebase': return this.firebaseAuth(ctx);
      case 'verify': return this.verify(ctx);
      case 'sso_exchange': return this.ssoExchange(ctx);
      case 'logout': return this.logout(ctx);
      case 'link_phone': return this.linkPhone(ctx);
      case 'unlink_phone': return this.unlinkPhone(ctx);
      case 'upgrade_plan': return this.upgradePlan(ctx);
      case 'generate_app_key': return this.generateAppKey(ctx);
      case 'revoke_app_key': return this.revokeAppKey(ctx);
      case 'admin_generate_app_key': return this.adminGenerateAppKeyForUser(ctx);
      case 'admin_revoke_app_key': return this.adminRevokeAppKeyForUser(ctx);
      default: return { status_code: 400, success: false, message: 'Invalid action' };
    }
  }
}
