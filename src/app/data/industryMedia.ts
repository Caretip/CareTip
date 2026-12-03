import restaurantWebp from "../../../images/Theke.webp";
import restaurantAvif from "../../../images/Theke.avif";
import hotelsHeroWebp from "../../../images/Rezeption hotel.webp";
import hotelsHeroAvif from "../../../images/Rezeption hotel.avif";
import midwivesWebp from "../../../images/new-mid.webp";
import midwivesAvif from "../../../images/new-mid.avif";
import logisticsWebp from "../../../images/Logistik.webp";
import logisticsAvif from "../../../images/Logistik.avif";
import fairsWebp from "../../../images/event001.webp";
import fairsAvif from "../../../images/event001.avif";
import fieldServiceWebp from "../../../images/Handwerker.webp";
import fieldServiceAvif from "../../../images/Handwerker.avif";
import industryBenefitWebp from "../../../images/industry-benefit.webp";
import industryBenefitAvif from "../../../images/industry-benefit.avif";
import mockupAdjusted002Webp from "../../../images/mockupadjusted-002.webp";
import mockupAdjusted002Avif from "../../../images/mockupadjusted-002.avif";
import freelanMidwivesWebp from "../../../images/freelan-midwives.webp";
import freelanMidwivesAvif from "../../../images/freelan-midwives.avif";
import mockupBenefit002Webp from "../../../images/mockup-benefit002.webp";
import mockupBenefit002Avif from "../../../images/mockup-benefit002.avif";
import type { IndustryPageId } from "@/app/data/industryPages";

/**
 * How a benefits image sits in its (fixed, square) frame:
 *   "photo"   full-bleed photograph: fills the frame, edges may be trimmed;
 *   "product" product cut-out on a baked-in white backing: shown whole, centred, with breathing room.
 */
export type IndustryBenefitsMediaFit = "photo" | "product";

export type IndustryMedia = {
  hero: { webp: string; avif: string };
  benefits: { webp: string; avif: string; fit: IndustryBenefitsMediaFit };
};

const INDUSTRY_BENEFIT = { webp: industryBenefitWebp, avif: industryBenefitAvif, fit: "photo" } as const;
const HOTELS_BENEFIT = { webp: mockupBenefit002Webp, avif: mockupBenefit002Avif, fit: "product" } as const;
const MOCKUP_ADJUSTED_002 = { webp: mockupAdjusted002Webp, avif: mockupAdjusted002Avif, fit: "product" } as const;
const FREELAN_MIDWIVES_BENEFIT = { webp: freelanMidwivesWebp, avif: freelanMidwivesAvif, fit: "product" } as const;

/** Shared media map — layout identical; assets differ per industry. */
export const INDUSTRY_MEDIA: Record<IndustryPageId, IndustryMedia> = {
  gastronomy: {
    hero: { webp: restaurantWebp, avif: restaurantAvif },
    benefits: INDUSTRY_BENEFIT,
  },
  hotels: {
    hero: { webp: hotelsHeroWebp, avif: hotelsHeroAvif },
    benefits: HOTELS_BENEFIT,
  },
  logistics: {
    hero: { webp: logisticsWebp, avif: logisticsAvif },
    benefits: MOCKUP_ADJUSTED_002,
  },
  midwives: {
    hero: { webp: midwivesWebp, avif: midwivesAvif },
    benefits: FREELAN_MIDWIVES_BENEFIT,
  },
  fairs: {
    hero: { webp: fairsWebp, avif: fairsAvif },
    benefits: INDUSTRY_BENEFIT,
  },
  "field-service": {
    hero: { webp: fieldServiceWebp, avif: fieldServiceAvif },
    benefits: MOCKUP_ADJUSTED_002,
  },
};
