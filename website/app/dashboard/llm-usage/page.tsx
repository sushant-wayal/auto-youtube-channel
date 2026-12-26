import { auth, signOut } from "@/auth";
import { redirect } from "next/navigation";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import LlmUsageClient from "./LlmUsageClient";

export default async function LlmUsagePage() {
  const isAuthEnforced = Boolean(process.env.GOOGLE_CLIENT_ID) && process.env.DISABLE_AUTH !== "true";
  let session = null;

  if (isAuthEnforced) {
    session = await auth();
    if (!session?.user) {
      redirect("/auth/signin");
    }
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-zinc-950">
      <div className="border-b bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800">
        <div className="max-w-6xl mx-auto px-6 py-3.5 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-red-600 flex items-center justify-center text-white font-bold text-sm shadow-sm">
              ▶
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                LLM Usage &amp; Migration Cost
              </h2>
              <p className="text-xs text-muted-foreground">
                30-day rolling Gemini token telemetry &amp; Claude comparison (TTS excluded)
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <Link href="/dashboard">Back to Dashboard</Link>
            </Button>
            {session?.user && (
              <form
                action={async () => {
                  "use server";
                  await signOut({ redirectTo: "/auth/signin" });
                }}
              >
                <Button type="submit" variant="outline" size="sm">
                  Sign Out
                </Button>
              </form>
            )}
          </div>
        </div>
      </div>
      <LlmUsageClient />
    </div>
  );
}
