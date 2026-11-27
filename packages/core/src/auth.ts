import * as msal from "@azure/msal-node";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { CONFIG_DIR, atomicWritePrivate, withBrowserProfile } from "./storage.js";

const CLIENT_ID = "c0ab8ce9-e9a0-42e7-b064-33d422df41f1";
const AUTHORITY = "https://login.microsoftonline.com/common";
const REDIRECT_URI =
  "https://login.microsoftonline.com/common/oauth2/nativeclient";
const SCOPES = [
  "https://substrate.office.com/sydney/M365Chat.Read",
  "https://substrate.office.com/sydney/sydney.readwrite",
];

// Generated-image bytes live on designerapp.officeapps.live.com behind SharePoint
// Embedded (§14). The Sydney token 401s there; the artifact wants a token for the
// designerapp *service*. Our own first-party client IS preauthorized for it (the
// web client mints it via refresh_token), so acquireTokenSilent works — confirmed
// fetching a 2.3 MB PNG. Note it's an RSA-OAEP JWE, opaque to us; we pass it through.
const IMAGE_ARTIFACT_SCOPES = [
  "https://designerappservice.officeapps.live.com/.default",
];

/** Token that authorizes fetching a generated-image artifact URL (§14). Silent
 *  from the cached refresh token; falls back to the same automated login as chat. */
export function getImageArtifactToken(): Promise<string | null> {
  return getTokenForScope(IMAGE_ARTIFACT_SCOPES);
}

import { createLogger } from "./log.js";
const log = createLogger("auth");

function resolveFile(envVar: string, defaultName: string): string {
  if (process.env[envVar]) return process.env[envVar]!;
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  return join(CONFIG_DIR, defaultName);
}

const CACHE_FILE = resolveFile("M365_CACHE_FILE", "msal-cache.json");
const SECRETS_FILE = resolveFile("M365_SECRETS_FILE", "secrets.json");

// Browser identity for both login paths. These defaults are the §11 F25
// anti-fingerprint config — empirically tuned against AAD's bot scoring for the
// account this was built on, hence overridable rather than derived: a wrong
// locale is cosmetic, but silently changing a fingerprint that currently passes
// is not worth the risk. Set these if AAD treats your automated login as a bot.
const LOGIN_LOCALE = process.env.M365_LOGIN_LOCALE ?? "en-GB";
const LOGIN_TIMEZONE = process.env.M365_LOGIN_TIMEZONE ?? "Europe/Copenhagen";

/** Human completes SSO/MFA by hand (§13). Off by default: it opens a real window. */
function interactiveApprovalEnabled(): boolean {
  return process.env.M365_ENABLE_INTERACTIVE_APPROVAL === "1";
}

function interactiveAllowed(): boolean {
  return process.env.M365_NO_INTERACTIVE !== "1";
}

function interactiveTimeoutMs(): number {
  const raw = Number(process.env.M365_INTERACTIVE_TIMEOUT_MS ?? 600_000);
  return Number.isFinite(raw) && raw > 0 ? raw : 600_000;
}

// --- MSAL cache persistence ---

function newMsalApp(): msal.PublicClientApplication {
  return new msal.PublicClientApplication({ auth: { clientId: CLIENT_ID, authority: AUTHORITY } });
}

function loadCache(app: msal.PublicClientApplication) {
  if (existsSync(CACHE_FILE)) {
    try {
      app.getTokenCache().deserialize(readFileSync(CACHE_FILE, "utf-8"));
    } catch {}
  }
}

function saveCache(app: msal.PublicClientApplication) {
  atomicWritePrivate(CACHE_FILE, app.getTokenCache().serialize());
}

let _app: msal.PublicClientApplication | null = null;

function getApp(): msal.PublicClientApplication {
  if (!_app) {
    _app = newMsalApp();
    loadCache(_app);
  }
  return _app;
}

// --- PKCE helpers ---

async function buildAuthUrlForScopes(app: msal.PublicClientApplication, scopes: string[], prompt?: "select_account") {
  const cryptoProvider = new msal.CryptoProvider();
  const { verifier, challenge } = await cryptoProvider.generatePkceCodes();

  const authUrl = await app.getAuthCodeUrl({
    scopes,
    redirectUri: REDIRECT_URI,
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    prompt,
  });

  return { authUrl, verifier };
}

