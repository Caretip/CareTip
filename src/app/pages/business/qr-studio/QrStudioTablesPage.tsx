import { PremiumModuleFeatureGate } from "../../../components/subscription/PremiumModuleFeatureGate";
import { TablesPage } from "../TablesPage";

/** Area (table) QR codes are Pro (`tableQr`); Basic sees the Pro upgrade card, also on direct URL. */
export function QrStudioTablesPage() {
  return (
    <PremiumModuleFeatureGate featureKey="tableQr">
      <TablesPage embedded />
    </PremiumModuleFeatureGate>
  );
}
