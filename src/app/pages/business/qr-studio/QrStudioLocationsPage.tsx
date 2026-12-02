import { PremiumModuleFeatureGate } from "../../../components/subscription/PremiumModuleFeatureGate";
import { QRCodeManagementPage } from "../QRCodeManagementPage";

/** Location QR codes are Pro (`locationQr`); Basic sees the Pro upgrade card, also on direct URL. */
export function QrStudioLocationsPage() {
  return (
    <PremiumModuleFeatureGate featureKey="locationQr">
      <QRCodeManagementPage embedded mode="locations" />
    </PremiumModuleFeatureGate>
  );
}
