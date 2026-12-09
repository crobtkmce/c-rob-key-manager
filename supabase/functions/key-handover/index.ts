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

function generateSecureOtp(): string {
  const array = new Uint32Array(1);
  crypto.getRandomValues(array);
  return String(100000 + (array[0] % 900000));
}

function isValidTkmceEmail(email: string): boolean {
  const trimmed = email.trim();
  return /^[a-zA-Z0-9._%+-]+@tkmce\.ac\.in$/i.test(trimmed);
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

    async function sendHandoverOtpEmail(params: {
      toEmail: string;
      toName: string;
      fromName: string;
      otpCode: string;
      handoverId: string;
      expiresAtDate: Date;
    }) {
      if (!transporter) {
        console.warn("GMAIL_USER / GMAIL_APP_PASSWORD not configured; handover email skipped.");
        return false;
      }
      const verifyUrl = `${siteUrl}/handover-verify?id=${params.handoverId}`;
      const formattedExpiry = params.expiresAtDate.toLocaleTimeString("en-US", {
        timeZone: "Asia/Kolkata",
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
      });
      try {
        await transporter.sendMail({
          from: `"C-ROB Smart Key Locker" <${gmailUser}>`,
          to: params.toEmail,
          subject: "Key Handover Request – C-ROB Smart Key Locker",
          text: `Hello ${params.toName},\n\n${params.fromName} wants to transfer the active key-holding session to you.\n\nYour 6-digit Handover OTP: ${params.otpCode}\n\nYou can enter this OTP in the handover modal or verify via:\n${verifyUrl}\n\nThis OTP is valid for 5 minutes (until ${formattedExpiry}).\n\nIf you did not expect this request, you can ignore this email.\n\nC-ROB Smart Key Locker`,
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #111827;">
              <h2 style="color: #0f172a;">Key Handover Request – C-ROB Smart Key Locker</h2>
              <p>Hello ${params.toName},</p>
              <p><strong>${params.fromName}</strong> wants to transfer the active key-holding session to you.</p>
              <div style="background: #f3f4f6; border-radius: 8px; padding: 16px; margin: 20px 0; text-align: center;">
                <div style="font-size: 12px; text-transform: uppercase; letter-spacing: 0.08em; color: #6b7280;">Your Handover OTP</div>
                <div style="font-size: 32px; font-weight: 700; letter-spacing: 0.2em; color: #111827; margin-top: 6px;">${params.otpCode}</div>
              </div>
              <p style="font-size: 13px; color: #4b5563;">This OTP expires in <strong>5 minutes</strong> (at <strong>${formattedExpiry}</strong>).</p>
              <p style="margin: 20px 0;">
                <a href="${verifyUrl}" style="display: inline-block; background: #2563eb; color: #ffffff; text-decoration: none; padding: 12px 20px; border-radius: 6px; font-weight: 600;">
                  Verify Handover Request
                </a>
              </p>
              <p style="font-size: 13px; color: #4b5563;">If you did not expect this request, you can ignore this email.</p>
              <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 20px 0;" />
              <p style="font-size: 12px; color: #6b7280;">C-ROB Smart Key Locker</p>
            </div>
          `,
        });
        return true;
      } catch (emailErr) {
        console.error("Handover OTP email failed:", emailErr);
        return false;
      }
    }

    // =========================================================================
    // ACTION: initiate
    // =========================================================================
    if (action === "initiate") {
      if (!target_email || !session_id) {
        return jsonResponse({ error: "Missing required fields." }, 400);
      }

      const normalizedEmail = String(target_email).trim().toLowerCase();
      if (!isValidTkmceEmail(normalizedEmail)) {
        return jsonResponse(
          { error: "Only valid @tkmce.ac.in email addresses are allowed." },
          400,
        );
      }

      // Server-side rate limiting: max 5 handover initiations per 15 minutes per user
      const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      const { count: recentCount } = await supabaseAdmin
        .from("handovers")
        .select("id", { count: "exact", head: true })
        .eq("from_user_id", user.id)
        .gte("created_at", fifteenMinsAgo);

      if ((recentCount ?? 0) >= 5) {
        return jsonResponse(
          { error: "Too many handover OTP requests. Please wait a few minutes and try again." },
          429,
        );
      }

      // 1. Verify active key-holding session & ownership
      const { data: session, error: sessErr } = await supabaseAdmin
        .from("key_sessions")
        .select(
          "id, booking_id, current_holder, status, bookings(user_id, start_time, duration_hours, status)",
        )
        .eq("id", session_id)
        .eq("status", "active")
        .single();

      if (sessErr || !session) {
        return jsonResponse({ error: "Active key-holding session not found." }, 404);
      }

      if (session.current_holder !== user.id) {
        return jsonResponse(
          { error: "Only the current physical key holder can initiate a handover." },
          403,
        );
      }

      const booking = Array.isArray(session.bookings) ? session.bookings[0] : session.bookings;
      if (session.booking_id && booking && booking.status !== "confirmed") {
        return jsonResponse({ error: "Associated booking is not confirmed." }, 400);
      }

      const { data: fromProfile } = await supabaseAdmin
        .from("profiles")
        .select("id, email, full_name, role")
        .eq("id", user.id)
        .single();

      if (
        session.booking_id &&
        booking &&
        (!fromProfile || !["execom", "admin"].includes(fromProfile.role))
      ) {
        const endTime = new Date(booking.start_time);
        endTime.setHours(endTime.getHours() + booking.duration_hours);
        if (new Date() >= endTime) {
          return jsonResponse({ error: "Authorized booking period has already ended." }, 400);
        }
      }

      // 2. Validate receiver is a registered user and not self
      const { data: targetProfile, error: targetErr } = await supabaseAdmin
        .from("profiles")
        .select("id, email, full_name, role")
        .ilike("email", normalizedEmail)
        .single();

      if (targetErr || !targetProfile) {
        return jsonResponse(
          { error: "Receiver must be a registered C-ROB user with a @tkmce.ac.in account." },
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

      // 4. Generate cryptographically secure 6-digit OTP & hash it (5-minute expiry)
      const generatedOtp = generateSecureOtp();
      const otpHash = await computeHmacSha256(otpHmacSecret, generatedOtp);
      const nowDate = new Date();
      const expiresAtDate = new Date(nowDate.getTime() + 5 * 60 * 1000);

      const fromEmail = fromProfile?.email || user.email || "";
      const toEmail = targetProfile.email || normalizedEmail;
      const fromName = fromProfile?.full_name || fromEmail || "Current Key Holder";

      // 5. Insert handover request with status PENDING
      const { data: insertData, error: insErr } = await supabaseAdmin
        .from("handovers")
        .insert({
          session_id,
          original_booking_owner_id: booking?.user_id ?? user.id,
          from_user_id: user.id,
          to_user_id: targetProfile.id,
          from_email: fromEmail,
          to_email: toEmail,
          otp_hash: otpHash,
          status: "PENDING",
          expires_at: expiresAtDate.toISOString(),
          attempts: 0,
          max_attempts: 5,
          resend_count: 0,
          last_sent_at: nowDate.toISOString(),
        })
        .select(
          "id, session_id, from_user_id, to_user_id, from_email, to_email, status, expires_at, resend_count, last_sent_at, created_at",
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

      // 6. Email OTP to receiver
      const emailSent = await sendHandoverOtpEmail({
        toEmail,
        toName: targetProfile.full_name || "",
        fromName,
        otpCode: generatedOtp,
        handoverId: insertData.id,
        expiresAtDate,
      });

      // 7. Audit log & in-app notification
      await supabaseAdmin.from("audit_logs").insert({
        action: `Key Handover Requested: ${fromName} -> ${targetProfile.full_name || toEmail}`,
        user_id: user.id,
        booking_id: session.booking_id,
      });

      await supabaseAdmin.from("notifications").insert({
        user_id: targetProfile.id,
        booking_id: session.booking_id,
        type: "system",
        message: `${fromName} wants to hand over the C-ROB key to you. Check your email for the 6-digit OTP.`,
        is_read: false,
      });

      return jsonResponse({ success: true, data: insertData, email_sent: emailSent });
    }

    // =========================================================================
    // ACTION: resend_otp (30s cooldown, invalidates old OTP, issues new 5-min OTP)
    // =========================================================================
    if (action === "resend_otp") {
      if (!handover_id) {
        return jsonResponse({ error: "Missing handover_id" }, 400);
      }

      const { data: handover, error: handErr } = await supabaseAdmin
        .from("handovers")
        .select(
          "id, session_id, from_user_id, to_user_id, from_email, to_email, status, resend_count, last_sent_at, key_sessions(status, current_holder)",
        )
        .eq("id", handover_id)
        .single();

      if (handErr || !handover) {
        return jsonResponse({ error: "Handover request not found." }, 404);
      }

      if (handover.from_user_id !== user.id) {
        return jsonResponse({ error: "Only the current key holder can resend the OTP." }, 403);
      }

      if (!["PENDING", "pending_acceptance"].includes(handover.status)) {
        return jsonResponse({ error: "Handover request is no longer pending." }, 400);
      }

      const ks = Array.isArray(handover.key_sessions)
        ? handover.key_sessions[0]
        : handover.key_sessions;
      if (!ks || ks.status !== "active" || ks.current_holder !== user.id) {
        return jsonResponse({ error: "You are no longer the active key holder." }, 400);
      }

      // Enforce 30-second cooldown (allow 2s network tolerance)
      if (handover.last_sent_at) {
        const elapsedMs = Date.now() - new Date(handover.last_sent_at).getTime();
        if (elapsedMs < 28 * 1000) {
          const waitSec = Math.ceil((30 * 1000 - elapsedMs) / 1000);
          return jsonResponse(
            { error: `Please wait ${waitSec} seconds before resending OTP.` },
            429,
          );
        }
      }

      if ((handover.resend_count ?? 0) >= 3) {
        return jsonResponse(
          { error: "Maximum OTP resend limit reached for this request. Please cancel and start again." },
          429,
        );
      }

      const newOtp = generateSecureOtp();
      const newOtpHash = await computeHmacSha256(otpHmacSecret, newOtp);
      const nowDate = new Date();
      const newExpiresAt = new Date(nowDate.getTime() + 5 * 60 * 1000);

      const { data: updated, error: updErr } = await supabaseAdmin
        .from("handovers")
        .update({
          otp_hash: newOtpHash,
          expires_at: newExpiresAt.toISOString(),
          attempts: 0,
          resend_count: (handover.resend_count ?? 0) + 1,
          last_sent_at: nowDate.toISOString(),
          updated_at: nowDate.toISOString(),
        })
        .eq("id", handover_id)
        .in("status", ["PENDING", "pending_acceptance"])
        .select(
          "id, session_id, from_user_id, to_user_id, from_email, to_email, status, expires_at, resend_count, last_sent_at",
        )
        .single();

      if (updErr || !updated) {
        return jsonResponse({ error: "Failed to regenerate OTP." }, 500);
      }

      const { data: fromProfile } = await supabaseAdmin
        .from("profiles")
        .select("full_name")
        .eq("id", user.id)
        .single();
      const { data: toProfile } = await supabaseAdmin
        .from("profiles")
        .select("full_name, email")
        .eq("id", handover.to_user_id)
        .single();

      const toEmail = handover.to_email || toProfile?.email || "";
      const fromName = fromProfile?.full_name || handover.from_email || "Current Key Holder";

      const emailSent = await sendHandoverOtpEmail({
        toEmail,
        toName: toProfile?.full_name || "",
        fromName,
        otpCode: newOtp,
        handoverId: handover.id,
        expiresAtDate: newExpiresAt,
      });

      return jsonResponse({ success: true, data: updated, email_sent: emailSent });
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
    // ACTION: verify_otp (Completes handover atomically)
    // =========================================================================
    if (action === "verify_otp") {
      if (!handover_id || !otp) {
        return jsonResponse({ error: "Missing handover_id or otp" }, 400);
      }

      const trimmedOtp = String(otp).trim();
      if (!/^\d{6}$/.test(trimmedOtp)) {
        return jsonResponse(
          { error: "Please enter a valid 6-digit numeric OTP.", code: "INVALID_FORMAT" },
          400,
        );
      }

      const otpHmac = await computeHmacSha256(otpHmacSecret, trimmedOtp);
      const otpLegacy = await computeSha256(trimmedOtp);

      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc(
        "verify_and_complete_handover",
        {
          p_handover_id: handover_id,
          p_user_id: user.id,
          p_user_email: user.email ?? "",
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

      const {
        from_user_id,
        to_user_id,
        booking_id,
        session_id: completedSessionId,
        from_name,
        to_name,
        from_email,
        to_email,
        to_role,
      } = rpcResult;

      // In-app notifications to both users
      await supabaseAdmin.from("notifications").insert([
        {
          user_id: from_user_id,
          booking_id,
          type: "system",
          message: `Key handover to ${to_name} is complete. Please physically hand over the key to ${to_name}.`,
          is_read: false,
        },
        {
          user_id: to_user_id,
          booking_id,
          type: "system",
          message: `You are now the active key holder (transferred from ${from_name}). Please physically collect the key from ${from_name}.`,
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
            from_email,
            "Key Handover Completed – C-ROB Smart Key Locker",
            `Hello ${from_name},\n\nYour key handover to ${to_name} has been verified and completed.\n\nPlease physically hand over the C-ROB key to ${to_name} if you have not already done so.\n\nC-ROB Smart Key Locker`,
          ),
          sendSafe(
            to_email,
            "Key Handover Confirmed – C-ROB Smart Key Locker",
            `Hello ${to_name},\n\nKey-holding ownership has been transferred to you from ${from_name}.\n\nPlease physically collect the C-ROB key from ${from_name}.\n\nC-ROB Smart Key Locker`,
          ),
        ]);
      }

      return jsonResponse({
        success: true,
        data: {
          session_id: completedSessionId,
          booking_id,
          from_name,
          to_name,
          is_execom: to_role === "execom",
        },
      });
    }

    // =========================================================================
    // ACTION: reject (Receiver declines)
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
        action: `Key Handover Rejected: ${handover.to_profile?.full_name || "Recipient"} declined request from ${handover.from_profile?.full_name || "sender"}`,
        user_id: user.id,
        booking_id: bookingId,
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
