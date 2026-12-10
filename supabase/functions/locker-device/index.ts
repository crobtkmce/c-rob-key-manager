import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";
import nodemailer from "npm:nodemailer@6.9.7";

const DEFAULT_DEVICE_ID = "CROB_LOCKER_01";

function classifyBatteryStatus(pct: number): "Healthy" | "Good" | "Low" | "Critical" {
  if (pct >= 80) return "Healthy";
  if (pct >= 50) return "Good";
  if (pct >= 20) return "Low";
  return "Critical";
}

function parseBatteryTelemetry(payload: Record<string, unknown>): {
  provided: boolean;
  valid: boolean;
  error?: string;
  percentage?: number;
  voltage?: number | null;
  status?: "Healthy" | "Good" | "Low" | "Critical";
} {
  const hasPct = payload.battery_percentage !== undefined && payload.battery_percentage !== null;
  const hasVolt = payload.battery_voltage !== undefined && payload.battery_voltage !== null;
  if (!hasPct && !hasVolt) {
    return { provided: false, valid: false };
  }
  if (!hasPct) {
    return { provided: true, valid: false, error: "battery_percentage is required when sending battery telemetry" };
  }

  const pct = typeof payload.battery_percentage === "number"
    ? payload.battery_percentage
    : Number(payload.battery_percentage);
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    return { provided: true, valid: false, error: "Invalid battery_percentage (must be 0..100)" };
  }

  let voltage: number | null = null;
  if (hasVolt) {
    const v = typeof payload.battery_voltage === "number"
      ? payload.battery_voltage
      : Number(payload.battery_voltage);
    if (!Number.isFinite(v) || v < 0 || v > 60) {
      return { provided: true, valid: false, error: "Invalid battery_voltage (must be 0..60V)" };
    }
    voltage = Number(v.toFixed(3));
  }

  const roundedPct = Number(pct.toFixed(2));
  return {
    provided: true,
    valid: true,
    percentage: roundedPct,
    voltage,
    status: classifyBatteryStatus(roundedPct),
  };
}

