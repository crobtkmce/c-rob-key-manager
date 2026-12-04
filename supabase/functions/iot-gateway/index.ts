import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";

const LOCKER_API_SECRET = Deno.env.get("LOCKER_API_SECRET");
const OTP_HMAC_KEY = Deno.env.get("OTP_HMAC_KEY");

serve(async (req) => {
  try {
    // 1. Hardware Authorization (Fail-Closed)
    if (!LOCKER_API_SECRET) {
      console.error("Critical: LOCKER_API_SECRET environment variable is missing.");
      return new Response(JSON.stringify({ error: "Server Configuration Error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return new Response(JSON.stringify({ error: "Missing or invalid Authorization header" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const token = authHeader.replace("Bearer ", "").trim();
    if (!timingSafeEqual(token, LOCKER_API_SECRET)) {
      return new Response(JSON.stringify({ error: "Unauthorized Hardware" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const payload = await req.json();
    const { action, esp32_id, esp32_timestamp, idempotency_key } = payload;

    if (!action || !esp32_id || !esp32_timestamp || !idempotency_key) {
      return new Response(JSON.stringify({ error: "Missing required base fields" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    // Protect against severe replay attacks (event timestamp must be within 5 mins of server)
    const eventTime = new Date(esp32_timestamp).getTime();
    const nowTime = Date.now();
    if (Math.abs(nowTime - eventTime) > 5 * 60000) {
      return new Response(JSON.stringify({ error: "Timestamp too old or too far in future" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const supabaseAdmin = createClient(supabaseUrl, supabaseKey);

    // ==========================================
    // ACTION: validate_otp
    // ==========================================
    if (action === "validate_otp") {
      const { otp } = payload;
      if (!otp || typeof otp !== "string" || !/^[1-9]{6}$/.test(otp)) {
        return new Response(JSON.stringify({ error: "Invalid or malformed OTP format" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (!OTP_HMAC_KEY) {
        console.error("Critical: OTP_HMAC_KEY environment variable is missing.");
        return new Response(JSON.stringify({ error: "Server Configuration Error" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }

      // Compute keyed HMAC-SHA-256 and legacy unsalted SHA-256 for smooth transition
      const otpHmac = await computeHmacSha256(OTP_HMAC_KEY, otp);
      const otpLegacy = await computeSha256(otp);

      // Atomic validation, consumption, booking status check & rate limiting RPC
      const { data: result, error: rpcError } = await supabaseAdmin.rpc(
        "validate_and_consume_otp",
        {
          p_otp_hash: otpHmac,
          p_legacy_hash: otpLegacy,
          p_esp32_id: esp32_id,
          p_max_failures: 5,
          p_window_minutes: 5,
          p_lockout_minutes: 10,
        }
      );

      if (rpcError) {
        console.error("RPC Error in validate_and_consume_otp:", rpcError);
        return new Response(JSON.stringify({ error: "Internal Server Error" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (!result || !result.success) {
        await logHardwareEvent(
          supabaseAdmin,
          esp32_id,
          "authentication_failure",
          esp32_timestamp,
          idempotency_key,
        );
        return new Response(
          JSON.stringify({
            success: false,
            error: result?.error || "Authentication failed",
            locked_until: result?.locked_until,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        );
      }

      // Success: Log event and return unlock duration
      await logHardwareEvent(
        supabaseAdmin,
        esp32_id,
        "authentication_success",
        esp32_timestamp,
        idempotency_key,
        result.booking_id,
      );

      return new Response(
        JSON.stringify({
          success: true,
          unlock_duration: result.unlock_duration || 5000,
          booking_id: result.booking_id,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    // ==========================================
    // ACTION: report_event
    // ==========================================
    if (action === "report_event") {
      const { event_type, booking_id } = payload;
      if (!event_type)
        return new Response(JSON.stringify({ error: "Missing event_type" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });

      // 1. Check idempotency (insert event)
      const eventResult = await logHardwareEvent(
        supabaseAdmin,
        esp32_id,
        event_type,
        esp32_timestamp,
        idempotency_key,
        booking_id,
      );

      // If the event already existed (idempotency key collision), we gracefully acknowledge.
      if (eventResult.error && eventResult.error.code === "23505") {
        return new Response(JSON.stringify({ acknowledged: true, duplicate: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (eventResult.error) {
        throw new Error(eventResult.error.message);
      }

      // 2. State Machine Logic
      if (event_type === "key_removed" && booking_id) {
        // Need to find the user_id for this booking
        const { data: booking } = await supabaseAdmin
          .from("bookings")
          .select("user_id")
          .eq("id", booking_id)
          .single();
        if (booking) {
          // Strictly, we should check if the last event was locker_opened.
          // For resilience, if the key is removed and we know the booking, we start the session.
          await supabaseAdmin.from("key_sessions").insert({
            booking_id: booking_id,
            current_holder: booking.user_id,
            started_at: new Date(esp32_timestamp).toISOString(),
            status: "active",
          });
        }
      }

      if (event_type === "key_returned" && booking_id) {
        // Close the active session for this booking
        await supabaseAdmin
          .from("key_sessions")
          .update({
            ended_at: new Date(esp32_timestamp).toISOString(),
            status: "completed",
          })
          .eq("booking_id", booking_id)
          .eq("status", "active");
      }

      return new Response(JSON.stringify({ acknowledged: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    // ==========================================
    // ACTION: report_fingerprint_scan
    // ==========================================
    if (action === "report_fingerprint_scan") {
      const { purpose, user_id, fingerprint_id, status = "success", booking_id } = payload;

      if (!purpose || !user_id) {
        return new Response(JSON.stringify({ error: "Missing purpose or user_id" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      try {
        if (purpose === "attendance") {
          await supabaseAdmin.from("execom_attendance_logs").insert({
            user_id,
            scanned_at: new Date(esp32_timestamp).toISOString(),
            status,
            access_method: "fingerprint",
            device_id: esp32_id,
            metadata: { fingerprint_id, idempotency_key },
          });
        } else if (purpose === "key_access") {
          await supabaseAdmin.from("execom_key_access_logs").insert({
            user_id,
            booking_id: booking_id || null,
            scanned_at: new Date(esp32_timestamp).toISOString(),
            status,
            action: "checkout",
            access_method: "fingerprint",
            device_id: esp32_id,
            metadata: { fingerprint_id, idempotency_key },
          });
        } else {
          return new Response(JSON.stringify({ error: "Invalid purpose" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }

        return new Response(JSON.stringify({ acknowledged: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    // ==========================================
    // DEVICE VALIDATION FOR FINGERPRINT & COMMAND OPS
    // ==========================================
    const { data: deviceRecord } = await supabaseAdmin
      .from("hardware_devices")
      .select("device_id, is_active")
      .eq("device_id", esp32_id)
      .maybeSingle();

    if (!deviceRecord || !deviceRecord.is_active) {
      return new Response(JSON.stringify({ error: "Unknown or inactive hardware device" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }

    // ==========================================
    // ACTION: heartbeat
    // ==========================================
    if (action === "heartbeat") {
      const { current_operation = "idle", firmware_version } = payload;
      const nowIso = new Date().toISOString();

      const updateFields: Record<string, unknown> = {
        is_online: true,
        last_heartbeat_at: nowIso,
        last_seen_at: nowIso,
        current_operation: typeof current_operation === "string" ? current_operation : "idle",
      };
      if (typeof firmware_version === "string" && firmware_version.trim()) {
        updateFields.firmware_version = firmware_version.trim();
      }

      await supabaseAdmin
        .from("hardware_devices")
        .update(updateFields)
        .eq("device_id", esp32_id);

      const { count: pendingCount } = await supabaseAdmin
        .from("device_commands")
        .select("*", { count: "exact", head: true })
        .eq("device_id", esp32_id)
        .eq("status", "pending");

      return new Response(
        JSON.stringify({
          success: true,
          server_time: nowIso,
          pending_commands: pendingCount ?? 0,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // ==========================================
    // ACTION: fetch_pending_commands
    // ==========================================
    if (action === "fetch_pending_commands") {
      const nowIso = new Date().toISOString();
      await supabaseAdmin
        .from("hardware_devices")
        .update({ is_online: true, last_heartbeat_at: nowIso, last_seen_at: nowIso })
        .eq("device_id", esp32_id);

      const { data: commands, error: cmdErr } = await supabaseAdmin
        .from("device_commands")
        .select("command_id, device_id, command_type, payload, status, priority, progress_stage, created_at")
        .eq("device_id", esp32_id)
        .eq("status", "pending")
        .order("priority", { ascending: false })
        .order("created_at", { ascending: true })
        .limit(10);

      if (cmdErr) {
        return new Response(JSON.stringify({ error: cmdErr.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(
        JSON.stringify({ success: true, commands: commands ?? [] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // ==========================================
    // ACTION: acknowledge_command
    // ==========================================
    if (action === "acknowledge_command") {
      const { command_id } = payload;
      if (!command_id) {
        return new Response(JSON.stringify({ error: "Missing command_id" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const nowIso = new Date().toISOString();
      const { data: cmd, error: cmdErr } = await supabaseAdmin
        .from("device_commands")
        .update({ status: "processing", acknowledged_at: nowIso })
        .eq("command_id", command_id)
        .eq("device_id", esp32_id)
        .in("status", ["pending", "processing"])
        .select()
        .maybeSingle();

      if (cmdErr) {
        return new Response(JSON.stringify({ error: cmdErr.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (!cmd) {
        return new Response(JSON.stringify({ error: "Pending command not found" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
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
          is_online: true,
          last_heartbeat_at: nowIso,
          last_seen_at: nowIso,
          current_operation: opMap[cmd.command_type] ?? "processing",
        })
        .eq("device_id", esp32_id);

      return new Response(
        JSON.stringify({ success: true, command: cmd }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // ==========================================
    // ACTION: report_enrollment
    // ==========================================
    if (action === "report_enrollment") {
      const { command_id, success, fingerprint_id, error_message } = payload;
      if (!command_id || typeof success !== "boolean") {
        return new Response(JSON.stringify({ error: "Missing command_id or success boolean" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const nowIso = new Date().toISOString();

      if (success) {
        if (!Number.isInteger(fingerprint_id) || fingerprint_id <= 0) {
          return new Response(JSON.stringify({ error: "Valid positive integer fingerprint_id required" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }

        const { data: existingSlot } = await supabaseAdmin
          .from("fingerprints")
          .select("id, name, roll_number, enrollment_status")
          .eq("device_id", esp32_id)
          .eq("fingerprint_id", fingerprint_id)
          .maybeSingle();

        const assignedName =
          existingSlot?.enrollment_status === "completed" &&
          typeof existingSlot.name === "string" &&
          existingSlot.name.trim().length > 0 &&
          existingSlot.name.trim() !== "Unnamed Fingerprint"
            ? existingSlot.name.trim()
            : "Unnamed Fingerprint";

        const assignedRollNumber =
          existingSlot?.enrollment_status === "completed" &&
          typeof existingSlot.roll_number === "string" &&
          existingSlot.roll_number.trim().length > 0
            ? existingSlot.roll_number.trim()
            : `ROLLNO${fingerprint_id}`;

        const { data: fp, error: fpErr } = await supabaseAdmin
          .from("fingerprints")
          .upsert(
            {
              fingerprint_id,
              device_id: esp32_id,
              name: assignedName,
              roll_number: assignedRollNumber,
              status: "execom",
              enrollment_status: "completed",
            },
            { onConflict: "device_id,fingerprint_id" }
          )
          .select()
          .single();

        if (fpErr) {
          return new Response(JSON.stringify({ error: fpErr.message }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }

        await supabaseAdmin
          .from("device_commands")
          .update({
            status: "completed",
            result: { fingerprint_id, record_id: fp.id },
            completed_at: nowIso,
          })
          .eq("command_id", command_id)
          .eq("device_id", esp32_id);

        await supabaseAdmin
          .from("hardware_devices")
          .update({ current_operation: "idle", last_heartbeat_at: nowIso, last_seen_at: nowIso })
          .eq("device_id", esp32_id);

        await logHardwareEvent(supabaseAdmin, esp32_id, "fingerprint_enrolled", esp32_timestamp, idempotency_key);

        return new Response(
          JSON.stringify({ success: true, fingerprint: fp }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      } else {
        await supabaseAdmin
          .from("device_commands")
          .update({
            status: "failed",
            error_message: error_message || "Fingerprint enrollment failed on sensor",
            completed_at: nowIso,
          })
          .eq("command_id", command_id)
          .eq("device_id", esp32_id);

        await supabaseAdmin
          .from("hardware_devices")
          .update({ current_operation: "idle", last_heartbeat_at: nowIso, last_seen_at: nowIso })
          .eq("device_id", esp32_id);

        await logHardwareEvent(supabaseAdmin, esp32_id, "fingerprint_enroll_failed", esp32_timestamp, idempotency_key);

        return new Response(
          JSON.stringify({ success: true, recorded_failure: true }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    // ==========================================
    // ACTION: report_deletion
    // ==========================================
    if (action === "report_deletion") {
      const { command_id, fingerprint_id, success, error_message } = payload;
      if (!command_id || typeof success !== "boolean" || !Number.isInteger(fingerprint_id)) {
        return new Response(
          JSON.stringify({ error: "Missing command_id, fingerprint_id, or success boolean" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const nowIso = new Date().toISOString();

      if (success) {
        await supabaseAdmin
          .from("fingerprints")
          .delete()
          .eq("device_id", esp32_id)
          .eq("fingerprint_id", fingerprint_id);

        await supabaseAdmin
          .from("device_commands")
          .update({
            status: "completed",
            result: { fingerprint_id, deleted: true },
            completed_at: nowIso,
          })
          .eq("command_id", command_id)
          .eq("device_id", esp32_id);

        await supabaseAdmin
          .from("hardware_devices")
          .update({ current_operation: "idle", last_heartbeat_at: nowIso, last_seen_at: nowIso })
          .eq("device_id", esp32_id);

        await logHardwareEvent(supabaseAdmin, esp32_id, "fingerprint_deleted", esp32_timestamp, idempotency_key);

        return new Response(
          JSON.stringify({ success: true, deleted: true, fingerprint_id }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      } else {
        // Restore record status if sensor deletion failed
        await supabaseAdmin
          .from("fingerprints")
          .update({ enrollment_status: "completed" })
          .eq("device_id", esp32_id)
          .eq("fingerprint_id", fingerprint_id)
          .eq("enrollment_status", "deleting");

        await supabaseAdmin
          .from("device_commands")
          .update({
            status: "failed",
            error_message: error_message || "Failed to delete template from sensor",
            completed_at: nowIso,
          })
          .eq("command_id", command_id)
          .eq("device_id", esp32_id);

        await supabaseAdmin
          .from("hardware_devices")
          .update({ current_operation: "idle", last_heartbeat_at: nowIso, last_seen_at: nowIso })
          .eq("device_id", esp32_id);

        return new Response(
          JSON.stringify({ success: true, recorded_failure: true }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    // ==========================================
    // ACTION: fetch_authorized_fingerprints
    // ==========================================
    if (action === "fetch_authorized_fingerprints") {
      const { data: fingerprints, error: fpErr } = await supabaseAdmin
        .from("fingerprints")
        .select("fingerprint_id, name, roll_number, status, enrollment_status")
        .eq("device_id", esp32_id)
        .eq("enrollment_status", "completed")
        .eq("status", "execom")
        .order("fingerprint_id", { ascending: true });

      if (fpErr) {
        return new Response(JSON.stringify({ error: fpErr.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(
        JSON.stringify({ success: true, fingerprints: fingerprints ?? [] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // ==========================================
    // ACTION: verify_fingerprint
    // ==========================================
    if (action === "verify_fingerprint") {
      const { fingerprint_id } = payload;
      if (!Number.isInteger(fingerprint_id) || fingerprint_id <= 0) {
        return new Response(JSON.stringify({ error: "Valid positive integer fingerprint_id required" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      const { data: fp } = await supabaseAdmin
        .from("fingerprints")
        .select("id, fingerprint_id, name, roll_number, status, enrollment_status")
        .eq("device_id", esp32_id)
        .eq("fingerprint_id", fingerprint_id)
        .maybeSingle();

      const authorized = Boolean(fp && fp.enrollment_status === "completed" && fp.status === "execom");

      await logHardwareEvent(
        supabaseAdmin,
        esp32_id,
        authorized ? "fingerprint_auth_success" : "fingerprint_auth_denied",
        esp32_timestamp,
        idempotency_key
      );

      if (!authorized) {
        return new Response(
          JSON.stringify({
            success: true,
            authorized: false,
            error: fp ? `Fingerprint status is '${fp.status}', execom required` : "Fingerprint not registered",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      return new Response(
        JSON.stringify({
          success: true,
          authorized: true,
          fingerprint_id: fp.fingerprint_id,
          name: fp.name,
          roll_number: fp.roll_number,
          status: fp.status,
          unlock_duration: 5000,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // ==========================================
    // ACTION: sync_fingerprints
    // ==========================================
    if (action === "sync_fingerprints") {
      const { command_id, sensor_ids = [] } = payload;
      const nowIso = new Date().toISOString();

      const { data: dbFingerprints, error: fpErr } = await supabaseAdmin
        .from("fingerprints")
        .select("id, fingerprint_id, name, roll_number, status, enrollment_status")
        .eq("device_id", esp32_id)
        .eq("enrollment_status", "completed")
        .order("fingerprint_id", { ascending: true });

      if (fpErr) {
        return new Response(JSON.stringify({ error: fpErr.message }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        });
      }

      const validSensorIds = Array.isArray(sensor_ids)
        ? sensor_ids.filter((id) => Number.isInteger(id) && id > 0)
        : [];
      const dbIds = (dbFingerprints ?? []).map((f) => f.fingerprint_id);

      const missingOnSensor = dbIds.filter((id) => !validSensorIds.includes(id));
      const extraOnSensor = validSensorIds.filter((id) => !dbIds.includes(id));

      if (command_id) {
        await supabaseAdmin
          .from("device_commands")
          .update({
            status: "completed",
            result: {
              db_count: dbIds.length,
              sensor_count: validSensorIds.length,
              missing_on_sensor: missingOnSensor,
              extra_on_sensor: extraOnSensor,
            },
            completed_at: nowIso,
          })
          .eq("command_id", command_id)
          .eq("device_id", esp32_id);
      }

      await supabaseAdmin
        .from("hardware_devices")
        .update({
          is_online: true,
          last_sync_at: nowIso,
          last_heartbeat_at: nowIso,
          last_seen_at: nowIso,
          current_operation: "idle",
        })
        .eq("device_id", esp32_id);

      return new Response(
        JSON.stringify({
          success: true,
          authorized_fingerprints: (dbFingerprints ?? []).filter((f) => f.status === "execom"),
          missing_on_sensor: missingOnSensor,
          extra_on_sensor: extraOnSensor,
          synced_at: nowIso,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    return new Response(JSON.stringify({ error: "Unknown action" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Unexpected error:", error);
    return new Response(JSON.stringify({ error: "Internal Server Error" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

// Helper to log hardware events
async function logHardwareEvent(
  supabaseAdmin: any,
  esp32_id: string,
  event_type: string,
  esp32_timestamp: string,
  idempotency_key: string,
  booking_id?: string,
) {
  return await supabaseAdmin.from("hardware_events").insert({
    esp32_id,
    event_type,
    booking_id: booking_id || null,
    esp32_timestamp: new Date(esp32_timestamp).toISOString(),
    idempotency_key,
  });
}

/**
 * Constant-time string comparison to prevent timing side-channel attacks
 */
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

/**
 * Compute keyed HMAC-SHA-256 hex string using Web Crypto API
 */
async function computeHmacSha256(keyStr: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const keyData = encoder.encode(keyStr);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Compute standard SHA-256 hex string (legacy fallback)
 */
async function computeSha256(message: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(message);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
