import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";
import nodemailer from "npm:nodemailer@6.9.7";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

async function computeHmacSha256(secret: string, message: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function computeSha256(message: string): Promise<string> {
  const encoder = new TextEncoder();
  const hashBuffer = await crypto.subtle.digest("SHA-256", encoder.encode(message));
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function generateSecureOtp(length = 6): string {
  const digits: number[] = [];
  const buffer = new Uint8Array(length * 2);
  while (digits.length < length) {
    crypto.getRandomValues(buffer);
    for (let i = 0; i < buffer.length && digits.length < length; i++) {
      // 252 is the highest multiple of 9 <= 255; discard >= 252 to avoid modulo bias
      if (buffer[i] < 252) {
        digits.push((buffer[i] % 9) + 1);
      }
    }
  }
  return digits.join("");
}

function isValidTkmceEmail(email: string): boolean {
  return /^[^\s@]+@tkmce\.ac\.in$/i.test(email.trim());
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
    const otpHmacSecret = Deno.env.get("OTP_HMAC_KEY") || supabaseServiceRoleKey;

    const gmailUser = Deno.env.get("GMAIL_USER");
    const gmailAppPassword = Deno.env.get("GMAIL_APP_PASSWORD");

    const supabaseClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);

    const jwt = authHeader.replace("Bearer ", "");
    const {
      data: { user },
      error: userError,
    } = await supabaseClient.auth.getUser(jwt);

    if (userError || !user) {
      return jsonResponse({ error: "Unauthorized user" }, 401);
    }

    const reqBody = await req.json();
    const { action, target_email, session_id, handover_id, otp, origin_url } = reqBody;

    let transporter: ReturnType<typeof nodemailer.createTransport> | undefined;
    if (gmailUser && gmailAppPassword) {
      transporter = nodemailer.createTransport({
        service: "gmail",
        auth: { user: gmailUser, pass: gmailAppPassword },
      });
    }

    const siteUrl =
      (typeof origin_url === "string" && /^https?:\/\//i.test(origin_url)
        ? origin_url.replace(/\/$/, "")
        : null) ||
      Deno.env.get("VITE_PUBLIC_SITE_URL") ||
      "https://crob-key-manager.vercel.app";

    // =========================================================================
    // ACTION: initiate
    // =========================================================================
    if (action === "initiate") {
      if (!target_email || !session_id) {
        return jsonResponse({ error: "Missing required fields" }, 400);
      }

      const normalizedEmail = String(target_email).toLowerCase().trim();
      if (!isValidTkmceEmail(normalizedEmail)) {
        return jsonResponse(
          { error: "Please enter a valid @tkmce.ac.in email address." },
          400,
        );
      }

      // 1. Verify active key-holding session & ownership
      const { data: session, error: sessErr } = await supabaseAdmin
        .from("key_sessions")
        .select("id, booking_id, current_holder, status, bookings(start_time, duration_hours, status)")
        .eq("id", session_id)
        .eq("status", "active")
        .single();

      if (sessErr || !session) {
        return jsonResponse({ error: "Active key-holding session not found." }, 404);
      }

      if (session.current_holder !== user.id) {
        return jsonResponse({ error: "Only the current key holder can initiate a handover." }, 403);
      }

      const booking = Array.isArray(session.bookings) ? session.bookings[0] : session.bookings;
      if (session.booking_id && (!booking || booking.status !== "confirmed")) {
        return jsonResponse({ error: "Associated booking is not confirmed." }, 400);
      }

      // Fetch current holder's profile
      const { data: fromProfile } = await supabaseAdmin
        .from("profiles")
        .select("id, email, full_name, role")
        .eq("id", user.id)
        .single();

      // Ordinary users cannot initiate handover after their authorized booking period has ended
      if (
        booking &&
        (!fromProfile || !["execom", "admin"].includes(fromProfile.role))
      ) {
        const endTime = new Date(booking.start_time);
        endTime.setHours(endTime.getHours() + booking.duration_hours);
        if (new Date() >= endTime) {
          return jsonResponse({ error: "Authorized booking period has already ended." }, 400);
        }
      }

      // 2. Validate recipient is a registered user and not self
      const { data: targetProfile, error: targetErr } = await supabaseAdmin
        .from("profiles")
        .select("id, email, full_name, role")
        .ilike("email", normalizedEmail)
        .maybeSingle();

      if (targetErr || !targetProfile) {
        if (transporter) {
          try {
            await transporter.sendMail({
              from: `"C-ROB Smart Key Locker" <${gmailUser}>`,
              to: normalizedEmail,
              subject: "create an account in crob",
              text: `mone ee website il poyi oru pravishyam mail vech login cheyyu... ennale key handover cheyyan pettu\n\n${siteUrl}`,
              html: `
                <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #111827; line-height: 1.6;">
                  <p>mone ee website il poyi oru pravishyam mail vech login cheyyu... ennale key handover cheyyan pettu</p>
                  <p style="margin: 20px 0;">
                    <a href="${siteUrl}" style="display: inline-block; background: #2563eb; color: #ffffff; text-decoration: none; padding: 10px 18px; border-radius: 6px; font-weight: 600;">
                      Open C-ROB Key Locker
                    </a>
                  </p>
                  <p style="font-size: 13px; color: #4b5563;">Website link: <a href="${siteUrl}">${siteUrl}</a></p>
                </div>
              `,
            });
          } catch (emailErr) {
            console.error("Non-member invite email failed:", emailErr);
          }
        }
        return jsonResponse(
          {
            success: false,
            not_a_member: true,
            error: `Account not found. An email has been sent to ${normalizedEmail} asking them to log in to C-ROB first.`,
          },
          404,
        );
      }

      if (
        targetProfile.id === user.id ||
        (user.email && targetProfile.email?.toLowerCase() === user.email.toLowerCase())
      ) {
        return jsonResponse({ error: "You cannot initiate a handover to yourself." }, 400);
      }

      // 3. Expire any stale pending handovers for this session before checking duplicates
      await supabaseAdmin
        .from("handovers")
        .update({ status: "EXPIRED", updated_at: new Date().toISOString() })
        .eq("session_id", session_id)
        .in("status", ["PENDING", "pending_acceptance"])
        .lt("expires_at", new Date().toISOString());

      // Check for an existing active pending handover
      const { data: existingPending } = await supabaseAdmin
        .from("handovers")
        .select("id")
        .eq("session_id", session_id)
        .in("status", ["PENDING", "pending_acceptance"])
        .maybeSingle();

      if (existingPending) {
        return jsonResponse(
          { error: "A handover request is already pending for this session." },
          409,
        );
      }

      // 4. Generate secure random OTP and hash it
      const generatedOtp = generateSecureOtp();
      const otpHash = await computeHmacSha256(otpHmacSecret, generatedOtp);
      const expiresAtDate = new Date(Date.now() + 10 * 60 * 1000);
      const expiresAtIso = expiresAtDate.toISOString();

      const fromEmail = fromProfile?.email || user.email || "";
      const toEmail = targetProfile.email || normalizedEmail;
      const fromName = fromProfile?.full_name || fromEmail || "Current Key Holder";

      // 5. Insert handover request with status PENDING
      const { data: insertData, error: insErr } = await supabaseAdmin
        .from("handovers")
        .insert({
          session_id,
          from_user_id: user.id,
          to_user_id: targetProfile.id,
          from_email: fromEmail,
          to_email: toEmail,
          otp_hash: otpHash,
          status: "PENDING",
          expires_at: expiresAtIso,
          attempts: 0,
          max_attempts: 5,
        })
        .select(
          "id, session_id, from_user_id, to_user_id, from_email, to_email, status, expires_at, created_at",
        )
        .single();

      if (insErr) {
        if (insErr.code === "23505") {
          return jsonResponse(
            { error: "A handover request is already pending for this session." },
            409,
          );
        }
        return jsonResponse(
          { error: "Failed to create handover request", details: insErr.message },
          500,
        );
      }

      const slotEndTimeText = booking?.start_time
        ? new Date(
            new Date(booking.start_time).getTime() + (Number(booking.duration_hours) || 1) * 3600000,
          ).toLocaleTimeString("en-IN", {
            timeZone: "Asia/Kolkata",
            hour: "2-digit",
            minute: "2-digit",
            hour12: true,
          })
        : "your slot end time";

      // 6. Send email with OTP
      let emailSent = false;
      if (transporter) {
        try {
          await transporter.sendMail({
            from: `"C-ROB Smart Key Locker" <${gmailUser}>`,
            to: toEmail,
            subject: "Handover Request",
            text: `${fromName} has requested key handover to you. OTP paranju kodtha key inte responsibility ninak aanu. ${slotEndTimeText} aavumbo key thirich locker il vekkane \n\nkey kalayathe sookshichone.... alengi scn aavm 💀\nenn ninte swantham, \n Team CROB TKMCE\n\nYour 6-digit OTP: ${generatedOtp}`,
            html: `
              <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #111827; line-height: 1.6;">
                <p>${fromName} has requested key handover to you. OTP paranju kodtha key inte responsibility ninak aanu. <strong>${slotEndTimeText}</strong> aavumbo key thirich locker il vekkane</p>
                <p>key kalayathe sookshichone.... alengi scn aavm 💀<br/>enn ninte swantham,<br/>Team CROB TKMCE</p>
                <div style="background: #f3f4f6; border-radius: 8px; padding: 16px; margin: 20px 0; text-align: center;">
                  <div style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #6b7280;">Your 6-Digit Handover OTP</div>
                  <div style="font-size: 32px; font-weight: 700; letter-spacing: 0.2em; color: #111827; margin-top: 6px;">${generatedOtp}</div>
                </div>
              </div>
            `,
          });
          emailSent = true;
        } catch (emailErr) {
          console.error("Handover initiation email failed:", emailErr);
        }
      } else {
        console.warn("GMAIL_USER / GMAIL_APP_PASSWORD not configured; handover email skipped.");
      }

      // 7. Audit log & in-app notification
      if (fromProfile?.role === "admin") {
        await supabaseAdmin.from("admin_activity_logs").insert({
          admin_id: user.id,
          admin_name: fromProfile.full_name,
          admin_email: fromProfile.email,
          admin_role: fromProfile.role,
          action_category: "key",
          action_type: "Key Handover Initiated",
          target_user_id: targetProfile.id,
          target_name: targetProfile.full_name,
          target_email: toEmail,
          target_record_id: session_id,
          status: "success",
          details: `${fromName} initiated a key handover to ${targetProfile.full_name || toEmail}`,
        });
      } else {
        await supabaseAdmin.from("audit_logs").insert({
          action: `Handover Requested: ${fromName} -> ${targetProfile.full_name || toEmail}`,
          user_id: user.id,
          booking_id: session.booking_id ?? null,
        });
      }

      await supabaseAdmin.from("notifications").insert({
        user_id: targetProfile.id,
        booking_id: session.booking_id,
        type: "system",
        message: `${fromName} wants to hand over the C-ROB key to you. Check your email for the OTP to verify.`,
        is_read: false,
      });

      return jsonResponse({ success: true, data: insertData, email_sent: emailSent });
    }

    // =========================================================================
    // ACTION: get_request (for /handover-verify page)
    // =========================================================================
    if (action === "get_request") {
      if (!handover_id) {
        return jsonResponse({ error: "Missing handover_id" }, 400);
      }

      const { data: handover, error: handErr } = await supabaseAdmin
        .from("handovers")
        .select(
          `
          id, session_id, from_user_id, to_user_id, from_email, to_email, status, expires_at, attempts, max_attempts, created_at, completed_at,
          from_profile:profiles!from_user_id(full_name, email),
          to_profile:profiles!to_user_id(full_name, email, role),
          key_sessions(id, status, current_holder, bookings(start_time, duration_hours))
        `,
        )
        .eq("id", handover_id)
        .single();

      if (handErr || !handover) {
        return jsonResponse({ error: "Handover request not found.", code: "NOT_FOUND" }, 404);
      }

      // Only the intended recipient (or sender, or staff) can view details
      const { data: callerProfile } = await supabaseAdmin
        .from("profiles")
        .select("role")
        .eq("id", user.id)
        .single();

      const isStaff = callerProfile?.role === "admin" || callerProfile?.role === "execom";
      if (handover.to_user_id !== user.id && handover.from_user_id !== user.id && !isStaff) {
        return jsonResponse(
          {
            error: "You are not authorized to view or accept this handover request.",
            code: "UNAUTHORIZED",
            intended_email: handover.to_email,
          },
          403,
        );
      }

      // If pending and past expires_at, mark EXPIRED
      if (
        ["PENDING", "pending_acceptance"].includes(handover.status) &&
        new Date() > new Date(handover.expires_at)
      ) {
        await supabaseAdmin
          .from("handovers")
          .update({ status: "EXPIRED", updated_at: new Date().toISOString() })
          .eq("id", handover.id);
        handover.status = "EXPIRED";
      }

      return jsonResponse({
        success: true,
        data: handover,
        is_recipient: handover.to_user_id === user.id,
      });
    }

    // =========================================================================
    // ACTION: verify_otp (Recipient completes handover via OTP)
    // =========================================================================
    if (action === "verify_otp") {
      if (!handover_id || !otp) {
        return jsonResponse({ error: "Missing handover_id or otp" }, 400);
      }

      const trimmedOtp = String(otp).trim();
      if (!/^\d{6}$/.test(trimmedOtp)) {
        return jsonResponse({ error: "Please enter a valid 6-digit OTP.", code: "INVALID_FORMAT" }, 400);
      }

      const { data: handoverRow, error: handRowErr } = await supabaseAdmin
        .from("handovers")
        .select("id, from_user_id, to_user_id, to_email")
        .eq("id", handover_id)
        .single();

      if (handRowErr || !handoverRow) {
        return jsonResponse({ error: "Handover request not found." }, 404);
      }
      if (handoverRow.from_user_id !== user.id && handoverRow.to_user_id !== user.id) {
        return jsonResponse({ error: "You are not authorized to verify this handover." }, 403);
      }

      const otpHmac = await computeHmacSha256(otpHmacSecret, trimmedOtp);
      const otpLegacy = await computeSha256(trimmedOtp);

      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc(
        "verify_and_complete_handover",
        {
          p_handover_id: handover_id,
          p_user_id: handoverRow.to_user_id,
          p_user_email: handoverRow.to_email ?? "",
          p_otp_hash: otpHmac,
          p_legacy_hash: otpLegacy,
        },
      );

      if (rpcErr) {
        console.error("verify_and_complete_handover RPC error:", rpcErr);
        return jsonResponse({ error: rpcErr.message || "Failed to verify handover." }, 500);
      }

      if (!rpcResult?.success) {
        const statusCode = rpcResult?.code === "UNAUTHORIZED" ? 403 : 400;
        return jsonResponse(
          {
            error: rpcResult?.error || "Failed to verify OTP.",
            code: rpcResult?.code || "VERIFICATION_FAILED",
            attempts_remaining: rpcResult?.attempts_remaining,
          },
          statusCode,
        );
      }

      const { from_user_id, booking_id, session_id: completedSessionId } = rpcResult;

      const { data: fromProfile } = await supabaseAdmin
        .from("profiles")
        .select("full_name, email")
        .eq("id", from_user_id)
        .single();
      const { data: toProfile } = await supabaseAdmin
        .from("profiles")
        .select("full_name, email, role")
        .eq("id", user.id)
        .single();

      const fromName = fromProfile?.full_name || fromProfile?.email || "Previous Holder";
      const toName = toProfile?.full_name || toProfile?.email || "New Holder";

      // Audit log (route Admin handovers to admin_activity_logs)
      const { data: fromRoleProf } = await supabaseAdmin
        .from("profiles")
        .select("role")
        .eq("id", from_user_id)
        .maybeSingle();

      if (fromRoleProf?.role === "admin") {
        await supabaseAdmin.from("admin_activity_logs").insert({
          admin_id: from_user_id,
          admin_name: fromProfile?.full_name || null,
          admin_email: fromProfile?.email || null,
          admin_role: "admin",
          action_category: "key",
          action_type: "Key Handover Completed",
          target_user_id: user.id,
          target_name: toProfile?.full_name || null,
          target_email: toProfile?.email || null,
          target_record_id: completedSessionId,
          previous_value: fromName,
          new_value: toName,
          status: "success",
          details: `${fromName} handed over key session to ${toName}`,
        });
      } else {
        await supabaseAdmin.from("audit_logs").insert({
          action: `Handover Completed: ${fromName} -> ${toName}`,
          user_id: user.id,
          booking_id: booking_id ?? null,
        });
      }

      // In-app notifications to both users
      await supabaseAdmin.from("notifications").insert([
        {
          user_id: from_user_id,
          booking_id,
          type: "system",
          message: `Key handover to ${toName} is complete. Please physically hand over the key to ${toName}.`,
          is_read: false,
        },
        {
          user_id: user.id,
          booking_id,
          type: "system",
          message: `You are now the active key holder (transferred from ${fromName}). Please physically collect the key from ${fromName}.`,
          is_read: false,
        },
      ]);

      // Email both users
      if (transporter) {
        const sendSafe = async (to: string | null | undefined, subject: string, text: string) => {
          if (!to) return;
          try {
            await transporter!.sendMail({
              from: `"C-ROB Smart Key Locker" <${gmailUser}>`,
              to,
              subject,
              text,
            });
          } catch (err) {
            console.error("Handover completion email failed:", err);
          }
        };

        await Promise.all([
          sendSafe(
            fromProfile?.email,
            "Key Handover Completed – C-ROB Smart Key Locker",
            `Hello ${fromName},\n\nYour key handover to ${toName} has been verified and completed.\n\nPlease physically hand over the C-ROB key to ${toName} if you have not already done so.\n\nC-ROB Smart Key Locker`,
          ),
          sendSafe(
            toProfile?.email,
            "Key Handover Confirmed – C-ROB Smart Key Locker",
            `Hello ${toName},\n\nYou have successfully verified the handover OTP. Key-holding ownership has been transferred to you from ${fromName}.\n\nPlease physically collect the C-ROB key from ${fromName}.\n\nC-ROB Smart Key Locker`,
          ),
        ]);
      }

      return jsonResponse({
        success: true,
        data: {
          session_id: completedSessionId,
          booking_id,
          from_name: fromName,
          to_name: toName,
          to_role: toProfile?.role ?? "member",
          is_execom: toProfile?.role === "execom",
        },
      });
    }

    // =========================================================================
    // ACTION: reject (Recipient declines)
    // =========================================================================
    if (action === "reject") {
      if (!handover_id) {
        return jsonResponse({ error: "Missing handover_id" }, 400);
      }

      const { data: handover, error: handErr } = await supabaseAdmin
        .from("handovers")
        .select(
          "*, key_sessions(booking_id), from_profile:profiles!from_user_id(full_name, email), to_profile:profiles!to_user_id(full_name, email)",
        )
        .eq("id", handover_id)
        .single();

      if (handErr || !handover) {
        return jsonResponse({ error: "Handover not found" }, 404);
      }
      if (handover.to_user_id !== user.id) {
        return jsonResponse({ error: "You are not the target of this handover" }, 403);
      }
      if (!["PENDING", "pending_acceptance"].includes(handover.status)) {
        return jsonResponse({ error: "Handover is no longer pending" }, 400);
      }

      await supabaseAdmin
        .from("handovers")
        .update({ status: "REJECTED", updated_at: new Date().toISOString() })
        .eq("id", handover_id);

      const bookingId = Array.isArray(handover.key_sessions)
        ? handover.key_sessions[0]?.booking_id
        : handover.key_sessions?.booking_id;

      await supabaseAdmin.from("audit_logs").insert({
        action: `Handover Rejected: ${handover.to_profile?.full_name || "Recipient"} declined request from ${handover.from_profile?.full_name || "sender"}`,
        user_id: user.id,
        booking_id: bookingId ?? null,
      });

      if (transporter && handover.from_profile?.email) {
        try {
          await transporter.sendMail({
            from: `"C-ROB Smart Key Locker" <${gmailUser}>`,
            to: handover.from_profile.email,
            subject: "Key Handover Rejected – C-ROB Smart Key Locker",
            text: `Hello ${handover.from_profile.full_name},\n\n${handover.to_profile?.full_name || "The recipient"} has declined your key handover request.\n\nYou remain the current key holder.\n\nC-ROB Smart Key Locker`,
          });
        } catch (emailErr) {
          console.error("Email send failed:", emailErr);
        }
      }

      return jsonResponse({ success: true });
    }

    // =========================================================================
    // ACTION: cancel (Sender cancels pending request)
    // =========================================================================
    if (action === "cancel") {
      if (!handover_id) {
        return jsonResponse({ error: "Missing handover_id" }, 400);
      }

      const { data: handover, error: handErr } = await supabaseAdmin
        .from("handovers")
        .select("*")
        .eq("id", handover_id)
        .single();

      if (handErr || !handover) {
        return jsonResponse({ error: "Handover not found" }, 404);
      }
      if (handover.from_user_id !== user.id) {
        return jsonResponse({ error: "You are not the creator of this handover" }, 403);
      }
      if (!["PENDING", "pending_acceptance"].includes(handover.status)) {
        return jsonResponse({ error: "Handover is no longer pending" }, 400);
      }

      await supabaseAdmin
        .from("handovers")
        .update({ status: "CANCELLED", updated_at: new Date().toISOString() })
        .eq("id", handover_id);

      return jsonResponse({ success: true });
    }

    return jsonResponse({ error: "Invalid action" }, 400);
  } catch (error: any) {
    console.error("Function error:", error);
    return jsonResponse({ error: error.message || "Internal Server Error" }, 500);
  }
});
