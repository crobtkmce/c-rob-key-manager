import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Bell } from "lucide-react";
import { useEffect } from "react";

import { Button } from "@/components/ui/button";
import { supabase } from "@/lib/supabase";
import { cn } from "@/lib/utils";

export function AdminPendingBookingsBell({ onClick }: { onClick: () => void }) {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!supabase) return;
    const client = supabase;

    const invalidate = () => {
      void queryClient.invalidateQueries({ queryKey: ["admin_pending_bookings_count"] });
      void queryClient.invalidateQueries({ queryKey: ["admin_bookings"] });
      void queryClient.invalidateQueries({ queryKey: ["admin_bookings_stats"] });
    };

    const channel = client
      .channel("admin-pending-bookings-bell")
      .on("postgres_changes", { event: "*", schema: "public", table: "bookings" }, () => {
        invalidate();
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          invalidate();
        }
      });

    return () => {
      void client.removeChannel(channel);
    };
  }, [queryClient]);

  const { data: pendingCount = 0 } = useQuery({
    queryKey: ["admin_pending_bookings_count"],
    queryFn: async () => {
      if (!supabase) return 0;
      const { count, error } = await supabase
        .from("bookings")
        .select("id", { count: "exact", head: true })
        .eq("status", "pending");

      if (error) throw error;
      return count ?? 0;
    },
    refetchInterval: 30000,
    refetchOnWindowFocus: true,
  });

  const hasPending = pendingCount > 0;

  return (
    <Button
      type="button"
      variant={hasPending ? "outline" : "ghost"}
      size="sm"
      onClick={onClick}
      aria-label={
        hasPending
          ? `${pendingCount} unattended booking request${pendingCount === 1 ? "" : "s"}. Click to view Booking Requests.`
          : "No unattended booking requests. Click to view Booking Requests."
      }
      title={
        hasPending
          ? `${pendingCount} unattended booking request${pendingCount === 1 ? "" : "s"}`
          : "Booking Requests (0 pending)"
      }
      className={cn(
        "relative h-9 px-2.5 transition-colors",
        hasPending
          ? "border-amber-500/40 bg-amber-500/10 text-amber-500 hover:bg-amber-500/20 hover:text-amber-400"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      <Bell className={cn("size-4", hasPending && "animate-pulse")} />
      {hasPending && (
        <span className="ml-1.5 inline-flex min-w-5 items-center justify-center rounded-full bg-amber-500 px-1.5 py-0.5 text-[11px] font-bold leading-none text-slate-950">
          {pendingCount > 99 ? "99+" : pendingCount}
        </span>
      )}
    </Button>
  );
}
