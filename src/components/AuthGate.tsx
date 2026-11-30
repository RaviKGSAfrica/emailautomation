"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase";

// Client-side auth gate: redirects to /login when there's no session.
export default function AuthGate({ children }: { children: React.ReactNode }) {
  const supabase = createClient();
  const router = useRouter();
  const [ready, setReady] = useState(false);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      if (!data.session) {
        router.replace("/login");
      } else {
        setReady(true);
      }
    });

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!session) router.replace("/login");
    });

    return () => subscription.unsubscribe();
  }, [supabase, router]);

  if (!ready) {
    return (
      <div className="h-screen flex items-center justify-center bg-slate-100 text-slate-400 text-sm">
        Checking session…
      </div>
    );
  }

  return <>{children}</>;
}
