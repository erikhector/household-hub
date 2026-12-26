import type { NextAuthConfig } from "next-auth";
import { sessionIdOf } from "@/lib/session-revocation";

// Edge-safe config: no providers that touch the database (e.g. Credentials'
// `authorize`, which needs Prisma) so this can run in the proxy/middleware
// Edge runtime. The full config with providers lives in `auth.ts`.
export const authConfig = {
  session: { strategy: "jwt" },
  pages: { signIn: "/login" },
  providers: [],
  callbacks: {
    jwt({ token, user }) {
      if (user) {
        token.id = user.id;
        // SCALE-H: stamp the token with the password version it was issued
        // under. Only reads what authorize() already returned — no Prisma
        // call, so this stays Edge-safe for proxy.ts.
        token.pwdChangedAt = user.passwordChangedAt?.getTime() ?? null;
        // BUG-7: names this sign-in. Every renewal copies it, so all the
        // cookies one session is ever given can be revoked together.
        token.sid = crypto.randomUUID();
      } else {
        // A session from before BUG-7 gets its id on its first renewal.
        token.sid = sessionIdOf(token);
      }
      return token;
    },
    session({ session, token }) {
      if (session.user) {
        session.user.id = token.id as string;
        session.user.pwdChangedAt = token.pwdChangedAt as number | null | undefined;
        session.user.sid = token.sid as string | undefined;
      }
      return session;
    },
  },
} satisfies NextAuthConfig;
