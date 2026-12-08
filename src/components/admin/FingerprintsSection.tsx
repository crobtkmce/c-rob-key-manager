import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format, formatDistanceToNow } from "date-fns";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Fingerprint,
  HelpCircle,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Wifi,
  WifiOff,
  X,
  XCircle,
  FolderSync,
} from "lucide-react";
import { toast } from "sonner";

import { useAuth } from "@/hooks/useAuth";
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
  roll_number: string;
  position?: string | null;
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
  status: "pending" | "processing" | "completed" | "failed" | "cancelled" | "superseded";
  priority?: number;
  superseded_by?: string | null;
  cancel_requested_at?: string | null;
  progress_stage?: string | null;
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

type DeviceDisplayStatus = "online" | "offline" | "unknown" | "error";
type RealtimeConnectionState = "connecting" | "subscribed" | "error" | "disconnected";

function parseValidTimestamp(value: string | null | undefined): Date | null {
  if (!value || typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatLastSeenRelative(date: Date, nowMs: number): string {
  const diffMs = Math.max(0, nowMs - date.getTime());
  if (diffMs < 5_000) return "Just now";
  return formatDistanceToNow(date, { addSuffix: true, includeSeconds: true });
}

function isValidHardwareDeviceRecord(record: unknown): record is HardwareDeviceRecord {
  if (!record || typeof record !== "object") return false;
  const candidate = record as Partial<HardwareDeviceRecord>;
  return (
    typeof candidate.device_id === "string" &&
    candidate.device_id.length > 0 &&
    typeof candidate.is_online === "boolean"
  );
}

const ENROLL_PROGRESS_STEPS = [
  "Registration requested",
  "Waiting for ESP32",
  "Interrupting current operation",
  "Fingerprint registration started",
  "Waiting for first scan",
  "Waiting for second scan",
  "Saving fingerprint",
  "Registration result",
  "ESP32 normal mode",
] as const;

function getEnrollProgressDetails(
  cmd: DeviceCommandRecord | null,
  device: HardwareDeviceRecord | null | undefined,
  isRequesting: boolean,
): { stepIndex: number; title: string; description: string } {
  if (isRequesting && !cmd) {
    return {
      stepIndex: 0,
      title: "Registration requested...",
      description: "Sending high-priority fingerprint registration command to Supabase.",
    };
  }
  if (!cmd) {
    return {
      stepIndex: 0,
      title: "Registration requested",
      description: "Preparing fingerprint registration.",
    };
  }

  if (cmd.status === "pending") {
    const isInterrupting =
      cmd.progress_stage === "interrupting" ||
      cmd.payload?.["interrupt_active"] === true ||
      Boolean(
        device?.current_operation &&
        device.current_operation !== "idle" &&
        device.current_operation !== "enrolling",
      );

    if (isInterrupting) {
      return {
        stepIndex: 2,
        title: "Interrupting current operation...",
        description:
          "Priority registration requested. Waiting for ESP32 to interrupt its current task and begin registration.",
      };
    }

    return {
      stepIndex: 1,
      title: "Waiting for ESP32...",
      description: "High-priority registration queued. Waiting for ESP32 to pick up the command.",
    };
  }

  if (cmd.status === "processing") {
    switch (cmd.progress_stage) {
      case "first_scan":
        return {
          stepIndex: 4,
          title: "Waiting for first scan...",
          description: "Place the finger firmly on the locker fingerprint sensor.",
        };
      case "second_scan":
        return {
          stepIndex: 5,
          title: "Waiting for second scan...",
          description: "Remove finger and place the same finger again to confirm.",
        };
      case "saving":
        return {
          stepIndex: 6,
          title: "Saving fingerprint...",
          description: "Storing fingerprint template on sensor and syncing with Supabase.",
        };
      case "started":
      default:
        return {
          stepIndex: 3,
          title: "Fingerprint registration started",
          description:
            'ESP32 LCD displays "Register Finger". Place finger on the sensor, remove when prompted, and place again to confirm.',
        };
    }
  }

  if (cmd.status === "completed") {
    const returnedNormal = device?.current_operation === "idle";
    return {
      stepIndex: returnedNormal ? 8 : 7,
      title: returnedNormal
        ? "Registration completed — ESP32 returned to normal mode"
        : "Registration completed",
      description: returnedNormal
        ? "Fingerprint template saved and ESP32 is back in idle/normal operation."
        : "Fingerprint template saved. Waiting for ESP32 to return to idle mode.",
    };
  }

  return {
    stepIndex: 7,
    title: cmd.status === "cancelled" ? "Registration cancelled" : "Registration failed",
    description: cmd.error_message || "Sensor timeout or fingerprint mismatch.",
  };
}

function formatDeviceQueryError(error: unknown): string {
  if (!error) return "Unable to verify device status.";
  const msg = error instanceof Error ? error.message : String(error);
  const lower = msg.toLowerCase();
  if (lower.includes("permission denied") || lower.includes("rls") || lower.includes("42501")) {
    return "Permission denied while reading device status. Please verify admin access.";
  }
  if (lower.includes("failed to fetch") || lower.includes("network")) {
    return "Network interruption while contacting Supabase.";
  }
  return msg;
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
  const { role } = useAuth();
  const isAdmin = role === "admin";
  const queryClient = useQueryClient();

  const [enrollConfirmOpen, setEnrollConfirmOpen] = useState(false);
  const [activeEnrollCommandId, setActiveEnrollCommandId] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<FingerprintRecord | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [rollNumberValue, setRollNumberValue] = useState("");
  const [positionValue, setPositionValue] = useState("");
  const [editingPositionId, setEditingPositionId] = useState<string | null>(null);
  const [inlinePositionValue, setInlinePositionValue] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FingerprintRecord | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [realtimeStatus, setRealtimeStatus] = useState<RealtimeConnectionState>(
    supabase ? "connecting" : "error",
  );
  const [realtimeError, setRealtimeError] = useState<string | null>(
    supabase ? null : "Supabase client is not configured.",
  );
  const [browserOnline, setBrowserOnline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );
  const hasSubscribedOnceRef = useRef(false);

  // Periodic UI tick solely to keep relative "Last seen" text fresh (never alters is_online)
  useEffect(() => {
    const interval = setInterval(() => setNowTick(Date.now()), 5_000);
    return () => clearInterval(interval);
  }, []);

  // Track browser network connectivity and resynchronize on recovery
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleOnline = () => {
      setBrowserOnline(true);
      void queryClient.invalidateQueries({
        queryKey: ["admin_hardware_device", DEFAULT_DEVICE_ID],
      });
    };
    const handleOffline = () => {
      setBrowserOnline(false);
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, [queryClient]);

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

  // Fetch initial hardware device status (authoritative is_online & last_seen_at from Supabase)
  const {
    data: device,
    error: deviceError,
    isLoading: isLoadingDevice,
    refetch: refetchDevice,
  } = useQuery({
    queryKey: ["admin_hardware_device", DEFAULT_DEVICE_ID],
    queryFn: async (): Promise<HardwareDeviceRecord | null> => {
      if (!supabase) {
        throw new Error("Supabase client is not configured.");
      }
      const { data, error } = await supabase
        .from("hardware_devices")
        .select(
          "device_id, name, is_active, is_online, current_operation, last_seen_at, last_heartbeat_at, last_sync_at, firmware_version, ip_address, wifi_status, device_state",
        )
        .eq("device_id", DEFAULT_DEVICE_ID)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return isValidHardwareDeviceRecord(data) ? data : null;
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

  // Authoritative status from Supabase (never computed from a local timer)
  const deviceStatus: DeviceDisplayStatus = useMemo(() => {
    if (!supabase || deviceError) return "error";
    if (!browserOnline || realtimeStatus === "error" || realtimeStatus === "disconnected") {
      return "unknown";
    }
    if (isLoadingDevice || !isValidHardwareDeviceRecord(device)) {
      return "unknown";
    }
    return device.is_online ? "online" : "offline";
  }, [device, deviceError, isLoadingDevice, browserOnline, realtimeStatus]);

  const isOnline = deviceStatus === "online";

  const rawLastSeen = device?.last_seen_at ?? device?.last_heartbeat_at ?? null;
  const lastSeenDate = useMemo(() => parseValidTimestamp(rawLastSeen), [rawLastSeen]);
  const hasInvalidLastSeen = Boolean(rawLastSeen) && lastSeenDate === null;

  const rawLastSync = device?.last_sync_at ?? null;
  const lastSyncDate = useMemo(() => parseValidTimestamp(rawLastSync), [rawLastSync]);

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
    hasSubscribedOnceRef.current = false;
    setRealtimeStatus("connecting");
    setRealtimeError(null);

    const channel = client
      .channel(`admin-fingerprint-realtime-${DEFAULT_DEVICE_ID}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "fingerprints" }, () => {
        queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
      })
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "hardware_devices",
          filter: `device_id=eq.${DEFAULT_DEVICE_ID}`,
        },
        (payload) => {
          if (payload.eventType === "DELETE") {
            queryClient.setQueryData(["admin_hardware_device", DEFAULT_DEVICE_ID], null);
            return;
          }

          if (isValidHardwareDeviceRecord(payload.new)) {
            const incoming = payload.new;
            queryClient.setQueryData<HardwareDeviceRecord | null>(
              ["admin_hardware_device", DEFAULT_DEVICE_ID],
              (prev) => (prev ? { ...prev, ...incoming } : incoming),
            );
          } else {
            queryClient.invalidateQueries({
              queryKey: ["admin_hardware_device", DEFAULT_DEVICE_ID],
            });
          }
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
            } else if (cmd.status === "failed" || cmd.status === "cancelled") {
              toast.error(
                cmd.error_message ||
                  (cmd.status === "cancelled"
                    ? "Fingerprint enrollment cancelled."
                    : "Fingerprint enrollment failed."),
              );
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
      .subscribe((status, err) => {
        if (status === "SUBSCRIBED") {
          setRealtimeStatus("subscribed");
          setRealtimeError(null);
          if (hasSubscribedOnceRef.current) {
            // Re-fetch latest device state and commands after a Realtime reconnection
            void queryClient.invalidateQueries({
              queryKey: ["admin_hardware_device", DEFAULT_DEVICE_ID],
            });
            void queryClient.invalidateQueries({
              queryKey: ["admin_fingerprints"],
            });
            void queryClient.invalidateQueries({
              queryKey: ["admin_device_commands", DEFAULT_DEVICE_ID],
            });
          }
          hasSubscribedOnceRef.current = true;
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setRealtimeStatus("error");
          setRealtimeError(err?.message || "Realtime connection interrupted.");
        } else if (status === "CLOSED") {
          setRealtimeStatus("disconnected");
        }
      });

    return () => {
      void client.removeChannel(channel);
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
    mutationFn: async ({
      id,
      name,
      roll_number,
      position,
    }: {
      id: string;
      name: string;
      roll_number: string;
      position: string;
    }) => {
      return await invokeFingerprintAdmin<{ success: boolean; fingerprint: FingerprintRecord }>({
        action: "rename",
        id,
        name,
        roll_number,
        position: position.trim().toUpperCase(),
      });
    },
    onSuccess: (res) => {
      setRenameTarget(null);
      setRenameValue("");
      setRollNumberValue("");
      setPositionValue("");
      setEditError(null);
      if (res?.fingerprint) {
        queryClient.setQueryData<FingerprintRecord[]>(["admin_fingerprints"], (prev) =>
          prev ? prev.map((fp) => (fp.id === res.fingerprint.id ? res.fingerprint : fp)) : prev,
        );
      }
      queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
      toast.success("Fingerprint details updated.");
    },
    onError: (err: Error) => {
      const msg = err.message || "Failed to update fingerprint details.";
      setEditError(msg);
      toast.error(msg);
    },
  });

  const updatePositionMutation = useMutation({
    mutationFn: async ({ id, position }: { id: string; position: string }) => {
      return await invokeFingerprintAdmin<{ success: boolean; fingerprint: FingerprintRecord }>({
        action: "update_position",
        id,
        position: position.trim().toUpperCase(),
      });
    },
    onSuccess: (res) => {
      setEditingPositionId(null);
      setInlinePositionValue("");
      if (res?.fingerprint) {
        queryClient.setQueryData<FingerprintRecord[]>(["admin_fingerprints"], (prev) =>
          prev ? prev.map((fp) => (fp.id === res.fingerprint.id ? res.fingerprint : fp)) : prev,
        );
      }
      queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
      toast.success("Position updated.");
    },
    onError: (err: Error) => {
      toast.error(err.message || "Failed to update position.");
    },
  });

  const toggleStatusMutation = useMutation({
    mutationFn: async ({
      id,
      status,
    }: {
      id: string;
      status: "execom" | "admin" | "inactive" | "revoked";
    }) => {
      return await invokeFingerprintAdmin<{ success: boolean; fingerprint: FingerprintRecord }>({
        action: "set_status",
        id,
        status,
      });
    },
    onSuccess: (res) => {
      if (res?.fingerprint) {
        queryClient.setQueryData<FingerprintRecord[]>(["admin_fingerprints"], (prev) =>
          prev ? prev.map((fp) => (fp.id === res.fingerprint.id ? res.fingerprint : fp)) : prev,
        );
      }
      queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
      toast.success(
        res?.fingerprint?.status === "inactive"
          ? "Fingerprint deactivated."
          : "Fingerprint activated.",
      );
    },
    onError: (err: Error) => {
      toast.error(err.message || "Failed to update fingerprint status.");
    },
  });

  const recoverDeleteMutation = useMutation({
    mutationFn: async (id: string) => {
      return await invokeFingerprintAdmin<{ success: boolean }>({
        action: "recover_delete",
        id,
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin_fingerprints"] });
      queryClient.invalidateQueries({ queryKey: ["admin_device_commands", DEFAULT_DEVICE_ID] });
      toast.success("Database record cleaned up after confirmed sensor deletion.");
    },
    onError: (err: Error) => {
      toast.error(err.message || "Failed to clean up database record.");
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
                deviceStatus === "error" || deviceStatus === "offline"
                  ? "bg-destructive/15 text-destructive"
                  : deviceStatus === "online"
                    ? "bg-emerald-500/15 text-emerald-500"
                    : "bg-amber-500/15 text-amber-500"
              }`}
            >
              {deviceStatus === "error" ? (
                <AlertCircle className="size-5" />
              ) : deviceStatus === "online" ? (
                <Wifi className="size-5" />
              ) : deviceStatus === "offline" ? (
                <WifiOff className="size-5" />
              ) : (
                <HelpCircle className="size-5" />
              )}
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-sm">
                  {device?.name || "C-ROB Smart Key Locker"} (
                  {device?.device_id || DEFAULT_DEVICE_ID})
                </span>
                {deviceStatus === "online" && (
                  <Badge
                    variant="outline"
                    className="text-[10px] font-semibold bg-emerald-500/15 text-emerald-500 border-emerald-500/30"
                  >
                    <span className="size-1.5 rounded-full bg-emerald-500 mr-1.5" />
                    ONLINE
                  </Badge>
                )}
                {deviceStatus === "offline" && (
                  <Badge variant="destructive" className="text-[10px] font-semibold">
                    <span className="size-1.5 rounded-full bg-white mr-1.5" />
                    OFFLINE
                  </Badge>
                )}
                {deviceStatus === "unknown" && (
                  <Badge
                    variant="outline"
                    className="text-[10px] font-semibold bg-amber-500/15 text-amber-500 border-amber-500/30"
                  >
                    <span className="size-1.5 rounded-full bg-amber-500 mr-1.5" />
                    UNKNOWN
                  </Badge>
                )}
                {deviceStatus === "error" && (
                  <Badge variant="destructive" className="text-[10px] font-semibold">
                    STATUS ERROR
                  </Badge>
                )}
                {deviceStatus !== "error" &&
                  device?.current_operation &&
                  device.current_operation !== "idle" && (
                    <Badge variant="secondary" className="text-[10px] capitalize">
                      {device.current_operation}
                    </Badge>
                  )}
              </div>
              {deviceStatus === "error" ? (
                <p className="text-xs text-destructive mt-0.5">
                  Failed to fetch device status: {formatDeviceQueryError(deviceError)}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground mt-0.5">
                  Last seen:{" "}
                  {lastSeenDate
                    ? `${formatLastSeenRelative(lastSeenDate, nowTick)} (${format(lastSeenDate, "PPp")})`
                    : hasInvalidLastSeen
                      ? "Invalid timestamp"
                      : "Unavailable"}
                  {" · "}
                  Last sync:{" "}
                  {lastSyncDate ? formatDistanceToNow(lastSyncDate, { addSuffix: true }) : "Never"}
                  {device?.ip_address ? ` · IP: ${device.ip_address}` : ""}
                  {device?.wifi_status ? ` · Wi-Fi: ${device.wifi_status}` : ""}
                </p>
              )}
            </div>
          </div>

          {deviceStatus === "offline" && (
            <div className="flex items-center gap-2 text-xs text-amber-500 bg-amber-500/10 border border-amber-500/20 rounded-md px-3 py-2">
              <AlertCircle className="size-4 shrink-0" />
              <span>
                Device is offline. Enrollment and deletion are disabled until ESP32 reconnects.
              </span>
            </div>
          )}
          {deviceStatus === "unknown" && (
            <div className="flex items-center gap-2 text-xs text-amber-500 bg-amber-500/10 border border-amber-500/20 rounded-md px-3 py-2">
              <AlertCircle className="size-4 shrink-0" />
              <span>
                {!browserOnline
                  ? "Browser is offline. Live device status cannot be verified."
                  : realtimeStatus === "error" || realtimeStatus === "disconnected"
                    ? `Realtime connection interrupted${realtimeError ? ` (${realtimeError})` : ""}. Status cannot be verified.`
                    : isLoadingDevice
                      ? "Verifying device status from Supabase..."
                      : "Device status is unknown (missing or invalid device record)."}
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Active Enrollment Waiting Banner */}
      {(isEnrolling || enrollMutation.isPending) && (
        <Card className="panel border-primary/40 bg-primary/5">
          <CardContent className="p-5 flex flex-col gap-4">
            {(() => {
              const progress = getEnrollProgressDetails(
                activeEnrollCommand,
                device,
                enrollMutation.isPending,
              );
              return (
                <>
                  <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                    <div className="flex items-start gap-3">
                      <Loader2 className="size-6 text-primary animate-spin shrink-0 mt-0.5" />
                      <div>
                        <h3 className="font-semibold text-sm text-primary">{progress.title}</h3>
                        <p className="text-xs text-muted-foreground mt-1">{progress.description}</p>
                        {activeEnrollCommand && (
                          <p className="text-[11px] text-muted-foreground mt-1 font-mono">
                            Command ID: {activeEnrollCommand.command_id} · Priority:{" "}
                            {activeEnrollCommand.priority ?? 100}
                          </p>
                        )}
                      </div>
                    </div>
                    {activeEnrollCommand && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => cancelCommandMutation.mutate(activeEnrollCommand.command_id)}
                        disabled={cancelCommandMutation.isPending}
                      >
                        <XCircle className="size-4 mr-1.5" />
                        Cancel
                      </Button>
                    )}
                  </div>
                  <div className="grid grid-cols-3 sm:grid-cols-9 gap-1.5 pt-1">
                    {ENROLL_PROGRESS_STEPS.map((label, idx) => {
                      const isDone = idx < progress.stepIndex;
                      const isCurrent = idx === progress.stepIndex;
                      return (
                        <div
                          key={label}
                          className={`rounded px-2 py-1 text-[10px] leading-tight border ${
                            isCurrent
                              ? "border-primary bg-primary/15 text-primary font-semibold"
                              : isDone
                                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-500"
                                : "border-border/40 bg-background/40 text-muted-foreground"
                          }`}
                        >
                          {idx + 1}. {label}
                        </div>
                      );
                    })}
                  </div>
                </>
              );
            })()}
          </CardContent>
        </Card>
      )}

      {/* Recent Enrollment Completion / Normal Mode Banner */}
      {!isEnrolling &&
        !enrollMutation.isPending &&
        activeEnrollCommandId === null &&
        commands[0]?.command_type === "ENROLL_FINGERPRINT" &&
        commands[0]?.status === "completed" &&
        commands[0]?.completed_at &&
        Date.now() - new Date(commands[0].completed_at).getTime() < 30_000 && (
          <Card className="panel border-emerald-500/40 bg-emerald-500/5">
            <CardContent className="p-4 flex items-center gap-3 text-sm text-emerald-500">
              <CheckCircle2 className="size-5 shrink-0" />
              <div>
                <span className="font-semibold">
                  {getEnrollProgressDetails(commands[0], device, false).title}:{" "}
                </span>
                <span>{getEnrollProgressDetails(commands[0], device, false).description}</span>
              </div>
            </CardContent>
          </Card>
        )}

      {/* Last Failed / Cancelled Enrollment Banner */}
      {!isEnrolling &&
        !enrollMutation.isPending &&
        activeEnrollCommandId === null &&
        commands[0]?.command_type === "ENROLL_FINGERPRINT" &&
        (commands[0]?.status === "failed" || commands[0]?.status === "cancelled") &&
        commands[0]?.completed_at &&
        Date.now() - new Date(commands[0].completed_at).getTime() < 120_000 && (
          <Card className="panel border-destructive/40 bg-destructive/5">
            <CardContent className="p-4 flex items-center gap-3 text-sm text-destructive">
              <AlertCircle className="size-5 shrink-0" />
              <div>
                <span className="font-semibold">
                  {commands[0].status === "cancelled"
                    ? "Last enrollment cancelled: "
                    : "Last enrollment failed: "}
                </span>
                <span>
                  {commands[0].error_message || "Sensor timeout or mismatch."}{" "}
                  {device?.current_operation === "idle" ? "(ESP32 returned to normal mode)" : ""}
                </span>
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
                    <TableHead>Roll Number</TableHead>
                    <TableHead>Access Status</TableHead>
                    <TableHead>Position</TableHead>
                    <TableHead>Registration Date</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {fingerprints.map((fp) => {
                    const isDeleting = fp.enrollment_status === "deleting";
                    const isActive = fp.status === "execom" || fp.status === "admin";
                    const roleDisplay =
                      fp.status === "execom"
                        ? "Execom"
                        : fp.status === "admin"
                          ? "Admin"
                          : fp.status === "inactive"
                            ? "Inactive"
                            : "Revoked";
                    const normalizedPosition = fp.position ? fp.position.trim().toUpperCase() : "";
                    const isEditingPosition = editingPositionId === fp.id;
                    const pendingRecoveryDelete = commands.some(
                      (c) =>
                        c.command_type === "DELETE_FINGERPRINT" &&
                        c.status === "failed" &&
                        c.result?.["recovery_needed"] === true &&
                        c.result?.["sensor_deleted"] === true &&
                        (c.result?.["record_id"] === fp.id || c.payload?.["record_id"] === fp.id),
                    );
                    return (
                      <TableRow key={fp.id}>
                        <TableCell className="font-mono font-semibold">
                          #{fp.fingerprint_id}
                        </TableCell>
                        <TableCell className="font-medium">{fp.name}</TableCell>
                        <TableCell className="font-mono text-xs font-medium">
                          {fp.roll_number || `ROLLNO${fp.fingerprint_id}`}
                        </TableCell>
                        <TableCell>
                          <Badge
                            variant="outline"
                            className={
                              isActive
                                ? "bg-emerald-500/15 text-emerald-500 border-emerald-500/30"
                                : "bg-muted text-muted-foreground"
                            }
                          >
                            {roleDisplay}
                          </Badge>
                        </TableCell>
                        <TableCell>
                          {isEditingPosition && isAdmin ? (
                            <div className="flex items-center gap-1.5 min-w-[180px]">
                              <Input
                                value={inlinePositionValue}
                                onChange={(e) =>
                                  setInlinePositionValue(e.target.value.toUpperCase())
                                }
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    e.preventDefault();
                                    updatePositionMutation.mutate({
                                      id: fp.id,
                                      position: inlinePositionValue.trim().toUpperCase(),
                                    });
                                  } else if (e.key === "Escape") {
                                    setEditingPositionId(null);
                                    setInlinePositionValue("");
                                  }
                                }}
                                style={{ textTransform: "uppercase" }}
                                placeholder="E.G. CHAIRMAN"
                                maxLength={64}
                                className="h-7 text-xs uppercase font-medium"
                                autoFocus
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 text-emerald-500 hover:bg-emerald-500/10"
                                disabled={updatePositionMutation.isPending}
                                onClick={() =>
                                  updatePositionMutation.mutate({
                                    id: fp.id,
                                    position: inlinePositionValue.trim().toUpperCase(),
                                  })
                                }
                                title="Save Position"
                              >
                                {updatePositionMutation.isPending ? (
                                  <Loader2 className="size-3.5 animate-spin" />
                                ) : (
                                  <Check className="size-3.5" />
                                )}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 text-muted-foreground"
                                disabled={updatePositionMutation.isPending}
                                onClick={() => {
                                  setEditingPositionId(null);
                                  setInlinePositionValue("");
                                }}
                                title="Cancel"
                              >
                                <X className="size-3.5" />
                              </Button>
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5">
                              <span
                                className={
                                  normalizedPosition
                                    ? "text-xs font-semibold uppercase tracking-wide"
                                    : "text-xs text-muted-foreground"
                                }
                              >
                                {normalizedPosition || "—"}
                              </span>
                              {isAdmin && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="h-6 w-6 text-muted-foreground hover:text-foreground"
                                  disabled={isDeleting}
                                  onClick={() => {
                                    setEditingPositionId(fp.id);
                                    setInlinePositionValue(normalizedPosition);
                                  }}
                                  title="Edit Position"
                                >
                                  <Pencil className="size-3" />
                                </Button>
                              )}
                            </div>
                          )}
                        </TableCell>
                        <TableCell className="text-muted-foreground text-xs whitespace-nowrap">
                          {format(new Date(fp.created_at), "PPp")}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={isDeleting || toggleStatusMutation.isPending}
                              onClick={() =>
                                toggleStatusMutation.mutate({
                                  id: fp.id,
                                  status: isActive ? "inactive" : "execom",
                                })
                              }
                            >
                              {isActive ? "Deactivate" : "Activate"}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={isDeleting}
                              onClick={() => {
                                setRenameTarget(fp);
                                setRenameValue(fp.name);
                                setRollNumberValue(fp.roll_number || `ROLLNO${fp.fingerprint_id}`);
                                setPositionValue(
                                  fp.position ? fp.position.trim().toUpperCase() : "",
                                );
                                setEditError(null);
                              }}
                            >
                              <Pencil className="size-4 mr-1" />
                              Edit
                            </Button>
                            {pendingRecoveryDelete ? (
                              <Button
                                variant="destructive"
                                size="sm"
                                disabled={recoverDeleteMutation.isPending}
                                onClick={() => recoverDeleteMutation.mutate(fp.id)}
                              >
                                <Trash2 className="size-4 mr-1" />
                                Force Cleanup
                              </Button>
                            ) : (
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
                            )}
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
              The locker LCD will display{" "}
              <span className="font-mono font-semibold">"Register Finger"</span> and wait for two
              consecutive scans of the same finger.
            </DialogDescription>
          </DialogHeader>
          {!isOnline && (
            <div className="rounded-md bg-destructive/10 border border-destructive/20 p-3 text-xs text-destructive flex items-center gap-2">
              <WifiOff className="size-4 shrink-0" />
              <span>
                {deviceStatus === "offline"
                  ? "The ESP32 device is currently offline. Please connect it to Wi-Fi before starting enrollment."
                  : "The ESP32 device status cannot be verified right now. Please wait for connection recovery before starting enrollment."}
              </span>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEnrollConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => enrollMutation.mutate()}
              disabled={!isOnline || isEnrolling || enrollMutation.isPending}
            >
              {enrollMutation.isPending && <Loader2 className="size-4 mr-2 animate-spin" />}
              Start Registration
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Fingerprint Name & Roll Number Dialog */}
      <Dialog
        open={Boolean(renameTarget)}
        onOpenChange={(open) => {
          if (!open) {
            setRenameTarget(null);
            setRenameValue("");
            setRollNumberValue("");
            setPositionValue("");
            setEditError(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit Fingerprint #{renameTarget?.fingerprint_id}</DialogTitle>
            <DialogDescription>
              Update the member name, roll number, and position assigned to this fingerprint
              template.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!renameTarget) return;
              const trimmedName = renameValue.trim();
              const trimmedRoll = rollNumberValue.trim();
              const normalizedPosition = positionValue.trim().toUpperCase();
              if (!trimmedName) {
                setEditError("Fingerprint name cannot be empty.");
                return;
              }
              if (!trimmedRoll) {
                setEditError("Roll number cannot be empty.");
                return;
              }
              const duplicate = fingerprints.find(
                (fp) =>
                  fp.id !== renameTarget.id &&
                  fp.device_id === renameTarget.device_id &&
                  fp.roll_number?.trim().toLowerCase() === trimmedRoll.toLowerCase(),
              );
              if (duplicate) {
                setEditError(
                  `Roll number "${trimmedRoll}" is already assigned to Fingerprint #${duplicate.fingerprint_id}.`,
                );
                return;
              }
              setEditError(null);
              renameMutation.mutate({
                id: renameTarget.id,
                name: trimmedName,
                roll_number: trimmedRoll,
                position: normalizedPosition,
              });
            }}
            className="space-y-4"
          >
            <div className="space-y-1.5">
              <label htmlFor="fp-edit-name" className="text-sm font-medium">
                Name
              </label>
              <Input
                id="fp-edit-name"
                value={renameValue}
                onChange={(e) => {
                  setRenameValue(e.target.value);
                  if (editError) setEditError(null);
                }}
                placeholder="Enter fingerprint name"
                maxLength={64}
                autoFocus
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="fp-edit-roll" className="text-sm font-medium">
                Roll Number
              </label>
              <Input
                id="fp-edit-roll"
                value={rollNumberValue}
                onChange={(e) => {
                  setRollNumberValue(e.target.value);
                  if (editError) setEditError(null);
                }}
                placeholder="e.g., CS23B001"
                maxLength={64}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="fp-edit-position" className="text-sm font-medium">
                Position
              </label>
              <Input
                id="fp-edit-position"
                value={positionValue}
                onChange={(e) => {
                  setPositionValue(e.target.value.toUpperCase());
                  if (editError) setEditError(null);
                }}
                style={{ textTransform: "uppercase" }}
                className="uppercase"
                placeholder="e.g., CHAIRMAN, VICE CHAIRMAN, SECRETARY"
                maxLength={64}
              />
            </div>
            {editError && (
              <p className="text-xs text-destructive flex items-center gap-1.5">
                <AlertCircle className="size-3.5 shrink-0" />
                <span>{editError}</span>
              </p>
            )}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setRenameTarget(null);
                  setRenameValue("");
                  setRollNumberValue("");
                  setPositionValue("");
                  setEditError(null);
                }}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={
                  !renameValue.trim() || !rollNumberValue.trim() || renameMutation.isPending
                }
              >
                {renameMutation.isPending && <Loader2 className="size-4 mr-2 animate-spin" />}
                Save Changes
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
