import type { NextAuthOptions } from "next-auth";
import type { JWT } from "next-auth/jwt";
import CredentialsProvider from "next-auth/providers/credentials";
import GoogleProvider from "next-auth/providers/google";
import {
  countUsersWithEmail,
  districtForEmail,
  getUserByEmail,
  getUserById,
  getUserWithHashByUsername,
  logUserEvent,
} from "@/lib/db";
import type { SystemRole, User } from "@/lib/db";
import { verifyPassword } from "@/lib/password";
import { maybeRunDailyBackup } from "@/lib/backup";
import { pathWithBase } from "@/lib/base-path";

/** Google sign-in is available only when its OAuth credentials are configured. */
export const googleEnabled = !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

const providers: NextAuthOptions["providers"] = [
  CredentialsProvider({
    id: "dewey",
    name: "Dewey account",
    credentials: {
      username: { label: "Username", type: "text" },
      password: { label: "Password", type: "password" },
    },
    async authorize(credentials) {
      if (!credentials?.username || !credentials?.password) return null;
      const user = await getUserWithHashByUsername(credentials.username);
      if (!user) return null;
      // Password-less accounts (Google-only) have an empty hash — no credentials login.
      if (!user.password_hash) return null;
      const ok = await verifyPassword(credentials.password, user.password_hash);
      if (!ok) return null;
      await logUserEvent({ userId: user.id, actorId: user.id, action: "signed_in" });
      return {
        id: String(user.id),
        name: user.full_name,
        email: user.email,
        username: user.username,
        nickname: user.nickname,
        system_role: user.system_role,
        district_id: user.district_id,
        school_id: user.school_id,
      };
    },
  }),
];

if (googleEnabled) {
  providers.push(
    GoogleProvider({
      clientId: process.env.GOOGLE_CLIENT_ID as string,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
      // Only need identity, and always show the account chooser.
      authorization: { params: { prompt: "select_account" } },
    })
  );
}

/**
 * Dewey's own auth cookies. NextAuth's default names (next-auth.session-token
 * etc., path "/") collide with any other NextAuth app on the same domain (e.g.
 * another app beside /dewey): signing in to one overwrites the other's session,
 * which then can't be read, so that app sees you as signed out. Dewey-specific
 * names, scoped to the base path, keep the two apart.
 */
function deweyCookies(): NextAuthOptions["cookies"] {
  const secure = (process.env.NEXTAUTH_URL ?? "").startsWith("https://");
  const prefix = secure ? "__Secure-" : "";
  const options = {
    httpOnly: true,
    sameSite: "lax" as const,
    path: (process.env.NEXT_PUBLIC_BASE_PATH || "").replace(/\/$/, "") || "/",
    secure,
  };
  const short = { ...options, maxAge: 60 * 15 };
  return {
    sessionToken: { name: `${prefix}dewey.session-token`, options },
    callbackUrl: { name: `${prefix}dewey.callback-url`, options },
    csrfToken: { name: `${prefix}dewey.csrf-token`, options },
    pkceCodeVerifier: { name: `${prefix}dewey.pkce.code_verifier`, options: short },
    state: { name: `${prefix}dewey.state`, options: short },
    nonce: { name: `${prefix}dewey.nonce`, options },
  };
}

/** A refused sign-in: send them back to the login form with a specific error code. */
function loginError(code: string): string {
  return `${pathWithBase("/login")}?error=${code}`;
}

/** Copy a user's identity onto the JWT. Shared by sign-in and impersonation. */
function applyUserToToken(token: JWT, user: User): void {
  token.sub = String(user.id);
  token.name = user.full_name;
  token.email = user.email;
  token.username = user.username;
  token.nickname = user.nickname;
  token.system_role = user.system_role;
  token.district_id = user.district_id;
  token.school_id = user.school_id;
}

