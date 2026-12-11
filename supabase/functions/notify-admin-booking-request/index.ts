import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.7.1";
import nodemailer from "npm:nodemailer@6.9.7";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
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
    const gmailUser = Deno.env.get("GMAIL_USER");
    const gmailAppPassword = Deno.env.get("GMAIL_APP_PASSWORD");

    // 1. Authenticate caller
    const supabaseClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const jwt = authHeader.replace("Bearer ", "");
    const {
      data: { user },
      error: userError,
    } = await supabaseClient.auth.getUser(jwt);

    if (userError || !user) {
      return jsonResponse({ error: "Unauthorized user" }, 401);
    }

    // 2. Parse payload
    const { booking_id, origin_url } = await req.json();
    if (!booking_id || typeof booking_id !== "string") {
      return jsonResponse({ error: "Missing booking_id" }, 400);
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey);

    // 3. Fetch booking with member profile and verify ownership
    const { data: booking, error: bookingErr } = await supabaseAdmin
      .from("bookings")
      .select("*, profiles(full_name, email, roll_number)")
      .eq("id", booking_id)
      .single();

    if (bookingErr || !booking) {
      return jsonResponse({ error: "Booking not found" }, 404);
    }

    if (booking.user_id !== user.id) {
      return jsonResponse({ error: "Forbidden: Booking does not belong to caller" }, 403);
    }

    // 4. Fetch all admin emails
    const { data: admins, error: adminErr } = await supabaseAdmin
      .from("profiles")
      .select("email, full_name")
      .eq("role", "admin");

    if (adminErr) {
      console.error("Failed to fetch admins:", adminErr.message);
      return jsonResponse({ error: "Failed to fetch admin recipients" }, 500);
    }

    const adminEmails = Array.from(
      new Set(
        (admins ?? [])
          .map((a: { email?: string | null }) => a.email?.trim())
          .filter((e): e is string => Boolean(e)),
      ),
    );

    if (adminEmails.length === 0) {
      return jsonResponse({ success: true, emailSent: false, reason: "No admin emails found" });
    }

    if (!gmailUser || !gmailAppPassword) {
      console.warn("GMAIL_USER or GMAIL_APP_PASSWORD is not set.");
      return jsonResponse({
        success: true,
        emailSent: false,
        reason: "Missing Google SMTP Credentials",
      });
    }

    // 5. Format booking details in IST
    const startTime = new Date(booking.start_time);
    const durationHours = Number(booking.duration_hours) || 1;
    const endTime = new Date(startTime.getTime() + durationHours * 3600000);

    const formattedDate = startTime.toLocaleDateString("en-IN", {
      timeZone: "Asia/Kolkata",
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
    });

    const formattedStartTime = startTime.toLocaleTimeString("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });

    const formattedEndTime = endTime.toLocaleTimeString("en-IN", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });

    const memberName =
      booking.profiles?.full_name ||
      booking.member_name ||
      booking.profiles?.email ||
      user.email ||
      "Member";
    const memberEmail = booking.profiles?.email || booking.member_email || user.email || "";
    const rollNumber = booking.profiles?.roll_number || booking.member_roll_number || "";

    const bookingTypeLabel =
      booking.booking_type === "team"
        ? `Team (${booking.team_size || 1} members)`
        : "Individual";

    const rawPurpose = typeof booking.purpose === "string" ? booking.purpose.trim() : "";
    const hasReason = rawPurpose.length > 0 && rawPurpose.toLowerCase() !== "nil";

    const siteUrl =
      (typeof origin_url === "string" && /^https?:\/\//i.test(origin_url)
        ? origin_url.replace(/\/$/, "")
        : null) ||
      Deno.env.get("VITE_PUBLIC_SITE_URL") ||
      "https://crob-key-manager.vercel.app";
    const adminDashboardUrl = `${siteUrl}/admin`;

    const subject = `New CROB Booking Request from ${memberName}`;
    const html = `
      <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #1f2937; max-width: 600px;">
        <h2 style="margin: 0 0 12px; color: #111827;">New Booking Requested</h2>
        <p style="margin: 0 0 16px;">A member has requested a C-ROB lab key booking. Here are the details:</p>
        <table style="border-collapse: collapse; width: 100%; margin-bottom: 20px;">
          <tr>
            <td style="padding: 8px 12px; border: 1px solid #e5e7eb; font-weight: bold; width: 170px; background: #f9fafb;">Member Name</td>
            <td style="padding: 8px 12px; border: 1px solid #e5e7eb;">${escapeHtml(memberName)}${memberEmail ? ` (${escapeHtml(memberEmail)})` : ""}${rollNumber ? ` &bull; Roll: ${escapeHtml(rollNumber)}` : ""}</td>
          </tr>
          <tr>
            <td style="padding: 8px 12px; border: 1px solid #e5e7eb; font-weight: bold; background: #f9fafb;">Date</td>
            <td style="padding: 8px 12px; border: 1px solid #e5e7eb;">${escapeHtml(formattedDate)}</td>
          </tr>
          <tr>
            <td style="padding: 8px 12px; border: 1px solid #e5e7eb; font-weight: bold; background: #f9fafb;">Time Slot</td>
            <td style="padding: 8px 12px; border: 1px solid #e5e7eb;">${escapeHtml(formattedStartTime)} – ${escapeHtml(formattedEndTime)} IST (${durationHours} hr)</td>
          </tr>
          <tr>
            <td style="padding: 8px 12px; border: 1px solid #e5e7eb; font-weight: bold; background: #f9fafb;">Type</td>
            <td style="padding: 8px 12px; border: 1px solid #e5e7eb;">${escapeHtml(bookingTypeLabel)}</td>
          </tr>
          ${
            hasReason
              ? `<tr>
            <td style="padding: 8px 12px; border: 1px solid #e5e7eb; font-weight: bold; background: #f9fafb;">Reason for Booking</td>
            <td style="padding: 8px 12px; border: 1px solid #e5e7eb;">${escapeHtml(rawPurpose)}</td>
          </tr>`
              : ""
          }
        </table>
        <p style="margin: 0 0 16px;">
          <a href="${escapeHtml(adminDashboardUrl)}" style="display: inline-block; padding: 10px 18px; background-color: #2563eb; color: #ffffff; text-decoration: none; border-radius: 6px; font-weight: bold;">Open C-ROB Key Manager</a>
        </p>
        <p style="margin: 0; font-size: 12px; color: #6b7280;">
          Direct link: <a href="${escapeHtml(adminDashboardUrl)}">${escapeHtml(adminDashboardUrl)}</a>
        </p>
      </div>
    `;

    // 6. Send email to all admins
    const transporter = nodemailer.createTransport({
      host: "smtp.gmail.com",
      port: 465,
      secure: true,
      auth: {
        user: gmailUser,
        pass: gmailAppPassword,
      },
    });

    const info = await transporter.sendMail({
      from: `"C-ROB Key Locker" <${gmailUser}>`,
      to: adminEmails,
      subject,
      html,
    });

    console.log("Admin booking request notification sent:", info.messageId, "to:", adminEmails);
    return jsonResponse({ success: true, emailSent: true, recipients: adminEmails.length });
  } catch (error: unknown) {
    console.error("Unexpected error in notify-admin-booking-request:", error);
    return jsonResponse({ error: "Internal Server Error" }, 500);
  }
});
