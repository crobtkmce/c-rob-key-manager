import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { format, addHours } from "date-fns";
import { RefreshCw, FileSpreadsheet, FileText } from "lucide-react";
import * as XLSX from "xlsx";
import { toast } from "sonner";

import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/lib/supabase";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AdminActivityLogsTab } from "@/components/admin/AdminActivityLogsTab";

function formatBookingTime(startTime?: string, durationHours?: number) {
  if (!startTime) return "—";
  try {
    const start = new Date(startTime);
    let timeStr = format(start, "d MMMM yyyy, h:mm a");
    if (durationHours) {
      const end = addHours(start, durationHours);
      timeStr += ` – ${format(end, "h:mm a")}`;
    }
    return timeStr;
  } catch (e) {
    return startTime;
  }
}

function deriveStatus(action: string, bookingStatus?: string) {
  if (bookingStatus) {
    const s = bookingStatus.toLowerCase();
    if (s === "cancelled" || s === "rejected" || s === "expired") return "Failed / Rejected";
    if (s === "confirmed") return "Approved";
    return bookingStatus.charAt(0).toUpperCase() + bookingStatus.slice(1);
  }
  const lower = action.toLowerCase();
  if (lower.includes("fail") || lower.includes("reject") || lower.includes("cancel") || lower.includes("denied")) {
    return "Failed / Rejected";
  }
  return "Success";
}

function isNegativeStatus(statusLabel: string): boolean {
  const lower = statusLabel.toLowerCase();
  return lower.includes("fail") || lower.includes("reject") || lower.includes("cancel");
}

function formatLogTimestamp(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(d);
}

