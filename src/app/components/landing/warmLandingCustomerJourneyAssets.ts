import akonaHotelDe from "@/assets/landing/customerjourney/akona-hotel.webp";
import akonaHotelEn from "@/assets/landing/customerjourney/akona-hotel-en.webp";
import teamselectionDe from "@/assets/landing/customerjourney/teamselection.webp";
import teamselectionEn from "@/assets/landing/customerjourney/teamselection-en.webp";
import tipamountDe from "@/assets/landing/customerjourney/tipamount.webp";
import tipamountEn from "@/assets/landing/customerjourney/tipamount-en.webp";
import tipcompleteDe from "@/assets/landing/customerjourney/tipcomplete.webp";
import tipcompleteEn from "@/assets/landing/customerjourney/tipcomplete-en.webp";

export type LandingJourneyStepId = "scan" | "choose" | "pay" | "team";

/** Guest-journey mockups per UI language (screens rendered from the live tipping pages). */
const JOURNEY_IMAGES: Record<"de" | "en", Record<LandingJourneyStepId, string>> = {
  de: { scan: akonaHotelDe, choose: teamselectionDe, pay: tipamountDe, team: tipcompleteDe },
  en: { scan: akonaHotelEn, choose: teamselectionEn, pay: tipamountEn, team: tipcompleteEn },
};

/** German for "de*", English for everything else (the app ships de + en). */
export function landingJourneyImages(language: string | null | undefined): Record<LandingJourneyStepId, string> {
  return String(language ?? "").toLowerCase().startsWith("de") ? JOURNEY_IMAGES.de : JOURNEY_IMAGES.en;
}

function currentDocumentLanguage(): string {
  return typeof document === "undefined" ? "de" : document.documentElement.getAttribute("lang") || "de";
}

/**
 * Decode journey WebPs early so the row does not populate one mockup at a time.
 * Only the set for the current language is fetched (i18n keeps `<html lang>` in sync).
 */
export function warmLandingCustomerJourneyImages(priority: "high" | "low" = "low", language?: string): void {
  if (typeof window === "undefined") return;

  for (const src of Object.values(landingJourneyImages(language ?? currentDocumentLanguage()))) {
    const img = new Image();
    img.decoding = "async";
    if (priority === "high") {
      img.setAttribute("fetchpriority", "high");
    }
    img.src = src;
  }
}