// --- Shared automated browser login ---

const LOGIN_DEBUG_DIR = join(CONFIG_DIR, "login-debug");

// A PERSISTENT browser profile is the biggest anti-detection lever (docs/hypotheses.md
// §11, H-R3). It keeps the AAD session cookies (`ESTSAUTH*`) and device cookie across
// runs, so after the first login subsequent ones are SSO-silent (no password/TOTP page)
// AND present as a *returning familiar device* — which is exactly what Entra ID's risk
// engine scores as low-risk. A fresh ephemeral context (the old behaviour) looked like a
// brand-new unfamiliar device on every single login. Override with M365_BROWSER_PROFILE.
const BROWSER_PROFILE_DIR = resolveFile("M365_BROWSER_PROFILE", "browser-profile");

// A coherent, non-headless-looking UA that MATCHES the platform we actually run on
// (Linux). The default headless Chromium advertises `HeadlessChrome/<v>` in both
// navigator.userAgent AND the HTTP User-Agent header — a direct "I'm a bot" tell that
// login.microsoftonline.com's device-fingerprinting reads. We override it at the context
// level (fixes both layers). Deliberately NOT spoofing a different OS: a Windows UA on a
// Linux navigator.platform is itself an incoherent, flaggable fingerprint (F25 Config-B).
const LOGIN_USER_AGENT =
  process.env.M365_LOGIN_UA ??
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";

interface Credentials {
  email: string;
  password: string;
  mfaSecret: string;
}

/**
 * Resolve a usable Chromium executable. Playwright's bundled chrome-headless-shell
 * is not patched for NixOS (fails on libglib-2.0.so.0), so prefer an explicit
 * CHROMIUM_PATH, then a system chromium on PATH. Returns undefined to let
 * Playwright use its bundled browser (works on patched/standard distros).
 */
