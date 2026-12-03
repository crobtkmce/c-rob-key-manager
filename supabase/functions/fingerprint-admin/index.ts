import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const HEARTBEAT_TIMEOUT_MS = 15_000;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function isDeviceOnline(
  device: { is_online?: boolean; last_seen_at?: string | null; last_heartbeat_at?: string | null } | null,
): boolean {
  const lastSeen = device?.last_seen_at ?? device?.last_heartbeat_at;
  if (!device || !device.is_online || !lastSeen) return false;
  const parsedMs = new Date(lastSeen).getTime();
  if (Number.isNaN(parsedMs)) return false;
  return Date.now() - parsedMs <= HEARTBEAT_TIMEOUT_MS;
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return jsonResponse({ error: "Missing Authorization header" }, 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
    const supabaseServiceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";

    const supabaseClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const jwt = authHeader.replace("Bearer ", "").trim();
    const {
      data: { user },
      error: userError,
    } = await supabaseClient.auth.getUser(jwt);

    if (userError || !user) {
      return jsonResponse({ error: "Unauthorized user" }, 401);
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (!profile || profile.role !== "admin") {
      return jsonResponse({ error: "Forbidden: Admin access required" }, 403);
    }

    const body = await req.json();
    const { action, device_id = "CROB_LOCKER_01" } = body;

    if (!action) {
      return jsonResponse({ error: "Missing action" }, 400);
    }

    // ==========================================
    // ACTION: enroll
    // ==========================================
    if (action === "enroll") {
      const { data: device, error: devErr } = await supabaseAdmin
        .from("hardware_devices")
        .select("*")
        .eq("device_id", device_id)
        .single();

      if (devErr || !device || !device.is_active) {
        return jsonResponse({ error: `Device ${device_id} not found or inactive` }, 404);
      }

      if (!isDeviceOnline(device)) {
        return jsonResponse(
          {
            error:
              "ESP32 device is offline. Please ensure the smart locker is powered on and connected to Wi-Fi before enrolling.",
          },
          409
        );
      }

      const { data: activeCmds } = await supabaseAdmin
        .from("device_commands")
        .select("command_id, command_type, status")
        .eq("device_id", device_id)
        .in("status", ["pending", "processing"]);

      if (activeCmds && activeCmds.length > 0) {
        return jsonResponse(
          { error: "Another command is already pending or processing on this device." },
          409
        );
      }

      const { data: command, error: cmdErr } = await supabaseAdmin
        .from("device_commands")
        .insert({
          device_id,
          command_type: "ENROLL_FINGERPRINT",
          payload: {
            lcd_message: "Register Finger",
            requested_by: user.id,
          },
          status: "pending",
          created_by: user.id,
        })
        .select()
        .single();

      if (cmdErr || !command) {
        return jsonResponse({ error: cmdErr?.message || "Failed to create enrollment command" }, 500);
      }

      await supabaseAdmin.from("audit_logs").insert({
        action: "fingerprint_enroll_requested",
        user_id: user.id,
      });

      return jsonResponse({ success: true, command });
    }

    // ==========================================
    // ACTION: rename
    // ==========================================
    if (action === "rename") {
      const { id, name } = body;
      const trimmedName = typeof name === "string" ? name.trim() : "";

      if (!id || !trimmedName || trimmedName.length > 64) {
        return jsonResponse({ error: "Valid fingerprint id and name (1-64 chars) are required" }, 400);
      }

      const { data: fingerprint, error: updErr } = await supabaseAdmin
        .from("fingerprints")
        .update({ name: trimmedName })
        .eq("id", id)
        .select()
        .single();

      if (updErr || !fingerprint) {
        return jsonResponse({ error: updErr?.message || "Fingerprint not found" }, 404);
      }

      await supabaseAdmin.from("audit_logs").insert({
        action: `fingerprint_renamed:${fingerprint.fingerprint_id}:${trimmedName}`,
        user_id: user.id,
      });

      return jsonResponse({ success: true, fingerprint });
    }

    // ==========================================
    // ACTION: delete
    // ==========================================
    if (action === "delete") {
      const { id } = body;
      if (!id) {
        return jsonResponse({ error: "Missing fingerprint record id" }, 400);
      }

      const { data: fp, error: fpErr } = await supabaseAdmin
        .from("fingerprints")
        .select("*")
        .eq("id", id)
        .single();

      if (fpErr || !fp) {
        return jsonResponse({ error: "Fingerprint record not found" }, 404);
      }

      const { data: device } = await supabaseAdmin
        .from("hardware_devices")
        .select("*")
        .eq("device_id", fp.device_id)
        .single();

      if (!isDeviceOnline(device)) {
        return jsonResponse(
          {
            error:
              "ESP32 device is offline. Deletion requires device confirmation so the template is removed from the sensor.",
          },
          409
        );
      }

      const { data: activeCmds } = await supabaseAdmin
        .from("device_commands")
        .select("command_id")
        .eq("device_id", fp.device_id)
        .in("status", ["pending", "processing"]);

      if (activeCmds && activeCmds.length > 0) {
        return jsonResponse(
          { error: "Another command is already pending or processing on this device." },
          409
        );
      }

      await supabaseAdmin
        .from("fingerprints")
        .update({ enrollment_status: "deleting" })
        .eq("id", fp.id);

      const { data: command, error: cmdErr } = await supabaseAdmin
        .from("device_commands")
        .insert({
          device_id: fp.device_id,
          command_type: "DELETE_FINGERPRINT",
          payload: {
            fingerprint_id: fp.fingerprint_id,
            record_id: fp.id,
          },
          status: "pending",
          created_by: user.id,
        })
        .select()
        .single();

      if (cmdErr || !command) {
        // Revert deleting status on failure to queue command
        await supabaseAdmin
          .from("fingerprints")
          .update({ enrollment_status: "completed" })
          .eq("id", fp.id);
        return jsonResponse({ error: cmdErr?.message || "Failed to queue delete command" }, 500);
      }

      await supabaseAdmin.from("audit_logs").insert({
        action: `fingerprint_delete_requested:${fp.fingerprint_id}`,
        user_id: user.id,
      });

      return jsonResponse({ success: true, command });
    }

    // ==========================================
    // ACTION: sync
    // ==========================================
    if (action === "sync") {
      const { data: device } = await supabaseAdmin
        .from("hardware_devices")
        .select("*")
        .eq("device_id", device_id)
        .single();

      if (!isDeviceOnline(device)) {
        return jsonResponse(
          { error: "ESP32 device is offline. Cannot request synchronization while offline." },
          409
        );
      }

      const { data: command, error: cmdErr } = await supabaseAdmin
        .from("device_commands")
        .insert({
          device_id,
          command_type: "SYNC_FINGERPRINTS",
          payload: { requested_by: user.id },
          status: "pending",
          created_by: user.id,
        })
        .select()
        .single();

      if (cmdErr || !command) {
        return jsonResponse({ error: cmdErr?.message || "Failed to queue sync command" }, 500);
      }

      return jsonResponse({ success: true, command });
    }

    // ==========================================
    // ACTION: cancel_command
    // ==========================================
    if (action === "cancel_command") {
      const { command_id } = body;
      if (!command_id) {
        return jsonResponse({ error: "Missing command_id" }, 400);
      }

      const { data: cmd } = await supabaseAdmin
        .from("device_commands")
        .select("*")
        .eq("command_id", command_id)
        .single();

      if (!cmd) {
        return jsonResponse({ error: "Command not found" }, 404);
      }

      if (cmd.status === "completed" || cmd.status === "failed") {
        return jsonResponse({ error: "Command already finalized" }, 400);
      }

      await supabaseAdmin
        .from("device_commands")
        .update({
          status: "failed",
          error_message: "Cancelled by administrator",
          completed_at: new Date().toISOString(),
        })
        .eq("command_id", command_id);

      if (cmd.command_type === "DELETE_FINGERPRINT" && cmd.payload?.record_id) {
        await supabaseAdmin
          .from("fingerprints")
          .update({ enrollment_status: "completed" })
          .eq("id", cmd.payload.record_id);
      }

      await supabaseAdmin
        .from("hardware_devices")
        .update({ current_operation: "idle" })
        .eq("device_id", cmd.device_id);

      return jsonResponse({ success: true });
    }

    return jsonResponse({ error: "Unknown action" }, 400);
  } catch (error) {
    console.error("fingerprint-admin error:", error);
    return jsonResponse({ error: "Internal Server Error" }, 500);
  }
});
