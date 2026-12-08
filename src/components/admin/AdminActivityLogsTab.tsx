import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import {
  ChevronDown,
  ChevronUp,
  FileSpreadsheet,
  FileText,
  RefreshCw,
  Search,
  ShieldAlert,
} from "lucide-react";
import * as XLSX from "xlsx";
import { toast } from "sonner";

import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/lib/supabase";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export type AdminActivityLogRecord = {
  id: string;
  admin_id: string | null;
  admin_name: string | null;
  admin_email: string | null;
  admin_role: string;
  action_category: string;
  action_type: string;
  target_user_id: string | null;
  target_name: string | null;
  target_email: string | null;
  target_record_id: string | null;
  previous_value: string | null;
  new_value: string | null;
  status: "success" | "failed";
  details: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
};

function formatKolkataDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  }).format(d);
}

const CATEGORY_LABELS: Record<string, string> = {
  fingerprint: "Fingerprint",
  member: "Member",
  execom: "Execom",
  admin: "Admin",
  key: "Key",
  booking: "Booking",
  system: "System",
};

export function AdminActivityLogsTab() {
  const { role } = useAuth();
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [exporting, setExporting] = useState(false);

  const {
    data: logs = [],
    isLoading,
    isRefetching,
    refetch,
  } = useQuery({
    queryKey: ["admin_activity_logs"],
    enabled: role === "admin",
    staleTime: 60 * 1000,
    queryFn: async (): Promise<AdminActivityLogRecord[]> => {
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("admin_activity_logs")
        .select("*")
        .order("created_at", { ascending: false })
        .limit(300);
      if (error) throw error;
      return (data ?? []) as AdminActivityLogRecord[];
    },
  });

  const filteredLogs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((log) => {
      if (categoryFilter !== "all" && log.action_category !== categoryFilter) {
        return false;
      }
      if (statusFilter !== "all" && log.status !== statusFilter) {
        return false;
      }
      if (dateFrom) {
        const logDate = new Date(log.created_at).toISOString().slice(0, 10);
        if (logDate < dateFrom) return false;
      }
      if (dateTo) {
        const logDate = new Date(log.created_at).toISOString().slice(0, 10);
        if (logDate > dateTo) return false;
      }
      if (q) {
        const haystack = [
          log.admin_name,
          log.admin_email,
          log.action_type,
          log.action_category,
          log.target_name,
          log.target_email,
          log.previous_value,
          log.new_value,
          log.details,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [logs, search, categoryFilter, statusFilter, dateFrom, dateTo]);

  if (role !== "admin") {
    return (
      <div className="flex items-center gap-3 py-8 text-destructive">
        <ShieldAlert className="size-5 shrink-0" />
        <span className="text-sm font-medium">
          Access Denied: Admin Activity Logs are restricted to Administrators only.
        </span>
      </div>
    );
  }

  function toggleExpand(id: string) {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  function exportLogs(formatType: "excel" | "csv") {
    if (filteredLogs.length === 0) {
      toast.info("No admin activity logs to export.");
      return;
    }
    setExporting(true);
    try {
      const rows = filteredLogs.map((log) => ({
        Timestamp: formatKolkataDateTime(log.created_at),
        "Admin Name": log.admin_name || "Admin",
        "Admin Email": log.admin_email || "",
        "Admin Role": log.admin_role,
        Category: CATEGORY_LABELS[log.action_category] || log.action_category,
        Action: log.action_type,
        "Target Name": log.target_name || "",
        "Target Email": log.target_email || "",
        "Previous Value": log.previous_value || "",
        "New Value": log.new_value || "",
        Status: log.status.toUpperCase(),
        Details: log.details || "",
      }));
      const worksheet = XLSX.utils.json_to_sheet(rows);
      const filename = `admin_activity_logs_${format(new Date(), "yyyy-MM-dd")}.${formatType === "excel" ? "xlsx" : "csv"}`;
      if (formatType === "excel") {
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, "Admin Activity Logs");
        const buf = XLSX.write(workbook, { bookType: "xlsx", type: "array" });
        const blob = new Blob([buf], {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(url);
      } else {
        const csv = XLSX.utils.sheet_to_csv(worksheet);
        const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        URL.revokeObjectURL(url);
      }
      toast.success(`Exported ${filteredLogs.length} admin log(s).`);
    } catch (e: any) {
      toast.error(e?.message || "Export failed");
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="space-y-4 pt-4">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
        <div>
          <h3 className="font-semibold text-lg text-foreground/90">Admin Activity Logs</h3>
          <p className="text-xs text-muted-foreground">
            Dedicated audit trail for all administrative actions ({filteredLogs.length} entries).
          </p>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <Button
            variant="outline"
            size="sm"
            onClick={() => exportLogs("excel")}
            disabled={exporting}
          >
            <FileSpreadsheet className="size-4 mr-2" /> Excel (.xlsx)
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => exportLogs("csv")}
            disabled={exporting}
          >
            <FileText className="size-4 mr-2" /> CSV
          </Button>
          <Button
            variant="outline"
            size="icon"
            onClick={() => refetch()}
            disabled={isRefetching}
            className="size-9"
            title="Refresh Admin Activity Logs"
          >
            <RefreshCw className={cn("size-4", isRefetching && "animate-spin")} />
          </Button>
        </div>
      </div>

      {/* Filters */}
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
        <div className="relative lg:col-span-2">
          <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
          <Input
            placeholder="Search admin, target, action, or details..."
            className="pl-8 h-9 text-sm"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Select value={categoryFilter} onValueChange={setCategoryFilter}>
          <SelectTrigger className="h-9 text-xs">
            <SelectValue placeholder="Category" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Categories</SelectItem>
            <SelectItem value="fingerprint">Fingerprint</SelectItem>
            <SelectItem value="member">Member</SelectItem>
            <SelectItem value="execom">Execom</SelectItem>
            <SelectItem value="admin">Admin</SelectItem>
            <SelectItem value="key">Key</SelectItem>
            <SelectItem value="booking">Booking</SelectItem>
            <SelectItem value="system">System</SelectItem>
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="h-9 text-xs">
            <SelectValue placeholder="Status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All Statuses</SelectItem>
            <SelectItem value="success">Success</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
          </SelectContent>
        </Select>
        <div className="flex gap-1.5">
          <Input
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            className="h-9 text-xs"
            title="From date"
          />
          <Input
            type="date"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            className="h-9 text-xs"
            title="To date"
          />
        </div>
      </div>

      {/* Log List */}
      <div className="space-y-3 overflow-x-auto">
        {isLoading ? (
          <div className="text-center text-muted-foreground animate-pulse py-8">
            Loading admin activity logs...
          </div>
        ) : filteredLogs.length === 0 ? (
          <div className="text-center text-muted-foreground py-8 border border-dashed border-border/40 rounded-lg">
            No admin activity logs match your filters.
          </div>
        ) : (
          filteredLogs.map((log) => {
            const isExpanded = Boolean(expandedIds[log.id]);
            const isFailed = log.status === "failed";
            return (
              <div
                key={log.id}
                className="bg-card/30 border border-border/30 rounded-lg p-4 min-w-[640px] hover:border-border/60 transition-colors"
              >
                <div className="grid grid-cols-5 gap-3 items-start">
                  <div>
                    <div className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">
                      Admin
                    </div>
                    <div className="text-sm font-medium">{log.admin_name || "Admin"}</div>
                    <div className="text-xs text-muted-foreground truncate">
                      {log.admin_email || "—"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">
                      Activity
                    </div>
                    <div className="text-sm font-semibold">{log.action_type}</div>
                    <Badge variant="outline" className="mt-1 text-[10px] uppercase">
                      {CATEGORY_LABELS[log.action_category] || log.action_category}
                    </Badge>
                  </div>
                  <div>
                    <div className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">
                      Target / Change
                    </div>
                    <div className="text-sm">
                      {log.target_name || log.target_email || log.target_record_id || "—"}
                    </div>
                    {(log.previous_value || log.new_value) && (
                      <div className="text-xs font-mono text-muted-foreground mt-0.5">
                        {log.previous_value ? `${log.previous_value} → ` : ""}
                        {log.new_value || ""}
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">
                      Status
                    </div>
                    <Badge
                      variant="outline"
                      className={
                        isFailed
                          ? "bg-destructive/10 text-destructive border-destructive/30"
                          : "bg-emerald-500/10 text-emerald-500 border-emerald-500/30"
                      }
                    >
                      {isFailed ? "Failed" : "Success"}
                    </Badge>
                  </div>
                  <div className="text-right flex flex-col items-end gap-1.5">
                    <div className="text-[11px] text-muted-foreground uppercase tracking-wider">
                      Timestamp
                    </div>
                    <div className="text-xs font-medium whitespace-nowrap">
                      {formatKolkataDateTime(log.created_at)}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-2 text-xs text-muted-foreground"
                      onClick={() => toggleExpand(log.id)}
                    >
                      {isExpanded ? (
                        <>
                          Hide <ChevronUp className="ml-1 size-3" />
                        </>
                      ) : (
                        <>
                          Details <ChevronDown className="ml-1 size-3" />
                        </>
                      )}
                    </Button>
                  </div>
                </div>
                {isExpanded && (
                  <div className="mt-3 pt-3 border-t border-border/30 text-xs text-muted-foreground space-y-1 bg-muted/20 p-3 rounded-md">
                    <div>
                      <span className="font-semibold text-foreground">Details:</span>{" "}
                      {log.details || "No additional details."}
                    </div>
                    {log.target_email && (
                      <div>
                        <span className="font-semibold text-foreground">Target Email:</span>{" "}
                        {log.target_email}
                      </div>
                    )}
                    {log.target_record_id && (
                      <div>
                        <span className="font-semibold text-foreground">Record ID:</span>{" "}
                        <span className="font-mono">{log.target_record_id}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