export function LogsSection({ defaultTab = "audit" }: { defaultTab?: string } = {}) {
  const { role } = useAuth();
  const [activeTab, setActiveTab] = useState(
    defaultTab === "admin_activity" && role !== "admin" ? "audit" : defaultTab,
  );
  const [exporting, setExporting] = useState(false);

  // Queries
  const {
    data: auditLogs,
    isLoading: isLoadingAudit,
    refetch: refetchAudit,
    isRefetching: isRefetchingAudit,
  } = useQuery({
    queryKey: ["admin_audit_logs"],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("audit_logs")
        .select(
          `
          *,
          profiles(email, full_name, role),
          bookings(
            *,
            profiles(email, full_name)
          )
        `,
        )
        .order("created_at", { ascending: false })
        .limit(150);
      if (error) throw error;
      // Exclude administrative actions from Member Logs
      return (data || []).filter((log: any) => {
        const act = String(log.action || "").toLowerCase();
        const isLegacyAdminAction =
          act.startsWith("role changed") ||
          act.startsWith("user added:") ||
          act.startsWith("user deleted:") ||
          act.startsWith("user role updated:") ||
          act.startsWith("booking deleted:") ||
          act.startsWith("admin emailed") ||
          act.startsWith("fingerprint_");
        if (isLegacyAdminAction) return false;
        if (log.profiles?.role === "admin" && !log.booking_id) return false;
        return true;
      });
    },
  });

  const {
    data: attendanceLogs,
    isLoading: isLoadingAttendance,
    refetch: refetchAttendance,
    isRefetching: isRefetchingAttendance,
  } = useQuery({
    queryKey: ["execom_attendance_logs"],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("execom_attendance_logs")
        .select("*, profiles(email, full_name)")
        .order("scanned_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      return data;
    },
    enabled: activeTab === "attendance" || role === "admin",
  });

  const {
    data: keyAccessLogs,
    isLoading: isLoadingKeyAccess,
    refetch: refetchKeyAccess,
    isRefetching: isRefetchingKeyAccess,
  } = useQuery({
    queryKey: ["execom_key_access_logs"],
    staleTime: 5 * 60 * 1000,
    queryFn: async () => {
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("execom_key_access_logs")
        .select("*, profiles(email, full_name)")
        .order("scanned_at", { ascending: false })
        .limit(100);
      if (error) throw error;
      return data;
    },
    enabled: activeTab === "key_access" || role === "admin",
  });

  const doExport = async (
    type: "audit" | "attendance" | "key_access",
    formatType: "excel" | "csv",
  ) => {
    try {
      setExporting(true);

      let data;
      let rows: any[] = [];
      let filename = "";

      if (type === "audit") {
        const { data: auditData, error } = await supabase!
          .from("audit_logs")
          .select(
            `
            *,
            profiles(email, full_name, role),
            bookings(
              *,
              profiles(email, full_name)
            )
          `,
          )
          .order("created_at", { ascending: false })
          .limit(1000);
        if (error) throw error;
        data = auditData;

        rows = data.map((log: any) => {
          const b = log.bookings || {};
          const p = log.profiles || {}; // Admin
          const applicant = b.profiles || {}; // Applicant

          return {
            Applicant: applicant.full_name || "Unknown",
            "Applicant Email": applicant.email || b.user_id || "",
            Action: log.action,
            Status: deriveStatus(log.action, b.status),
            "Booking Time": formatBookingTime(b.start_time, b.duration_hours),
            "Booking Type": b.booking_type || "",
            Duration: b.duration_hours || "",
            Purpose: b.purpose || "",
            "Team Size": b.team_size || "",
            Admin: p.full_name || "System",
            "Admin Email": p.email || log.user_id,
            "Booking ID": log.booking_id || "",
            "Key ID": "",
            "Locker ID": "",
            "Access Status": "",
            "Event ID": log.id || "",
          };
        });
        filename = `audit_logs_${format(new Date(), "yyyy-MM-dd")}.${formatType === "excel" ? "xlsx" : "csv"}`;
      } else if (type === "attendance") {
        const { data: attData, error } = await supabase!
          .from("execom_attendance_logs")
          .select("*, profiles(email, full_name, role)")
          .order("scanned_at", { ascending: false })
          .limit(1000);
        if (error) throw error;
        data = attData;

        rows = data.map((log: any) => ({
          "Log ID": log.id,
          Name: log.profiles?.full_name || "",
          Email: log.profiles?.email || "",
          "User ID": log.user_id,
          Role: log.profiles?.role || "",
          "Attendance Date": log.scanned_at ? format(new Date(log.scanned_at), "yyyy-MM-dd") : "",
          "Login Time": log.scanned_at ? format(new Date(log.scanned_at), "HH:mm:ss") : "",
          Status: log.status,
          "Access Method": log.access_method,
          "Device ID": log.device_id || "",
          "Event ID": log.metadata?.idempotency_key || "",
          "Created At": log.scanned_at ? format(new Date(log.scanned_at), "PPP, p") : "",
          "Updated At": "",
        }));
        filename = `execom_attendance_logs_${format(new Date(), "yyyy-MM-dd")}.${formatType === "excel" ? "xlsx" : "csv"}`;
      } else if (type === "key_access") {
        const { data: keyData, error } = await supabase!
          .from("execom_key_access_logs")
          .select("*, profiles(email, full_name, role)")
          .order("scanned_at", { ascending: false })
          .limit(1000);
        if (error) throw error;
        data = keyData;

        rows = data.map((log: any) => ({
          "Log ID": log.id,
          Name: log.profiles?.full_name || "",
          Email: log.profiles?.email || "",
          "User ID": log.user_id,
          Role: log.profiles?.role || "",
          "Booking ID": log.booking_id || "",
          "Key ID": log.key_id || "",
          "Locker ID": log.locker_id || "",
          "Access Date": log.scanned_at ? format(new Date(log.scanned_at), "yyyy-MM-dd") : "",
          "Access Time": log.scanned_at ? format(new Date(log.scanned_at), "HH:mm:ss") : "",
          "Access Method": log.access_method,
          "Access Status": log.status,
          "Access Result": log.action,
          Authorization: log.status === "success" ? "Authorized" : "Denied",
          "Device ID": log.device_id || "",
          "Event ID": log.metadata?.idempotency_key || "",
          "Created At": log.scanned_at ? format(new Date(log.scanned_at), "PPP, p") : "",
          "Updated At": "",
        }));
        filename = `execom_key_access_logs_${format(new Date(), "yyyy-MM-dd")}.${formatType === "excel" ? "xlsx" : "csv"}`;
      }

      if (!data || data.length === 0) {
        toast.info("No member logs found to export.");
        return;
      }

      const worksheet = XLSX.utils.json_to_sheet(rows);

      if (formatType === "excel") {
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, "Member Logs");
        const excelBuffer = XLSX.write(workbook, { bookType: "xlsx", type: "array" });
        const blob = new Blob([excelBuffer], {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.setAttribute("href", url);
        link.setAttribute("download", filename);
        link.style.visibility = "hidden";
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } else {
        const csvOutput = XLSX.utils.sheet_to_csv(worksheet);
        const blob = new Blob([csvOutput], { type: "text/csv;charset=utf-8;" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.setAttribute("href", url);
        link.setAttribute("download", filename);
        link.style.visibility = "hidden";
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      }

      toast.success(`${formatType === "excel" ? "Excel file" : "CSV file"} exported successfully`);
    } catch (e: any) {
      toast.error(e.message || "Export failed");
    } finally {
      setExporting(false);
    }
  };

  return (
    <Card className="panel fade-up">
      <CardHeader className="flex flex-col gap-4 pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle>Member Logs</CardTitle>
          <CardDescription>System actions and events.</CardDescription>
        </div>
      </CardHeader>
      <CardContent>
        <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
          <TabsList
            className={cn(
              "grid w-full grid-cols-1 gap-2 h-auto bg-card border border-border/30 p-1",
              role === "admin" ? "md:grid-cols-4" : "md:grid-cols-3",
            )}
          >
            <TabsTrigger
              value="audit"
              className="py-2 data-[state=active]:bg-primary/20 data-[state=active]:text-primary"
            >
              Member Logs
            </TabsTrigger>
            <TabsTrigger
              value="attendance"
              className="py-2 data-[state=active]:bg-primary/20 data-[state=active]:text-primary"
            >
              ExeCom Attendance Logs
            </TabsTrigger>
            <TabsTrigger
              value="key_access"
              className="py-2 data-[state=active]:bg-primary/20 data-[state=active]:text-primary"
            >
              ExeCom Key Access Logs
            </TabsTrigger>
            {role === "admin" && (
              <TabsTrigger
                value="admin_activity"
                className="py-2 data-[state=active]:bg-primary/20 data-[state=active]:text-primary"
              >
                Admin Activity Logs
              </TabsTrigger>
            )}
          </TabsList>

          {/* MEMBER LOGS TAB */}
          <TabsContent value="audit" className="space-y-4 pt-4">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-4">
              <h3 className="font-semibold text-lg text-foreground/90">Member Logs</h3>
              <div className="flex flex-wrap gap-2 items-center">
                {role === "admin" && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => doExport("audit", "excel")}
                      disabled={exporting}
                    >
                      <FileSpreadsheet className="size-4 mr-2" /> Excel (.xlsx)
                    </Button>
                    <div className="flex flex-col">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => doExport("audit", "csv")}
                        disabled={exporting}
                      >
                        <FileText className="size-4 mr-2" /> Google Sheets CSV
                      </Button>
                      <span className="text-[10px] text-muted-foreground mt-1 text-center">
                        Import into Google Sheets
                      </span>
                    </div>
                  </>
                )}
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => refetchAudit()}
                  disabled={isRefetchingAudit}
                  className="size-9 ml-auto sm:ml-0"
                >
                  <RefreshCw className={cn("size-4", isRefetchingAudit && "animate-spin")} />
                </Button>
              </div>
            </div>

            <div className="space-y-3 overflow-x-auto">
              {isLoadingAudit ? (
                <div className="text-center text-muted-foreground animate-pulse py-8">
                  Loading member logs...
                </div>
              ) : auditLogs?.length === 0 ? (
                <div className="text-center text-muted-foreground py-8">No member logs found</div>
              ) : (
                auditLogs?.map((log: any) => {
                  const b = log.bookings || null;
                  const applicant = b?.profiles || null;
                  const actor = log.profiles || null;
                  const displayName =
                    applicant?.full_name ||
                    applicant?.email ||
                    b?.member_name ||
                    b?.member_email ||
                    actor?.full_name ||
                    actor?.email ||
                    "System";
                  const displayRole = applicant ? "member" : actor?.role || "system";
                  const statusLabel = deriveStatus(log.action, b?.status);
                  const isFailed = isNegativeStatus(statusLabel);

                  return (
                    <div
                      key={log.id}
                      className="bg-card/30 border border-border/30 rounded-lg p-4 min-w-[600px] hover:border-border/60 transition-colors"
                    >
                      <div className="grid grid-cols-4 gap-4 items-start">
                        <div>
                          <div className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">
                            Member / Actor
                          </div>
                          <div className="text-sm font-medium">{displayName}</div>
                          <span className="inline-block mt-1 text-[10px] uppercase font-semibold tracking-wider px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                            {displayRole}
                          </span>
                        </div>
                        <div>
                          <div className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">
                            Activity
                          </div>
                          <div className="text-sm font-medium text-foreground/90">{log.action}</div>
                          {b?.start_time && (
                            <div className="text-xs text-muted-foreground mt-1">
                              Slot: {formatBookingTime(b.start_time, b.duration_hours)}
                            </div>
                          )}
                        </div>
                        <div>
                          <div className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">
                            Outcome
                          </div>
                          <span
                            className={cn(
                              "inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold border",
                              isFailed
                                ? "bg-destructive/10 text-destructive border-destructive/30"
                                : "bg-emerald-500/10 text-emerald-500 border-emerald-500/30",
                            )}
                          >
                            {statusLabel}
                          </span>
                        </div>
                        <div className="text-right">
                          <div className="text-[11px] text-muted-foreground uppercase tracking-wider mb-1">
                            Timestamp
                          </div>
                          <div className="text-xs font-medium whitespace-nowrap text-foreground/80">
                            {formatLogTimestamp(log.created_at)}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </TabsContent>

          {/* ATTENDANCE LOGS TAB */}
          <TabsContent value="attendance" className="space-y-4 pt-4">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-4">
              <h3 className="font-semibold text-lg text-foreground/90">ExeCom Attendance Logs</h3>
              <div className="flex flex-wrap gap-2 items-center">
                {role === "admin" && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => doExport("attendance", "excel")}
                      disabled={exporting}
                    >
                      <FileSpreadsheet className="size-4 mr-2" /> Excel (.xlsx)
                    </Button>
                    <div className="flex flex-col">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => doExport("attendance", "csv")}
                        disabled={exporting}
                      >
                        <FileText className="size-4 mr-2" /> Google Sheets CSV
                      </Button>
                      <span className="text-[10px] text-muted-foreground mt-1 text-center">
                        Import into Google Sheets
                      </span>
                    </div>
                  </>
                )}
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => refetchAttendance()}
                  disabled={isRefetchingAttendance}
                  className="size-9 ml-auto sm:ml-0"
                >
                  <RefreshCw className={cn("size-4", isRefetchingAttendance && "animate-spin")} />
                </Button>
              </div>
            </div>

            <div className="space-y-4 overflow-x-auto">
              {isLoadingAttendance ? (
                <div className="text-center text-muted-foreground animate-pulse py-8">
                  Loading attendance logs...
                </div>
              ) : attendanceLogs?.length === 0 ? (
                <div className="text-center text-muted-foreground py-8">
                  No ExeCom attendance records found
                </div>
              ) : (
                attendanceLogs?.map((log: any) => (
                  <div
                    key={log.id}
                    className="bg-card/30 border border-border/30 rounded-md p-4 space-y-2 min-w-[600px]"
                  >
                    <div className="grid grid-cols-4 gap-4">
                      <div>
                        <div className="text-xs text-muted-foreground uppercase tracking-wider mb-1">
                          Member Name
                        </div>
                        <div className="text-sm font-medium text-primary/90">
                          {log.profiles?.full_name || "Unknown"}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground uppercase tracking-wider mb-1">
                          Status
                        </div>
                        <div className="text-sm">{log.status}</div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground uppercase tracking-wider mb-1">
                          Access Method
                        </div>
                        <div className="text-sm">{log.access_method}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-xs text-muted-foreground uppercase tracking-wider mb-1">
                          Login Time
                        </div>
                        <div className="text-sm whitespace-nowrap">
                          {format(new Date(log.scanned_at), "MMM d, p")}
                        </div>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </TabsContent>

          {/* KEY ACCESS LOGS TAB */}
          <TabsContent value="key_access" className="space-y-4 pt-4">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 mb-4">
              <h3 className="font-semibold text-lg text-foreground/90">ExeCom Key Access Logs</h3>
              <div className="flex flex-wrap gap-2 items-center">
                {role === "admin" && (
                  <>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => doExport("key_access", "excel")}
                      disabled={exporting}
                    >
                      <FileSpreadsheet className="size-4 mr-2" /> Excel (.xlsx)
                    </Button>
                    <div className="flex flex-col">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => doExport("key_access", "csv")}
                        disabled={exporting}
                      >
                        <FileText className="size-4 mr-2" /> Google Sheets CSV
                      </Button>
                      <span className="text-[10px] text-muted-foreground mt-1 text-center">
                        Import into Google Sheets
                      </span>
                    </div>
                  </>
                )}
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => refetchKeyAccess()}
                  disabled={isRefetchingKeyAccess}
                  className="size-9 ml-auto sm:ml-0"
                >
                  <RefreshCw className={cn("size-4", isRefetchingKeyAccess && "animate-spin")} />
                </Button>
              </div>
            </div>

            <div className="space-y-4 overflow-x-auto">
              {isLoadingKeyAccess ? (
                <div className="text-center text-muted-foreground animate-pulse py-8">
                  Loading key access logs...
                </div>
              ) : keyAccessLogs?.length === 0 ? (
                <div className="text-center text-muted-foreground py-8">
                  No ExeCom key-access records found
                </div>
              ) : (
                keyAccessLogs?.map((log: any) => (
                  <div
                    key={log.id}
                    className="bg-card/30 border border-border/30 rounded-md p-4 space-y-2 min-w-[600px]"
                  >
                    <div className="grid grid-cols-5 gap-4">
                      <div>
                        <div className="text-xs text-muted-foreground uppercase tracking-wider mb-1">
                          Member Name
                        </div>
                        <div className="text-sm font-medium text-primary/90">
                          {log.profiles?.full_name || "Unknown"}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground uppercase tracking-wider mb-1">
                          Action
                        </div>
                        <div className="text-sm">{log.action}</div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground uppercase tracking-wider mb-1">
                          Status
                        </div>
                        <div className="text-sm">{log.status}</div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground uppercase tracking-wider mb-1">
                          Booking ID
                        </div>
                        <div className="text-sm font-mono">
                          {log.booking_id ? log.booking_id.split("-")[0] : "—"}
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-xs text-muted-foreground uppercase tracking-wider mb-1">
                          Access Time
                        </div>
                        <div className="text-sm whitespace-nowrap">
                          {format(new Date(log.scanned_at), "MMM d, p")}
                        </div>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </TabsContent>
          {/* ADMIN ACTIVITY LOGS TAB (4th Tier — Admin Only) */}
          {role === "admin" && (
            <TabsContent value="admin_activity" className="space-y-4">
              <AdminActivityLogsTab />
            </TabsContent>
          )}
        </Tabs>
      </CardContent>
    </Card>
  );
}