export const authOptions: NextAuthOptions = {
  providers,
  callbacks: {
    // Google sign-in is allowed when the verified email maps to exactly one Dewey
    // account, or to none at all (a new person, who signs up on /welcome). An
    // email shared by several accounts, held only by an archived one, or (for a
    // new person) on a domain no district lists, is refused, with an error code
    // the login form explains.
    async signIn({ account, profile }) {
      if (account?.provider !== "google") return true;
      const p = profile as { email?: string; email_verified?: boolean } | undefined;
      if (!p?.email || p.email_verified === false) return loginError("GoogleUnverified");
      if (await getUserByEmail(p.email)) return true;
      const { active, archived } = await countUsersWithEmail(p.email);
      if (active > 1) return loginError("GoogleDuplicate");
      if (archived > 0) return loginError("GoogleArchived");
      // A new person: their email domain has to place them in a district.
      if (!(await districtForEmail(p.email))) return loginError("GoogleDomain");
      return true;
    },
    async jwt({ token, user, account, profile, trigger, session }) {
      // Fresh sign-in via Google: resolve the identity from OUR database by the
      // verified email, so Google only proves who they are.
      if (user && account?.provider === "google") {
        const email = (user.email as string | null) ?? (token.email as string | null);
        const dewey = email ? await getUserByEmail(email) : null;
        if (dewey) {
          applyUserToToken(token, dewey);
          await logUserEvent({ userId: dewey.id, actorId: dewey.id, action: "signed_in", detail: "via Google" });
        } else if (email) {
          // No account yet: hold the Google identity, with no Dewey user id (so
          // every guarded API refuses it), until the welcome form creates one.
          const p = profile as { name?: string; given_name?: string } | undefined;
          delete token.sub;
          token.pendingSignup = {
            email,
            name: p?.name ?? (user.name as string | null) ?? "",
            givenName: p?.given_name ?? "",
          };
        }
        return token;
      }

      // Fresh sign-in via credentials (authorize already returned our fields).
      if (user) {
        const u = user as typeof user & {
          username: string;
          nickname: string | null;
          system_role: SystemRole;
          district_id: number | null;
          school_id: number | null;
        };
        token.sub = u.id;
        token.username = u.username;
        token.nickname = u.nickname;
        token.system_role = u.system_role;
        token.district_id = u.district_id;
        token.school_id = u.school_id;
        return token;
      }

      // Impersonation: driven by the client calling session.update({ ... }).
      // The token is signed server-side, so these guards can't be bypassed.
      if (trigger === "update" && session && typeof session === "object") {
        const action = (session as { action?: string }).action;

        // Start impersonating: only a real admin who isn't already impersonating.
        if (action === "impersonate" && token.system_role === "admin" && !token.impersonatorId) {
          const targetId = Number((session as { userId?: unknown }).userId);
          if (Number.isFinite(targetId) && String(targetId) !== token.sub) {
            const target = await getUserById(targetId);
            if (target) {
              token.impersonatorId = token.sub;
              token.impersonatorName = (token.name as string) ?? token.username ?? "admin";
              applyUserToToken(token, target);
              await logUserEvent({
                userId: target.id,
                actorId: Number(token.impersonatorId),
                action: "impersonated",
                detail: `by ${token.impersonatorName}`,
              });
            }
          }
        }

        // Stop impersonating: restore the original admin. Allowed regardless of
        // the current (impersonated) role — the bail-out must always work.
        else if (action === "stop" && token.impersonatorId) {
          const admin = await getUserById(Number(token.impersonatorId));
          if (admin) {
            applyUserToToken(token, admin);
            delete token.impersonatorId;
            delete token.impersonatorName;
          }
        }

        // Welcome form done: swap the held Google identity for the account it
        // just created, found by the verified email signed into this token.
        else if (action === "complete-signup" && token.pendingSignup) {
          const dewey = await getUserByEmail(token.pendingSignup.email);
          if (dewey) {
            applyUserToToken(token, dewey);
            delete token.pendingSignup;
            await logUserEvent({ userId: dewey.id, actorId: dewey.id, action: "signed_in", detail: "via Google" });
          }
        }

        // Reload the current identity from the DB (e.g. after a self profile
        // edit) so the name/nickname in the UI update without re-login.
        else if (action === "refresh") {
          const current = await getUserById(Number(token.sub));
          if (current) {
            const keepImpersonator = token.impersonatorId;
            const keepImpersonatorName = token.impersonatorName;
            applyUserToToken(token, current);
            if (keepImpersonator) {
              token.impersonatorId = keepImpersonator;
              token.impersonatorName = keepImpersonatorName;
            }
          }
        }
      }

      return token;
    },
    async session({ session, token }) {
      if (session.user) {
        session.user.id = token.sub ?? "";
        session.user.username = (token.username as string) ?? "";
        session.user.nickname = (token.nickname as string | null) ?? null;
        session.user.system_role = (token.system_role as SystemRole) ?? "partner";
        session.user.district_id = (token.district_id as number | null) ?? null;
        session.user.school_id = (token.school_id as number | null) ?? null;
        // Surfaced so the UI can show the "viewing as…" banner and bail-out.
        session.user.impersonating = !!token.impersonatorId;
        session.user.impersonatorName = (token.impersonatorName as string | null) ?? null;
        // Signed in with Google but has no account yet; pages send them to /welcome.
        session.user.pendingSignup = token.pendingSignup ?? null;
      }
      return session;
    },
    // With a base path, NEXTAUTH_URL points at `.../<base>/api/auth`, so the
    // callback's baseUrl may carry that path. Resolve relative targets against the
    // ORIGIN and default to the app's base path — so post-login (e.g. via Google)
    // lands on the app, not the auth route.
    async redirect({ url, baseUrl }) {
      let origin = baseUrl;
      try {
        origin = new URL(baseUrl).origin;
      } catch {
        /* keep baseUrl */
      }
      const home = origin + (process.env.NEXT_PUBLIC_BASE_PATH || "");
      try {
        if (url.startsWith("/")) return `${origin}${url}`;
        if (new URL(url).origin === origin) return url;
      } catch {
        /* fall through */
      }
      return home;
    },
  },
  events: {
    // On any sign-in, lazily ensure today's on-server backup exists (no-op if it
    // already ran today). Fire-and-forget so login isn't blocked.
    async signIn() {
      maybeRunDailyBackup();
    },
    // Record sign-out against the (possibly impersonated) account in the token.
    async signOut({ token }) {
      const uid = Number(token?.sub);
      if (Number.isFinite(uid)) {
        await logUserEvent({ userId: uid, actorId: uid, action: "signed_out" });
      }
    },
  },
  // NextAuth redirects to these as-is, so they need the base path.
  pages: {
    signIn: pathWithBase("/login"),
    error: pathWithBase("/login"),
  },
  session: {
    strategy: "jwt",
    maxAge: 30 * 24 * 60 * 60, // 30 days
  },
  cookies: deweyCookies(),
  secret: process.env.NEXTAUTH_SECRET,
  debug: process.env.NODE_ENV === "development",
};

/** Convenience guard used by admin API routes and pages. */
export function isAdminSession(session: { user?: { system_role?: string } } | null): boolean {
  return session?.user?.system_role === "admin";
}
