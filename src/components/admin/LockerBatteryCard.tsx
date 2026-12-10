import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  BatteryCharging,
  BatteryFull,
  BatteryLow,
  BatteryMedium,
  BatteryWarning,
  Clock,
  WifiOff,
} from "lucide-react";
import { useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/lib/supabase";
import { cn } from "@/lib/utils";

const BATTERY_STALE_THRESHOLD_MS = 60_000;

type HardwareBatteryRow = {
  device_id: string;
  name: string;
  is_online: boolean;
  last_seen_at: string | null;
  last_heartbeat_at: string | null;
  battery_percentage: number | null;
  battery_voltage: number | null;
  battery_status: string | null;
  battery_updated_at: string | null;
  low_battery_alert_active: boolean;
  last_low_battery_alert_at: string | null;
};

function formatIstTimestamp(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Unknown";
  return (
    d.toLocaleString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true,
    }) + " IST"
  );
}

function getBatteryTier(pct: number) {
  if (pct >= 80) {
    return {
      label: "Healthy",
      badgeClass: "bg-emerald-600/15 text-emerald-500 border-emerald-500/30",
      barClass: "bg-emerald-500",
      textClass: "text-emerald-500",
      Icon: BatteryFull,
    };
  }
  if (pct >= 50) {
    return {
      label: "Good",
      badgeClass: "bg-lime-500/15 text-lime-400 border-lime-500/30",
      barClass: "bg-lime-400",
      textClass: "text-lime-400",
      Icon: BatteryMedium,
    };
  }
  if (pct >= 20) {
    return {
      label: "Low",
      badgeClass: "bg-amber-500/15 text-amber-500 border-amber-500/30",
      barClass: "bg-amber-500",
      textClass: "text-amber-500",
      Icon: BatteryLow,
    };
  }
  return {
    label: "Critical",
    badgeClass: "bg-destructive/15 text-destructive border-destructive/40",
    barClass: "bg-destructive",
    textClass: "text-destructive",
    Icon: BatteryWarning,
  };
}

export function LockerBatteryCard() {
  const queryClient = useQueryClient();
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!supabase) return;
    const client = supabase;

    const invalidate = () => {
      void queryClient.invalidateQueries({ queryKey: ["admin_locker_battery"] });
    };

    const channel = client
      .channel("admin-locker-battery-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "hardware_devices" }, () => {
        invalidate();
      })
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "battery_alert_history" },
        () => {
          invalidate();
        },
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          invalidate();
        }
      });

    return () => {
      void client.removeChannel(channel);
    };
  }, [queryClient]);

  const { data: device, isLoading } = useQuery({
    queryKey: ["admin_locker_battery"],
    queryFn: async (): Promise<HardwareBatteryRow | null> => {
      if (!supabase) return null;
      const { data, error } = await supabase
        .from("hardware_devices")
        .select(
          "device_id, name, is_online, last_seen_at, last_heartbeat_at, battery_percentage, battery_voltage, battery_status, battery_updated_at, low_battery_alert_active, last_low_battery_alert_at",
        )
        .eq("is_active", true)
        .order("battery_updated_at", { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        console.error("Failed to fetch locker battery status:", error);
        return null;
      }
      return data as HardwareBatteryRow | null;
    },
    refetchInterval: 15000,
    refetchOnWindowFocus: true,
  });

  const lastBatteryMs = device?.battery_updated_at
    ? new Date(device.battery_updated_at).getTime()
    : NaN;
  const isFreshReading =
    Boolean(device) &&
    device?.battery_percentage !== null &&
    device?.battery_percentage !== undefined &&
    Number.isFinite(lastBatteryMs) &&
    nowTick - lastBatteryMs <= BATTERY_STALE_THRESHOLD_MS;

  const isAvailable = Boolean(device?.is_online && isFreshReading);

  return (
    <Card className="panel border-primary/20 bg-background/50 fade-up">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 tracking-tight text-base">
              <BatteryCharging className="size-5 text-primary" />
              Locker Battery Status
            </CardTitle>
            <CardDescription>
              {device ? `${device.name} (${device.device_id})` : "ESP32 Smart Locker Power Telemetry"}
            </CardDescription>
          </div>

          {isLoading ? (
            <Badge variant="outline">Loading...</Badge>
          ) : isAvailable && device?.battery_percentage != null ? (
            (() => {
              const tier = getBatteryTier(Number(device.battery_percentage));
              return (
                <Badge variant="outline" className={cn("font-semibold", tier.badgeClass)}>
                  {tier.label}
                </Badge>
              );
            })()
          ) : (
            <Badge variant="outline" className="bg-muted text-muted-foreground font-semibold">
              Unavailable
            </Badge>
          )}
        </div>
      </CardHeader>

      <CardContent>
        {isLoading ? (
          <div className="h-20 flex items-center text-sm text-muted-foreground animate-pulse">
            Reading locker battery telemetry...
          </div>
        ) : isAvailable && device?.battery_percentage != null ? (
          (() => {
            const pct = Math.max(0, Math.min(100, Number(device.battery_percentage)));
            const tier = getBatteryTier(pct);
            const TierIcon = tier.Icon;

            return (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-center gap-3">
                    <div
                      className={cn(
                        "size-11 rounded-lg border flex items-center justify-center",
                        tier.badgeClass,
                      )}
                    >
                      <TierIcon className="size-6" />
                    </div>
                    <div>
                      <div className={cn("text-3xl font-bold tracking-tight", tier.textClass)}>
                        {Math.round(pct)}%
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {device.battery_voltage !== null && device.battery_voltage !== undefined
                          ? `Voltage: ${Number(device.battery_voltage).toFixed(2)} V`
                          : "Voltage: Not reported"}
                      </div>
                    </div>
                  </div>

                  <div className="text-xs text-muted-foreground space-y-1 text-left sm:text-right">
                    <div className="flex items-center gap-1 sm:justify-end">
                      <Clock className="size-3.5" />
                      <span>Last updated: {formatIstTimestamp(device.battery_updated_at)}</span>
                    </div>
                    {device.low_battery_alert_active && (
                      <div className="flex items-center gap-1 text-destructive font-medium sm:justify-end">
                        <AlertTriangle className="size-3.5" />
                        <span>
                          Critical alert sent{" "}
                          {device.last_low_battery_alert_at
                            ? `(${formatIstTimestamp(device.last_low_battery_alert_at)})`
                            : ""}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Visual battery level indicator */}
                <div className="space-y-1.5">
                  <div className="h-3 w-full rounded-full bg-muted overflow-hidden border border-border/50">
                    <div
                      className={cn("h-full transition-all duration-500 rounded-full", tier.barClass)}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  <div className="flex justify-between text-[11px] text-muted-foreground">
                    <span>0% (Critical &lt;20%)</span>
                    <span>20–49% Low</span>
                    <span>50–79% Good</span>
                    <span>80–100% Healthy</span>
                  </div>
                </div>
              </div>
            );
          })()
        ) : (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-dashed border-border/60 bg-muted/20 p-4">
            <div className="flex items-start gap-3">
              <WifiOff className="size-5 text-muted-foreground shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold text-sm text-foreground">Battery Data Unavailable</div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  {device?.battery_updated_at
                    ? "The ESP32 has stopped sending live battery readings or is currently offline."
                    : "No physical battery voltage reading has been received from the ESP32 yet."}
                </p>
              </div>
            </div>
            <div className="text-xs text-muted-foreground whitespace-nowrap">
              Last reading:{" "}
              <span className="font-medium text-foreground">
                {formatIstTimestamp(device?.battery_updated_at)}
              </span>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
