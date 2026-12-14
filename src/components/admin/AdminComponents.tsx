import { Calendar as ShadcnCalendar } from "@/components/ui/calendar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from "@/components/ui/dialog";
import { CalendarIcon, Download, Table2 } from "lucide-react";
import {
  startOfDay,
  addHours,
  endOfDay,
  subDays,
  startOfWeek,
  endOfWeek,
  startOfMonth,
  endOfMonth,
  subWeeks,
  subMonths,
  isBefore,
} from "date-fns";
import * as XLSX from "xlsx";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Box,
  Calendar,
  Users,
  Search,
  Filter,
  MoreHorizontal,
  CheckCircle,
  XCircle,
  Clock,
  Key,
  RefreshCw,
  Mail,
  Trash2,
} from "lucide-react";
import { format } from "date-fns";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { supabase } from "@/lib/supabase";

function formatKolkataTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(date);
}

function formatDurationHMS(
  startedAt: string | null | undefined,
  endedAt?: string | null,
  nowMs?: number,
): string {
  if (!startedAt) return "00:00:00";
  const startMs = new Date(startedAt).getTime();
  const endMs = endedAt ? new Date(endedAt).getTime() : (nowMs ?? Date.now());
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) return "00:00:00";
  const totalSeconds = Math.max(0, Math.floor((endMs - startMs) / 1000));
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, "0")).join(":");
}

function formatRoleLabel(role: string | null | undefined): string {
  if (!role) return "Member";
  const lower = role.trim().toLowerCase();
  if (lower === "execom") return "Execom";
  if (lower === "admin") return "Admin";
  if (lower === "member") return "Member";
  return role;
}

function formatAuthMethod(method: string | null | undefined, hasBooking?: boolean): string {
  if (method) {
    const lower = method.trim().toLowerCase();
    if (lower === "fingerprint") return "Fingerprint";
    if (lower === "otp") return "OTP";
    if (lower === "handover") return "Handover";
    return method;
  }
  return hasBooking ? "OTP" : "Fingerprint";
}

