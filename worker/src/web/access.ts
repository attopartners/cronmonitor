// Adapted from an existing Atto worker's src/auth/access.ts (spec §4.3, plan 2.7).
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { MiddlewareHandler } from "hono";
import type { Env } from "../env";

type JWKS = ReturnType<typeof createRemoteJWKSet>;
let cached: { domain: string; jwks: JWKS } | null = null;

/**
 * createRemoteJWKSet caches keys internally, so it must be constructed once and
 * reused. Rebuilding it per request would refetch the JWKS on every hit.
 */
function jwksFor(teamDomain: string): JWKS {
  if (cached?.domain !== teamDomain) {
    cached = { domain: teamDomain, jwks: createRemoteJWKSet(new URL(`${teamDomain}/cdn-cgi/access/certs`)) };
  }
  return cached.jwks;
}

/** Test seam: clears the module-level JWKS cache between cases. */
export function resetJwksCache(): void {
  cached = null;
}

/**
 * jose error codes that mean "this token is not acceptable" as opposed to
 * "we could not do the check".
 *
 * The distinction matters operationally and nothing else in the response
 * carries it: a token failure is one user with a stale session and needs no
 * action, while anything else here is the *whole admin UI* down for everyone —
 * a JWKS endpoint that will not answer, or a malformed TEAM_DOMAIN. Both
 * present to the user as the same 403, so the log is the only place the two
 * can be told apart.
 *
 * A key that is simply absent from the JWKS is counted as a token failure:
 * that is a token signed with a rotated-out or foreign key, not a fetch that
 * failed.
 */
const TOKEN_ERROR_CODES = new Set([
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JWS_INVALID",
  "ERR_JWT_INVALID",
  "ERR_JWT_EXPIRED",
  "ERR_JWT_CLAIM_VALIDATION_FAILED",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JWKS_NO_MATCHING_KEY",
  "ERR_JWKS_MULTIPLE_MATCHING_KEYS",
]);

/**
 * The domain of an email address: everything after the final `@`, lowercased.
 * Null when there is no local part or no domain part.
 *
 * The final `@` — not the first, and not `includes()`: a substring check
 * accepts `attacker@attopartners.com.evil.io`. An exact comparison against the domain that follows the last `@` is the only
 * form that rejects both that and `attacker@notattopartners.com`.
 */
function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  return email.slice(at + 1).toLowerCase();
}

/**
 * Verify the Access JWT even though Access already gated the request.
 * Cloudflare's documentation requires this for Workers behind Access: without
 * it, anything that reaches the origin directly is unauthenticated.
 *
 * The email domain is then checked here as well. The Zero Trust dashboard
 * policy is the primary control on *who* may sign in, but a policy widened by
 * accident, or a second identity provider added to the Access application,
 * leaves no trace in this repository and breaks no test. This check does, and
 * it is the layer that survives both.
 */
export function accessMiddleware(): MiddlewareHandler<{
  Bindings: Env;
  Variables: { actor: string };
}> {
  return async (c, next) => {
    // Machine routes have their own auth (spec §4.3); everything else needs Access.
    const path = new URL(c.req.url).pathname;
    if (path === "/healthz" || path.startsWith("/api/v1/")) return next();

    // Fail closed on a missing binding, loudly.
    //
    // `jose` skips the audience check entirely when `audience` is undefined,
    // so an empty ACCESS_AUD var would silently degrade
    // this to "any valid JWT from this Cloudflare team" — including one minted
    // by an Access application with a laxer policy. Same class of bug as an
    // unset AGI token authenticating every caller. There is no safe default
    // for any of the three, so a deployment missing one serves nothing.
    const teamDomain = c.env.ACCESS_TEAM_DOMAIN?.trim();
    const policyAud = c.env.ACCESS_AUD?.trim();
    const allowedDomain = c.env.ALLOWED_EMAIL_DOMAIN?.trim().replace(/^@/, "").toLowerCase();

    if (!teamDomain || !policyAud || !allowedDomain) {
      console.error(
        JSON.stringify({
          event: "access_misconfigured",
          missing: [
            !teamDomain ? "ACCESS_TEAM_DOMAIN" : null,
            !policyAud ? "ACCESS_AUD" : null,
            !allowedDomain ? "ALLOWED_EMAIL_DOMAIN" : null,
          ].filter(Boolean),
          note: "Deployment misconfiguration: the dashboard refuses every request until these are set.",
        }),
      );
      return c.text("Forbidden: Access is not configured", 403);
    }

    const token = c.req.header("cf-access-jwt-assertion");
    if (!token) return c.text("Forbidden: no Access token", 403);

    let email: string;
    try {
      const { payload } = await jwtVerify(token, jwksFor(teamDomain), {
        issuer: teamDomain,
        audience: policyAud,
        // Access signs with RS256. Pinning it keeps algorithm substitution out
        // of reach on principle rather than by relying on key selection.
        algorithms: ["RS256"],
      });
      email = typeof payload.email === "string" ? payload.email : "";
    } catch (err) {
      // Never log the token or the JWT: the message and code are jose's own
      // and describe the failure, not the credential.
      const e = err as { code?: unknown; name?: unknown; message?: unknown; claim?: unknown };
      const code = typeof e.code === "string" ? e.code : undefined;
      const tokenFailure = code !== undefined && TOKEN_ERROR_CODES.has(code);
      const entry = JSON.stringify({
        event: tokenFailure ? "access_token_rejected" : "access_verification_unavailable",
        code: code ?? String(e.name ?? "Error"),
        claim: typeof e.claim === "string" ? e.claim : undefined,
        reason: String(e.message ?? ""),
        note: tokenFailure
          ? "One request's token failed verification. No operator action."
          : "The JWKS endpoint could not be reached or used — check ACCESS_TEAM_DOMAIN. The dashboard is down for everyone until this clears.",
      });
      if (tokenFailure) console.warn(entry);
      else console.error(entry);
      return c.text("Forbidden: invalid Access token", 403);
    }

    if (!email) return c.text("Forbidden: no email claim", 403);

    if (emailDomain(email) !== allowedDomain) {
      console.warn(
        JSON.stringify({
          event: "access_domain_rejected",
          // The address is the subject of the decision, and it arrived in a
          // signature-verified claim — it is not a credential.
          email,
          allowed: allowedDomain,
        }),
      );
      return c.text("Forbidden: email domain not allowed", 403);
    }

    c.set("actor", email);
    await next();
  };
}
