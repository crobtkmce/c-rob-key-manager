import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, formatDistanceToNow } from "date-fns";
import {
  AlertCircle,
  CheckCircle2,
  Fingerprint,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Wifi,
  WifiOff,
  XCircle,
  FolderSync,
} from "lucide-react";
import { toast } from "sonner";

import { supabase } from "@/lib/supabase";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

export interface FingerprintRecord {
  id: string;
  fingerprint_id: number;
  device_id: string;
  name: string;
  status: "execom" | "admin" | "revoked" | "inactive";
  enrollment_status: "pending" | "completed" | "failed" | "deleting";
  created_at: string;
  updated_at: string;
}

export interface DeviceCommandRecord {
  command_id: string;
  device_id: string;
  command_type: "ENROLL_FINGERPRINT" | "DELETE_FINGERPRINT" | "SYNC_FINGERPRINTS";
  payload: Record<string, unknown>;
  status: "pending" | "processing" | "completed" | "failed";
  result: Record<string, unknown> | null;
  error_message: string | null;
  created_at: string;
  acknowledged_at: string | null;
  completed_at: string | null;
}

export interface HardwareDeviceRecord {
  device_id: string;
  name: string;
  is_active: boolean;
  is_online: boolean;
  current_operation: string;
  last_seen_at: string | null;
  last_heartbeat_at: string | null;
  last_sync_at: string | null;
  firmware_version: string | null;
  ip_address: string | null;
  wifi_status: string | null;
  device_state: string | null;
}

const DEFAULT_DEVICE_ID = "CROB_LOCKER_01";
const HEARTBEAT_STALE_MS = 60_000;

function computeDeviceOnline(device: HardwareDeviceRecord | null | undefined): boolean {
  if (!device || !device.is_online || !device.last_heartbeat_at) return false;
  return Date.now() - new Date(device.last_heartbeat_at).getTime() <= HEARTBEAT_STALE_MS;
}

async function invokeFingerprintAdmin<T = Record<string, unknown>>(
  body: Record<string, unknown>,
): Promise<T> {
  if (!supabase) throw new Error("Supabase client is not configured.");
  const {
    data: { session },
  } = await supabase.auth.getSession();

  if (!session?.access_token) {
    throw new Error("Your session has expired. Please sign in again.");
  }

  const { data, error } = await supabase.functions.invoke("fingerprint-admin", {
    body,
    headers: {
      Authorization: `Bearer ${session.access_token}`,
    },
  });

  if (error) {
    // Extract detailed error message from FunctionsHttpError if present
    let message = error.message || "Request failed";
    try {
      const ctx = (error as { context?: Response }).context;
      if (ctx && typeof ctx.json === "function") {
        const parsed = await ctx.json();
        if (parsed?.error) message = parsed.error;
      }
    } catch {
      // ignore json parse failure
    }
    throw new Error(message);
  }

  if (data && typeof data === "object" && "error" in data && data.error) {
    throw new Error(String(data.error));
  }

  return data as T;
}