export function OverviewSection({
  onNavigate,
}: {
  onNavigate?: (tab: string, filter?: string) => void;
}) {
  const { role } = useAuth();
  const queryClient = useQueryClient();
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [openingGmail, setOpeningGmail] = useState(false);
  const [closeSessionOpen, setCloseSessionOpen] = useState(false);

  const closeKeySession = useMutation({
    mutationFn: async (sessionId: string) => {
      const { data, error } = await supabase!.functions.invoke("admin-user-management", {
        body: { action: "close_key_session", session_id: sessionId },
      });
      if (error) {
        let msg = error.message || "Failed to close key session";
        try {
          const ctx = await (error as any).context?.json?.();
          if (ctx?.error) msg = ctx.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      if (data?.error) throw new Error(data.error);
      return data;
    },
    onSuccess: () => {
      setCloseSessionOpen(false);
      toast.success("Key session closed.");
      void queryClient.invalidateQueries({ queryKey: ["admin_current_session"] });
      void queryClient.invalidateQueries({ queryKey: ["admin_last_completed_session"] });
      void queryClient.invalidateQueries({ queryKey: ["global_key_status"] });
      void queryClient.invalidateQueries({ queryKey: ["held_session"] });
      void queryClient.invalidateQueries({ queryKey: ["admin_activity_logs"] });
    },
    onError: (e: any) => {
      toast.error(e?.message || "Failed to close key session");
    },
  });

  async function handleEmailKeyHolder() {
    if (!supabase) {
      toast.error("Unable to connect to database.");
      return;
    }
    setOpeningGmail(true);
    try {
      const { data: latestSession, error: sessErr } = await supabase
        .from("key_sessions")
        .select("id, current_holder, holder:profiles!current_holder(id, full_name, role, email)")
        .eq("status", "active")
        .order("started_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (sessErr) {
        throw new Error(sessErr.message || "Failed to retrieve active key session.");
      }

      if (!latestSession) {
        toast.error("No active key holder found.");
        return;
      }

      const holderObj = Array.isArray(latestSession.holder)
        ? latestSession.holder[0]
        : latestSession.holder;
      let rawEmail: string | null = (holderObj as any)?.email ?? null;

      if (!rawEmail && latestSession.current_holder) {
        const { data: prof } = await supabase
          .from("profiles")
          .select("email")
          .eq("id", latestSession.current_holder)
          .maybeSingle();
        rawEmail = prof?.email ?? null;
      }

      const trimmedEmail = typeof rawEmail === "string" ? rawEmail.trim() : "";
      if (!trimmedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
        toast.error("Current key holder's email address is unavailable.");
        return;
      }

      const gmailUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(trimmedEmail)}`;
      const opened = window.open(gmailUrl, "_blank", "noopener,noreferrer");
      if (!opened) {
        toast.error("Popup was blocked by your browser. Please allow popups and try again.");
      }
    } catch (err: any) {
      toast.error(err?.message || "Failed to open Gmail for current key holder.");
    } finally {
      setOpeningGmail(false);
    }
  }

  const {
    data: currentSession,
    isLoading: isLoadingSession,
    isError: isSessionError,
  } = useQuery({
    queryKey: ["admin_current_session"],
    queryFn: async () => {
      if (!supabase) return null;
      const { data, error } = await supabase
        .from("key_sessions")
        .select(
          "*, holder:profiles!current_holder(id, full_name, role, email), bookings(id, start_time, duration_hours, user_id, booker:profiles!user_id(id, full_name, role), team_size)",
        )
        .eq("status", "active")
        .order("started_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        console.error("Failed to fetch active key session:", error);
        throw error;
      }
      if (data && !data.holder_name && !(data.holder as any)?.full_name) {
        console.warn("Active key session missing holder_name metadata:", data.id);
      }
      return data || null;
    },
    staleTime: 0,
    refetchInterval: 10000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });

  const { data: lastCompletedSession } = useQuery({
    queryKey: ["admin_last_completed_session"],
    queryFn: async () => {
      if (!supabase) return null;
      const { data, error } = await supabase
        .from("key_sessions")
        .select(
          "*, holder:profiles!current_holder(id, full_name, role, email), bookings(id, start_time, duration_hours, user_id, booker:profiles!user_id(id, full_name, role))",
        )
        .eq("status", "completed")
        .order("ended_at", { ascending: false, nullsFirst: false })
        .order("started_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        console.error("Failed to fetch last completed key session:", error);
        return null;
      }
      return data || null;
    },
    refetchInterval: 30000,
    refetchOnMount: "always",
  });

  useEffect(() => {
    if (!currentSession) return;
    setNowTick(Date.now());
    const interval = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [currentSession]);

  useEffect(() => {
    if (!supabase) return;
    const client = supabase;

    const invalidateSessions = () => {
      void queryClient.invalidateQueries({ queryKey: ["admin_current_session"] });
      void queryClient.invalidateQueries({ queryKey: ["admin_last_completed_session"] });
    };

    const channel = client
      .channel("admin-live-key-session")
      .on("postgres_changes", { event: "*", schema: "public", table: "key_sessions" }, () => {
        invalidateSessions();
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "handovers" }, () => {
        invalidateSessions();
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          invalidateSessions();
        }
      });

    const handleOnline = () => invalidateSessions();
    if (typeof window !== "undefined") {
      window.addEventListener("online", handleOnline);
    }

    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleOnline);
      }
      void client.removeChannel(channel);
    };
  }, [queryClient]);

  const { data: usersCount, isLoading: isLoadingUsers } = useQuery({
    queryKey: ["admin_users_count"],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      if (!supabase) return 0;
      const { count, error } = await supabase
        .from("profiles")
        .select("*", { count: "exact", head: true })
        .eq("role", "member");
      if (error) throw error;
      return count || 0;
    },
  });

  const { data: execomCount, isLoading: isLoadingExecom } = useQuery({
    queryKey: ["admin_execom_count"],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      if (!supabase) return 0;
      const { count, error } = await supabase
        .from("profiles")
        .select("*", { count: "exact", head: true })
        .eq("role", "execom");
      if (error) throw error;
      return count || 0;
    },
  });

  const { data: lockerDevice } = useQuery({
    queryKey: ["admin_locker_device"],
    queryFn: async () => {
      if (!supabase) return null;
      const { data, error } = await supabase
        .from("hardware_devices")
        .select("device_id, is_online, battery_level, battery_voltage, battery_updated_at, last_seen_at")
        .eq("device_id", "CROB_LOCKER_01")
        .maybeSingle();
      if (error) return null;
      return data;
    },
    refetchInterval: 15000,
  });

  const { data: bookingsStats, isLoading: isLoadingBookings } = useQuery({
    queryKey: ["admin_bookings_stats"],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      if (!supabase) return null;
      const { data, error } = await supabase.from("bookings").select("status");
      if (error) throw error;

      return {
        total: data.length,
        pending: data.filter((b) => b.status === "pending").length,
        active: data.filter((b) => b.status === "confirmed").length,
        completed: data.filter((b) => b.status === "completed").length,
        cancelled: data.filter((b) => b.status === "cancelled").length,
      };
    },
  });

  return (
    <div className="space-y-6">
      <Card
        className="panel border-primary/20 bg-background/50 fade-up"
        style={{ animationDelay: "0ms" }}
      >
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 tracking-tight">
              <Key className="size-5 text-primary" />
              LIVE KEY SESSION
            </CardTitle>
            {currentSession ? (
              <div className="flex flex-wrap items-center gap-2">
                <Badge className="bg-amber-500/15 text-amber-500 border border-amber-500/30 hover:bg-amber-500/20 font-semibold">
                  Key Status: KEY TAKEN
                </Badge>
                <Badge
                  variant="outline"
                  className="bg-primary/10 text-primary border-primary/30 font-semibold"
                >
                  {currentSession.authentication_method === "handover"
                    ? "Session: HANDED OVER (ACTIVE)"
                    : "Session: ACTIVE"}
                </Badge>
                {role === "admin" && (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      disabled={openingGmail}
                      title={
                        (currentSession.holder as any)?.email
                          ? `Email ${(currentSession.holder as any)?.email}`
                          : "Email current key holder via Gmail"
                      }
                      onClick={handleEmailKeyHolder}
                    >
                      <Mail className="mr-1.5 size-3.5" />
                      {openingGmail ? "Opening Gmail..." : "Email Key Holder"}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs border-destructive/40 text-destructive hover:bg-destructive/10"
                      disabled={closeKeySession.isPending}
                      onClick={() => setCloseSessionOpen(true)}
                      title="Manually close active key session"
                    >
                      <XCircle className="mr-1.5 size-3.5" />
                      Close Session
                    </Button>
                  </>
                )}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant="outline"
                  className="bg-emerald-500/10 text-emerald-500 border-emerald-500/30 font-semibold"
                >
                  Key Status: KEY NOT TAKEN
                </Badge>
                {role === "admin" && (
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 text-xs"
                    disabled={openingGmail}
                    onClick={handleEmailKeyHolder}
                    title="Email current key holder via Gmail"
                  >
                    <Mail className="mr-1.5 size-3.5" />
                    {openingGmail ? "Checking..." : "Email Key Holder"}
                  </Button>
                )}
              </div>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {isLoadingSession ? (
            <div className="animate-pulse text-sm text-muted-foreground">
              Loading live key session...
            </div>
          ) : isSessionError ? (
            <div className="text-sm text-destructive">
              Unable to load live key session status. Retrying automatically...
            </div>
          ) : currentSession ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-sm">
              <div>
                <span className="text-xs uppercase tracking-wider text-muted-foreground block">
                  Current Key Holder
                </span>
                <span className="font-semibold text-base">
                  {currentSession.holder_name ||
                    (currentSession.holder as any)?.full_name ||
                    (currentSession.holder as any)?.email ||
                    "Not available"}
                </span>
              </div>
              <div>
                <span className="text-xs uppercase tracking-wider text-muted-foreground block">
                  Roll Number
                </span>
                <span className="font-mono font-semibold">
                  {currentSession.roll_number || "Not available"}
                </span>
              </div>
              <div>
                <span className="text-xs uppercase tracking-wider text-muted-foreground block">
                  Role
                </span>
                <span className="font-semibold">
                  {formatRoleLabel(currentSession.role || (currentSession.holder as any)?.role)}
                </span>
              </div>
              <div>
                <span className="text-xs uppercase tracking-wider text-muted-foreground block">
                  Registered Email
                </span>
                <span className="font-medium break-all">
                  {(currentSession.holder as any)?.email || "Not available"}
                </span>
              </div>
              <div>
                <span className="text-xs uppercase tracking-wider text-muted-foreground block">
                  Key Taken At
                </span>
                <span className="font-medium">
                  {formatKolkataTimestamp(currentSession.started_at)}
                </span>
              </div>
              <div>
                <span className="text-xs uppercase tracking-wider text-muted-foreground block">
                  Session Duration
                </span>
                <span className="font-mono font-semibold text-primary">
                  {formatDurationHMS(currentSession.started_at, null, nowTick)}
                </span>
              </div>
              <div>
                <span className="text-xs uppercase tracking-wider text-muted-foreground block">
                  Authentication
                </span>
                <span className="font-medium">
                  {formatAuthMethod(
                    currentSession.authentication_method,
                    Boolean(currentSession.bookings),
                  )}
                  {currentSession.fingerprint_id != null
                    ? ` (Fingerprint ID: ${currentSession.fingerprint_id})`
                    : ""}
                </span>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="rounded-lg border border-border/50 bg-card/40 p-4">
                <p className="font-semibold text-sm tracking-wide">NO ACTIVE KEY SESSION</p>
                <p className="text-xs text-muted-foreground mt-1">
                  Key Status: KEY NOT TAKEN — The physical key is currently inside the locker.
                </p>
              </div>

              {lastCompletedSession && (
                <div className="rounded-lg border border-border/40 bg-background/40 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      Most Recent Completed Session
                    </span>
                    <Badge variant="secondary" className="text-[11px]">
                      Status: KEY RETURNED
                    </Badge>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 text-sm">
                    <div>
                      <span className="text-xs text-muted-foreground block">Last Key Holder</span>
                      <span className="font-medium">
                        {lastCompletedSession.holder_name ||
                          (lastCompletedSession.holder as any)?.full_name ||
                          (lastCompletedSession.holder as any)?.email ||
                          "Not available"}
                      </span>
                    </div>
                    <div>
                      <span className="text-xs text-muted-foreground block">Roll Number</span>
                      <span className="font-mono">
                        {lastCompletedSession.roll_number || "Not available"}
                      </span>
                    </div>
                    <div>
                      <span className="text-xs text-muted-foreground block">Role</span>
                      <span>
                        {formatRoleLabel(
                          lastCompletedSession.role || (lastCompletedSession.holder as any)?.role,
                        )}
                      </span>
                    </div>
                    <div>
                      <span className="text-xs text-muted-foreground block">Authentication</span>
                      <span>
                        {formatAuthMethod(
                          lastCompletedSession.authentication_method,
                          Boolean(lastCompletedSession.bookings),
                        )}
                        {lastCompletedSession.fingerprint_id != null
                          ? ` (Fingerprint ID: ${lastCompletedSession.fingerprint_id})`
                          : ""}
                      </span>
                    </div>
                    <div>
                      <span className="text-xs text-muted-foreground block">Key Taken At</span>
                      <span>{formatKolkataTimestamp(lastCompletedSession.started_at)}</span>
                    </div>
                    <div>
                      <span className="text-xs text-muted-foreground block">Key Returned At</span>
                      <span>{formatKolkataTimestamp(lastCompletedSession.ended_at)}</span>
                    </div>
                    <div>
                      <span className="text-xs text-muted-foreground block">
                        Total Session Duration
                      </span>
                      <span className="font-mono font-medium">
                        {formatDurationHMS(
                          lastCompletedSession.started_at,
                          lastCompletedSession.ended_at,
                        )}
                      </span>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      <div className="grid gap-4 md:grid-cols-4 lg:grid-cols-4">
        <Card
          className="panel bg-card/40 fade-up cursor-pointer hover:border-primary/50 hover:bg-card/60 transition-all active:scale-[0.98]"
          style={{ animationDelay: "0ms" }}
          onClick={() => onNavigate && onNavigate("members")}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => e.key === "Enter" && onNavigate && onNavigate("members")}
        >
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Members</CardTitle>
            <Users className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{isLoadingUsers ? "-" : usersCount}</div>
            <p className="text-xs text-muted-foreground">Registered in system</p>
          </CardContent>
        </Card>

        <Card
          className="panel bg-card/40 fade-up cursor-pointer hover:border-primary/50 hover:bg-card/60 transition-all active:scale-[0.98]"
          style={{ animationDelay: "50ms" }}
          onClick={() => onNavigate && onNavigate("execom")}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => e.key === "Enter" && onNavigate && onNavigate("execom")}
        >
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total ExeCom</CardTitle>
            <Users className="size-4 text-warning" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-warning">
              {isLoadingExecom ? "-" : execomCount}
            </div>
            <p className="text-xs text-muted-foreground">ExeCom members</p>
          </CardContent>
        </Card>

        <Card
          className="panel bg-card/40 fade-up cursor-pointer hover:border-primary/50 hover:bg-card/60 transition-all active:scale-[0.98]"
          style={{ animationDelay: "100ms" }}
          onClick={() => onNavigate && onNavigate("daily-bookings")}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => e.key === "Enter" && onNavigate && onNavigate("daily-bookings")}
        >
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Active Bookings</CardTitle>
            <Activity className="size-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-primary">
              {isLoadingBookings ? "-" : bookingsStats?.active}
            </div>
            <p className="text-xs text-muted-foreground">Currently confirmed slots</p>
          </CardContent>
        </Card>

        <Card
          className="panel bg-card/40 fade-up cursor-pointer hover:border-primary/50 hover:bg-card/60 transition-all active:scale-[0.98]"
          style={{ animationDelay: "150ms" }}
          onClick={() => onNavigate && onNavigate("bookings", "Pending")}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => e.key === "Enter" && onNavigate && onNavigate("bookings", "Pending")}
        >
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Pending Bookings</CardTitle>
            <Calendar className="size-4 text-warning" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-warning">
              {isLoadingBookings ? "-" : bookingsStats?.pending}
            </div>
            <p className="text-xs text-muted-foreground">Awaiting approval</p>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        <Card className="panel fade-up" style={{ animationDelay: "200ms" }}>
          <CardHeader>
            <CardTitle>Booking Overview</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div className="flex justify-between items-center border-b border-border/10 pb-2">
                <span className="text-sm text-muted-foreground">Total Bookings</span>
                <span className="font-semibold">
                  {isLoadingBookings ? "-" : bookingsStats?.total}
                </span>
              </div>

              <div className="flex justify-between items-center border-b border-border/10 pb-2">
                <span className="text-sm text-muted-foreground">Pending Requests</span>
                <span className="font-semibold text-warning">
                  {isLoadingBookings ? "-" : bookingsStats?.pending}
                </span>
              </div>
              <div className="flex justify-between items-center border-b border-border/10 pb-2">
                <span className="text-sm text-muted-foreground">Completed</span>
                <span className="font-semibold text-green-500">
                  {isLoadingBookings ? "-" : bookingsStats?.completed}
                </span>
              </div>
              <div className="flex justify-between items-center">
                <span className="text-sm text-muted-foreground">Cancelled</span>
                <span className="font-semibold text-destructive">
                  {isLoadingBookings ? "-" : bookingsStats?.cancelled}
                </span>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="panel fade-up flex flex-col" style={{ animationDelay: "250ms" }}>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle>Locker Status</CardTitle>
            {lockerDevice && (
              <Badge variant={lockerDevice.is_online ? "default" : "secondary"}>
                {lockerDevice.is_online ? "Online" : "Offline"}
              </Badge>
            )}
          </CardHeader>
          <CardContent className="flex-1 flex flex-col">
            {!lockerDevice ? (
              <p className="text-sm text-muted-foreground">
                Locker tracking not initialized. Wait for IoT synchronization to populate locker data.
              </p>
            ) : (
              <>
                <div className="space-y-3 text-sm">
                  <div className="flex justify-between items-center">
                    <span className="text-muted-foreground">Battery Level</span>
                    <span
                      className={`font-semibold ${
                        lockerDevice.battery_level != null && lockerDevice.battery_level < 20
                          ? "text-destructive"
                          : ""
                      }`}
                    >
                      {lockerDevice.battery_level != null ? `${lockerDevice.battery_level}%` : "N/A"}
                      {lockerDevice.battery_voltage != null
                        ? ` (${Number(lockerDevice.battery_voltage).toFixed(2)}V)`
                        : ""}
                    </span>
                  </div>
                  {lockerDevice.battery_level != null && lockerDevice.battery_level < 20 && (
                    <p className="text-xs text-destructive font-medium">
                      Low battery! Please recharge or replace the battery.
                    </p>
                  )}
                  <div className="flex justify-between items-center text-xs text-muted-foreground pt-1">
                    <span>Last Seen</span>
                    <span>
                      {lockerDevice.last_seen_at
                        ? formatKolkataTimestamp(lockerDevice.last_seen_at)
                        : "N/A"}
                    </span>
                  </div>
                </div>

                {(() => {
                  const hasBatteryData = lockerDevice.battery_level != null;
                  const batteryLevel = hasBatteryData
                    ? Math.max(0, Math.min(100, Number(lockerDevice.battery_level)))
                    : 0;
                  const fillColorClass = !hasBatteryData
                    ? ""
                    : batteryLevel >= 50
                      ? "bg-emerald-500"
                      : batteryLevel >= 20
                        ? "bg-amber-500"
                        : "bg-red-500";

                  return (
                    <div className="flex-1 flex flex-col items-center justify-center pt-5 pb-2 min-h-[110px]">
                      <div
                        className="flex items-center"
                        role="img"
                        aria-label={
                          hasBatteryData
                            ? `Battery level ${batteryLevel}%${!lockerDevice.is_online ? " (Last recorded level)" : ""}`
                            : "Battery level: No data"
                        }
                      >
                        <div
                          className={`relative w-44 sm:w-48 h-16 rounded-xl border-2 p-1 bg-muted/20 dark:bg-muted/10 transition-colors duration-500 ${
                            hasBatteryData
                              ? "border-border/70 dark:border-white/25"
                              : "border-muted-foreground/40"
                          }`}
                        >
                          <div className="relative w-full h-full rounded-lg overflow-hidden bg-muted/30 dark:bg-muted/20 flex items-center justify-center">
                            {hasBatteryData && (
                              <div
                                className={`absolute inset-y-0 left-0 rounded-md transition-all duration-500 ease-out ${fillColorClass}`}
                                style={{ width: `${batteryLevel}%` }}
                              />
                            )}
                            <span
                              className={`relative z-10 font-bold tracking-tight select-none ${
                                hasBatteryData
                                  ? "text-lg text-foreground drop-shadow-[0_1px_1px_rgba(0,0,0,0.35)] dark:drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]"
                                  : "text-sm text-muted-foreground"
                              }`}
                            >
                              {hasBatteryData ? `${batteryLevel}%` : "No data"}
                            </span>
                          </div>
                        </div>
                        <div
                          className={`w-2 h-7 rounded-r-md ml-0.5 shrink-0 transition-colors duration-500 ${
                            hasBatteryData
                              ? "bg-border/80 dark:bg-white/30"
                              : "bg-muted-foreground/40"
                          }`}
                        />
                      </div>
                      {hasBatteryData && !lockerDevice.is_online && (
                        <span className="mt-2 text-[11px] text-muted-foreground">
                          Last recorded level
                        </span>
                      )}
                    </div>
                  );
                })()}
              </>
            )}
          </CardContent>
        </Card>
      </div>

      <Dialog open={closeSessionOpen} onOpenChange={(open) => !open && setCloseSessionOpen(false)}>
        <DialogContent className="border-sidebar-border bg-card/95 backdrop-blur-xl">
          <DialogHeader>
            <DialogTitle className="text-destructive flex items-center gap-2">
              <XCircle className="size-5" />
              Close Active Key Session
            </DialogTitle>
            <DialogDescription className="pt-2">
              Are you sure you want to manually mark this active key session as completed? Historical
              session and booking records will be preserved.
              <div className="mt-3 p-3 rounded-md bg-muted/50 text-sm text-foreground space-y-1">
                <p>
                  <span className="text-muted-foreground">Current Holder:</span>{" "}
                  {currentSession?.holder_name ||
                    (currentSession?.holder as any)?.full_name ||
                    (currentSession?.holder as any)?.email ||
                    "Unknown"}
                </p>
                <p>
                  <span className="text-muted-foreground">Started At:</span>{" "}
                  {formatKolkataTimestamp(currentSession?.started_at)}
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setCloseSessionOpen(false)}
              disabled={closeKeySession.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={closeKeySession.isPending || !currentSession}
              onClick={() => {
                if (currentSession) {
                  closeKeySession.mutate(currentSession.id);
                }
              }}
            >
              {closeKeySession.isPending ? "Closing..." : "Close Session"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function BookingsSection({ defaultStatus = "All" }: { defaultStatus?: string }) {
  const [statusFilter, setStatusFilter] = useState(defaultStatus);
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const { user, role } = useAuth();
  const [processingId, setProcessingId] = useState<string | null>(null);
  const [deleteBookingConfirm, setDeleteBookingConfirm] = useState<{
    id: string;
    memberName: string;
    dateLabel: string;
    status: string;
  } | null>(null);

  const deleteBooking = useMutation({
    mutationFn: async (bookingId: string) => {
      const { data, error } = await supabase!.functions.invoke("admin-user-management", {
        body: { action: "delete_booking", booking_id: bookingId },
      });
      if (error) {
        let msg = error.message || "Failed to delete booking";
        try {
          const ctx = await (error as any).context?.json?.();
          if (ctx?.error) msg = ctx.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      if (data?.error) throw new Error(data.error);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin_bookings"] });
      queryClient.invalidateQueries({ queryKey: ["admin_bookings_stats"] });
      queryClient.invalidateQueries({ queryKey: ["admin_audit_logs"] });
      queryClient.invalidateQueries({ queryKey: ["daily_schedule"] });
      setDeleteBookingConfirm(null);
      toast.success("Booking deleted successfully");
    },
    onError: (e: any) => {
      toast.error(e.message || "Failed to delete booking");
    },
  });

  const {
    data: bookings,
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ["admin_bookings"],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("bookings")
        .select("*, profiles(full_name, email)")
        .order("created_at", { ascending: false });
      if (error) throw error;
      return data;
    },
  });

  const updateBooking = useMutation({
    mutationFn: async ({
      id,
      status,
      oldStatus,
      actionName,
    }: {
      id: string;
      status: string;
      oldStatus: string;
      actionName: string;
    }) => {
      // 1. Update booking via backend edge function
      if (["confirmed", "entry_only", "cancelled", "completed"].includes(status)) {
        const {
          data: { session },
        } = await supabase!.auth.getSession();
        if (!session) throw new Error("Admin authentication could not be verified.");
        const { data, error } = await supabase!.functions.invoke("admin-booking-action", {
          body: { id, action: status },
          headers: { Authorization: "Bearer " + session.access_token },
        });
        if (error) {
          let errorMsg = error.message;
          if (error.context instanceof Response) {
            try {
              const errorData = await error.context.clone().json();
              errorMsg = errorData.error || errorMsg;
            } catch (e) {}
          }
          throw new Error("Booking action failed: " + errorMsg);
        }
        if (data?.error) throw new Error("Booking action failed: " + data.error);
      } else {
        const { error: updateError } = await supabase!
          .from("bookings")
          .update({ status })
          .eq("id", id);
        if (updateError) throw updateError;
      }

      // 2. Only log non-admin actions to audit_logs; admin actions are logged to admin_activity_logs by the backend
      if (user && role !== "admin") {
        const { error: logError } = await supabase!.from("audit_logs").insert({
          action: `${actionName} (from ${oldStatus})`,
          booking_id: id,
          user_id: user.id,
        });
        if (logError) {
          console.error("Failed to insert audit log:", logError);
        }
      }
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ["admin_bookings"] });
      queryClient.invalidateQueries({ queryKey: ["admin_bookings_stats"] });
      queryClient.invalidateQueries({ queryKey: ["admin_audit_logs"] });
      queryClient.invalidateQueries({ queryKey: ["admin_activity_logs"] });
      toast.success(`Booking ${variables.status} successfully`);
      setProcessingId(null);
    },
    onError: (e: any) => {
      toast.error(e.message || "Failed to update booking");
      setProcessingId(null);
    },
  });

  const handleAction = (b: any, newStatus: string, confirmMessage?: string) => {
    if (confirmMessage && !window.confirm(confirmMessage)) return;

    setProcessingId(b.id);
    let actionName = "Booking Updated";
    if (newStatus === "confirmed") actionName = "Booking Approved";
    if (newStatus === "cancelled") actionName = "Booking Rejected";
    if (newStatus === "completed") actionName = "Booking Completed";

    updateBooking.mutate({ id: b.id, status: newStatus, oldStatus: b.status, actionName });
  };

  const filtered =
    bookings?.filter((b: any) => {
      const matchesSearch =
        b.id.toLowerCase().includes(search.toLowerCase()) ||
        b.profiles?.full_name?.toLowerCase().includes(search.toLowerCase()) ||
        b.profiles?.email?.toLowerCase().includes(search.toLowerCase()) ||
        b.member_name?.toLowerCase().includes(search.toLowerCase()) ||
        b.member_email?.toLowerCase().includes(search.toLowerCase());

      const matchesStatus =
        statusFilter === "All" ||
        (statusFilter === "Approved" && b.status === "confirmed") ||
        (statusFilter === "Entry Only" && b.status === "entry_only") ||
        (statusFilter === "Completed" && b.status === "completed") ||
        (statusFilter === "Rejected" && (b.status === "rejected" || b.status === "cancelled")) ||
        (statusFilter === "Pending" && b.status === "pending");

      return matchesSearch && matchesStatus;
    }) ?? [];

  return (
    <Card className="panel fade-up">
      <CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-4">
          <CardTitle>Booking Requests</CardTitle>
          <Button
            variant="outline"
            size="icon"
            className="h-8 w-8"
            onClick={async () => {
              try {
                await refetch();
              } catch (e) {
                toast.error("Failed to refresh bookings");
              }
            }}
            disabled={isRefetching}
            title="Refresh Booking Requests"
            aria-label="Refresh Booking Requests"
          >
            <RefreshCw className={cn("size-4", isRefetching && "animate-spin")} />
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative w-full sm:w-64">
            <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
            <Input
              placeholder="Search bookings..."
              className="pl-8"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5 p-1 bg-muted/30 rounded-lg border border-border/50">
            {["All", "Pending", "Approved", "Entry Only", "Completed", "Rejected"].map((s) => (
              <button
                key={s}
                onClick={() => setStatusFilter(s)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-all ${
                  statusFilter === s
                    ? "bg-background shadow-sm text-foreground ring-1 ring-border"
                    : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
                }`}
              >
                {s}
              </button>
            ))}
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <div className="overflow-x-auto bg-card/20 rounded-md border border-border/30">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Member</TableHead>
                <TableHead>Booking Details</TableHead>
                <TableHead>Type & Purpose</TableHead>
                <TableHead>Status</TableHead>
                {role !== "execom" && <TableHead className="min-w-[180px]">Actions</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? (
                <TableRow className="animate-pulse">
                  <TableCell colSpan={5} className="text-center h-24">
                    Loading booking requests...
                  </TableCell>
                </TableRow>
              ) : bookings?.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-center h-24 text-muted-foreground">
                    No booking requests found
                  </TableCell>
                </TableRow>
              ) : (
                filtered.map((b: any) => {
                  const isProcessing = processingId === b.id;
                  const bStart = new Date(b.start_time).getTime();
                  const bEnd = bStart + b.duration_hours * 3600000;
                  const isOverlapping = bookings?.some((other: any) => {
                    if (other.id === b.id || other.status !== "confirmed") return false;
                    const oStart = new Date(other.start_time).getTime();
                    const oEnd = oStart + other.duration_hours * 3600000;
                    return bStart < oEnd && bEnd > oStart;
                  });

                  return (
                    <TableRow key={b.id}>
                      <TableCell>
                        <div className="text-sm font-medium flex flex-wrap items-center gap-1.5">
                          <span>{b.profiles?.full_name || b.member_name || "Deleted Member"}</span>
                          {!b.user_id && (
                            <span className="text-[10px] font-medium text-muted-foreground bg-muted px-1.5 py-0.5 rounded border border-border/50">
                              Deleted Account
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {b.profiles?.email || b.member_email || "Account deleted"}
                        </div>
                        {b.member_roll_number && (
                          <div className="text-[10px] font-mono text-muted-foreground/80 mt-0.5">
                            Roll: {b.member_roll_number}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="font-medium">{format(new Date(b.start_time), "PPP")}</div>
                        <div className="text-xs text-muted-foreground">
                          {format(new Date(b.start_time), "p")} ({b.duration_hours} hr)
                        </div>
                        <div className="text-[10px] text-muted-foreground/70 mt-1" title={b.id}>
                          ID: {b.id.split("-")[0]}
                        </div>
                        <div className="text-[10px] text-muted-foreground/70">
                          Created: {format(new Date(b.created_at), "MMM d, p")}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="capitalize font-medium text-sm">
                          {b.booking_type || "Individual"}
                          {b.booking_type === "team" && (
                            <span className="block text-xs text-muted-foreground font-normal">
                              Members attending: {b.team_size || 1}
                            </span>
                          )}
                        </div>
                        {b.purpose && b.purpose !== "nil" && (
                          <div
                            className="text-xs text-muted-foreground/80 italic mt-1 max-w-[200px] truncate"
                            title={b.purpose}
                          >
                            "{b.purpose}"
                          </div>
                        )}
                        {(!b.purpose || b.purpose === "nil") && (
                          <div className="text-[10px] text-muted-foreground/50 mt-1 italic">
                            No purpose provided.
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant="outline"
                          className={
                            b.status === "confirmed"
                              ? "text-primary border-primary/30"
                              : b.status === "pending"
                                ? "text-warning border-warning/30"
                                : b.status === "cancelled"
                                  ? "text-destructive border-destructive/30"
                                  : b.status === "expired"
                                    ? "text-muted-foreground border-border/50"
                                    : "text-green-500 border-green-500/30"
                          }
                        >
                          {b.status}
                        </Badge>
                      </TableCell>
                      {role !== "execom" && (
                        <TableCell>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {b.status === "pending" && (
                              <>
                                {!isOverlapping ? (
                                  <Button
                                    variant="default"
                                    size="sm"
                                    className="h-7 text-[11px] px-2 bg-green-600 hover:bg-green-700 text-white border-0"
                                    onClick={() => handleAction(b, "confirmed")}
                                    disabled={isProcessing}
                                  >
                                    {isProcessing &&
                                    updateBooking.variables?.status === "confirmed" ? (
                                      <RefreshCw className="mr-1 size-3 animate-spin" />
                                    ) : (
                                      <CheckCircle className="mr-1 size-3" />
                                    )}
                                    Approve
                                  </Button>
                                ) : (
                                  <Button
                                    variant="default"
                                    size="sm"
                                    className="h-7 text-[11px] px-2 bg-green-600 hover:bg-green-700 text-white border-0"
                                    onClick={() => handleAction(b, "entry_only")}
                                    disabled={isProcessing}
                                  >
                                    {isProcessing &&
                                    updateBooking.variables?.status === "entry_only" ? (
                                      <RefreshCw className="mr-1 size-3 animate-spin" />
                                    ) : (
                                      <CheckCircle className="mr-1 size-3" />
                                    )}
                                    Give Entry
                                  </Button>
                                )}
                                <Button
                                  variant="default"
                                  size="sm"
                                  className="h-7 text-[11px] px-2 bg-destructive hover:bg-destructive/90 text-destructive-foreground border-0"
                                  onClick={() => handleAction(b, "cancelled")}
                                  disabled={isProcessing}
                                >
                                  {isProcessing &&
                                  updateBooking.variables?.status === "cancelled" ? (
                                    <RefreshCw className="mr-1 size-3 animate-spin" />
                                  ) : (
                                    <XCircle className="mr-1 size-3" />
                                  )}
                                  Reject
                                </Button>
                              </>
                            )}

                            {b.status === "confirmed" && (
                              <>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="h-7 text-[11px] px-2 border-green-500/30 text-green-500 hover:bg-green-500/10"
                                  onClick={() =>
                                    handleAction(b, "completed", "Mark this booking as completed?")
                                  }
                                  disabled={isProcessing}
                                >
                                  {isProcessing &&
                                  updateBooking.variables?.status === "completed" ? (
                                    <RefreshCw className="mr-1 size-3 animate-spin" />
                                  ) : (
                                    <Clock className="mr-1 size-3" />
                                  )}
                                  Complete
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  className="h-7 text-[11px] px-2 border-destructive/30 text-destructive hover:bg-destructive/10"
                                  onClick={() =>
                                    handleAction(
                                      b,
                                      "cancelled",
                                      "Are you sure you want to cancel this approved booking?",
                                    )
                                  }
                                  disabled={isProcessing}
                                  title="Cancel Booking"
                                >
                                  {isProcessing &&
                                  updateBooking.variables?.status === "cancelled" ? (
                                    <RefreshCw className="size-3 animate-spin" />
                                  ) : (
                                    <XCircle className="size-3" />
                                  )}
                                </Button>
                              </>
                            )}

                            {(b.status === "completed" ||
                              b.status === "cancelled" ||
                              b.status === "entry_only" ||
                              b.status === "expired") && (
                              <span className="text-xs text-muted-foreground italic">
                                No actions available
                              </span>
                            )}

                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 w-7 p-0 ml-auto text-destructive hover:bg-destructive/10 hover:text-destructive"
                              disabled={isProcessing || deleteBooking.isPending}
                              title="Delete Booking"
                              onClick={() =>
                                setDeleteBookingConfirm({
                                  id: b.id,
                                  memberName: b.profiles?.full_name || b.profiles?.email || "Unknown",
                                  dateLabel: `${format(new Date(b.start_time), "PPP p")}`,
                                  status: b.status,
                                })
                              }
                            >
                              <Trash2 className="size-3.5" />
                            </Button>
                          </div>
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
      </CardContent>

      <Dialog
        open={!!deleteBookingConfirm}
        onOpenChange={(open) => !open && setDeleteBookingConfirm(null)}
      >
        <DialogContent className="border-sidebar-border bg-card/95 backdrop-blur-xl">
          <DialogHeader>
            <DialogTitle className="text-destructive flex items-center gap-2">
              <Trash2 className="size-5" />
              Delete Booking Request
            </DialogTitle>
            <DialogDescription className="pt-2">
              Are you sure you want to permanently delete this booking request? An audit log entry
              will be preserved.
              <div className="mt-3 p-3 rounded-md bg-destructive/10 border border-destructive/20 text-sm text-foreground space-y-1">
                <p>
                  <span className="text-muted-foreground">Member:</span>{" "}
                  {deleteBookingConfirm?.memberName}
                </p>
                <p>
                  <span className="text-muted-foreground">Slot:</span>{" "}
                  {deleteBookingConfirm?.dateLabel}
                </p>
                <p>
                  <span className="text-muted-foreground">Status:</span>{" "}
                  <span className="uppercase font-semibold">{deleteBookingConfirm?.status}</span>
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setDeleteBookingConfirm(null)}
              disabled={deleteBooking.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deleteBooking.isPending}
              onClick={() => {
                if (deleteBookingConfirm) {
                  deleteBooking.mutate(deleteBookingConfirm.id);
                }
              }}
            >
              {deleteBooking.isPending ? "Deleting..." : "Delete Booking"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

function DatePickerPopover({
  value,
  onChange,
  placeholder = "Select date",
}: {
  value: Date | undefined;
  onChange: (d?: Date) => void;
  placeholder?: string;
}) {
  const [isOpen, setIsOpen] = useState(false);

  return (
    <Popover open={isOpen} onOpenChange={setIsOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          className={cn(
            "w-full justify-start text-left font-normal border-input bg-background hover:bg-accent hover:text-accent-foreground",
            !value && "text-muted-foreground",
          )}
        >
          <CalendarIcon className="mr-2 h-4 w-4" />
          {value ? format(value, "d MMMM yyyy") : <span>{placeholder}</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-0 border-border bg-card shadow-lg" align="start">
        <ShadcnCalendar
          mode="single"
          selected={value}
          onSelect={(d) => {
            onChange(d);
            setIsOpen(false);
          }}
          initialFocus
          className="rounded-md border border-border/10"
        />
      </PopoverContent>
    </Popover>
  );
}

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAuth } from "@/hooks/useAuth";

export * from "./UsersSection";

export function LockerStatusSection() {
  const {
    data: locker,
    isLoading,
    error,
  } = useQuery({
    queryKey: ["admin_locker_device"],
    queryFn: async () => {
      if (!supabase) throw new Error("No supabase");
      const { data, error } = await supabase
        .from("hardware_devices")
        .select("device_id, device_state, is_online, battery_level, battery_voltage, battery_updated_at, last_seen_at")
        .eq("device_id", "CROB_LOCKER_01")
        .maybeSingle();
      if (error) throw error;
      return data;
    },
    refetchInterval: 15000,
  });

  if (isLoading) {
    return (
      <Card className="panel fade-up">
        <CardContent className="flex h-32 items-center justify-center">
          <div className="animate-pulse">Loading locker data...</div>
        </CardContent>
      </Card>
    );
  }

  if (error || !locker) {
    return (
      <Card className="panel border-dashed fade-up">
        <CardContent className="flex flex-col items-center justify-center py-16 text-center">
          <div className="rounded-full bg-muted/20 p-4 mb-4">
            <Box className="size-8 text-muted-foreground" />
          </div>
          <h3 className="text-lg font-semibold">Locker data not available</h3>
          <p className="text-sm text-muted-foreground mt-2 max-w-md">
            Waiting for IoT synchronization from CROB_LOCKER_01.
          </p>
        </CardContent>
      </Card>
    );
  }

  const isLowBattery = locker.battery_level != null && locker.battery_level < 20;
  const batteryStatusText =
    locker.battery_level == null ? "Unknown" : isLowBattery ? "Low (< 20%)" : "Normal";
  const lastUpdated = locker.battery_updated_at || locker.last_seen_at;

  return (
    <Card className="panel max-w-md mx-auto fade-up">
      <CardHeader>
        <CardTitle>Locker Status</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex justify-between items-center border-b border-border/10 pb-2">
          <span className="text-sm text-muted-foreground">Locker State</span>
          <Badge variant="outline">{locker.device_state || "Unknown"}</Badge>
        </div>
        <div className="flex justify-between items-center border-b border-border/10 pb-2">
          <span className="text-sm text-muted-foreground">Battery Level</span>
          <span className={`font-semibold ${isLowBattery ? "text-destructive" : ""}`}>
            {locker.battery_level != null ? `${locker.battery_level}%` : "N/A"}
            {locker.battery_voltage != null ? ` (${Number(locker.battery_voltage).toFixed(2)}V)` : ""}
          </span>
        </div>
        <div className="flex justify-between items-center border-b border-border/10 pb-2">
          <span className="text-sm text-muted-foreground">Battery Status</span>
          <span className={isLowBattery ? "text-destructive font-medium" : ""}>
            {batteryStatusText}
          </span>
        </div>
        <div className="flex justify-between items-center border-b border-border/10 pb-2">
          <span className="text-sm text-muted-foreground">IoT Status</span>
          <Badge variant={locker.is_online ? "default" : "secondary"}>
            {locker.is_online ? "Online" : "Offline"}
          </Badge>
        </div>
        <div className="flex justify-between items-center text-xs text-muted-foreground pt-2">
          <span>Last Updated</span>
          <span>{lastUpdated ? format(new Date(lastUpdated), "PPpp") : "N/A"}</span>
        </div>
      </CardContent>
    </Card>
  );
}

export function KeyStatusSection() {
  const {
    data: keyData,
    isLoading,
    error,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ["admin_keys"],
    queryFn: async () => {
      if (!supabase) throw new Error("No supabase");
      const { data, error } = await supabase.from("keys").select("*").limit(1).single();
      if (error) throw error;
      return data;
    },
  });

  if (isLoading) {
    return (
      <Card className="panel fade-up">
        <CardContent className="flex h-32 items-center justify-center">
          <div className="animate-pulse">Loading key data...</div>
        </CardContent>
      </Card>
    );
  }

  if (error || !keyData) {
    return (
      <Card className="panel border-dashed fade-up">
        <CardContent className="flex flex-col items-center justify-center py-16 text-center">
          <div className="rounded-full bg-muted/20 p-4 mb-4">
            <Key className="size-8 text-muted-foreground" />
          </div>
          <h3 className="text-lg font-semibold">Key status not available</h3>
          <p className="text-sm text-muted-foreground mt-2 max-w-md">
            Key tracking data has not been added or integrated with the backend yet. The "keys"
            table with fields (key_id, status, assigned_locker, current_booking, last_updated) is
            required.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="panel max-w-md mx-auto fade-up">
      <CardHeader>
        <div className="flex items-center justify-between w-full">
          <CardTitle>Key Status</CardTitle>
          <Button
            variant="outline"
            size="icon"
            className="h-8 w-8"
            onClick={async () => {
              try {
                await refetch();
              } catch (e) {
                toast.error("Failed to refresh key status");
              }
            }}
            disabled={isRefetching}
            title="Refresh Key Status"
            aria-label="Refresh Key Status"
          >
            <RefreshCw className={cn("size-4", isRefetching && "animate-spin")} />
          </Button>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex justify-between items-center border-b border-border/10 pb-2">
          <span className="text-sm text-muted-foreground">Key Status</span>
          <Badge variant="outline">{keyData.status || "Unknown"}</Badge>
        </div>
        <div className="flex justify-between items-center border-b border-border/10 pb-2">
          <span className="text-sm text-muted-foreground">Key ID</span>
          <span className="font-semibold">{keyData.key_id || "N/A"}</span>
        </div>
        <div className="flex justify-between items-center border-b border-border/10 pb-2">
          <span className="text-sm text-muted-foreground">Assigned Locker</span>
          <span>{keyData.assigned_locker || "N/A"}</span>
        </div>
        <div className="flex justify-between items-center border-b border-border/10 pb-2">
          <span className="text-sm text-muted-foreground">Current Booking</span>
          <span>{keyData.current_booking || "None"}</span>
        </div>
        <div className="flex justify-between items-center text-xs text-muted-foreground pt-2">
          <span>Last Updated</span>
          <span>
            {keyData.last_updated ? format(new Date(keyData.last_updated), "PPpp") : "N/A"}
          </span>
        </div>
      </CardContent>
    </Card>
  );
}

export { LogsSection } from "./LogsSection";

export { DailyBookingsSection } from "./DailyBookingsSection";
