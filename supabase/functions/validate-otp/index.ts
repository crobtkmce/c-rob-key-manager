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

    const body = await req.json();
    const { otp, esp32_id = "MAIN_DOOR_1" } = body;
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

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    const supabaseAdmin = createClient(supabaseUrl, supabaseKey);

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
      const isLocked = result?.error === "DEVICE_LOCKED";
      return new Response(
        JSON.stringify({
          error: isLocked ? "Too many attempts. Locked." : "Invalid or expired OTP",
          locked_until: result?.locked_until,
        }),
        {
          status: isLocked ? 429 : 401,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: "Locker unlocked",
        booking_id: result.booking_id,
        unlock_duration: result.unlock_duration || 5000,
      }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }
    );
  } catch (error) {
    console.error("Unexpected error:", error);
    return new Response(JSON.stringify({ error: "Internal Server Error" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});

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
