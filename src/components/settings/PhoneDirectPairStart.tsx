/**
 * Opening screen: pair this phone with the PC directly. The pairing runs right here
 * (no navigation), so the scan result and the six-word check stay on this screen.
 */
import { Smartphone } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PhoneDirectPairFlow } from "@/components/settings/PhoneDirectPairFlow";

export function PhoneDirectPairStart() {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Smartphone className="h-4 w-4" /> Pair with your PC directly
        </CardTitle>
      </CardHeader>
      <CardContent>
        <PhoneDirectPairFlow />
      </CardContent>
    </Card>
  );
}
