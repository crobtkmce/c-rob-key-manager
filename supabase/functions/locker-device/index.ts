import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";

const DEFAULT_DEVICE_ID = "CROB_LOCKER_01";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    let diff = 1;
    for (let i = 0; i < a.length; i++) {
      diff |= a.charCodeAt(i) ^ a.charCodeAt(i);
    }
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

serve(async (req) => {
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  try {
    // 1. Fail-closed device authentication using DEVICE_SECRET
    const DEVICE_SECRET = Deno.env.get("DEVICE_SECRET");
    if (!DEVICE_SECRET) {
      console.error("Critical: DEVICE_SECRET environment variable is missing.");
      return jsonResponse({ error: "Server Configuration Error" }, 500);
    }

    const authHeader = req.headers.get("Authorization");
    const xDeviceSecret = req.headers.get("x-device-secret");
    let providedSecret = "";

    if (authHeader && authHeader.startsWith("Bearer ")) {
      providedSecret = authHeader.slice(7).trim();
    } else if (xDeviceSecret) {
      providedSecret = xDeviceSecret.trim();
    }

    if (!providedSecret || !timingSafeEqual(providedSecret, DEVICE_SECRET)) {
      return jsonResponse({ error: "Unauthorized Hardware" }, 401);
    }

    const payload = await req.json();
    const url = new URL(req.url);
    const action = payload.action ?? payload.operation ?? url.searchParams.get("action");
    const device_id =
      typeof payload.device_id === "string" && payload.device_id.trim()
        ? payload.device_id.trim()
        : typeof payload.esp32_id === "string" && payload.esp32_id.trim()
          ? payload.esp32_id.trim()
          : DEFAULT_DEVICE_ID;

    if (!action || typeof action !== "string") {
      return jsonResponse({ error: "Missing action" }, 400);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey);

    // 2. Verify registered, active device
    const { data: deviceRecord } = await supabaseAdmin
      .from("hardware_devices")
      .select("device_id, is_active")
      .eq("device_id", device_id)
      .maybeSingle();

    if (!deviceRecord || !deviceRecord.is_active) {
      return jsonResponse({ error: `Unknown or inactive device: ${device_id}` }, 403);
    }

    const nowIso = new Date().toISOString();

    // ==========================================
    // 1. OPERATION: heartbeat
    // ==========================================
    if (action === "heartbeat") {
      const ipAddress = payload.ip_address ?? payload.ip ?? null;
      const wifiStatus =
        payload.wifi_status ??
        (payload.rssi !== undefined ? `RSSI ${payload.rssi} dBm` : null);
      const deviceState = payload.device_state ?? payload.state ?? null;
      const currentOp =
        typeof payload.current_operation === "string"
          ? payload.current_operation
          : typeof deviceState === "string"
            ? deviceState
            : "idle";

      const updateFields: Record<string, unknown> = {
        is_online: true,
        last_seen_at: nowIso,
        last_heartbeat_at: nowIso,
        current_operation: currentOp,
      };

      if (typeof ipAddress === "string" && ipAddress.trim()) {
        updateFields.ip_address = ipAddress.trim();
      }
      if (typeof wifiStatus === "string" && wifiStatus.trim()) {
        updateFields.wifi_status = wifiStatus.trim();
      }
      if (typeof deviceState === "string" && deviceState.trim()) {
        updateFields.device_state = deviceState.trim();
      }
      if (typeof payload.firmware_version === "string" && payload.firmware_version.trim()) {
        updateFields.firmware_version = payload.firmware_version.trim();
      }

      const { error: updErr } = await supabaseAdmin
        .from("hardware_devices")
        .update(updateFields)
        .eq("device_id", device_id);

      if (updErr) {
        return jsonResponse({ error: updErr.message }, 500);
      }

      return jsonResponse({
        success: true,
        device_id,
        is_online: true,
        last_seen: nowIso,
        server_time: nowIso,
      });
    }

    // ==========================================
    // 2. OPERATION: poll_commands
    // ==========================================
    if (action === "poll_commands") {
      await supabaseAdmin
        .from("hardware_devices")
        .update({ is_online: true, last_seen_at: nowIso, last_heartbeat_at: nowIso })
        .eq("device_id", device_id);

      // Fetch next pending command
      const { data: nextCmd, error: fetchErr } = await supabaseAdmin
        .from("device_commands")
        .select("command_id, device_id, command_type, payload, status, created_at")
        .eq("device_id", device_id)
        .eq("status", "pending")
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();

      if (fetchErr) {
        return jsonResponse({ error: fetchErr.message }, 500);
      }

      if (!nextCmd) {
        return jsonResponse({
          success: true,
          has_command: false,
          command: null,
          commands: [],
        });
      }

      // Atomically mark as processing so it is never re-delivered on subsequent polls
      const { data: claimedCmd, error: claimErr } = await supabaseAdmin
        .from("device_commands")
        .update({ status: "processing", acknowledged_at: nowIso })
        .eq("command_id", nextCmd.command_id)
        .eq("status", "pending")
        .select("command_id, device_id, command_type, payload, status, created_at, acknowledged_at")
        .maybeSingle();

      if (claimErr) {
        return jsonResponse({ error: claimErr.message }, 500);
      }

      if (!claimedCmd) {
        // Already claimed by a concurrent poll
        return jsonResponse({
          success: true,
          has_command: false,
          command: null,
          commands: [],
        });
      }

      const opMap: Record<string, string> = {
        ENROLL_FINGERPRINT: "enrolling",
        DELETE_FINGERPRINT: "deleting",
        SYNC_FINGERPRINTS: "syncing",
      };

      await supabaseAdmin
        .from("hardware_devices")
        .update({
          current_operation: opMap[claimedCmd.command_type] ?? "processing",
        })
        .eq("device_id", device_id);

      return jsonResponse({
        success: true,
        has_command: true,
        command: claimedCmd,
        commands: [claimedCmd],
      });
    }

    // ==========================================
    // 3. OPERATION: command_result
    // ==========================================
    if (action === "command_result") {
      const { command_id, success, message = "", fingerprint_id } = payload;

      if (!command_id || typeof success !== "boolean") {
        return jsonResponse({ error: "Missing command_id or success boolean" }, 400);
      }

      const { data: cmd, error: cmdFetchErr } = await supabaseAdmin
        .from("device_commands")
        .select("*")
        .eq("command_id", command_id)
        .eq("device_id", device_id)
        .maybeSingle();

      if (cmdFetchErr) {
        return jsonResponse({ error: cmdFetchErr.message }, 500);
      }
      if (!cmd) {
        return jsonResponse({ error: "Command not found for this device" }, 404);
      }

      let savedFingerprint: unknown = null;

      if (success) {
        if (cmd.command_type === "ENROLL_FINGERPRINT") {
          const parsedFpId =
            typeof fingerprint_id === "number" ? fingerprint_id : Number(fingerprint_id);
          if (!Number.isInteger(parsedFpId) || parsedFpId <= 0) {
            return jsonResponse(
              { error: "Valid positive integer fingerprint_id is required on enrollment success" },
              400
            );
          }

          const { data: fp, error: fpErr } = await supabaseAdmin
            .from("fingerprints")
            .upsert(
              {
                fingerprint_id: parsedFpId,
                device_id,
                name: "Unnamed Fingerprint",
                status: "execom",
                enrollment_status: "completed",
              },
              { onConflict: "device_id,fingerprint_id" }
            )
            .select()
            .single();

          if (fpErr) {
            return jsonResponse({ error: fpErr.message }, 500);
          }
          savedFingerprint = fp;
        } else if (cmd.command_type === "DELETE_FINGERPRINT") {
          const targetFpId =
            typeof fingerprint_id === "number"
              ? fingerprint_id
              : Number(fingerprint_id ?? cmd.payload?.fingerprint_id);
          if (Number.isInteger(targetFpId) && targetFpId > 0) {
            await supabaseAdmin
              .from("fingerprints")
              .delete()
              .eq("device_id", device_id)
              .eq("fingerprint_id", targetFpId);
          }
        } else if (cmd.command_type === "SYNC_FINGERPRINTS") {
          await supabaseAdmin
            .from("hardware_devices")
            .update({ last_sync_at: nowIso })
            .eq("device_id", device_id);
        }

        await supabaseAdmin
          .from("device_commands")
          .update({
            status: "completed",
            result: {
              fingerprint_id: fingerprint_id ?? null,
              message: message || "Success",
            },
            completed_at: nowIso,
          })
          .eq("command_id", command_id);
      } else {
        if (cmd.command_type === "DELETE_FINGERPRINT" && cmd.payload?.record_id) {
          await supabaseAdmin
            .from("fingerprints")
            .update({ enrollment_status: "completed" })
            .eq("id", cmd.payload.record_id)
            .eq("enrollment_status", "deleting");
        }

        await supabaseAdmin
          .from("device_commands")
          .update({
            status: "failed",
            error_message: message || "Command failed on device",
            completed_at: nowIso,
          })
          .eq("command_id", command_id);
      }

      await supabaseAdmin
        .from("hardware_devices")
        .update({
          is_online: true,
          current_operation: "idle",
          last_seen_at: nowIso,
          last_heartbeat_at: nowIso,
        })
        .eq("device_id", device_id);

      return jsonResponse({
        success: true,
        command_id,
        status: success ? "completed" : "failed",
        fingerprint_id: fingerprint_id ?? null,
        fingerprint: savedFingerprint,
      });
    }

    // ==========================================
    // 4. OPERATION: authorize_fingerprint
    // ==========================================
    if (action === "authorize_fingerprint") {
      const parsedFpId =
        typeof payload.fingerprint_id === "number"
          ? payload.fingerprint_id
          : Number(payload.fingerprint_id);

      if (!Number.isInteger(parsedFpId) || parsedFpId <= 0) {
        return jsonResponse({ error: "Valid positive integer fingerprint_id is required" }, 400);
      }

      const { data: fp, error: fpErr } = await supabaseAdmin
        .from("fingerprints")
        .select("id, fingerprint_id, name, status, enrollment_status")
        .eq("device_id", device_id)
        .eq("fingerprint_id", parsedFpId)
        .maybeSingle();

      if (fpErr) {
        return jsonResponse({ error: fpErr.message }, 500);
      }

      const authorized = Boolean(
        fp && fp.enrollment_status === "completed" && fp.status === "execom"
      );

      // Update device last_seen
      await supabaseAdmin
        .from("hardware_devices")
        .update({ is_online: true, last_seen_at: nowIso, last_heartbeat_at: nowIso })
        .eq("device_id", device_id);

      return jsonResponse({
        success: true,
        authorized,
        fingerprint_id: parsedFpId,
        name: fp?.name ?? null,
        role: fp?.status ?? null,
        status: fp?.status ?? null,
        unlock_duration: authorized ? 5000 : 0,
        message: authorized
          ? "Authorized ExeCom fingerprint"
          : fp
            ? `Access denied: status is '${fp.status}'`
            : "Fingerprint not registered",
      });
    }

    return jsonResponse({ error: `Unknown action: ${action}` }, 400);
  } catch (error) {
    console.error("locker-device error:", error);
    return jsonResponse({ error: "Internal Server Error" }, 500);
  }
});
