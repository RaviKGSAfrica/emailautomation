"use client";

import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase";

export default function SignOutButton() {
  const supabase = createClient();
  const router = useRouter();

  const signOut = async () => {
    await supabase.auth.signOut();
    router.replace("/login");
    router.refresh();
  };

  return (
    <button
      onClick={signOut}
      className="text-sm font-medium px-4 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 transition-colors"
    >
      Sign out
    </button>
  );
}
