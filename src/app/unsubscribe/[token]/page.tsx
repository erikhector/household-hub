import type { Metadata } from "next";
import { titleOnlyMetadata } from "@/lib/page-metadata";
import { DigestUnsubscribeClient } from "@/components/auth/digest-unsubscribe-client";
import { LegalFooter } from "@/components/legal-footer";
import { getDictionary } from "@/lib/i18n/get-dictionary";

// GAP-27: public (outside /dashboard, so src/proxy.ts never asks for a
// login) landing page for the weekly digest's unsubscribe link. Nothing is
// written during render — see DigestUnsubscribeClient for why the actual
// opt-out goes through an auto-submitted Server Action, the same reasoning
// as /verify-email/[token].
export async function generateMetadata(): Promise<Metadata> {
  const dict = await getDictionary();
  return titleOnlyMetadata(dict.digestUnsubscribe.pageTitle);
}

export default async function DigestUnsubscribePage(props: PageProps<"/unsubscribe/[token]">) {
  const [{ token }, dict] = await Promise.all([props.params, getDictionary()]);

  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-6 px-4 py-12">
      <main className="flex w-full flex-col items-center gap-6">
        <DigestUnsubscribeClient
          token={token}
          brand={dict.auth.brand}
          requestFailed={dict.errors.requestFailed}
          dict={dict.digestUnsubscribe}
        />
      </main>
      <LegalFooter dict={dict.legal} />
    </div>
  );
}
