import { useQuery, useQueryClient } from "@tanstack/react-query";
import { addHours, format } from "date-fns";
import {
  ArrowRightLeft,
  Calendar,
  History,
  RefreshCw,
  Search,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { supabase } from "@/lib/supabase";

type HandoverRecord = {
  id: string;
  session_id: string;
  from_user_id: string;
  to_user_id: string;
  from_email: string | null;
  to_email: string | null;
  status: string;
  expires_at: string;
  completed_at: string | null;
  created_at: string;
  from_profile?: { full_name: string | null; email: string | null; role: string } | null;
  to_profile?: { full_name: string | null; email: string | null; role: string } | null;
  key_sessions?: {
    id: string;
    status: string;
    started_at: string;
    current_holder: string;
    bookings?: { start_time: string; duration_hours: number } | null;
  } | null;
};

type AuditHistoryRecord = {
  id: string;
  session_id: string;
  previous_holder_id: string;
  new_holder_id: string;
  previous_holder_email: string;
  new_holder_email: string;
  handover_request_id: string;
  handover_timestamp: string;
  previous_profile?: { full_name: string | null; role: string } | null;
  new_profile?: { full_name: string | null; role: string } | null;
};

function displayStatus(status: string): "Successful" | "Pending" | "Expired" | "Failed" {
  const s = (status || "").toUpperCase();
  if (s === "SUCCESSFUL" || s === "COMPLETED") return "Successful";
  if (s === "PENDING" || s === "PENDING_ACCEPTANCE") return "Pending";
  if (s === "EXPIRED") return "Expired";
  return "Failed";
}

function statusBadgeVariant(status: string): "default" | "secondary" | "destructive" | "outline" {
  const label = displayStatus(status);
  if (label === "Successful") return "default";
  if (label === "Pending") return "secondary";
  if (label === "Expired" || label === "Failed") return "destructive";
  return "outline";
}

export function HandoverHistorySection() {
  const queryClient = useQueryClient();
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [dateFilter, setDateFilter] = useState("");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  useEffect(() => {
    if (!supabase) return;
    const channel = supabase
      .channel("admin-handover-history-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "handovers" }, () => {
        queryClient.invalidateQueries({ queryKey: ["admin_key_handovers"] });
      })
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "key_handover_history" },
        () => {
          queryClient.invalidateQueries({ queryKey: ["admin_key_handovers"] });
          if (selectedSessionId) {
            queryClient.invalidateQueries({
              queryKey: ["admin_session_handover_history", selectedSessionId],
            });
          }
        },
      )
      .subscribe();

    return () => {
      supabase?.removeChannel(channel);
    };
  }, [queryClient, selectedSessionId]);

  const {
    data: handovers = [],
    isLoading,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ["admin_key_handovers"],
    queryFn: async () => {
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("handovers")
        .select(
          `
          id, session_id, from_user_id, to_user_id, from_email, to_email, status, expires_at, completed_at, created_at,
          from_profile:profiles!from_user_id(full_name, email, role),
          to_profile:profiles!to_user_id(full_name, email, role),
          key_sessions(
            id, status, started_at, current_holder,
            bookings(start_time, duration_hours)
          )
        `,
        )
        .order("created_at", { ascending: false })
        .limit(300);

      if (error) throw error;
      return (data || []) as unknown as HandoverRecord[];
    },
    refetchInterval: 15000,
  });

  const { data: sessionHistory = [], isLoading: loadingSessionHistory } = useQuery({
    queryKey: ["admin_session_handover_history", selectedSessionId],
    enabled: Boolean(selectedSessionId && supabase),
    queryFn: async () => {
      const { data, error } = await supabase!
        .from("key_handover_history")
        .select(
          `
          id, session_id, previous_holder_id, new_holder_id, previous_holder_email, new_holder_email, handover_request_id, handover_timestamp,
          previous_profile:profiles!previous_holder_id(full_name, role),
          new_profile:profiles!new_holder_id(full_name, role)
        `,
        )
        .eq("session_id", selectedSessionId!)
        .order("handover_timestamp", { ascending: true });

      if (error) throw error;
      return (data || []) as unknown as AuditHistoryRecord[];
    },
  });

  const filteredHandovers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return handovers.filter((h) => {
      const label = displayStatus(h.status);
      if (statusFilter !== "ALL" && label !== statusFilter) {
        return false;
      }

      if (dateFilter) {
        const refDate = format(new Date(h.completed_at || h.created_at), "yyyy-MM-dd");
        if (refDate !== dateFilter) return false;
      }

      if (q) {
        const fields = [
          h.id,
          h.from_profile?.full_name,
          h.from_profile?.email,
          h.from_email,
          h.to_profile?.full_name,
          h.to_profile?.email,
          h.to_email,
          h.session_id,
        ]
          .filter(Boolean)
          .map((s) => String(s).toLowerCase());

        if (!fields.some((f) => f.includes(q))) {
          return false;
        }
      }

      return true;
    });
  }, [handovers, searchQuery, statusFilter, dateFilter]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold font-display tracking-tight flex items-center gap-2">
            <ArrowRightLeft className="size-6 text-primary" />
            Handover History
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Read-only real-time audit log of all key session handovers.
          </p>
        </div>

        <Button variant="outline" size="sm" onClick={() => refetch()} disabled={isRefetching}>
          <RefreshCw className={`size-4 mr-2 ${isRefetching ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {/* Filters */}
      <Card className="panel">
        <CardContent className="p-4">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div className="relative md:col-span-2">
              <Search className="size-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
              <Input
                placeholder="Search by sender name, receiver name, or email..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9"
              />
            </div>

            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger>
                <SelectValue placeholder="Filter by status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="ALL">All Statuses</SelectItem>
                <SelectItem value="Successful">Successful</SelectItem>
                <SelectItem value="Pending">Pending</SelectItem>
                <SelectItem value="Expired">Expired</SelectItem>
                <SelectItem value="Failed">Failed</SelectItem>
              </SelectContent>
            </Select>

            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Calendar className="size-4 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <Input
                  type="date"
                  value={dateFilter}
                  onChange={(e) => setDateFilter(e.target.value)}
                  className="pl-9"
                />
              </div>
              {dateFilter && (
                <Button variant="ghost" size="sm" onClick={() => setDateFilter("")}>
                  Clear
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Handover Table */}
      <Card className="panel">
        <CardHeader className="pb-3">
          <CardTitle className="text-base">All Handover Records</CardTitle>
          <CardDescription>
            Showing {filteredHandovers.length} of {handovers.length} handover record(s)
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="py-10 text-center text-muted-foreground">Loading handover history...</div>
          ) : filteredHandovers.length === 0 ? (
            <div className="py-12 text-center text-muted-foreground space-y-2">
              <ArrowRightLeft className="size-8 mx-auto opacity-40" />
              <div className="font-medium text-foreground">No handover records found</div>
              <p className="text-xs">
                {handovers.length === 0
                  ? "Key handover transfers will appear here once members hand over an active key session."
                  : "Try adjusting your search query, status, or date filter."}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Handover ID</TableHead>
                    <TableHead>From</TableHead>
                    <TableHead>From Email</TableHead>
                    <TableHead>To</TableHead>
                    <TableHead>To Email</TableHead>
                    <TableHead>Session ID</TableHead>
                    <TableHead>Original Session Start</TableHead>
                    <TableHead>Original Session End</TableHead>
                    <TableHead>Handover Time</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Trail</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredHandovers.map((h) => {
                    const fromName = h.from_profile?.full_name || "Unknown";
                    const fromEmail = h.from_profile?.email || h.from_email || "—";
                    const toName = h.to_profile?.full_name || "Unknown";
                    const toEmail = h.to_profile?.email || h.to_email || "—";

                    const ks = Array.isArray(h.key_sessions)
                      ? h.key_sessions[0]
                      : h.key_sessions;
                    const booking = ks?.bookings
                      ? Array.isArray(ks.bookings)
                        ? ks.bookings[0]
                        : ks.bookings
                      : null;

                    const origStart = booking?.start_time
                      ? new Date(booking.start_time)
                      : ks?.started_at
                        ? new Date(ks.started_at)
                        : null;
                    const origEnd =
                      booking?.start_time && booking?.duration_hours
                        ? addHours(new Date(booking.start_time), booking.duration_hours)
                        : null;

                    const handoverTime = h.completed_at || h.created_at;
                    const statusLabel = displayStatus(h.status);

                    return (
                      <TableRow key={h.id}>
                        <TableCell>
                          <code className="text-xs bg-muted px-1.5 py-0.5 rounded" title={h.id}>
                            {h.id.slice(0, 8)}…
                          </code>
                        </TableCell>
                        <TableCell className="font-medium text-sm whitespace-nowrap">
                          {fromName}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                          {fromEmail}
                        </TableCell>
                        <TableCell className="font-medium text-sm whitespace-nowrap">
                          {toName}
                        </TableCell>
                        <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                          {toEmail}
                        </TableCell>
                        <TableCell>
                          <code
                            className="text-xs bg-muted px-1.5 py-0.5 rounded"
                            title={h.session_id}
                          >
                            {h.session_id.slice(0, 8)}…
                          </code>
                        </TableCell>
                        <TableCell className="text-xs whitespace-nowrap">
                          {origStart ? format(origStart, "d MMM yyyy, h:mm a") : "—"}
                        </TableCell>
                        <TableCell className="text-xs whitespace-nowrap">
                          {origEnd ? format(origEnd, "d MMM yyyy, h:mm a") : "—"}
                        </TableCell>
                        <TableCell className="text-xs whitespace-nowrap">
                          {format(new Date(handoverTime), "d MMM yyyy, h:mm a")}
                        </TableCell>
                        <TableCell>
                          <Badge variant={statusBadgeVariant(h.status)}>{statusLabel}</Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setSelectedSessionId(h.session_id)}
                          >
                            <History className="size-4 mr-1" />
                            View
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Complete Session Handover History Modal */}
      <Dialog
        open={Boolean(selectedSessionId)}
        onOpenChange={(open) => !open && setSelectedSessionId(null)}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <History className="size-5 text-primary" />
              Session Handover Audit Trail
            </DialogTitle>
            <DialogDescription>
              Complete immutable transfer history for session{" "}
              <code className="text-xs bg-muted px-1.5 py-0.5 rounded">{selectedSessionId}</code>
            </DialogDescription>
          </DialogHeader>

          {loadingSessionHistory ? (
            <div className="py-8 text-center text-muted-foreground">Loading session trail...</div>
          ) : sessionHistory.length === 0 ? (
            <div className="py-8 text-center text-muted-foreground">
              No completed handovers recorded for this session yet.
            </div>
          ) : (
            <div className="space-y-3 max-h-[60vh] overflow-y-auto pr-1">
              {sessionHistory.map((item, idx) => (
                <div
                  key={item.id}
                  className="p-3 rounded-lg border bg-card/60 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="space-y-1">
                    <div className="text-xs font-semibold text-primary">Transfer #{idx + 1}</div>
                    <div className="text-sm">
                      <strong>
                        {item.previous_profile?.full_name || item.previous_holder_email}
                      </strong>{" "}
                      <span className="text-muted-foreground">({item.previous_holder_email})</span>
                      {" → "}
                      <strong>{item.new_profile?.full_name || item.new_holder_email}</strong>{" "}
                      <span className="text-muted-foreground">({item.new_holder_email})</span>
                    </div>
                  </div>
                  <div className="text-xs text-muted-foreground whitespace-nowrap">
                    {format(new Date(item.handover_timestamp), "d MMM yyyy, h:mm:ss a")}
                  </div>
                </div>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
