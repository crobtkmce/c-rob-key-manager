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

function isValidTkmceEmail(email: string): boolean {
  return /^[^\s@]+@tkmce\.ac\.in$/i.test(email.trim());
}

function isValidEmail(email: unknown): email is string {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

async function resolveActiveKeyHolderEmail(
  supabaseAdmin: ReturnType<typeof createClient>,
): Promise<
  | {
      ok: true;
      email: string;
      name: string;
      sessionId: string;
      bookingId: string;
    }
  | {
      ok: false;
      error: string;
      status: number;
    }
> {
  const { data: activeSession, error: sessErr } = await supabaseAdmin
    .from("key_sessions")
    .select(
      "id, booking_id, current_holder, holder_name, authentication_method, holder:profiles!current_holder(id, full_name, email), bookings(id, user_id, member_name, member_email, booker:profiles!user_id(id, full_name, email))",
    )
    .eq("status", "active")
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (sessErr) {
    return { ok: false, error: sessErr.message, status: 500 };
  }

  if (!activeSession) {
    return { ok: false, error: "No active key session found.", status: 404 };
  }

  const booking = Array.isArray(activeSession.bookings)
    ? activeSession.bookings[0]
    : activeSession.bookings;

  if (!activeSession.booking_id || !booking) {
    return {
      ok: false,
      error: "No associated booking record found for the active key session.",
      status: 404,
    };
  }

  const holder = Array.isArray(activeSession.holder)
    ? activeSession.holder[0]
    : activeSession.holder;
  const booker = Array.isArray(booking.booker) ? booking.booker[0] : booking.booker;

  // If the key was handed over to a different member, resolve the current key holder's
  // auth email so we never email the wrong member; otherwise resolve the booking owner's
  // registered/login auth email first.
  const isHandedOverToOther =
    activeSession.authentication_method === "handover" &&
    Boolean(activeSession.current_holder) &&
    activeSession.current_holder !== booking.user_id;

  const targetUserId: string | null = isHandedOverToOther
    ? activeSession.current_holder
    : (booking.user_id ?? activeSession.current_holder ?? null);

  let resolvedEmail: string | null = null;

  if (targetUserId) {
    const { data: authData, error: authErr } = await supabaseAdmin.auth.admin.getUserById(
      targetUserId,
    );
    if (!authErr && isValidEmail(authData?.user?.email)) {
      resolvedEmail = authData.user.email.trim();
    }
  }

  if (!resolvedEmail) {
    const fallbackCandidates = isHandedOverToOther
      ? [holder?.email]
      : [booking.member_email, booker?.email, holder?.email];

    for (const candidate of fallbackCandidates) {
      if (isValidEmail(candidate)) {
        resolvedEmail = candidate.trim();
        break;
      }
    }
  }

  if (!resolvedEmail) {
    return {
      ok: false,
      error: "Current key holder's email address is unavailable.",
      status: 400,
    };
  }

  const resolvedName =
    (isHandedOverToOther
      ? holder?.full_name || activeSession.holder_name
      : booker?.full_name || booking.member_name || activeSession.holder_name || holder?.full_name) ||
    resolvedEmail;

  return {
    ok: true,
    email: resolvedEmail,
    name: resolvedName,
    sessionId: activeSession.id,
    bookingId: booking.id,
  };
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

    // Strict Admin-only authorization
    const { data: callerProfile } = await supabaseAdmin
      .from("profiles")
      .select("role, full_name, email")
      .eq("id", user.id)
      .single();

    if (!callerProfile || callerProfile.role !== "admin") {
      return jsonResponse({ error: "Forbidden: Admin privileges required." }, 403);
    }

    const body = await req.json();
    const { action } = body;

    // =========================================================================
    // ACTION: add_user (Add or promote user to member / execom / admin)
    // =========================================================================
    if (action === "add_user") {
      const rawEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const targetRole = typeof body.role === "string" ? body.role.trim().toLowerCase() : "member";
      const fullName = typeof body.full_name === "string" ? body.full_name.trim() : "";
      const phone = typeof body.phone === "string" ? body.phone.trim() : "";

      if (!rawEmail || !isValidTkmceEmail(rawEmail)) {
        return jsonResponse({ error: "Please enter a valid @tkmce.ac.in email address." }, 400);
      }

      if (!["member", "execom", "admin"].includes(targetRole)) {
        return jsonResponse({ error: "Invalid role. Must be member, execom, or admin." }, 400);
      }

      // Check if user already exists in profiles
      const { data: existingProfile } = await supabaseAdmin
        .from("profiles")
        .select("id, email, full_name, phone, role")
        .ilike("email", rawEmail)
        .maybeSingle();

      if (existingProfile) {
        if (existingProfile.id === user.id && targetRole !== "admin") {
          return jsonResponse({ error: "You cannot change your own role." }, 400);
        }

        const updatePayload: Record<string, unknown> = { role: targetRole };
        if (fullName) updatePayload.full_name = fullName;
        if (phone) updatePayload.phone = phone;

        const { data: updated, error: updErr } = await supabaseAdmin
          .from("profiles")
          .update(updatePayload)
          .eq("id", existingProfile.id)
          .select()
          .single();

        if (updErr) {
          return jsonResponse({ error: updErr.message }, 500);
        }

        await supabaseAdmin.from("admin_activity_logs").insert({
          admin_id: user.id,
          admin_name: callerProfile.full_name,
          admin_email: callerProfile.email,
          admin_role: callerProfile.role,
          action_category: targetRole === "admin" ? "admin" : targetRole === "execom" ? "execom" : "member",
          action_type: "Role Updated",
          target_user_id: existingProfile.id,
          target_name: fullName || existingProfile.full_name,
          target_email: rawEmail,
          target_record_id: existingProfile.id,
          previous_value: existingProfile.role.toUpperCase(),
          new_value: targetRole.toUpperCase(),
          status: "success",
          details: `Updated ${rawEmail} from ${existingProfile.role} to ${targetRole}`,
        });

        return jsonResponse({
          success: true,
          created: false,
          user: updated,
          message: `${rawEmail} updated to ${targetRole}.`,
        });
      }

      // Create new auth user + profile
      const displayName = fullName || rawEmail.split("@")[0];
      const { data: createdAuth, error: createErr } = await supabaseAdmin.auth.admin.createUser({
        email: rawEmail,
        email_confirm: true,
        user_metadata: {
          full_name: displayName,
          ...(phone ? { phone } : {}),
        },
      });

      if (createErr || !createdAuth?.user) {
        return jsonResponse(
          { error: createErr?.message || "Failed to create user account." },
          400,
        );
      }

      const newUserId = createdAuth.user.id;
      const { data: upsertedProfile, error: profErr } = await supabaseAdmin
        .from("profiles")
        .upsert(
          {
            id: newUserId,
            email: rawEmail,
            full_name: displayName,
            phone: phone || null,
            role: targetRole,
          },
          { onConflict: "id" },
        )
        .select()
        .single();

      if (profErr) {
        return jsonResponse({ error: profErr.message }, 500);
      }

      const roleTitle = targetRole === "admin" ? "Admin" : targetRole === "execom" ? "Execom" : "Member";
      await supabaseAdmin.from("admin_activity_logs").insert({
        admin_id: user.id,
        admin_name: callerProfile.full_name,
        admin_email: callerProfile.email,
        admin_role: callerProfile.role,
        action_category: targetRole,
        action_type: `${roleTitle} Added`,
        target_user_id: newUserId,
        target_name: displayName,
        target_email: rawEmail,
        target_record_id: newUserId,
        previous_value: null,
        new_value: targetRole.toUpperCase(),
        status: "success",
        details: `Created ${targetRole} account for ${displayName} (${rawEmail})`,
      });

      return jsonResponse({
        success: true,
        created: true,
        user: upsertedProfile,
        message: `${rawEmail} added as ${targetRole}.`,
      });
    }

    // =========================================================================
    // ACTION: delete_user (Admin-only, preserves historical audit logs)
    // =========================================================================
    if (action === "delete_user") {
      const targetUserId = typeof body.target_user_id === "string" ? body.target_user_id.trim() : "";
      if (!targetUserId) {
        return jsonResponse({ error: "Missing target_user_id" }, 400);
      }

      if (targetUserId === user.id) {
        return jsonResponse({ error: "You cannot delete your own account." }, 400);
      }

      const { data: targetProfile, error: targetErr } = await supabaseAdmin
        .from("profiles")
        .select("id, email, full_name, role")
        .eq("id", targetUserId)
        .single();

      if (targetErr || !targetProfile) {
        return jsonResponse({ error: "Target user not found." }, 404);
      }

      if (targetProfile.role === "admin") {
        const { count: adminCount } = await supabaseAdmin
          .from("profiles")
          .select("*", { count: "exact", head: true })
          .eq("role", "admin");

        if ((adminCount ?? 0) <= 1) {
          return jsonResponse(
            { error: "Cannot remove the last active administrator." },
            400,
          );
        }
      }

      // Check active key session
      const { count: activeSessCount } = await supabaseAdmin
        .from("key_sessions")
        .select("*", { count: "exact", head: true })
        .eq("current_holder", targetUserId)
        .eq("status", "active");

      if ((activeSessCount ?? 0) > 0) {
        return jsonResponse(
          { error: "Cannot delete a user who currently holds an active key session." },
          409,
        );
      }

      // Snapshot member details onto existing bookings before deleting auth user (user_id -> NULL)
      const { data: fpRow } = await supabaseAdmin
        .from("fingerprints")
        .select("roll_number")
        .eq("user_id", targetUserId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      const { data: userBookings } = await supabaseAdmin
        .from("bookings")
        .select("id, member_name, member_email, member_roll_number")
        .eq("user_id", targetUserId);

      for (const b of userBookings ?? []) {
        await supabaseAdmin
          .from("bookings")
          .update({
            member_name: b.member_name || targetProfile.full_name || targetProfile.email,
            member_email: b.member_email || targetProfile.email,
            member_roll_number: b.member_roll_number || fpRow?.roll_number || null,
          })
          .eq("id", b.id);
      }

      const delCategory =
        targetProfile.role === "admin"
          ? "admin"
          : targetProfile.role === "execom"
            ? "execom"
            : "member";
      const delActionType =
        targetProfile.role === "admin"
          ? "Admin Removed"
          : targetProfile.role === "execom"
            ? "Execom Deleted"
            : "Member Deleted";

      await supabaseAdmin.from("admin_activity_logs").insert({
        admin_id: user.id,
        admin_name: callerProfile.full_name,
        admin_email: callerProfile.email,
        admin_role: callerProfile.role,
        action_category: delCategory,
        action_type: delActionType,
        target_user_id: targetUserId,
        target_name: targetProfile.full_name,
        target_email: targetProfile.email,
        target_record_id: targetUserId,
        previous_value: targetProfile.role.toUpperCase(),
        new_value: "DELETED",
        status: "success",
        details: `Deleted ${targetProfile.role} account: ${targetProfile.full_name || targetProfile.email}`,
      });

      const { error: delErr } = await supabaseAdmin.auth.admin.deleteUser(targetUserId);
      if (delErr) {
        return jsonResponse({ error: delErr.message }, 500);
      }

      return jsonResponse({ success: true });
    }

    // =========================================================================
    // ACTION: get_key_holder_email (Resolve registered email of active key holder)
    // =========================================================================
    if (action === "get_key_holder_email") {
      const resolved = await resolveActiveKeyHolderEmail(supabaseAdmin);
      if (!resolved.ok) {
        return jsonResponse({ error: resolved.error }, resolved.status);
      }
      return jsonResponse({
        success: true,
        email: resolved.email,
        name: resolved.name,
        session_id: resolved.sessionId,
        booking_id: resolved.bookingId,
      });
    }

    // =========================================================================
    // ACTION: email_key_holder (Send email to current active key holder)
    // =========================================================================
    if (action === "email_key_holder") {
      const subject = typeof body.subject === "string" ? body.subject.trim() : "";
      const message = typeof body.message === "string" ? body.message.trim() : "";

      if (!subject || !message) {
        return jsonResponse({ error: "Subject and message are required." }, 400);
      }

      const resolved = await resolveActiveKeyHolderEmail(supabaseAdmin);
      if (!resolved.ok) {
        return jsonResponse({ error: resolved.error }, resolved.status);
      }

      const recipientEmail = resolved.email;
      const recipientName = resolved.name;

      if (!gmailUser || !gmailAppPassword) {
        return jsonResponse(
          { error: "Google SMTP credentials are not configured on the server." },
          500,
        );
      }

      const transporter = nodemailer.createTransport({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        auth: { user: gmailUser, pass: gmailAppPassword },
      });

      const senderName = callerProfile.full_name || callerProfile.email || "C-ROB Admin";
      await transporter.sendMail({
        from: `"C-ROB Smart Key Locker" <${gmailUser}>`,
        to: recipientEmail,
        replyTo: callerProfile.email || undefined,
        subject,
        text: `Hello ${recipientName},\n\n${message}\n\n— Sent by ${senderName} via C-ROB Smart Key Locker`,
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #111827;">
            <h3 style="color: #0f172a; margin-bottom: 12px;">Message from C-ROB Admin</h3>
            <p>Hello ${recipientName},</p>
            <div style="background: #f8fafc; border-left: 4px solid #2563eb; padding: 14px 16px; margin: 16px 0; white-space: pre-wrap;">${message.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>
            <p style="font-size: 12px; color: #6b7280;">Sent by ${senderName} via C-ROB Smart Key Locker</p>
          </div>
        `,
      });

      await supabaseAdmin.from("audit_logs").insert({
        action: `Admin Emailed Key Holder: ${recipientEmail} (Subject: ${subject})`,
        user_id: user.id,
      });

      return jsonResponse({
        success: true,
        recipient_email: recipientEmail,
        recipient_name: recipientName,
      });
    }

    // =========================================================================
    // ACTION: close_key_session (Admin manually closes active key session)
    // =========================================================================
    if (action === "close_key_session") {
      const sessionId = typeof body.session_id === "string" ? body.session_id.trim() : "";

      let query = supabaseAdmin
        .from("key_sessions")
        .select("id, booking_id, current_holder, holder_name, status, started_at, holder:profiles!current_holder(id, full_name, email)")
        .eq("status", "active")
        .order("started_at", { ascending: false })
        .limit(1);

      if (sessionId) {
        query = query.eq("id", sessionId);
      }

      const { data: activeSession, error: findErr } = await query.maybeSingle();
      if (findErr) {
        return jsonResponse({ error: findErr.message }, 500);
      }
      if (!activeSession) {
        return jsonResponse({ error: "No active key session found to close." }, 404);
      }

      const nowIso = new Date().toISOString();
      const { data: closedSession, error: updErr } = await supabaseAdmin
        .from("key_sessions")
        .update({ status: "completed", ended_at: nowIso })
        .eq("id", activeSession.id)
        .eq("status", "active")
        .select()
        .maybeSingle();

      if (updErr) {
        return jsonResponse({ error: updErr.message }, 500);
      }

      // Expire any pending handovers for this closed session
      await supabaseAdmin
        .from("handovers")
        .update({ status: "EXPIRED", updated_at: nowIso })
        .eq("session_id", activeSession.id)
        .in("status", ["PENDING", "pending_acceptance"]);

      const holder = Array.isArray(activeSession.holder)
        ? activeSession.holder[0]
        : activeSession.holder;
      const holderName = holder?.full_name || activeSession.holder_name || holder?.email || "Key Holder";

      await supabaseAdmin.from("admin_activity_logs").insert({
        admin_id: user.id,
        admin_name: callerProfile.full_name,
        admin_email: callerProfile.email,
        admin_role: callerProfile.role,
        action_category: "key",
        action_type: "Key Session Closed",
        target_user_id: activeSession.current_holder ?? null,
        target_name: holderName,
        target_email: holder?.email ?? null,
        target_record_id: activeSession.id,
        previous_value: "ACTIVE",
        new_value: "COMPLETED",
        status: "success",
        details: `Manually closed active key session for ${holderName}`,
      });

      return jsonResponse({ success: true, session: closedSession });
    }

    // =========================================================================
    // ACTION: delete_booking (Admin-only booking deletion with audit log)
    // =========================================================================
    if (action === "delete_booking") {
      const bookingId = typeof body.booking_id === "string" ? body.booking_id.trim() : "";
      if (!bookingId) {
        return jsonResponse({ error: "Missing booking_id" }, 400);
      }

      const { data: booking, error: bErr } = await supabaseAdmin
        .from("bookings")
        .select("id, user_id, status, start_time, profiles(full_name, email)")
        .eq("id", bookingId)
        .single();

      if (bErr || !booking) {
        return jsonResponse({ error: "Booking not found." }, 404);
      }

      // Check if an active key session is currently tied to this booking
      const { count: activeSessCount } = await supabaseAdmin
        .from("key_sessions")
        .select("*", { count: "exact", head: true })
        .eq("booking_id", bookingId)
        .eq("status", "active");

      if ((activeSessCount ?? 0) > 0) {
        return jsonResponse(
          { error: "Cannot delete a booking with an active key session." },
          409,
        );
      }

      const booker = Array.isArray(booking.profiles) ? booking.profiles[0] : booking.profiles;
      await supabaseAdmin.from("admin_activity_logs").insert({
        admin_id: user.id,
        admin_name: callerProfile.full_name,
        admin_email: callerProfile.email,
        admin_role: callerProfile.role,
        action_category: "booking",
        action_type: "Booking Deleted",
        target_user_id: booking.user_id,
        target_name: booker?.full_name || null,
        target_email: booker?.email || null,
        target_record_id: bookingId,
        previous_value: booking.status?.toUpperCase() || null,
        new_value: "DELETED",
        status: "success",
        details: `Deleted booking for ${booker?.full_name || booker?.email || booking.user_id || "Deleted Member"} (was ${booking.status})`,
      });

      const { error: delErr } = await supabaseAdmin
        .from("bookings")
        .delete()
        .eq("id", bookingId);

      if (delErr) {
        return jsonResponse({ error: delErr.message }, 500);
      }

      return jsonResponse({ success: true });
    }

    // =========================================================================
    // ACTION: update_contact (Admin-only mobile number add/edit/clear)
    // =========================================================================
    if (action === "update_contact") {
      const targetUserId = typeof body.target_user_id === "string" ? body.target_user_id.trim() : "";
      const rawPhone = typeof body.phone === "string" ? body.phone.trim() : "";

      if (!targetUserId) {
        return jsonResponse({ error: "Missing target_user_id." }, 400);
      }

      const { data: existingProfile, error: fetchErr } = await supabaseAdmin
        .from("profiles")
        .select("id, full_name, email, phone, role")
        .eq("id", targetUserId)
        .single();

      if (fetchErr || !existingProfile) {
        return jsonResponse({ error: "User profile not found." }, 404);
      }

      let nextPhone: string | null = null;
      if (rawPhone === "") {
        // Only allow empty if intentionally clearing an existing number
        if (!existingProfile.phone || !existingProfile.phone.trim()) {
          return jsonResponse({ error: "Please enter a valid 10-digit mobile number." }, 400);
        }
        nextPhone = null;
      } else {
        if (!/^\d{10}$/.test(rawPhone)) {
          return jsonResponse(
            { error: "Mobile number must contain exactly 10 digits (0-9 only)." },
            400,
          );
        }
        nextPhone = rawPhone;
      }

      const { data: updated, error: updErr } = await supabaseAdmin
        .from("profiles")
        .update({ phone: nextPhone })
        .eq("id", targetUserId)
        .select("id, full_name, email, phone, role, created_at")
        .single();

      if (updErr) {
        return jsonResponse({ error: updErr.message || "Failed to update contact." }, 500);
      }

      const actionCat =
        existingProfile.role === "admin"
          ? "admin"
          : existingProfile.role === "execom"
            ? "execom"
            : "member";

      await supabaseAdmin.from("admin_activity_logs").insert({
        admin_id: user.id,
        admin_name: callerProfile.full_name,
        admin_email: callerProfile.email,
        admin_role: callerProfile.role,
        action_category: actionCat,
        action_type: "Contact Updated",
        target_user_id: existingProfile.id,
        target_name: existingProfile.full_name,
        target_email: existingProfile.email,
        target_record_id: existingProfile.id,
        previous_value: existingProfile.phone || "Not Added",
        new_value: nextPhone || "Not Added",
        status: "success",
        details: `Updated contact number for ${existingProfile.full_name || existingProfile.email}`,
      });

      return jsonResponse({ success: true, data: updated });
    }

    return jsonResponse({ error: "Invalid action" }, 400);
  } catch (error: any) {
    console.error("admin-user-management error:", error);
    return jsonResponse({ error: error.message || "Internal Server Error" }, 500);
  }
});