function resolveChromiumPath(): string | undefined {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  for (const bin of ["chromium", "chromium-browser", "google-chrome", "chrome"]) {
    try {
      const found = execSync(`command -v ${bin}`, { stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .trim();
      if (found) {
        log.info(`Resolved system browser: ${found}`);
        return found;
      }
    } catch {
      // not on PATH, try next
    }
  }
  return undefined;
}

async function capture(page: any, label: string): Promise<void> {
  try {
    mkdirSync(LOGIN_DEBUG_DIR, { recursive: true, mode: 0o700 });
    await page.screenshot({
      path: join(LOGIN_DEBUG_DIR, `${label}.png`),
      fullPage: true,
    });
    writeFileSync(join(LOGIN_DEBUG_DIR, `${label}.html`), await page.content(), { mode: 0o600 });
    // The query string can carry a live authorisation code or flow token: keep only origin + path.
    const bareUrl = page.url().split(/[?#]/)[0];
    writeFileSync(join(LOGIN_DEBUG_DIR, `${label}.url.txt`), bareUrl, { mode: 0o600 });
    log.info(`Captured ${label} — url: ${bareUrl}`);
  } catch (e: any) {
    log.error(`Failed to capture ${label}: ${e?.message}`);
  }
}

/**
 * Fill a visible input and verify the value actually landed. The converged AAD
 * login page keeps hidden duplicate inputs around, so a naive fill can target a
 * stale hidden node and leave the visible field empty. Refill via typing if so.
 */
async function fillVerified(
  page: any,
  selector: string,
  value: string,
  label: string,
): Promise<void> {
  const loc = page.locator(`${selector}:visible`).first();
  await loc.waitFor({ state: "visible", timeout: 20000 });
  await loc.click();
  await loc.fill(value);
  let got = await loc.inputValue();
  if (got !== value) {
    log.info(`${label}: fill mismatch (${got.length} chars), retyping`);
    await loc.fill("");
    await loc.pressSequentially(value, { delay: 20 });
    got = await loc.inputValue();
  }
  if (got !== value) {
    throw new Error(`${label}: field still empty after refill`);
  }
}

/** Click the visible primary submit button (Next / Sign in / Verify / Yes). */
async function clickSubmit(page: any): Promise<void> {
  await page
    .locator('input[type="submit"]:visible, button[type="submit"]:visible')
    .first()
    .click();
}

/** Whether a field becomes visible within `timeout` ms — lets us skip steps that a
 *  persistent-profile SSO login has already satisfied (no email/password/TOTP prompt). */
async function isVisibleSoon(page: any, selector: string, timeout: number): Promise<boolean> {
  try {
    await page.locator(`${selector}:visible`).first().waitFor({ state: "visible", timeout });
    return true;
  } catch {
    return false;
  }
}

/**
 * Handle the "Pick an account" picker. A persistent-profile SSO login (H-R3) lands on
 * an account-tile list instead of the email form; we must CLICK our account's tile to
 * proceed, or the page just sits at /authorize and the code never redirects. On the cold
 * path no picker appears, so this is a quick no-op. Returns true if a tile was clicked.
 */
async function clickAccountTileIfPresent(page: any, email: string): Promise<boolean> {
  // No picker on the cold path — bail quickly so we fall through to the email form.
  try {
    await page.locator("#tilesHolder:visible").first().waitFor({ state: "visible", timeout: 5000 });
  } catch {
    return false;
  }
  // The tile's data-test-id is the account address LOWERCASED (the aria-label instead
  // capitalises the local part, and CSS substring matching is case-sensitive — matching
  // aria-label was the bug). Fall back to the first non-menu account tile if the exact
  // id doesn't match (e.g. a differently-cased stored email).
  const tile = page
    .locator(
      `[data-test-id="${email.toLowerCase()}"]:visible, ` +
      `#tilesHolder .tile [role="button"][data-test-id]:not([data-test-id$="-menu-dots"]):visible`,
    )
    .first();
  try {
    await tile.waitFor({ state: "visible", timeout: 5000 });
    await tile.click();
    log.info("Account picker — clicked remembered account tile (SSO)");
    return true;
  } catch {
    return false;
  }
}

/**
 * Drive the Azure AD interactive login form using stored credentials + TOTP.
 * Each step is OPTIONAL: with a persistent profile (H-R3) a returning session is
 * SSO-silent, so the email/password/TOTP prompts may not appear at all and AAD
 * redirects straight through with the auth code. We only fill a step when its field
 * actually shows, so both the cold (fresh-profile) and warm (SSO) paths work.
 */
async function driveAzureLogin(page: any, creds: Credentials): Promise<void> {
  const { TOTP } = await import("otpauth");

  await capture(page, "step0-landing");

  // SSO returning session shows the account picker first — click our tile to proceed.
  // Picking a tile IS the account selection, so skip the email step afterward: the page
  // goes straight to "Enter password", and re-entering the email there matches a stale
  // hidden loginfmt and derails the flow (the password step then never runs).
  const picked = await clickAccountTileIfPresent(page, creds.email);

  if (!picked && (await isVisibleSoon(page, 'input[name="loginfmt"]', 8000))) {
    log.info("Step: email");
    await fillVerified(page, 'input[name="loginfmt"]', creds.email, "email");
    await clickSubmit(page);
    await capture(page, "step1-after-email");
  } else {
    log.info(`Step: email skipped (${picked ? "picked account tile" : "SSO — no email prompt"})`);
  }

  if (await isVisibleSoon(page, 'input[name="passwd"]', 8000)) {
    log.info("Step: password");
    await fillVerified(page, 'input[name="passwd"]', creds.password, "password");
    await clickSubmit(page);
    await capture(page, "step2-after-password");
  } else {
    log.info("Step: password skipped (SSO — no password prompt)");
  }

  if (await isVisibleSoon(page, 'input[name="otc"]', 8000)) {
    log.info("Step: mfa");
    const otpCode = new TOTP({ secret: creds.mfaSecret }).generate();
    await fillVerified(page, 'input[name="otc"]', otpCode, "otc");
    await clickSubmit(page);
    await capture(page, "step3-after-mfa");
  } else {
    log.info("Step: mfa skipped (SSO — no TOTP prompt)");
  }

  // "Stay signed in?" — accepting it persists ESTSAUTHPERSISTENT into our profile,
  // which is what makes the NEXT login SSO-silent + device-familiar. Best-effort.
  log.info("Step: stay-signed-in");
  try {
    await page.locator("#idSIButton9:visible").click({ timeout: 8000 });
  } catch {
    // not shown
  }
}

/**
 * Acquire a token for the given scopes via a headless browser login.
 * Retries up to `attempts` times, capturing screenshots/HTML on each failure.
 * TOTP codes are single-use per 30s window, so retries wait for a fresh window.
 * Returns null if all attempts fail.
 */
async function runBrowserLogin(
  app: msal.PublicClientApplication,
  scopes: string[],
  creds: Credentials,
  attempts = 3,
): Promise<string | null> {
  return withBrowserProfile(BROWSER_PROFILE_DIR, () => runBrowserLoginOwned(app, scopes, creds, attempts));
}

async function runBrowserLoginOwned(
  app: msal.PublicClientApplication,
  scopes: string[],
  creds: Credentials,
  attempts = 3,
): Promise<string | null> {
  const { chromium } = await import("playwright");

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const { authUrl, verifier } = await buildAuthUrlForScopes(app, scopes);
    // Persistent context (H-R3): reuse one on-disk profile so AAD session/device
    // cookies survive → later logins are SSO-silent + look like a familiar device.
    // Hardening: kill the automation tells the AAD fingerprinter reads — the
    // AutomationControlled blink feature and navigator.webdriver — and present a
    // coherent Linux Chrome UA instead of the default `HeadlessChrome` string.
    const context = await chromium.launchPersistentContext(BROWSER_PROFILE_DIR, {
      headless: true,
      executablePath: resolveChromiumPath(),
      args: [
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
      ],
      userAgent: LOGIN_USER_AGENT,
      locale: LOGIN_LOCALE,
      timezoneId: LOGIN_TIMEZONE,
      viewport: { width: 1280, height: 800 },
    });
    await context.addInitScript(() => {
      // navigator.webdriver === true is the single loudest automation signal.
      Object.defineProperty(navigator, "webdriver", { get: () => undefined });
    });
    const page = context.pages()[0] ?? (await context.newPage());

    // The nativeclient redirect URI is meant for embedded native hosts to
    // intercept; a real browser follows it one hop further to /common/wrongplace,
    // so the ?code= only exists transiently. Capture it from the navigation
    // request itself rather than waiting for the URL to settle.
    let resolveCode: (code: string) => void;
    const codePromise = new Promise<string>((res) => {
      resolveCode = res;
    });
    page.on("request", (req: any) => {
      const u = req.url();
      if (u.includes("/oauth2/nativeclient") && u.includes("code=")) {
        const c = new URL(u).searchParams.get("code");
        if (c) {
          log.info("Captured auth code from nativeclient redirect");
          resolveCode(c);
        }
      }
    });

    try {
      log.info(`Browser login attempt ${attempt}/${attempts} for [${scopes.join(", ")}]`);
      await page.goto(authUrl, { waitUntil: "domcontentloaded" });
      // Drive the form CONCURRENTLY with the code race: on the SSO-silent path AAD
      // redirects through with the code before (or without) any form step, so we must
      // not block on driveAzureLogin finishing. On the cold path its form-filling is
      // what produces the redirect. Either way the code arrives via `codePromise`.
      const drive = driveAzureLogin(page, creds).catch((e: any) =>
        log.info(`driveAzureLogin ended early: ${e?.message}`),
      );

      // Same uncancelled-loser caveat as the interactive path: clear the timer so a
      // fast login doesn't hold the event loop open for the rest of the window.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const authCode = await Promise.race([
        codePromise,
        new Promise<string>((_, rej) => {
          timer = setTimeout(() => rej(new Error("Timed out waiting for auth code")), 45000);
        }),
      ]).finally(() => clearTimeout(timer));
      void drive; // fire-and-forget; context.close() below tears down any pending step

      const result = await app.acquireTokenByCode({
        code: authCode,
        scopes,
        redirectUri: REDIRECT_URI,
        codeVerifier: verifier,
      });
      saveCache(app);
      log.info(`Browser login succeeded as ${result.account?.username}`);
      return result.accessToken;
    } catch (err: any) {
      await capture(page, `attempt-${attempt}-fail`);
      log.error(`Browser login attempt ${attempt}/${attempts} failed: ${err.message}`);
      if (attempt < attempts) {
        // Wait for a fresh TOTP window so the next code isn't a reused one.
        await new Promise((r) => setTimeout(r, 31_000));
      }
    } finally {
      await context.close();
    }
  }
  return null;
}

// --- Token acquisition methods ---

const boundAccountKey = process.env.M365_BOUND_ACCOUNT_KEY;

function identityKey(tenant: unknown, object: unknown): string | null {
  return typeof tenant === "string" && tenant.length > 0 && typeof object === "string" && object.length > 0
    ? createHash("sha256").update(JSON.stringify([tenant, object])).digest("hex")
    : null;
}

/** Identify a single cached account for offline migration without acquiring a token. */
export async function cachedMigrationAccount(source: string): Promise<string> {
  try {
    const cache = newMsalApp().getTokenCache();
    cache.deserialize(source);
    const accounts = await cache.getAllAccounts();
    if (accounts.length !== 1) throw new Error();
    const account = accounts[0]!;
    const key = identityKey(account.tenantId, account.localAccountId);
    if (!key || account.tenantProfiles && account.tenantProfiles.size > 1) throw new Error();

    const raw: Record<string, Record<string, Record<string, unknown>>> = JSON.parse(source);
    if (Object.keys(raw.Account ?? {}).length !== 1) throw new Error();
    const refreshTokens = Object.values(raw.RefreshToken ?? {});
    const accessTokens = Object.values(raw.AccessToken ?? {});
    const idTokens = Object.values(raw.IdToken ?? {});
    const isAccount = (entry: Record<string, unknown>) => entry.home_account_id === account.homeAccountId
      && entry.environment === account.environment;
    if (!refreshTokens.every(isAccount) || ![...accessTokens, ...idTokens].every(entry => isAccount(entry) && entry.realm === account.tenantId)) {
      throw new Error();
    }
    const isCredential = (entry: Record<string, unknown>, type: string) => entry.credential_type === type
      && typeof entry.secret === "string" && entry.secret.length > 0 && entry.client_id === CLIENT_ID;
    const refresh = refreshTokens.some(entry => isCredential(entry, "RefreshToken"));
    const access = accessTokens.some(entry => {
      if (!isCredential(entry, "AccessToken") || typeof entry.target !== "string" || Number(entry.expires_on) * 1000 <= Date.now()) return false;
      const scopes = entry.target.toLowerCase().split(" ");
      return Number.isFinite(Number(entry.expires_on)) && SCOPES.every(scope => scopes.includes(scope.toLowerCase()));
    });
    if (!refresh && !access) throw new Error();
    return key;
  } catch {
    throw new Error("Migration requires an unambiguous Microsoft cache with one tenant/object identity and a usable token entry. Verify legacy sign-in and retry.");
  }
}

export class BoundAccountError extends Error {}

function boundSignInRequired(): never {
  authenticatedUntil = 0;
  accountKey = null;
  authFailure = true;
  throw new BoundAccountError("Bound Microsoft account sign-in required");
}

function selectCachedAccount(accounts: msal.AccountInfo[]): msal.AccountInfo | undefined {
  if (boundAccountKey === undefined) return accounts[0];
  return accounts.find(account => identityKey(account.tenantId, account.localAccountId) === boundAccountKey) ?? boundSignInRequired();
}
export async function getTokenSilent(): Promise<string | null> {
  const app = getApp();
  loadCache(app); // pick up an explicit login completed by the operator's CLI
  const accounts = await app.getTokenCache().getAllAccounts();
  const account = selectCachedAccount(accounts);
  if (!account) return null;

  try {
    const result = await app.acquireTokenSilent({
      scopes: SCOPES,
      account,
    });
    if (boundAccountKey !== undefined) rememberAuthentication(result.accessToken);
    saveCache(app);
    return result.accessToken;
  } catch (error: any) {
    if (error instanceof BoundAccountError || error.name === "StatePersistenceError") throw error;
    if (boundAccountKey !== undefined) {
      if (error instanceof msal.InteractionRequiredAuthError) boundSignInRequired();
      throw error;
    }
    return null;
  }
}

export async function loginAutomated(
  email: string,
  password: string,
  mfaSecret: string,
): Promise<string> {
  const app = getApp();
  log.info("Starting automated login...");
  const token = await runBrowserLogin(
    app,
    SCOPES,
    { email, password, mfaSecret },
    1,
  );
  if (!token) {
    throw new Error(
      `Automated login failed — see artifacts in ${LOGIN_DEBUG_DIR}`,
    );
  }
  return token;
}

/**
 * User-driven sign-in for tenants the stored-credentials path cannot serve (§13):
 * software-OATH disabled by policy, push/number-matching-only MFA, FIDO2, Windows
 * Hello, or federation to Okta/Ping/Duo. There is no base32 seed to extract in any
 * of those, so `loginAutomated` has no code to type.
 *
 * Opens a VISIBLE browser, lets a human complete SSO/MFA once, then captures the
 * code and exchanges it with PKCE. Afterwards the persistent profile plus the MSAL
 * refresh token make subsequent starts silent — the window is a one-time cost.
 *
 * Adapted from @EatonWu's fork (github.com/EatonWu/m365-copilot-proxy).
 *
 * Why this redirect and not a loopback port: the client is Microsoft's own app, so
 * nobody in the loop — not us, not your tenant admin — can register a new redirect
 * URI. A generated `http://localhost:<port>` callback is rejected with AADSTS50011
 * (H13.1, live). `nativeclient` is already registered, so it is the only door.
 *
 * Device code is NOT an alternative: initiation succeeds but redemption demands a
 * `client_secret` we can never hold (H13.2, AADSTS7000218, live). Don't re-add it.
 */
async function loginInteractiveForScopes(scopes: string[]): Promise<string> {
  return withBrowserProfile(BROWSER_PROFILE_DIR, () => loginInteractiveOwned(scopes));
}

async function loginInteractiveOwned(scopes: string[], enrollment?: { expectedIdentity: string | null; profile: string }): Promise<string> {
  if (!interactiveAllowed()) {
    throw new Error("Interactive login is disabled (M365_NO_INTERACTIVE=1)");
  }
  const { chromium } = await import("playwright");
  const app = getApp();
  const timeoutMs = interactiveTimeoutMs();
  const { authUrl, verifier } = await buildAuthUrlForScopes(app, scopes, enrollment ? "select_account" : undefined);

  const context = await chromium.launchPersistentContext(enrollment?.profile ?? BROWSER_PROFILE_DIR, {
    headless: false, // the entire point: a human has to see and drive this
    executablePath: resolveChromiumPath(),
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-blink-features=AutomationControlled",
    ],
    userAgent: LOGIN_USER_AGENT,
    locale: LOGIN_LOCALE,
    timezoneId: LOGIN_TIMEZONE,
    viewport: { width: 1280, height: 800 },
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const page = context.pages()[0] ?? (await context.newPage());

  // Same transient-code capture as the automated path: a real browser follows
  // nativeclient one hop further, so the ?code= only exists on the navigation.
  let resolveCode: (code: string) => void;
  const codePromise = new Promise<string>((res) => {
    resolveCode = res;
  });
  page.on("request", (req: any) => {
    const u = req.url();
    if (u.includes("/oauth2/nativeclient") && u.includes("code=")) {
      const c = new URL(u).searchParams.get("code");
      if (c) {
        log.info("Captured auth code from nativeclient redirect (interactive)");
        resolveCode(c);
      }
    }
  });

  let cancelSignIn: (() => void) | undefined;
  const closed = enrollment ? new Promise<undefined>(resolve => {
    cancelSignIn = () => resolve(undefined);
    context.once("close", cancelSignIn);
    page.once("close", cancelSignIn);
  }) : undefined;

  try {
    // console.error, not log: this is a blocking instruction to a human and must
    // appear even with debug logging off, or the proxy looks hung.
    console.error("[m365 auth] Interactive approval required.");
    console.error("[m365 auth] A browser window has opened — complete sign-in there.");
    console.error(`[m365 auth] Waiting up to ${Math.round(timeoutMs / 1000)}s.`);
    await page.goto(authUrl, { waitUntil: "domcontentloaded" });
    // Promise.race doesn't cancel the loser, so the timer must be cleared by hand:
    // a 10-minute pending setTimeout keeps Node's event loop alive long after a
    // successful login, and any script calling getToken() would hang instead of
    // exiting (observed: EXIT=124, one lingering "Timeout" handle).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const authCode = await Promise.race([
      codePromise,
      ...(closed ? [closed] : []),
      new Promise<string>((_, rej) => {
        timer = setTimeout(
          () => rej(new Error(`Timed out waiting for interactive auth code after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));
    if (authCode === undefined) throw new Error("The Microsoft sign-in window was closed.");

    const result = await app.acquireTokenByCode({
      code: authCode,
      scopes,
      redirectUri: REDIRECT_URI,
      codeVerifier: verifier,
    });
    if (enrollment) {
      rememberAuthentication(result.accessToken);
      const selected = identityKey(result.account?.tenantId, result.account?.localAccountId);
      if (selected === null || selected !== accountKey || (enrollment.expectedIdentity !== null && selected !== enrollment.expectedIdentity)) {
        throw new BoundAccountError("The selected Microsoft account does not match the enrolled identity");
      }
    }
    saveCache(app);
    log.info(`Interactive login succeeded as ${result.account?.username}`);
    return result.accessToken;
  } catch (err: any) {
    await capture(page, "interactive-fail");
    throw err;
  } finally {
    if (cancelSignIn) {
      context.off("close", cancelSignIn);
      page.off("close", cancelSignIn);
    }
    await context.close();
  }
}

export async function enrollAuthenticationAccount(expectedIdentity: string | null, profile: string): Promise<string> {
  await loginInteractiveOwned(SCOPES, { expectedIdentity, profile });
  return authenticationAccountKey()!;
}

export function loadSecrets(): {
  email: string;
  password: string;
  mfaSecret: string;
} | null {
  if (!existsSync(SECRETS_FILE)) return null;
  try {
    const data = JSON.parse(readFileSync(SECRETS_FILE, "utf-8"));
    if (data.email && data.password && data.mfaSecret) return data;
  } catch {}
  return null;
}

export async function getTokenForScope(scopes: string[]): Promise<string | null> {
  const app = getApp();
  const accounts = await app.getTokenCache().getAllAccounts();
  log.info(`getTokenForScope: ${scopes.join(",")} — ${accounts.length} accounts in cache`);

  const account = selectCachedAccount(accounts);
  if (account) {
    try {
      const result = await app.acquireTokenSilent({
        scopes,
        account,
      });
      if (boundAccountKey !== undefined && identityKey(result.account?.tenantId, result.account?.localAccountId) !== boundAccountKey) boundSignInRequired();
      saveCache(app);
      return result.accessToken;
    } catch (err: any) {
      if (err instanceof BoundAccountError || err.name === "StatePersistenceError") throw err;
      // A secondary scope can be unavailable while the enrolled chat account is still valid.
      if (boundAccountKey !== undefined) return null;
      log.info(`getTokenForScope: silent failed (${err.message}), trying browser login`);
    }
  }

  // Silent unavailable — fall back to automated browser login with stored creds,
  // then to a human if that's enabled (§13).
  const secrets = loadSecrets();
  const canPromptHuman = interactiveApprovalEnabled() && interactiveAllowed();
  if (!secrets) return canPromptHuman ? loginInteractiveForScopes(scopes) : null;
  try {
    return await runBrowserLogin(app, scopes, secrets);
  } catch (err: any) {
    if (!canPromptHuman) throw err;
    log.info(`getTokenForScope: browser login failed (${err.message}), asking for interactive approval`);
    return loginInteractiveForScopes(scopes);
  }
}

// Serialize token acquisition: concurrent callers share one in-flight login
// instead of racing several browser logins against the same account.
let inflightToken: Promise<string> | null = null;

let authenticatedUntil = 0;
let accountKey: string | null = null;
let tenantEvidence: { fingerprint: string; expiresAt: number } | null = null;

/** Internal worker evidence tied to the currently authenticated, enrolled account. */
export function authenticationTenantEvidence(): typeof tenantEvidence {
  return authenticatedUntil > Date.now() ? tenantEvidence : null;
}
/** Account-scoped local observations, without exposing tenant/user identifiers. */
export function authenticationAccountKey(): string | null { return accountKey; }
let authFailure = false;
export function authenticationStatus() {
  return { status: authenticatedUntil > Date.now() ? "ready" : authFailure || authenticatedUntil > 0 ? "auth_required" : "starting", expiresAt: authenticatedUntil > 0 ? new Date(authenticatedUntil).toISOString() : null } as const;
}

function rememberAuthentication(token: string): string {
  tenantEvidence = null;
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    authenticatedUntil = claims.exp * 1000;
    accountKey = identityKey(claims.tid, claims.oid);
    if (boundAccountKey !== undefined && accountKey === boundAccountKey
      && typeof claims.tid === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(claims.tid)
      && typeof claims.exp === "number" && Number.isSafeInteger(authenticatedUntil)
      && authenticatedUntil <= 8_640_000_000_000_000) {
      tenantEvidence = {
        fingerprint: createHash("sha256").update(claims.tid.toLowerCase()).digest("hex"),
        expiresAt: authenticatedUntil,
      };
    }
  }
  catch { authenticatedUntil = Date.now() + 60_000; accountKey = null; }
  if (boundAccountKey !== undefined && accountKey !== boundAccountKey) boundSignInRequired();
  if (!Number.isFinite(authenticatedUntil)) authenticatedUntil = Date.now() + 60_000;
  authFailure = false;
  return token;
}

/** Background maintenance never launches a browser or types stored credentials. */
export async function refreshAuthenticationSilently(): Promise<boolean> {
  const token = await getTokenSilent();
  if (token) { rememberAuthentication(token); return true; }
  if (authenticatedUntil <= Date.now()) authFailure = true;
  return false;
}

/** Used by both standalone and embedded servers; never sends a chat turn. */
export function startAuthenticationMaintenance(): () => void {
  let refreshing = false;
  const timer = setInterval(() => {
    const state = authenticationStatus();
    if (refreshing || (state.expiresAt && Date.parse(state.expiresAt) - Date.now() > 5 * 60_000)) return;
    refreshing = true;
    void refreshAuthenticationSilently().catch(error => log.error(error.message)).finally(() => { refreshing = false; });
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Stored-credential login launches a browser and types the password/TOTP; repeating it per request
 * after a failure risks Entra Smart Lockout. After a failure, refuse further automated attempts for an
 * exponentially growing window (2 min, doubling, capped at 30 min) until one succeeds.
 */
export function createLoginCooldown(now: () => number = Date.now) {
  let failures = 0, retryAt = 0, lastError = "";
  return {
    async run<T>(login: () => Promise<T>): Promise<T> {
      if (now() < retryAt) throw new Error(`${lastError} (automated login paused until ${new Date(retryAt).toISOString()} after ${failures} failed attempt(s); fix the credentials and run m365-proxy login)`);
      try { const result = await login(); failures = 0; retryAt = 0; return result; }
      catch (error: any) { failures++; lastError = String(error?.message ?? error); retryAt = now() + Math.min(30 * 60_000, 2 * 60_000 * 2 ** (failures - 1)); throw error; }
    },
  };
}
const loginCooldown = createLoginCooldown();

export function getToken(): Promise<string> {
  return (inflightToken ??= doGetToken().then(rememberAuthentication, error => { authenticatedUntil = 0; authFailure = true; throw error; }).finally(() => {
    inflightToken = null;
  }));
}

async function doGetToken(): Promise<string> {
  const silent = await getTokenSilent();
  if (silent) {
    log.info("Token refreshed silently");
    return silent;
  }

  if (boundAccountKey !== undefined) boundSignInRequired();
  const secrets = loadSecrets();
  // Automated (headless) login by default. A headless host (systemd, CI, second
  // PC) must fail LOUDLY rather than hang on an invisible prompt or pop a browser
  // tab — so the human-in-the-loop path stays strictly opt-in via
  // M365_ENABLE_INTERACTIVE_APPROVAL=1, which is the caller asserting a display
  // exists. M365_NO_INTERACTIVE=1 vetoes it regardless (§13).
  const canPromptHuman = interactiveApprovalEnabled() && interactiveAllowed();
  if (!secrets) {
    if (canPromptHuman) return loginInteractiveForScopes(SCOPES);
    throw new Error(
      "No cached token and no secrets.json — cannot authenticate. Provide email/password/mfaSecret for automated login, or set M365_ENABLE_INTERACTIVE_APPROVAL=1 to sign in by hand in a visible browser (needed for tenants without TOTP: push-only MFA, FIDO2, Okta/Ping/Duo).",
    );
  }
  if (!canPromptHuman) {
    return loginCooldown.run(() => loginAutomated(secrets.email, secrets.password, secrets.mfaSecret));
  }
  try {
    return await loginCooldown.run(() => loginAutomated(secrets.email, secrets.password, secrets.mfaSecret));
  } catch (err: any) {
    log.info(`Automated login failed (${err.message}), asking for interactive approval`);
    return loginInteractiveForScopes(SCOPES);
  }
}
