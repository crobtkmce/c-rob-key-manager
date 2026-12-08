import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

const WEBHOOK_SECRET = Deno.env.get("WEBHOOK_SECRET");

/**
 * Generate a cryptographically secure numeric OTP of the specified length.
 * Every digit is independently and randomly selected from 1 to 9 (inclusive).
 * The digit 0 is never generated.
 */
export function generateOtp(length = 6): string {
  const digits: number[] = [];
  const buffer = new Uint8Array(length * 2);
  while (digits.length < length) {
    crypto.getRandomValues(buffer);
    for (let i = 0; i < buffer.length && digits.length < length; i++) {
      // 252 is the highest multiple of 9 <= 255 (28 * 9 = 252).
      // Discarding values >= 252 avoids modulo bias across digits 1-9.
      if (buffer[i] < 252) {
        digits.push((buffer[i] % 9) + 1);
      }
    }
  }
  return digits.join("");
}

/**
 * Compute keyed HMAC-SHA-256 hex string using Web Crypto API
 */
export async function computeHmacSha256(keyStr: string, message: string): Promise<string> {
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

serve(async (req) => {
  try {
    // 1. Webhook Security Validation (Fail-Closed)
    if (!WEBHOOK_SECRET) {
      console.error("Critical: WEBHOOK_SECRET environment variable is missing.");
      return new Response("Server Configuration Error", { status: 500 });
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader || authHeader !== `Bearer ${WEBHOOK_SECRET}`) {
      return new Response("Unauthorized Webhook", { status: 401 });
    }

    const payload = await req.json();

    // 2. OTP generation is no longer handled immediately on INSERT.
    // It is now handled Just-In-Time by the cron-notifier at the actual
    // booking start_time. This prevents OTPs from expiring before the slot begins.
    return new Response("Webhook acknowledged. OTP generation delegated to cron.", { status: 200 });
  } catch (error) {
    console.error("Unexpected error:", error);
    return new Response("Internal Server Error", { status: 500 });
  }
});