async function sendCriticalLowBatteryEmail(
  recipients: string[],
  deviceId: string,
  percentage: number,
  voltage: number | null,
  detectedAtIso: string,
): Promise<{ sent: boolean; error?: string }> {
  const gmailUser = Deno.env.get("GMAIL_USER");
  const gmailAppPassword = Deno.env.get("GMAIL_APP_PASSWORD");
  if (!gmailUser || !gmailAppPassword) {
    return { sent: false, error: "SMTP credentials (GMAIL_USER / GMAIL_APP_PASSWORD) not configured" };
  }
  if (recipients.length === 0) {
    return { sent: false, error: "No admin recipient email addresses found" };
  }

  const formattedTime = new Date(detectedAtIso).toLocaleString("en-US", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "medium",
  });
  const voltageStr = voltage !== null ? `${voltage.toFixed(2)} V` : "Not reported";

  try {
    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user: gmailUser, pass: gmailAppPassword },
    });

    await transporter.sendMail({
      from: `"C-ROB Smart Key Locker" <${gmailUser}>`,
      to: recipients.join(", "),
      subject: "CRITICAL: C-ROB Smart Key Locker Battery Low",
      text: `CRITICAL BATTERY ALERT – C-ROB Smart Key Locker (${deviceId})\n\nCurrent Battery Percentage: ${percentage}%\nCurrent Battery Voltage: ${voltageStr}\nDetected At: ${formattedTime} IST\n\nWARNING: The locker battery has dropped below 20% and needs immediate charging or replacement to prevent locker downtime.\n\nC-ROB Smart Key Locker`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #111827;">
          <h2 style="color: #dc2626;">CRITICAL: C-ROB Smart Key Locker Battery Low</h2>
          <p>The smart key locker (<strong>${deviceId}</strong>) has entered a critical battery state.</p>
          <div style="background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 16px; margin: 16px 0;">
            <p style="margin: 4px 0;"><strong>Current Battery Percentage:</strong> ${percentage}%</p>
            <p style="margin: 4px 0;"><strong>Current Battery Voltage:</strong> ${voltageStr}</p>
            <p style="margin: 4px 0;"><strong>Detected At:</strong> ${formattedTime} IST</p>
          </div>
          <p style="color: #991b1b; font-weight: 600;">
            Warning: Please charge or replace the locker battery immediately to avoid loss of locker access.
          </p>
          <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 20px 0;" />
          <p style="font-size: 12px; color: #6b7280;">C-ROB Smart Key Locker Monitoring System</p>
        </div>
      `,
    });
    return { sent: true };
  } catch (err: any) {
    return { sent: false, error: err?.message || "Failed to send email" };
  }
}

async function processBatteryTelemetryAndAlerts(
  supabaseAdmin: ReturnType<typeof createClient>,
  deviceId: string,
  percentage: number,
  voltage: number | null,
  status: "Healthy" | "Good" | "Low" | "Critical",
  nowIso: string,
) {
  let alertTriggered = false;
  let alertRecovered = false;

  if (percentage < 20) {
    // Atomically claim the critical alert only if not already active (prevents duplicate alerts)
    const { data: claimed } = await supabaseAdmin
      .from("hardware_devices")
      .update({
        low_battery_alert_active: true,
        last_low_battery_alert_at: nowIso,
      })
      .eq("device_id", deviceId)
      .eq("low_battery_alert_active", false)
      .select("device_id")
      .maybeSingle();

    if (claimed) {
      alertTriggered = true;
      const { data: admins } = await supabaseAdmin
        .from("profiles")
        .select("email")
        .eq("role", "admin");

      const recipientSet = new Set<string>();
      for (const a of admins ?? []) {
        if (typeof a.email === "string" && a.email.trim()) {
          recipientSet.add(a.email.trim());
        }
      }
      const envAdminEmail = Deno.env.get("ADMIN_ALERT_EMAIL");
      if (envAdminEmail && envAdminEmail.trim()) {
        recipientSet.add(envAdminEmail.trim());
      }
      const recipients = Array.from(recipientSet);

      const emailRes = await sendCriticalLowBatteryEmail(
        recipients,
        deviceId,
        percentage,
        voltage,
        nowIso,
      );

      await supabaseAdmin.from("battery_alert_history").insert({
        device_id: deviceId,
        battery_percentage: percentage,
        battery_voltage: voltage,
        alert_type: "LOW_BATTERY_CRITICAL",
        recipient_emails: recipients,
        email_sent: emailRes.sent,
        error_message: emailRes.error ?? null,
        detected_at: nowIso,
      });
    }
  } else if (percentage > 25) {
    // Hysteresis recovery: clear alert flag only after battery recovers above 25%
    const { data: cleared } = await supabaseAdmin
      .from("hardware_devices")
      .update({ low_battery_alert_active: false })
      .eq("device_id", deviceId)
      .eq("low_battery_alert_active", true)
      .select("device_id")
      .maybeSingle();

    if (cleared) {
      alertRecovered = true;
      await supabaseAdmin.from("battery_alert_history").insert({
        device_id: deviceId,
        battery_percentage: percentage,
        battery_voltage: voltage,
        alert_type: "BATTERY_RECOVERED",
        recipient_emails: [],
        email_sent: false,
        detected_at: nowIso,
      });
    }
  }

  return { status, alertTriggered, alertRecovered };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function generateUniqueFingerprintName(
  supabaseAdmin: ReturnType<typeof createClient>,
  deviceId: string,
): Promise<string> {
  const { data: existingRows } = await supabaseAdmin
    .from("fingerprints")
    .select("name")
    .eq("device_id", deviceId);

  const usedNumbers = new Set<number>();
  const usedNamesLower = new Set<string>();

  for (const row of existingRows ?? []) {
    if (typeof row?.name === "string") {
      const trimmed = row.name.trim();
      usedNamesLower.add(trimmed.toLowerCase());
      const match = /^Fingerprint\s+(\d+)$/i.exec(trimmed);
      if (match) {
        const num = Number(match[1]);
        if (Number.isInteger(num) && num > 0) {
          usedNumbers.add(num);
        }
      }
    }
  }

  let candidateNum = 1;
  while (
    usedNumbers.has(candidateNum) ||
    usedNamesLower.has(`fingerprint ${candidateNum}`)
  ) {
    candidateNum++;
  }
  return `Fingerprint ${candidateNum}`;
}

function normalizeRole(rawRole: unknown, fallback = "member"): string {
  if (typeof rawRole !== "string") return fallback;
  const lower = rawRole.trim().toLowerCase();
  if (lower === "admin" || lower === "execom" || lower === "member") {
    return lower;
  }
  return fallback;
}

async function computeSha256(message: string): Promise<string> {
  const data = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function computeHmacSha256(keyStr: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(keyStr),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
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

      const battery = parseBatteryTelemetry(payload);
      if (battery.provided && battery.valid && battery.percentage !== undefined && battery.status) {
        updateFields.battery_percentage = battery.percentage;
        updateFields.battery_voltage = battery.voltage ?? null;
        updateFields.battery_status = battery.status;
        updateFields.battery_updated_at = nowIso;
      }

      const { error: updErr } = await supabaseAdmin
        .from("hardware_devices")
        .update(updateFields)
        .eq("device_id", device_id);

      if (updErr) {
        return jsonResponse({ error: updErr.message }, 500);
      }

      let batteryAlertResult: { status: string; alertTriggered: boolean; alertRecovered: boolean } | null = null;
      if (battery.provided && battery.valid && battery.percentage !== undefined && battery.status) {
        batteryAlertResult = await processBatteryTelemetryAndAlerts(
          supabaseAdmin,
          device_id,
          battery.percentage,
          battery.voltage ?? null,
          battery.status,
          nowIso,
        );
      }

      // Check if an active processing command has a cancellation request or priority enroll is pending
      const [{ data: cancelTargets }, { data: priorityEnroll }] = await Promise.all([
        supabaseAdmin
          .from("device_commands")
          .select("command_id")
          .eq("device_id", device_id)
          .eq("status", "processing")
          .not("cancel_requested_at", "is", null),
        supabaseAdmin
          .from("device_commands")
          .select("command_id")
          .eq("device_id", device_id)
          .eq("command_type", "ENROLL_FINGERPRINT")
          .eq("status", "pending")
          .limit(1)
          .maybeSingle(),
      ]);

      const cancelCommandIds = (cancelTargets ?? []).map((c) => c.command_id);

      return jsonResponse({
        success: true,
        device_id,
        is_online: true,
        last_seen: nowIso,
        server_time: nowIso,
        cancel_requested: cancelCommandIds.length > 0,
        cancel_command_ids: cancelCommandIds,
        priority_enroll_pending: Boolean(priorityEnroll),
        battery_recorded: Boolean(battery.provided && battery.valid),
        battery_error: battery.provided && !battery.valid ? battery.error : null,
        battery_alert_triggered: batteryAlertResult?.alertTriggered ?? false,
      });
    }

    // ==========================================
    // 1b. OPERATION: battery_telemetry (Dedicated battery update)
    // ==========================================
    if (action === "battery_telemetry") {
      const battery = parseBatteryTelemetry(payload);
      if (!battery.provided || !battery.valid || battery.percentage === undefined || !battery.status) {
        return jsonResponse(
          { error: battery.error || "Missing or invalid battery telemetry" },
          400,
        );
      }

      const { error: updErr } = await supabaseAdmin
        .from("hardware_devices")
        .update({
          is_online: true,
          last_seen_at: nowIso,
          last_heartbeat_at: nowIso,
          battery_percentage: battery.percentage,
          battery_voltage: battery.voltage ?? null,
          battery_status: battery.status,
          battery_updated_at: nowIso,
        })
        .eq("device_id", device_id);

      if (updErr) {
        return jsonResponse({ error: updErr.message }, 500);
      }

      const alertRes = await processBatteryTelemetryAndAlerts(
        supabaseAdmin,
        device_id,
        battery.percentage,
        battery.voltage ?? null,
        battery.status,
        nowIso,
      );

      return jsonResponse({
        success: true,
        device_id,
        battery_percentage: battery.percentage,
        battery_voltage: battery.voltage ?? null,
        battery_status: alertRes.status,
        battery_updated_at: nowIso,
        alert_triggered: alertRes.alertTriggered,
        alert_recovered: alertRes.alertRecovered,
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

      // Fetch next pending command ordered by priority DESC, then FIFO
      const { data: nextCmd, error: fetchErr } = await supabaseAdmin
        .from("device_commands")
        .select("command_id, device_id, command_type, payload, status, priority, progress_stage, created_at")
        .eq("device_id", device_id)
        .eq("status", "pending")
        .order("priority", { ascending: false })
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle();

      if (fetchErr) {
        return jsonResponse({ error: fetchErr.message }, 500);
      }

      if (!nextCmd) {
        const { data: cancelTargets } = await supabaseAdmin
          .from("device_commands")
          .select("command_id")
          .eq("device_id", device_id)
          .eq("status", "processing")
          .not("cancel_requested_at", "is", null);

        return jsonResponse({
          success: true,
          has_command: false,
          command: null,
          commands: [],
          cancel_requested: (cancelTargets ?? []).length > 0,
          cancel_command_ids: (cancelTargets ?? []).map((c) => c.command_id),
        });
      }

      // If claiming a priority ENROLL_FINGERPRINT, finalize any stale processing commands with cancel_requested_at
      if (nextCmd.command_type === "ENROLL_FINGERPRINT") {
        const { data: interruptedCmds } = await supabaseAdmin
          .from("device_commands")
          .update({
            status: "cancelled",
            error_message: "Interrupted by priority fingerprint registration",
            completed_at: nowIso,
          })
          .eq("device_id", device_id)
          .eq("status", "processing")
          .neq("command_id", nextCmd.command_id)
          .select("command_id, command_type, payload");

        for (const ic of interruptedCmds ?? []) {
          if (ic.command_type === "DELETE_FINGERPRINT" && ic.payload?.record_id) {
            await supabaseAdmin
              .from("fingerprints")
              .update({ enrollment_status: "completed" })
              .eq("id", ic.payload.record_id)
              .eq("enrollment_status", "deleting");
          }
        }
      }

      // Atomically mark as processing so it is never re-delivered on subsequent polls
      const { data: claimedCmd, error: claimErr } = await supabaseAdmin
        .from("device_commands")
        .update({
          status: "processing",
          acknowledged_at: nowIso,
          ...(nextCmd.command_type === "ENROLL_FINGERPRINT" ? { progress_stage: "started" } : {}),
        })
        .eq("command_id", nextCmd.command_id)
        .eq("status", "pending")
        .select(
          "command_id, device_id, command_type, payload, status, priority, progress_stage, created_at, acknowledged_at"
        )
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

      const formattedCommand = {
        id: claimedCmd.command_id,
        type: claimedCmd.command_type,
        payload: claimedCmd.payload ?? {},
        command_id: claimedCmd.command_id,
        command_type: claimedCmd.command_type,
        device_id: claimedCmd.device_id,
        status: claimedCmd.status,
        priority: claimedCmd.priority,
        progress_stage: claimedCmd.progress_stage,
        created_at: claimedCmd.created_at,
        acknowledged_at: claimedCmd.acknowledged_at,
      };

      return jsonResponse({
        success: true,
        has_command: true,
        command: formattedCommand,
        commands: [formattedCommand],
      });
    }

    // ==========================================
    // 2b. OPERATION: command_progress (optional granular stage update)
    // ==========================================
    if (action === "command_progress") {
      const command_id = payload.command_id ?? payload.id;
      const { progress_stage } = payload;
      const allowedStages = [
        "requested",
        "interrupting",
        "started",
        "first_scan",
        "second_scan",
        "saving",
        "completed",
        "failed",
      ];

      if (!command_id || typeof progress_stage !== "string" || !allowedStages.includes(progress_stage)) {
        return jsonResponse({ error: "Valid command_id and progress_stage are required" }, 400);
      }

      const { data: updatedCmd, error: progErr } = await supabaseAdmin
        .from("device_commands")
        .update({ progress_stage })
        .eq("command_id", command_id)
        .eq("device_id", device_id)
        .in("status", ["pending", "processing"])
        .select("command_id, status, progress_stage")
        .maybeSingle();

      if (progErr) {
        return jsonResponse({ error: progErr.message }, 500);
      }
      if (!updatedCmd) {
        return jsonResponse({ error: "Active command not found or already finalized" }, 404);
      }

      await supabaseAdmin
        .from("hardware_devices")
        .update({ is_online: true, last_seen_at: nowIso, last_heartbeat_at: nowIso })
        .eq("device_id", device_id);

      return jsonResponse({ success: true, command: updatedCmd });
    }

    // ==========================================
    // 3. OPERATION: command_result
    // ==========================================
    if (action === "command_result") {
      const command_id = payload.command_id ?? payload.id;
      const success = payload.success;
      const message =
        typeof payload.message === "string"
          ? payload.message
          : typeof payload.error_message === "string"
            ? payload.error_message
            : "";
      const fingerprint_id = payload.fingerprint_id ?? payload.result?.fingerprint_id;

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

      // Guard against stale superseded/cancelled commands mutating state
      if (cmd.status === "superseded" || cmd.status === "cancelled") {
        return jsonResponse({
          success: false,
          ignored: true,
          command_id,
          status: cmd.status,
          message: `Command was already ${cmd.status}`,
        });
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

          const { data: existingSlot } = await supabaseAdmin
            .from("fingerprints")
            .select("id, name, roll_number, enrollment_status")
            .eq("device_id", device_id)
            .eq("fingerprint_id", parsedFpId)
            .maybeSingle();

          const assignedName =
            existingSlot?.enrollment_status === "completed" &&
            typeof existingSlot.name === "string" &&
            existingSlot.name.trim().length > 0 &&
            existingSlot.name.trim() !== "Unnamed Fingerprint"
              ? existingSlot.name.trim()
              : await generateUniqueFingerprintName(supabaseAdmin, device_id);

          const assignedRollNumber =
            existingSlot?.enrollment_status === "completed" &&
            typeof existingSlot.roll_number === "string" &&
            existingSlot.roll_number.trim().length > 0
              ? existingSlot.roll_number.trim()
              : `ROLLNO${parsedFpId}`;

          let fp: Record<string, unknown> | null = null;
          let fpErr: { message: string } | null = null;

          // Retry once on transient DB error so sensor-stored templates are not lost
          for (let attempt = 0; attempt < 2; attempt++) {
            const res = await supabaseAdmin
              .from("fingerprints")
              .upsert(
                {
                  fingerprint_id: parsedFpId,
                  device_id,
                  name: assignedName,
                  roll_number: assignedRollNumber,
                  status: "execom",
                  enrollment_status: "completed",
                },
                { onConflict: "device_id,fingerprint_id" }
              )
              .select()
              .single();

            if (!res.error && res.data) {
              fp = res.data as Record<string, unknown>;
              fpErr = null;
              break;
            }
            fpErr = res.error ?? { message: "Unknown database upsert error" };
          }

          if (fpErr || !fp) {
            const errMsg = `SENSOR_STORED_DB_FAILED: Template stored in sensor slot #${parsedFpId}, but database insert failed (${fpErr?.message ?? "unknown error"}). Run Sync or re-verify.`;
            await supabaseAdmin
              .from("device_commands")
              .update({
                status: "failed",
                progress_stage: "failed",
                error_message: errMsg,
                result: {
                  fingerprint_id: parsedFpId,
                  sensor_stored: true,
                  db_synced: false,
                  recovery_needed: true,
                  assigned_name: assignedName,
                },
                completed_at: nowIso,
              })
              .eq("command_id", command_id);

            await supabaseAdmin
              .from("hardware_devices")
              .update({
                is_online: true,
                current_operation: "idle",
                last_seen_at: nowIso,
                last_heartbeat_at: nowIso,
              })
              .eq("device_id", device_id);

            return jsonResponse(
              {
                error: errMsg,
                recovery_needed: true,
                fingerprint_id: parsedFpId,
              },
              500
            );
          }

          savedFingerprint = fp;
        } else if (cmd.command_type === "DELETE_FINGERPRINT") {
          const targetFpId =
            typeof fingerprint_id === "number"
              ? fingerprint_id
              : Number(fingerprint_id ?? cmd.payload?.fingerprint_id);
          const targetRecordId =
            typeof cmd.payload?.record_id === "string" ? cmd.payload.record_id : null;

          let delErr: { message: string } | null = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            const query = supabaseAdmin.from("fingerprints").delete().eq("device_id", device_id);
            const res = targetRecordId
              ? await query.eq("id", targetRecordId)
              : Number.isInteger(targetFpId) && targetFpId > 0
                ? await query.eq("fingerprint_id", targetFpId)
                : { error: { message: "Missing target fingerprint_id or record_id" } };

            if (!res.error) {
              delErr = null;
              break;
            }
            delErr = res.error;
          }

          if (delErr) {
            const errMsg = `SENSOR_DELETED_DB_FAILED: Template deleted from sensor slot #${targetFpId}, but database deletion failed (${delErr.message}). Use Force Cleanup in dashboard.`;
            await supabaseAdmin
              .from("device_commands")
              .update({
                status: "failed",
                progress_stage: "failed",
                error_message: errMsg,
                result: {
                  fingerprint_id: Number.isInteger(targetFpId) ? targetFpId : null,
                  record_id: targetRecordId,
                  sensor_deleted: true,
                  db_deleted: false,
                  recovery_needed: true,
                },
                completed_at: nowIso,
              })
              .eq("command_id", command_id);

            await supabaseAdmin
              .from("hardware_devices")
              .update({
                is_online: true,
                current_operation: "idle",
                last_seen_at: nowIso,
                last_heartbeat_at: nowIso,
              })
              .eq("device_id", device_id);

            return jsonResponse(
              {
                error: errMsg,
                recovery_needed: true,
                fingerprint_id: targetFpId,
              },
              500
            );
          }
        } else if (cmd.command_type === "SYNC_FINGERPRINTS") {
          const rawSensorIds = Array.isArray(payload.sensor_ids)
            ? payload.sensor_ids
            : Array.isArray(payload.result?.sensor_ids)
              ? payload.result.sensor_ids
              : [];
          const validSensorIds = rawSensorIds
            .map((id: unknown) => Number(id))
            .filter((id: number) => Number.isInteger(id) && id > 0);

          if (validSensorIds.length > 0) {
            const { data: dbRows } = await supabaseAdmin
              .from("fingerprints")
              .select("fingerprint_id")
              .eq("device_id", device_id);

            const dbIdSet = new Set((dbRows ?? []).map((r) => r.fingerprint_id));
            for (const sid of validSensorIds) {
              if (!dbIdSet.has(sid)) {
                const recoveredName = await generateUniqueFingerprintName(supabaseAdmin, device_id);
                await supabaseAdmin.from("fingerprints").upsert(
                  {
                    fingerprint_id: sid,
                    device_id,
                    name: recoveredName,
                    roll_number: `ROLLNO${sid}`,
                    status: "execom",
                    enrollment_status: "completed",
                  },
                  { onConflict: "device_id,fingerprint_id" }
                );
              }
            }
          }

          await supabaseAdmin
            .from("hardware_devices")
            .update({ last_sync_at: nowIso })
            .eq("device_id", device_id);
        }

        await supabaseAdmin
          .from("device_commands")
          .update({
            status: "completed",
            progress_stage: "completed",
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
            progress_stage: "failed",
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
        .select("id, fingerprint_id, name, roll_number, status, enrollment_status, user_id")
        .eq("device_id", device_id)
        .eq("fingerprint_id", parsedFpId)
        .maybeSingle();

      if (fpErr) {
        return jsonResponse({ error: fpErr.message }, 500);
      }

      const authorized = Boolean(
        fp &&
          fp.enrollment_status === "completed" &&
          (fp.status === "execom" || fp.status === "admin")
      );

      let resolvedRole = fp?.status ?? null;
      if (fp?.user_id) {
        const { data: prof } = await supabaseAdmin
          .from("profiles")
          .select("role")
          .eq("id", fp.user_id)
          .maybeSingle();
        if (prof?.role) {
          resolvedRole = prof.role;
        }
      }

      // Update device last_seen
      await supabaseAdmin
        .from("hardware_devices")
        .update({ is_online: true, last_seen_at: nowIso, last_heartbeat_at: nowIso })
        .eq("device_id", device_id);

      let denyMessage = "Fingerprint not registered";
      if (fp) {
        if (fp.enrollment_status !== "completed") {
          denyMessage = `Access denied: enrollment status is '${fp.enrollment_status}'`;
        } else if (fp.status === "inactive") {
          denyMessage = "Access denied: fingerprint is inactive";
        } else if (fp.status === "revoked") {
          denyMessage = "Access denied: fingerprint is revoked";
        } else if (!authorized) {
          denyMessage = `Access denied: status is '${fp.status}'`;
        }
      }

      return jsonResponse({
        success: true,
        authorized,
        fingerprint_id: parsedFpId,
        name: fp?.name ?? null,
        roll_number: fp?.roll_number ?? null,
        role: resolvedRole,
        status: fp?.status ?? null,
        unlock_duration: authorized ? 5000 : 0,
        message: authorized ? "Authorized fingerprint" : denyMessage,
      });
    }

    // ==========================================
    // 5. OPERATION: validate_otp
    // ==========================================
    if (action === "validate_otp") {
      const otp = typeof payload.otp === "string" ? payload.otp.trim() : "";
      if (!/^[1-9]{6}$/.test(otp)) {
        return jsonResponse({ success: false, error: "Invalid OTP format" }, 400);
      }

      const OTP_HMAC_KEY = Deno.env.get("OTP_HMAC_KEY");
      const otpLegacy = await computeSha256(otp);
      const otpHmac = OTP_HMAC_KEY ? await computeHmacSha256(OTP_HMAC_KEY, otp) : otpLegacy;

      const { data: result, error: rpcError } = await supabaseAdmin.rpc(
        "validate_and_consume_otp",
        {
          p_otp_hash: otpHmac,
          p_legacy_hash: otpLegacy,
          p_esp32_id: device_id,
          p_max_failures: 5,
          p_window_minutes: 5,
          p_lockout_minutes: 10,
        }
      );

      if (rpcError) {
        console.error("validate_and_consume_otp RPC error:", rpcError);
        return jsonResponse({ success: false, error: "OTP validation error" }, 500);
      }

      if (!result || !result.success) {
        const isLocked = result?.error === "DEVICE_LOCKED";
        return jsonResponse(
          {
            success: false,
            error: isLocked ? "Too many attempts. Locked." : result?.error || "Invalid or expired OTP",
            locked_until: result?.locked_until ?? null,
          },
          isLocked ? 429 : 401
        );
      }

      let holderName = "OTP User";
      let holderRole = "member";
      let userId: string | null = null;

      if (result.booking_id) {
        const { data: booking } = await supabaseAdmin
          .from("bookings")
          .select("id, user_id, booker:profiles!user_id(id, full_name, email, role)")
          .eq("id", result.booking_id)
          .maybeSingle();

        if (booking?.user_id) {
          userId = booking.user_id;
          const booker = (booking as { booker?: { full_name?: string; email?: string; role?: string } })
            .booker;
          holderName = booker?.full_name?.trim() || booker?.email || "Member";
          holderRole = normalizeRole(booker?.role, "member");
        }
      }

      return jsonResponse({
        success: true,
        booking_id: result.booking_id ?? null,
        user_id: userId,
        holder_name: holderName,
        role: holderRole,
        unlock_duration: result.unlock_duration || 5000,
      });
    }

    // ==========================================
    // 6. OPERATION: key_session_start
    // ==========================================
    if (action === "key_session_start") {
      const rawMethod =
        typeof payload.authentication_method === "string"
          ? payload.authentication_method.trim().toLowerCase()
          : "";
      const authMethod = rawMethod === "otp" ? "otp" : rawMethod === "fingerprint" ? "fingerprint" : "";

      if (!authMethod) {
        return jsonResponse(
          { error: "Valid authentication_method ('fingerprint' or 'otp') is required" },
          400
        );
      }

      // Check for existing active session on this device (idempotent)
      const { data: existingActive } = await supabaseAdmin
        .from("key_sessions")
        .select("*")
        .eq("device_id", device_id)
        .eq("status", "active")
        .order("started_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existingActive) {
        return jsonResponse({
          success: true,
          already_active: true,
          session: existingActive,
        });
      }

      let resolvedUserId: string | null = null;
      let resolvedBookingId: string | null = null;
      let resolvedFingerprintId: number | null = null;
      let resolvedHolderName = "Unknown";
      let resolvedRollNumber: string | null = null;
      let resolvedRole = "member";

      if (authMethod === "fingerprint") {
        const parsedFpId =
          typeof payload.fingerprint_id === "number"
            ? payload.fingerprint_id
            : Number(payload.fingerprint_id);

        if (!Number.isInteger(parsedFpId) || parsedFpId <= 0) {
          return jsonResponse(
            { error: "Valid positive integer fingerprint_id is required for fingerprint sessions" },
            400
          );
        }

        const { data: fp, error: fpErr } = await supabaseAdmin
          .from("fingerprints")
          .select("id, fingerprint_id, name, roll_number, status, enrollment_status, user_id")
          .eq("device_id", device_id)
          .eq("fingerprint_id", parsedFpId)
          .maybeSingle();

        if (fpErr) {
          return jsonResponse({ error: fpErr.message }, 500);
        }

        const authorized = Boolean(
          fp &&
            fp.enrollment_status === "completed" &&
            (fp.status === "execom" || fp.status === "admin")
        );

        if (!authorized || !fp) {
          return jsonResponse(
            { error: "Fingerprint is not authorized to start a key session" },
            403
          );
        }

        resolvedFingerprintId = fp.fingerprint_id;
        resolvedHolderName = fp.name?.trim() || `Fingerprint ${fp.fingerprint_id}`;
        resolvedRollNumber = fp.roll_number?.trim() || `ROLLNO${fp.fingerprint_id}`;
        resolvedRole = normalizeRole(fp.status, "execom");

        if (fp.user_id) {
          resolvedUserId = fp.user_id;
          const { data: prof } = await supabaseAdmin
            .from("profiles")
            .select("full_name, role")
            .eq("id", fp.user_id)
            .maybeSingle();
          if (prof?.role) {
            resolvedRole = normalizeRole(prof.role, resolvedRole);
          }
          if ((!fp.name || fp.name === "Unnamed Fingerprint") && prof?.full_name) {
            resolvedHolderName = prof.full_name.trim();
          }
        }
      } else {
        // authMethod === "otp"
        const bookingId =
          typeof payload.booking_id === "string" && payload.booking_id.trim()
            ? payload.booking_id.trim()
            : null;

        if (bookingId) {
          const { data: booking, error: bErr } = await supabaseAdmin
            .from("bookings")
            .select("id, user_id, booker:profiles!user_id(id, full_name, email, role)")
            .eq("id", bookingId)
            .maybeSingle();

          if (bErr) {
            return jsonResponse({ error: bErr.message }, 500);
          }
          if (!booking) {
            return jsonResponse({ error: "Booking not found for OTP session" }, 404);
          }

          resolvedBookingId = booking.id;
          resolvedUserId = booking.user_id ?? null;
          const booker = (booking as { booker?: { full_name?: string; email?: string; role?: string } })
            .booker;
          resolvedHolderName = booker?.full_name?.trim() || booker?.email || "Member";
          resolvedRole = normalizeRole(booker?.role, "member");
        } else {
          resolvedHolderName = "OTP User";
          resolvedRole = "member";
        }
      }

      const { data: created, error: insErr } = await supabaseAdmin
        .from("key_sessions")
        .insert({
          device_id,
          booking_id: resolvedBookingId,
          current_holder: resolvedUserId,
          fingerprint_id: resolvedFingerprintId,
          holder_name: resolvedHolderName,
          roll_number: resolvedRollNumber,
          role: resolvedRole,
          authentication_method: authMethod,
          started_at: nowIso,
          status: "active",
        })
        .select()
        .single();

      if (insErr) {
        // Handle concurrent insert hitting partial unique index idx_key_sessions_one_active_per_device
        if (insErr.code === "23505") {
          const { data: concurrentActive } = await supabaseAdmin
            .from("key_sessions")
            .select("*")
            .eq("device_id", device_id)
            .eq("status", "active")
            .limit(1)
            .maybeSingle();

          return jsonResponse({
            success: true,
            already_active: true,
            session: concurrentActive,
          });
        }
        return jsonResponse({ error: insErr.message }, 500);
      }

      await supabaseAdmin.from("audit_logs").insert({
        action: `Key Issued (${authMethod.toUpperCase()}): ${resolvedHolderName} (${resolvedRole})`,
        user_id: resolvedUserId,
        booking_id: resolvedBookingId,
      });

      await supabaseAdmin
        .from("hardware_devices")
        .update({ is_online: true, last_seen_at: nowIso, last_heartbeat_at: nowIso })
        .eq("device_id", device_id);

      return jsonResponse({
        success: true,
        already_active: false,
        session: created,
      });
    }

    // ==========================================
    // 7. OPERATION: key_session_end
    // ==========================================
    if (action === "key_session_end") {
      const { data: activeSession, error: findErr } = await supabaseAdmin
        .from("key_sessions")
        .select("*")
        .eq("device_id", device_id)
        .eq("status", "active")
        .order("started_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (findErr) {
        return jsonResponse({ error: findErr.message }, 500);
      }

      if (!activeSession) {
        return jsonResponse({
          success: true,
          already_returned: true,
          session: null,
        });
      }

      const { data: updated, error: updErr } = await supabaseAdmin
        .from("key_sessions")
        .update({
          ended_at: nowIso,
          status: "completed",
        })
        .eq("id", activeSession.id)
        .eq("status", "active")
        .select()
        .maybeSingle();

      if (updErr) {
        return jsonResponse({ error: updErr.message }, 500);
      }

      const startedMs = new Date(activeSession.started_at).getTime();
      const endedMs = new Date(nowIso).getTime();
      const durationSeconds = Number.isNaN(startedMs)
        ? 0
        : Math.max(0, Math.floor((endedMs - startedMs) / 1000));

      await supabaseAdmin.from("audit_logs").insert({
        action: `Key Returned: ${activeSession.holder_name || "Key Holder"} (Duration: ${durationSeconds}s)`,
        user_id: activeSession.current_holder,
        booking_id: activeSession.booking_id,
      });

      await supabaseAdmin
        .from("hardware_devices")
        .update({ is_online: true, last_seen_at: nowIso, last_heartbeat_at: nowIso })
        .eq("device_id", device_id);

      return jsonResponse({
        success: true,
        already_returned: false,
        session: updated ?? { ...activeSession, ended_at: nowIso, status: "completed" },
        duration_seconds: durationSeconds,
      });
    }

    return jsonResponse({ error: `Unknown action: ${action}` }, 400);
  } catch (error) {
    console.error("locker-device error:", error);
    return jsonResponse({ error: "Internal Server Error" }, 500);
  }
});
