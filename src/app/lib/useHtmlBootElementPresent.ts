import { useSyncExternalStore } from "react";
import { isHtmlBootElementPresent, subscribeHtmlBootRemoved } from "./htmlMarketingBootBridge";

/**
 * Whether the HTML boot node is still on screen, re-rendering the caller when it is removed.
 * Wait screens hide under the boot node; reading `isHtmlBootElementPresent()` once during render left
 * them painting nothing after the boot left on its safety cap — a white page on a slow QR scan.
 */
export function useHtmlBootElementPresent(): boolean {
  return useSyncExternalStore(subscribeHtmlBootRemoved, isHtmlBootElementPresent, () => false);
}
