import { useQuery, useQueryClient } from "@tanstack/react-query";
import { addHours, format } from "date-fns";
import { KeyRound, ShieldCheck, User, ArrowRightLeft, Clock, CheckCircle2 } from "lucide-react";
import { useEffect } from "react";

import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { supabase } from "@/lib/supabase";

export function CurrentKeyholderCard() {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!supabase) return;
    const channel = supabase
      .channel("current-keyholder-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "key_sessions" }, () => {
        queryClient.invalidateQueries({ queryKey: ["live_current_keyholder"] });
      })
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "key_handover_history" },
        () => {
          queryClient.invalidateQueries({ queryKey: ["live_current_keyholder"] });
        },
      )
      .subscribe();

    return () => {
      supabase?.removeChannel(channel);
    };
  }, [queryClient]);

  const { data: sessionInfo, isLoading } = useQuery({
    queryKey: ["live_current_keyholder"],
    queryFn: async () => {
      if (!supabase) return null;
      const { data: activeSession, error } = await supabase
        .from("key_sessions")
        .select(
          `
          id, device_id, booking_id, current_holder, holder_name, roll_number, role, authentication_method, started_at, status,
          holder:profiles!current_holder(id, full_name, email, role),
          bookings(id, start_time, duration_hours, user_id, booker:profiles!user_id(id, full_name, email, role))
        `,
        )
        .eq("status", "active")
        .order("started_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error || !activeSession) return null;

      const { data: handovers } = await supabase
        .from("key_handover_history")
        .select("id, handover_timestamp, original_booking_owner_id, original_booking_owner:profiles!original_booking_owner_id(full_name, email)")
        .eq("session_id", activeSession.id)
        .order("handover_timestamp", { ascending: false });

      return {
        session: activeSession,
        handoverCount: handovers?.length ?? 0,
        latestHandoverAt: handovers?.[0]?.handover_timestamp ?? null,
        originalOwnerFromHistory: handovers?.[0]?.original_booking_owner ?? null,
      };
    },
    refetchInterval: 10000,
  });

  if (isLoading) {
    return (
      <Card className="panel">
        <CardContent className="p-6 text-sm text-muted-foreground animate-pulse">
          Loading current keyholder status...
        </CardContent>
      </Card>
    );
  }

  if (!sessionInfo) {
    return (
      <Card className="panel border-border/60">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <KeyRound className="size-4 text-primary" />
                Current Keyholder
              </CardTitle>
              <CardDescription>Live physical key custody status</CardDescription>
            </div>
            <Badge variant="outline" className="text-green-600 border-green-500/40 bg-green-500/10">
              <CheckCircle2 className="size-3 mr-1" />
              NOT TAKEN
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="text-sm text-muted-foreground">
          The physical key is currently inside the locker. No active key-holding session.
        </CardContent>
      </Card>
    );
  }

  const { session, handoverCount, latestHandoverAt, originalOwnerFromHistory } = sessionInfo;
  const holderObj = Array.isArray(session.holder) ? session.holder[0] : session.holder;
  const bookingObj = Array.isArray(session.bookings) ? session.bookings[0] : session.bookings;
  const bookerObj = bookingObj
    ? Array.isArray(bookingObj.booker)
      ? bookingObj.booker[0]
      : bookingObj.booker
    : null;
  const origHistObj = Array.isArray(originalOwnerFromHistory)
    ? originalOwnerFromHistory[0]
    : originalOwnerFromHistory;

  const holderName = holderObj?.full_name || session.holder_name || "Unknown Holder";
  const holderEmail = holderObj?.email || "—";
  const holderRole = (holderObj?.role || session.role || "member").toUpperCase();
  const rollNumber = session.roll_number || "—";

  const originalOwnerName =
    bookerObj?.full_name || origHistObj?.full_name || (handoverCount === 0 ? holderName : "—");
  const originalOwnerEmail = bookerObj?.email || origHistObj?.email || "";

  const startTime = bookingObj?.start_time
    ? new Date(bookingObj.start_time)
    : new Date(session.started_at);
  const bookedEndTime = bookingObj?.start_time
    ? addHours(new Date(bookingObj.start_time), bookingObj.duration_hours)
    : null;

  return (
    <Card className="panel border-primary/40 bg-card/70 shadow-sm">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base flex items-center gap-2 text-primary">
              <KeyRound className="size-4" />
              Current Keyholder
            </CardTitle>
            <CardDescription>
              Live custody details — updates immediately on handover or return
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            {handoverCount > 0 && (
              <Badge variant="secondary" className="gap-1">
                <ArrowRightLeft className="size-3" />
                {handoverCount} Handover{handoverCount === 1 ? "" : "s"}
              </Badge>
            )}
            <Badge variant="destructive" className="gap-1">
              TAKEN
            </Badge>
          </div>
        </div>
      </CardHeader>

      <CardContent>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-sm">
          <div className="space-y-1">
            <div className="text-xs text-muted-foreground">Current Keyholder</div>
            <div className="font-semibold flex items-center gap-1.5">
              {holderRole === "EXECOM" || holderRole === "ADMIN" ? (
                <ShieldCheck className="size-4 text-primary shrink-0" />
              ) : (
                <User className="size-4 text-muted-foreground shrink-0" />
              )}
              <span className="truncate">{holderName}</span>
            </div>
            <div className="text-xs text-muted-foreground truncate">{holderEmail}</div>
            <div className="flex items-center gap-2 pt-0.5">
              <Badge variant="outline" className="text-[10px]">
                {holderRole}
              </Badge>
              <span className="text-xs text-muted-foreground">Roll: {rollNumber}</span>
            </div>
          </div>

          <div className="space-y-1">
            <div className="text-xs text-muted-foreground">Original Booking Owner</div>
            <div className="font-medium truncate">{originalOwnerName}</div>
            {originalOwnerEmail && (
              <div className="text-xs text-muted-foreground truncate">{originalOwnerEmail}</div>
            )}
            <div className="text-xs text-muted-foreground pt-0.5">
              Session ID:{" "}
              <code className="bg-muted px-1 py-0.5 rounded">{session.id.slice(0, 8)}…</code>
            </div>
          </div>

          <div className="space-y-1">
            <div className="text-xs text-muted-foreground">Session Timing</div>
            <div className="text-xs flex items-center gap-1">
              <Clock className="size-3 text-muted-foreground" />
              <span>Key Taken: {format(new Date(session.started_at), "d MMM, h:mm a")}</span>
            </div>
            <div className="text-xs">
              Booked End:{" "}
              {bookedEndTime ? format(bookedEndTime, "d MMM, h:mm a") : "No fixed end (Fingerprint)"}
            </div>
          </div>

          <div className="space-y-1">
            <div className="text-xs text-muted-foreground">Handover Details</div>
            <div className="text-xs">
              Transfers in session: <strong>{handoverCount}</strong>
            </div>
            <div className="text-xs text-muted-foreground">
              Handover Time:{" "}
              {latestHandoverAt ? format(new Date(latestHandoverAt), "d MMM, h:mm a") : "N/A"}
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
