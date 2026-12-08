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
      .select("role, full_name, email")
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

      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc(
        "enqueue_priority_enroll_command",
        {
          p_device_id: device_id,
          p_requested_by: user.id,
        }
      );

      if (rpcErr || !rpcResult) {
        return jsonResponse(
          { error: rpcErr?.message || "Failed to create priority enrollment command" },
          500
        );
      }

      if (rpcResult.already_active) {
        return jsonResponse(
          {
            error: "A fingerprint registration is already in progress on this device.",
            command: rpcResult.command,
          },
          409
        );
      }

      const command = rpcResult.command;

      await supabaseAdmin.from("admin_activity_logs").insert({
        admin_id: user.id,
        admin_name: profile.full_name,
        admin_email: profile.email,
        admin_role: profile.role,
        action_category: "fingerprint",
        action_type: "Fingerprint Registration Initiated",
        target_record_id: command.command_id,
        status: "success",
        details: `Queued priority fingerprint enrollment on ${device_id}`,
      });

      return jsonResponse({
        success: true,
        command,
        superseded_count: rpcResult.superseded_count ?? 0,
        interrupted_count: rpcResult.interrupted_count ?? 0,
      });
    }

    // ==========================================
    // ACTION: rename / update_metadata / update_position (name, roll_number, and/or position)
    // ==========================================
    if (action === "rename" || action === "update_metadata" || action === "update_position") {
      const { id, name, fingerprint_name, roll_number, rollNumber, position } = body;
      if (!id || typeof id !== "string") {
        return jsonResponse({ error: "Valid fingerprint id is required" }, 400);
      }

      const rawName = fingerprint_name !== undefined ? fingerprint_name : name;
      const rawRoll = roll_number !== undefined ? roll_number : rollNumber;
      const hasName = rawName !== undefined;
      const hasRoll = rawRoll !== undefined;
      const hasPosition = position !== undefined;

      if (!hasName && !hasRoll && !hasPosition) {
        return jsonResponse(
          { error: "At least one of name, roll_number, or position is required" },
          400
        );
      }

      const updates: Record<string, string | null> = {};

      if (hasName) {
        const trimmedName = typeof rawName === "string" ? rawName.trim() : "";
        if (!trimmedName || trimmedName.length > 64) {
          return jsonResponse({ error: "Valid fingerprint name (1-64 chars) is required" }, 400);
        }
        updates.name = trimmedName;
      }

      if (hasRoll) {
        const trimmedRoll = typeof rawRoll === "string" ? rawRoll.trim() : "";
        if (!trimmedRoll || trimmedRoll.length > 64) {
          return jsonResponse({ error: "Valid roll_number (1-64 chars) is required" }, 400);
        }
        updates.roll_number = trimmedRoll;
      }

      if (hasPosition) {
        const normalizedPosition =
          typeof position === "string" ? position.trim().toUpperCase() : "";
        if (normalizedPosition.length > 64) {
          return jsonResponse({ error: "Position must be 64 characters or fewer" }, 400);
        }
        updates.position = normalizedPosition.length > 0 ? normalizedPosition : null;
      }

      const { data: existingFp, error: fetchErr } = await supabaseAdmin
        .from("fingerprints")
        .select("id, device_id, fingerprint_id, name, roll_number, position")
        .eq("id", id)
        .maybeSingle();

      if (fetchErr || !existingFp) {
        return jsonResponse({ error: fetchErr?.message || "Fingerprint not found" }, 404);
      }

      if (updates.roll_number) {
        const { data: deviceRows, error: dupCheckErr } = await supabaseAdmin
          .from("fingerprints")
          .select("id, roll_number")
          .eq("device_id", existingFp.device_id)
          .neq("id", id);

        if (dupCheckErr) {
          return jsonResponse({ error: dupCheckErr.message }, 500);
        }

        const normalizedTarget = updates.roll_number.toLowerCase();
        const duplicate = (deviceRows ?? []).some(
          (row) => typeof row.roll_number === "string" && row.roll_number.trim().toLowerCase() === normalizedTarget
        );

        if (duplicate) {
          return jsonResponse(
            { error: `Roll number "${updates.roll_number}" is already assigned to another fingerprint.` },
            409
          );
        }
      }

      const { data: fingerprint, error: updErr } = await supabaseAdmin
        .from("fingerprints")
        .update(updates)
        .eq("id", id)
        .select()
        .single();

      if (updErr || !fingerprint) {
        const status = updErr?.code === "23505" ? 409 : 400;
        return jsonResponse(
          {
            error:
              updErr?.code === "23505"
                ? "Roll number is already assigned to another fingerprint."
                : updErr?.message || "Failed to update fingerprint",
          },
          status
        );
      }

      const posUpdated = hasPosition && updates.position !== existingFp.position;
      const actionType =
        posUpdated && !hasName && !hasRoll
          ? "Position Updated"
          : "Fingerprint Updated";

      await supabaseAdmin.from("admin_activity_logs").insert({
        admin_id: user.id,
        admin_name: profile.full_name,
        admin_email: profile.email,
        admin_role: profile.role,
        action_category: "fingerprint",
        action_type: actionType,
        target_user_id: fingerprint.user_id ?? null,
        target_name: fingerprint.name,
        target_record_id: fingerprint.id,
        previous_value: posUpdated ? (existingFp.position || "NONE") : `${existingFp.name} (${existingFp.roll_number})`,
        new_value: posUpdated ? (fingerprint.position || "NONE") : `${fingerprint.name} (${fingerprint.roll_number})`,
        status: "success",
        details:
          posUpdated && !hasName && !hasRoll
            ? `Updated position for ${fingerprint.name} (#${fingerprint.fingerprint_id}): ${existingFp.position || "NONE"} → ${fingerprint.position || "NONE"}`
            : `Updated fingerprint #${fingerprint.fingerprint_id}: ${fingerprint.name} (${fingerprint.roll_number})${fingerprint.position ? `, Position: ${fingerprint.position}` : ""}`,
      });

      return jsonResponse({ success: true, fingerprint });
    }

    // ==========================================
    // ACTION: set_status (activate / deactivate without sensor communication)
    // ==========================================
    if (action === "set_status") {
      const { id, status } = body;
      const allowedStatuses = ["execom", "admin", "inactive", "revoked"];
      if (!id || typeof status !== "string" || !allowedStatuses.includes(status)) {
        return jsonResponse(
          { error: "Valid fingerprint id and status (execom, admin, inactive, revoked) are required" },
          400
        );
      }

      const { data: fingerprint, error: updErr } = await supabaseAdmin
        .from("fingerprints")
        .update({ status })
        .eq("id", id)
        .select()
        .single();

      if (updErr || !fingerprint) {
        return jsonResponse({ error: updErr?.message || "Fingerprint not found" }, 404);
      }

      await supabaseAdmin.from("admin_activity_logs").insert({
        admin_id: user.id,
        admin_name: profile.full_name,
        admin_email: profile.email,
        admin_role: profile.role,
        action_category: "fingerprint",
        action_type: "Fingerprint Status Updated",
        target_user_id: fingerprint.user_id ?? null,
        target_name: fingerprint.name,
        target_record_id: fingerprint.id,
        new_value: status.toUpperCase(),
        status: "success",
        details: `Set fingerprint #${fingerprint.fingerprint_id} (${fingerprint.name}) status to ${status}`,
      });

      return jsonResponse({ success: true, fingerprint });
    }

    // ==========================================
    // ACTION: recover_delete (cleanup DB record after confirmed sensor deletion)
    // ==========================================
    if (action === "recover_delete") {
      const { id } = body;
      if (!id) {
        return jsonResponse({ error: "Missing fingerprint record id" }, 400);
      }

      const { data: fp } = await supabaseAdmin
        .from("fingerprints")
        .select("*")
        .eq("id", id)
        .maybeSingle();

      if (!fp) {
        return jsonResponse({ success: true, already_deleted: true });
      }

      const { error: delErr } = await supabaseAdmin
        .from("fingerprints")
        .delete()
        .eq("id", id);

      if (delErr) {
        return jsonResponse({ error: delErr.message }, 500);
      }

      await supabaseAdmin.from("admin_activity_logs").insert({
        admin_id: user.id,
        admin_name: profile.full_name,
        admin_email: profile.email,
        admin_role: profile.role,
        action_category: "fingerprint",
        action_type: "Fingerprint Deleted",
        target_user_id: fp.user_id ?? null,
        target_name: fp.name,
        target_record_id: fp.id,
        previous_value: `#${fp.fingerprint_id} (${fp.name})`,
        new_value: "DELETED",
        status: "success",
        details: `Cleaned up deleted fingerprint #${fp.fingerprint_id} (${fp.name})`,
      });

      return jsonResponse({ success: true, recovered: true, fingerprint_id: fp.fingerprint_id });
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

      await supabaseAdmin.from("admin_activity_logs").insert({
        admin_id: user.id,
        admin_name: profile.full_name,
        admin_email: profile.email,
        admin_role: profile.role,
        action_category: "fingerprint",
        action_type: "Fingerprint Deletion Requested",
        target_user_id: fp.user_id ?? null,
        target_name: fp.name,
        target_record_id: fp.id,
        previous_value: `#${fp.fingerprint_id} (${fp.name})`,
        status: "success",
        details: `Queued deletion of fingerprint #${fp.fingerprint_id} (${fp.name}) on ${fp.device_id}`,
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

      if (
        cmd.status === "completed" ||
        cmd.status === "failed" ||
        cmd.status === "cancelled" ||
        cmd.status === "superseded"
      ) {
        return jsonResponse({ error: "Command already finalized" }, 400);
      }

      await supabaseAdmin
        .from("device_commands")
        .update({
          status: "cancelled",
          progress_stage: "failed",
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