export function FingerprintsSection() {
  const queryClient = useQueryClient();

  const [enrollConfirmOpen, setEnrollConfirmOpen] = useState(false);
  const [activeEnrollCommandId, setActiveEnrollCommandId] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<FingerprintRecord | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<FingerprintRecord | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  // Periodic tick to re-evaluate heartbeat staleness even without DB events
  useEffect(() => {
    const interval = setInterval(() => setNowTick(Date.now()), 15_000);
    return () => clearInterval(interval);
  }, []);

  // Fetch registered fingerprints
  const {
    data: fingerprints = [],
    isLoading: isLoadingFingerprints,
    isRefetching: isRefetchingFingerprints,
    refetch: refetchFingerprints,
  } = useQuery({
    queryKey: ["admin_fingerprints"],
    queryFn: async (): Promise<FingerprintRecord[]> => {
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("fingerprints")
        .select("*")
        .order("fingerprint_id", { ascending: true });
      if (error) throw error;
      return (data ?? []) as FingerprintRecord[];
    },
  });

  // Fetch hardware device status
  const {
    data: device,
    error: deviceError,
    refetch: refetchDevice,
  } = useQuery({
    queryKey: ["admin_hardware_device", DEFAULT_DEVICE_ID],
    refetchInterval: 15_000,
    queryFn: async (): Promise<HardwareDeviceRecord | null> => {
      if (!supabase) return null;
      const { data, error } = await supabase
        .from("hardware_devices")
        .select(
          "device_id, name, is_active, is_online, current_operation, last_seen_at, last_heartbeat_at, last_sync_at, firmware_version, ip_address, wifi_status, device_state",
        )
        .eq("device_id", DEFAULT_DEVICE_ID)
        .maybeSingle();
      if (error) throw error;
      return (data as HardwareDeviceRecord | null) ?? null;
    },
  });

  // Fetch recent device commands
  const { data: commands = [], refetch: refetchCommands } = useQuery({
    queryKey: ["admin_device_commands", DEFAULT_DEVICE_ID],
    queryFn: async (): Promise<DeviceCommandRecord[]> => {
      if (!supabase) return [];
      const { data, error } = await supabase
        .from("device_commands")
        .select("*")
        .eq("device_id", DEFAULT_DEVICE_ID)
        .order("created_at", { ascending: false })
        .limit(10);
      if (error) throw error;
      return (data ?? []) as DeviceCommandRecord[];
    },
  });

  const isOnline = useMemo(() => {
    void nowTick;
    return computeDeviceOnline(device);
  }, [device, nowTick]);

  const activeEnrollCommand = useMemo(() => {
    if (activeEnrollCommandId) {
      return commands.find((c) => c.command_id === activeEnrollCommandId) ?? null;
    }
    return (
      commands.find(
        (c) =>
          c.command_type === "ENROLL_FINGERPRINT" &&
          (c.status === "pending" || c.status === "processing"),
      ) ?? null
    );
  }, [commands, activeEnrollCommandId]);

  const isEnrolling =
    activeEnrollCommand?.status === "pending" || activeEnrollCommand?.status === "processing";

  // Supabase Realtime subscriptions for fingerprints, device_commands, and hardware_devices
  useEffect(() => {
    if (!supabase) return;
    const client = supabase;

    const channel = client
      .channel("admin-fingerprint-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "fingerprints" },
        () => {
          queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "hardware_devices" },
        () => {
          queryClient.invalidateQueries({
            queryKey: ["admin_hardware_device", DEFAULT_DEVICE_ID],
          });
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "device_commands" },
        (payload) => {
          queryClient.invalidateQueries({
            queryKey: ["admin_device_commands", DEFAULT_DEVICE_ID],
          });

          const cmd = payload.new as DeviceCommandRecord | undefined;
          if (!cmd || payload.eventType !== "UPDATE") return;

          if (cmd.command_type === "ENROLL_FINGERPRINT") {
            if (cmd.status === "completed") {
              const fpId = cmd.result?.["fingerprint_id"];
              toast.success(
                fpId
                  ? `Fingerprint #${fpId} enrolled successfully!`
                  : "Fingerprint enrolled successfully!",
              );
              setActiveEnrollCommandId(null);
              queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
            } else if (cmd.status === "failed") {
              toast.error(cmd.error_message || "Fingerprint enrollment failed.");
              setActiveEnrollCommandId(null);
            }
          } else if (cmd.command_type === "DELETE_FINGERPRINT") {
            if (cmd.status === "completed") {
              toast.success("Fingerprint deleted from sensor and database.");
              queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
            } else if (cmd.status === "failed") {
              toast.error(cmd.error_message || "Failed to delete fingerprint from sensor.");
              queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
            }
          } else if (cmd.command_type === "SYNC_FINGERPRINTS" && cmd.status === "completed") {
            toast.success("Fingerprint records synchronized with ESP32.");
            queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
          }
        },
      )
      .subscribe();

    return () => {
      client.removeChannel(channel);
    };
  }, [queryClient]);

  // Mutations
  const enrollMutation = useMutation({
    mutationFn: async () => {
      return await invokeFingerprintAdmin<{ success: boolean; command: DeviceCommandRecord }>({
        action: "enroll",
        device_id: DEFAULT_DEVICE_ID,
      });
    },
    onSuccess: (res) => {
      setEnrollConfirmOpen(false);
      setActiveEnrollCommandId(res.command.command_id);
      queryClient.invalidateQueries({ queryKey: ["admin_device_commands", DEFAULT_DEVICE_ID] });
      toast.info("Enrollment command sent. Please place finger on the locker sensor.");
    },
    onError: (err: Error) => {
      toast.error(err.message || "Failed to initiate fingerprint enrollment.");
    },
  });

  const renameMutation = useMutation({
    mutationFn: async ({ id, name }: { id: string; name: string }) => {
      return await invokeFingerprintAdmin<{ success: boolean; fingerprint: FingerprintRecord }>({
        action: "rename",
        id,
        name,
      });
    },
    onSuccess: () => {
      setRenameTarget(null);
      setRenameValue("");
      queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
      toast.success("Fingerprint renamed.");
    },
    onError: (err: Error) => {
      toast.error(err.message || "Failed to rename fingerprint.");
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      return await invokeFingerprintAdmin<{ success: boolean; command: DeviceCommandRecord }>({
        action: "delete",
        id,
      });
    },
    onSuccess: () => {
      setDeleteTarget(null);
      queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
      queryClient.invalidateQueries({ queryKey: ["admin_device_commands", DEFAULT_DEVICE_ID] });
      toast.info("Deletion command sent to ESP32. Waiting for sensor confirmation...");
    },
    onError: (err: Error) => {
      toast.error(err.message || "Failed to request fingerprint deletion.");
    },
  });

  const syncMutation = useMutation({
    mutationFn: async () => {
      return await invokeFingerprintAdmin<{ success: boolean; command: DeviceCommandRecord }>({
        action: "sync",
        device_id: DEFAULT_DEVICE_ID,
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin_device_commands", DEFAULT_DEVICE_ID] });
      toast.info("Sync command sent to ESP32.");
    },
    onError: (err: Error) => {
      toast.error(err.message || "Failed to request synchronization.");
    },
  });

  const cancelCommandMutation = useMutation({
    mutationFn: async (commandId: string) => {
      return await invokeFingerprintAdmin({
        action: "cancel_command",
        command_id: commandId,
      });
    },
    onSuccess: () => {
      setActiveEnrollCommandId(null);
      queryClient.invalidateQueries({ queryKey: ["admin_device_commands", DEFAULT_DEVICE_ID] });
      queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
      toast.info("Enrollment command cancelled.");
    },
    onError: (err: Error) => {
      toast.error(err.message || "Failed to cancel command.");
    },
  });

  const handleRefreshAll = async () => {
    await Promise.all([refetchFingerprints(), refetchDevice(), refetchCommands()]);
    toast.success("Fingerprint data refreshed.");
  };

  return (
    <div className="space-y-6 fade-up">
      {/* Header & Primary Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold font-display tracking-tight flex items-center gap-2">
            <Fingerprint className="size-6 text-primary" />
            Fingerprint Management
          </h2>
          <p className="text-sm text-muted-foreground mt-1">
            Enroll, rename, delete, and synchronize authorized ExeCom fingerprints with the ESP32
            smart locker.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleRefreshAll}
            disabled={isRefetchingFingerprints}
          >
            <RefreshCw
              className={`size-4 mr-2 ${isRefetchingFingerprints ? "animate-spin" : ""}`}
            />
            Refresh
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => syncMutation.mutate()}
            disabled={!isOnline || syncMutation.isPending || isEnrolling}
          >
            <FolderSync className={`size-4 mr-2 ${syncMutation.isPending ? "animate-spin" : ""}`} />
            Sync Sensor
          </Button>
          <Button
            size="sm"
            onClick={() => setEnrollConfirmOpen(true)}
            disabled={isEnrolling || enrollMutation.isPending}
          >
            <Plus className="size-4 mr-2" />
            Add Fingerprint
          </Button>
        </div>
      </div>

      {/* ESP32 Device Status Card */}
      <Card className="panel">
        <CardContent className="p-4 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="flex items-center gap-3">
            <div
              className={`size-10 rounded-full flex items-center justify-center shrink-0 ${
                deviceError
                  ? "bg-destructive/15 text-destructive"
                  : isOnline
                    ? "bg-emerald-500/15 text-emerald-500"
                    : "bg-destructive/15 text-destructive"
              }`}
            >
              {deviceError ? (
                <AlertCircle className="size-5" />
              ) : isOnline ? (
                <Wifi className="size-5" />
              ) : (
                <WifiOff className="size-5" />
              )}
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-semibold text-sm">
                  {device?.name || "C-ROB Smart Key Locker"} ({device?.device_id || DEFAULT_DEVICE_ID})
                </span>
                {deviceError ? (
                  <Badge variant="destructive" className="text-[10px]">
                    Status Error
                  </Badge>
                ) : (
                  <Badge variant={isOnline ? "default" : "destructive"} className="text-[10px]">
                    {isOnline ? "Online" : "Offline"}
                  </Badge>
                )}
                {device?.current_operation && device.current_operation !== "idle" && (
                  <Badge variant="secondary" className="text-[10px] capitalize">
                    {device.current_operation}
                  </Badge>
                )}
              </div>
              {deviceError ? (
                <p className="text-xs text-destructive mt-0.5">
                  Failed to fetch device status:{" "}
                  {deviceError instanceof Error ? deviceError.message : "Database query error"}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground mt-0.5">
                  Last heartbeat:{" "}
                  {device?.last_heartbeat_at
                    ? `${formatDistanceToNow(new Date(device.last_heartbeat_at), { addSuffix: true })}`
                    : "Never"}
                  {" · "}
                  Last sync:{" "}
                  {device?.last_sync_at
                    ? formatDistanceToNow(new Date(device.last_sync_at), { addSuffix: true })
                    : "Never"}
                  {device?.ip_address ? ` · IP: ${device.ip_address}` : ""}
                  {device?.wifi_status ? ` · Wi-Fi: ${device.wifi_status}` : ""}
                </p>
              )}
            </div>
          </div>

          {!deviceError && !isOnline && (
            <div className="flex items-center gap-2 text-xs text-amber-500 bg-amber-500/10 border border-amber-500/20 rounded-md px-3 py-2">
              <AlertCircle className="size-4 shrink-0" />
              <span>
                Device is offline. Enrollment and deletion are disabled until ESP32 reconnects.
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Active Enrollment Waiting Banner */}
      {isEnrolling && activeEnrollCommand && (
        <Card className="panel border-primary/40 bg-primary/5">
          <CardContent className="p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-start gap-3">
              <Loader2 className="size-6 text-primary animate-spin shrink-0 mt-0.5" />
              <div>
                <h3 className="font-semibold text-sm text-primary">
                  {activeEnrollCommand.status === "pending"
                    ? "Waiting for ESP32 to pick up enrollment command..."
                    : "Waiting for fingerprint on locker sensor..."}
                </h3>
                <p className="text-xs text-muted-foreground mt-1">
                  The ESP32 LCD displays <span className="font-mono font-semibold text-foreground">"Register Finger"</span>.
                  Place the finger on the sensor, remove it when prompted, and place the same finger
                  again to confirm.
                </p>
                <p className="text-[11px] text-muted-foreground mt-1 font-mono">
                  Command ID: {activeEnrollCommand.command_id}
                </p>
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => cancelCommandMutation.mutate(activeEnrollCommand.command_id)}
              disabled={cancelCommandMutation.isPending}
            >
              <XCircle className="size-4 mr-1.5" />
              Cancel
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Last Failed Enrollment Banner */}
      {!isEnrolling &&
        activeEnrollCommandId === null &&
        commands[0]?.command_type === "ENROLL_FINGERPRINT" &&
        commands[0]?.status === "failed" &&
        commands[0]?.completed_at &&
        Date.now() - new Date(commands[0].completed_at).getTime() < 120_000 && (
          <Card className="panel border-destructive/40 bg-destructive/5">
            <CardContent className="p-4 flex items-center gap-3 text-sm text-destructive">
              <AlertCircle className="size-5 shrink-0" />
              <div>
                <span className="font-semibold">Last enrollment failed: </span>
                <span>{commands[0].error_message || "Sensor timeout or mismatch."}</span>
              </div>
            </CardContent>
          </Card>
        )}

      {/* Registered Fingerprints Table */}
      <Card className="panel">
        <CardHeader>
          <CardTitle className="text-lg">Registered Fingerprints ({fingerprints.length})</CardTitle>
          <CardDescription>
            Templates stored on the locker sensor and authorized for ExeCom access.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {isLoadingFingerprints ? (
            <div className="flex items-center justify-center py-12 text-muted-foreground gap-2">
              <Loader2 className="size-5 animate-spin" />
              <span>Loading registered fingerprints...</span>
            </div>
          ) : fingerprints.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-14 text-center border border-dashed border-border/50 rounded-lg">
              <div className="rounded-full bg-muted/20 p-4 mb-3">
                <Fingerprint className="size-8 text-muted-foreground" />
              </div>
              <h3 className="text-base font-semibold">No fingerprints registered</h3>
              <p className="text-sm text-muted-foreground mt-1 max-w-md">
                Click "Add Fingerprint" to enroll a new ExeCom fingerprint template directly on the
                smart locker.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Fingerprint ID</TableHead>
                    <TableHead>Name</TableHead>
                    <TableHead>Status / Role</TableHead>
                    <TableHead>Registration Date</TableHead>
                    <TableHead>Registration Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {fingerprints.map((fp) => {
                    const isDeleting = fp.enrollment_status === "deleting";
                    return (
                      <TableRow key={fp.id}>
                        <TableCell className="font-mono font-semibold">
                          #{fp.fingerprint_id}
                        </TableCell>
                        <TableCell className="font-medium">{fp.name}</TableCell>
                        <TableCell>
                          <Badge variant="outline" className="capitalize">
                            {fp.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-muted-foreground text-xs">
                          {format(new Date(fp.created_at), "PPp")}
                        </TableCell>
                        <TableCell>
                          {fp.enrollment_status === "completed" && (
                            <Badge
                              variant="default"
                              className="bg-emerald-500/15 text-emerald-500 border-emerald-500/30 hover:bg-emerald-500/20"
                            >
                              <CheckCircle2 className="size-3 mr-1" />
                              Completed
                            </Badge>
                          )}
                          {fp.enrollment_status === "deleting" && (
                            <Badge variant="secondary">
                              <Loader2 className="size-3 mr-1 animate-spin" />
                              Deleting...
                            </Badge>
                          )}
                          {fp.enrollment_status === "pending" && (
                            <Badge variant="secondary">Pending</Badge>
                          )}
                          {fp.enrollment_status === "failed" && (
                            <Badge variant="destructive">Failed</Badge>
                          )}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={isDeleting}
                              onClick={() => {
                                setRenameTarget(fp);
                                setRenameValue(fp.name);
                              }}
                            >
                              <Pencil className="size-4 mr-1" />
                              Rename
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-destructive hover:text-destructive hover:bg-destructive/10"
                              disabled={isDeleting || !isOnline}
                              onClick={() => setDeleteTarget(fp)}
                            >
                              <Trash2 className="size-4 mr-1" />
                              Delete
                            </Button>
                          </div>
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

      {/* Enroll Confirmation Dialog */}
      <Dialog open={enrollConfirmOpen} onOpenChange={setEnrollConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Fingerprint className="size-5 text-primary" />
              Initiate Fingerprint Registration
            </DialogTitle>
            <DialogDescription>
              This will send an enrollment command to the ESP32 smart locker ({DEFAULT_DEVICE_ID}).
              The locker LCD will display <span className="font-mono font-semibold">"Register Finger"</span>{" "}
              and wait for two consecutive scans of the same finger.
            </DialogDescription>
          </DialogHeader>
          {!isOnline && (
            <div className="rounded-md bg-destructive/10 border border-destructive/20 p-3 text-xs text-destructive flex items-center gap-2">
              <WifiOff className="size-4 shrink-0" />
              <span>
                The ESP32 device is currently offline. Please connect it to Wi-Fi before starting
                enrollment.
              </span>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEnrollConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => enrollMutation.mutate()}
              disabled={!isOnline || enrollMutation.isPending}
            >
              {enrollMutation.isPending && <Loader2 className="size-4 mr-2 animate-spin" />}
              Start Registration
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Rename Fingerprint Dialog */}
      <Dialog
        open={Boolean(renameTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setRenameTarget(null);
            setRenameValue("");
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Rename Fingerprint #{renameTarget?.fingerprint_id}</DialogTitle>
            <DialogDescription>
              Assign a recognizable name (e.g., member name or ExeCom role) to this fingerprint
              template.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!renameTarget || !renameValue.trim()) return;
              renameMutation.mutate({ id: renameTarget.id, name: renameValue.trim() });
            }}
            className="space-y-4"
          >
            <Input
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              placeholder="Enter fingerprint name"
              maxLength={64}
              autoFocus
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setRenameTarget(null);
                  setRenameValue("");
                }}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={!renameValue.trim() || renameMutation.isPending}
              >
                {renameMutation.isPending && <Loader2 className="size-4 mr-2 animate-spin" />}
                Save Name
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <Dialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="text-destructive flex items-center gap-2">
              <Trash2 className="size-5" />
              Delete Fingerprint #{deleteTarget?.fingerprint_id}
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to delete{" "}
              <span className="font-semibold text-foreground">{deleteTarget?.name}</span>? A
              deletion command will be sent to the ESP32 to remove the template from the sensor. The
              database record will only be removed after the device confirms deletion.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={!isOnline || deleteMutation.isPending}
              onClick={() => {
                if (deleteTarget) deleteMutation.mutate(deleteTarget.id);
              }}
            >
              {deleteMutation.isPending && <Loader2 className="size-4 mr-2 animate-spin" />}
              Confirm Delete
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
