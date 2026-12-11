import { useQuery } from "@tanstack/react-query";
import { addHours, format } from "date-fns";
import {
  ArrowRightLeft,
  Calendar,
  History,
  RefreshCw,
  Search,
  ShieldCheck,
  User,
} from "lucide-react";
import { useMemo, useState } from "react";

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
    current_holder: string;
    holder?: { full_name: string | null; email: string | null; role: string } | null;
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

function normalizeStatus(status: string) {
  const s = (status || "").toUpperCase();
  if (s === "PENDING_ACCEPTANCE") return "PENDING";
  return s;
}

function statusBadgeVariant(status: string): "default" | "secondary" | "destructive" | "outline" {
  const s = normalizeStatus(status);
  if (s === "COMPLETED") return "default";
  if (s === "PENDING") return "secondary";
  if (s === "EXPIRED" || s === "REJECTED" || s === "CANCELLED") return "destructive";
  return "outline";
}

export function HandoverHistorySection() {
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [dateFilter, setDateFilter] = useState("");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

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
            id, status, current_holder,
            holder:profiles!current_holder(full_name, email, role),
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
      const normStatus = normalizeStatus(h.status);
      if (statusFilter !== "ALL" && normStatus !== statusFilter) {
        return false;
      }

      if (dateFilter) {
        const initiatedDate = format(new Date(h.created_at), "yyyy-MM-dd");
        if (initiatedDate !== dateFilter) return false;
      }

      if (q) {
        const fields = [
          h.from_profile?.full_name,
          h.from_profile?.email,
          h.from_email,
          h.to_profile?.full_name,
          h.to_profile?.email,
          h.to_email,
          h.key_sessions?.holder?.full_name,
          h.key_sessions?.holder?.email,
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
            Key Handover History
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Read-only audit log of user-to-user key handovers. Handovers complete automatically upon
            recipient OTP verification.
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
                placeholder="Search by user name, email, or session ID..."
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
                <SelectItem value="PENDING">PENDING</SelectItem>
                <SelectItem value="COMPLETED">COMPLETED</SelectItem>
                <SelectItem value="EXPIRED">EXPIRED</SelectItem>
                <SelectItem value="REJECTED">REJECTED</SelectItem>
                <SelectItem value="CANCELLED">CANCELLED</SelectItem>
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
          <CardTitle className="text-base">Handover Requests &amp; Transfers</CardTitle>
          <CardDescription>
            Showing {filteredHandovers.length} of {handovers.length} handover record(s)
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="py-10 text-center text-muted-foreground">Loading handover history...</div>
          ) : filteredHandovers.length === 0 ? (
            <div className="py-10 text-center text-muted-foreground">
              No key handover records match your filters.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Previous Key Holder</TableHead>
                    <TableHead>Target / Current Key Holder</TableHead>
                    <TableHead>Initiated</TableHead>
                    <TableHead>Completed</TableHead>
                    <TableHead>Session ID</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Authorized End Time</TableHead>
                    <TableHead>EXE-COM Holder</TableHead>
                    <TableHead className="text-right">History</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredHandovers.map((h) => {
                    const prevName = h.from_profile?.full_name || "Unknown";
                    const prevEmail = h.from_profile?.email || h.from_email || "—";

                    const currentSessionHolder = h.key_sessions?.holder;
                    const displayHolder =
                      normalizeStatus(h.status) === "COMPLETED" && currentSessionHolder
                        ? currentSessionHolder
                        : h.to_profile;
                    const currName = displayHolder?.full_name || "Unknown";
                    const currEmail = displayHolder?.email || h.to_email || "—";
                    const isExecom = displayHolder?.role === "execom";

                    const booking = h.key_sessions?.bookings;
                    const authEndTime = booking
                      ? addHours(new Date(booking.start_time), booking.duration_hours)
                      : null;

                    return (
                      <TableRow key={h.id}>
                        <TableCell>
                          <div className="font-medium text-sm">{prevName}</div>
                          <div className="text-xs text-muted-foreground">{prevEmail}</div>
                        </TableCell>
                        <TableCell>
                          <div className="font-medium text-sm">{currName}</div>
                          <div className="text-xs text-muted-foreground">{currEmail}</div>
                        </TableCell>
                        <TableCell className="text-xs whitespace-nowrap">
                          {format(new Date(h.created_at), "d MMM yyyy, h:mm a")}
                        </TableCell>
                        <TableCell className="text-xs whitespace-nowrap">
                          {h.completed_at
                            ? format(new Date(h.completed_at), "d MMM yyyy, h:mm a")
                            : "—"}
                        </TableCell>
                        <TableCell>
                          <code className="text-xs bg-muted px-1.5 py-0.5 rounded">
                            {h.session_id.slice(0, 8)}…
                          </code>
                        </TableCell>
                        <TableCell>
                          <Badge variant={statusBadgeVariant(h.status)}>
                            {normalizeStatus(h.status)}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs whitespace-nowrap">
                          {isExecom ? (
                            <span className="text-muted-foreground italic">
                              No auto-expiry (EXE-COM)
                            </span>
                          ) : authEndTime ? (
                            format(authEndTime, "d MMM yyyy, h:mm a")
                          ) : (
                            "—"
                          )}
                        </TableCell>
                        <TableCell>
                          {isExecom ? (
                            <Badge variant="outline" className="border-primary/40 text-primary gap-1">
                              <ShieldCheck className="size-3" />
                              EXE-COM
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="text-muted-foreground gap-1">
                              <User className="size-3" />
                              Member
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setSelectedSessionId(h.session_id)}
                          >
                            <History className="size-4 mr-1" />
                            Session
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
