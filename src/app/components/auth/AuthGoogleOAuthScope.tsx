import { useEffect, type ReactNode } from "react";
import { googleOAuthWebClientId } from "@/app/lib/googleOAuthWebClientId";
import { loadGoogleGsi } from "@/app/lib/googleGsiClient";

/**
 * Marks a surface that renders Google's button and starts loading Google's script (once per page
 * session; see googleGsiClient). Must not wrap the public landing tree — GSI would compete with
 * first paint.
 */
export function AuthGoogleOAuthScope({ children }: { children: ReactNode }) {
  const clientId = googleOAuthWebClientId();
  useEffect(() => {
    if (clientId) void loadGoogleGsi();
  }, [clientId]);
  return children;
}
