import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { format, formatDistanceToNow, isAfter, isBefore, addHours } from "date-fns";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  KeyRound,
  ArrowRightLeft,
  Loader2,
  ShieldCheck,
  RefreshCw,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/lib/supabase";

const TKMCE_EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@tkmce\.ac\.in$/i;

async function extractEdgeError(error: any, fallback: string): Promise<string> {
  let msg = error?.message || fallback;
  try {
    const ctx = await error?.context?.json?.();
    if (ctx?.error) msg = ctx.error;
  } catch {
    // ignore parse error
  }
  return msg;
}

export function CurrentSession() {
  const { user, role } = useAuth();
  const queryClient = useQueryClient();
  const now = new Date();

  // Real-time subscription for immediate ownership & handover updates
  useEffect(() => {
    if (!user || !supabase) return;

    const channel = supabase
      .channel(`user-key-session-${user.id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "key_sessions" },
        () => {
          queryClient.invalidateQueries({ queryKey: ["held_session", user.id] });
          queryClient.invalidateQueries({ queryKey: ["global_key_status"] });
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "handovers" },
        () => {
          queryClient.invalidateQueries({ queryKey: ["handovers", user.id] });
          queryClient.invalidateQueries({ queryKey: ["held_session", user.id] });
        },
      )
      .subscribe();

    return () => {
      supabase?.removeChannel(channel);
    };
  }, [user?.id, queryClient]);

  // 1. Fetch if the user currently holds the physical key (active & taken)
  const { data: heldSession, isLoading: loadingHeld } = useQuery({
    queryKey: ["held_session", user?.id],
    queryFn: async () => {
      if (!user || !supabase) return null;
      const { data, error } = await supabase
        .from("key_sessions")
        .select("id, booking_id, current_holder, started_at, status, bookings(start_time, duration_hours)")
        .eq("current_holder", user.id)
        .eq("status", "active")
        .maybeSingle();

      if (error) console.error(error);
      return data;
    },
    enabled: !!user,
    refetchInterval: 10000,
  });

  // 2. Fetch if the user has an upcoming or active booking (but doesn't hold key yet)
  const { data: upcomingBooking, isLoading: loadingUpcoming } = useQuery({
    queryKey: ["upcoming_booking", user?.id],
    queryFn: async () => {
      if (!user || !supabase) return null;
      const { data, error } = await supabase
        .from("bookings")
        .select("*")
        .eq("user_id", user.id)
        .in("status", ["pending", "confirmed"])
        .order("start_time", { ascending: true });

      if (error || !data) return null;
      return data.find((b) => {
        const start = new Date(b.start_time);
        const end = addHours(start, b.duration_hours);
        const tenMinsBefore = new Date(start.getTime() - 10 * 60000);
        return isAfter(now, tenMinsBefore) && isBefore(now, end);
      });
    },
    enabled: !!user && !heldSession,
    refetchInterval: 30000,
  });

  // 3. Fetch OTP status if there is an upcoming booking
  const { data: otpStatus } = useQuery({
    queryKey: ["otp", upcomingBooking?.id],
    queryFn: async () => {
      if (!upcomingBooking || !supabase) return null;
      const { data } = await supabase
        .from("otps")
        .select("used_at, locked_until, valid_until")
        .eq("booking_id", upcomingBooking.id)
        .maybeSingle();
      return data;
    },
    enabled: !!upcomingBooking,
    refetchInterval: 10000,
  });

  // 4. Fetch pending handovers to or from this user
  const { data: pendingHandover } = useQuery({
    queryKey: ["handovers", user?.id],
    queryFn: async () => {
      if (!user || !supabase) return null;
      const { data } = await supabase
        .from("handovers")
        .select(
          "id, session_id, from_user_id, to_user_id, from_email, to_email, status, expires_at, last_sent_at, resend_count, created_at, from_profile:from_user_id(full_name), to_profile:to_user_id(full_name)",
        )
        .or(`from_user_id.eq.${user.id},to_user_id.eq.${user.id}`)
        .in("status", ["PENDING", "pending_acceptance"])
        .gt("expires_at", new Date().toISOString())
        .maybeSingle();
      return data;
    },
    enabled: !!user,
    refetchInterval: 10000,
  });

  // Handover Modal State
  const [isHandoverOpen, setIsHandoverOpen] = useState(false);
  const [modalStep, setModalStep] = useState<"email" | "otp">("email");
  const [handoverEmail, setHandoverEmail] = useState("");
  const [handoverError, setHandoverError] = useState("");
  const [activeHandoverId, setActiveHandoverId] = useState<string | null>(null);
  const [receiverEmailDisplay, setReceiverEmailDisplay] = useState("");
  const [otpInput, setOtpInput] = useState("");
  const [otpError, setOtpError] = useState("");
  const [resendCountdown, setResendCountdown] = useState(0);

  // 30-second countdown timer for Resend OTP
  useEffect(() => {
    if (resendCountdown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCountdown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCountdown]);

  const trimmedEmail = handoverEmail.trim().toLowerCase();
  const isEmailValid = TKMCE_EMAIL_REGEX.test(trimmedEmail);

  const initiateHandover = useMutation({
    mutationFn: async () => {
      if (!heldSession || !user) {
        throw new Error("No active key session found.");
      }
      if (!trimmedEmail) {
        throw new Error("Please enter the receiver's TKMCE email address.");
      }
      if (!TKMCE_EMAIL_REGEX.test(trimmedEmail)) {
        throw new Error("Only valid @tkmce.ac.in email addresses are accepted.");
      }
      if (user.email && trimmedEmail === user.email.toLowerCase()) {
        throw new Error("You cannot hand over the key to yourself.");
      }

      const { data, error } = await supabase!.functions.invoke("key-handover", {
        body: {
          action: "initiate",
          target_email: trimmedEmail,
          session_id: heldSession.id,
          origin_url: window.location.origin,
        },
      });

      if (error) {
        throw new Error(await extractEdgeError(error, "Failed to send OTP"));
      }
      if (data?.error) {
        throw new Error(data.error);
      }
      return data.data;
    },
    onSuccess: (created) => {
      setHandoverError("");
      setOtpError("");
      setOtpInput("");
      setActiveHandoverId(created.id);
      setReceiverEmailDisplay(created.to_email || trimmedEmail);
      setModalStep("otp");
      setResendCountdown(30);
      toast.success(`6-digit OTP sent to ${created.to_email || trimmedEmail}`);
      queryClient.invalidateQueries({ queryKey: ["handovers", user?.id] });
    },
    onError: (e: any) => setHandoverError(e.message || "Failed to send OTP"),
  });

  const verifyHandoverOtp = useMutation({
    mutationFn: async () => {
      const targetId = activeHandoverId || pendingHandover?.id;
      if (!targetId) throw new Error("Handover request not found.");
      if (!/^\d{6}$/.test(otpInput)) {
        throw new Error("Please enter a valid 6-digit numeric OTP.");
      }

      const { data, error } = await supabase!.functions.invoke("key-handover", {
        body: {
          action: "verify_otp",
          handover_id: targetId,
          otp: otpInput,
        },
      });

      if (error) {
        throw new Error(await extractEdgeError(error, "OTP verification failed"));
      }
      if (data?.error) {
        throw new Error(data.error);
      }
      return data.data;
    },
    onSuccess: (result) => {
      setIsHandoverOpen(false);
      setModalStep("email");
      setHandoverEmail("");
      setOtpInput("");
      setOtpError("");
      setActiveHandoverId(null);
      setResendCountdown(0);
      toast.success(
        `Handover successful! Ownership transferred to ${result?.to_name || receiverEmailDisplay}.`,
      );
      queryClient.invalidateQueries({ queryKey: ["handovers", user?.id] });
      queryClient.invalidateQueries({ queryKey: ["held_session", user?.id] });
      queryClient.invalidateQueries({ queryKey: ["global_key_status"] });
      queryClient.invalidateQueries({ queryKey: ["admin_current_session"] });
      queryClient.invalidateQueries({ queryKey: ["admin_key_handovers"] });
    },
    onError: (e: any) => {
      setOtpError(e.message || "Invalid or expired OTP.");
      queryClient.invalidateQueries({ queryKey: ["handovers", user?.id] });
    },
  });

  const resendHandoverOtp = useMutation({
    mutationFn: async () => {
      const targetId = activeHandoverId || pendingHandover?.id;
      if (!targetId) throw new Error("Handover request not found.");

      const { data, error } = await supabase!.functions.invoke("key-handover", {
        body: {
          action: "resend_otp",
          handover_id: targetId,
          origin_url: window.location.origin,
        },
      });

      if (error) {
        throw new Error(await extractEdgeError(error, "Failed to resend OTP"));
      }
      if (data?.error) {
        throw new Error(data.error);
      }
      return data.data;
    },
    onSuccess: () => {
      setOtpInput("");
      setOtpError("");
      setResendCountdown(30);
      toast.success(`A new 6-digit OTP has been sent to ${receiverEmailDisplay}.`);
    },
    onError: (e: any) => {
      setOtpError(e.message || "Could not resend OTP.");
    },
  });

  const respondToHandover = useMutation({
    mutationFn: async ({
      id,
      action,
    }: {
      id: string;
      action: "reject" | "cancel";
    }) => {
      const { data, error } = await supabase!.functions.invoke("key-handover", {
        body: { action, handover_id: id },
      });

      if (error) {
        throw new Error(await extractEdgeError(error, "Failed to update handover"));
      }
      if (data?.error) {
        throw new Error(data.error);
      }
    },
    onSuccess: (_data, variables) => {
      setActiveHandoverId(null);
      setOtpInput("");
      setOtpError("");
      toast.success(
        variables.action === "cancel" ? "Handover request cancelled." : "Handover request declined.",
      );
      queryClient.invalidateQueries({ queryKey: ["handovers", user?.id] });
      queryClient.invalidateQueries({ queryKey: ["held_session", user?.id] });
    },
    onError: (e: any) => {
      toast.error(e.message || "Failed to update handover");
    },
  });

  function openNewHandoverModal() {
    setHandoverError("");
    setOtpError("");
    setOtpInput("");
    if (pendingHandover && pendingHandover.from_user_id === user?.id) {
      setActiveHandoverId(pendingHandover.id);
      setReceiverEmailDisplay(pendingHandover.to_email || "");
      setModalStep("otp");
      const lastSent = pendingHandover.last_sent_at
        ? new Date(pendingHandover.last_sent_at).getTime()
        : new Date(pendingHandover.created_at).getTime();
      const remaining = Math.max(0, Math.ceil((lastSent + 30000 - Date.now()) / 1000));
      setResendCountdown(remaining);
    } else {
      setActiveHandoverId(null);
      setHandoverEmail("");
      setModalStep("email");
      setResendCountdown(0);
    }
    setIsHandoverOpen(true);
  }

  if (loadingHeld || loadingUpcoming) return null;

  const heldBooking = heldSession
    ? Array.isArray(heldSession.bookings)
      ? heldSession.bookings[0]
      : heldSession.bookings
    : null;
  const activeBooking = heldBooking || upcomingBooking;

  if (!activeBooking && !heldSession) {
    return null;
  }

  const start = activeBooking ? new Date(activeBooking.start_time) : new Date(heldSession!.started_at);
  const end = activeBooking ? addHours(start, activeBooking.duration_hours) : null;
  const timeRemaining = end
    ? isAfter(now, start)
      ? formatDistanceToNow(end)
      : `Starts in ${formatDistanceToNow(start)}`
    : "Active Custody";

  return (
    <>
      {pendingHandover && pendingHandover.to_user_id === user?.id && (
        <Alert className="mb-4 border-primary/40 bg-primary/10">
          <KeyRound className="size-4 text-primary" />
          <AlertTitle className="text-primary">Incoming Key Handover Request</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3 mt-1">
            <span>
              <strong>
                {(pendingHandover.from_profile as any)?.full_name || pendingHandover.from_email}
              </strong>{" "}
              wants to transfer the key-holding session to you. Check your email for the 6-digit OTP.
            </span>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={respondToHandover.isPending}
                onClick={() =>
                  respondToHandover.mutate({
                    id: pendingHandover.id,
                    action: "reject",
                  })
                }
              >
                Decline
              </Button>
              <Button asChild size="sm">
                <Link to="/handover-verify" search={{ id: pendingHandover.id }}>
                  Verify OTP &amp; Accept
                </Link>
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      <Card className="panel border-primary/40 bg-card/60 shadow-md relative overflow-hidden transition-all duration-300 hover:border-primary/60">
        <div className="absolute top-0 right-0 h-full w-1/2 bg-gradient-to-l from-primary/5 to-transparent pointer-events-none" />
        <CardHeader className="pb-3 relative z-10">
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-primary flex items-center gap-2">
                <KeyRound className="size-5" />
                {heldSession
                  ? "Active Key Custody"
                  : isAfter(now, start)
                    ? "Active Booking"
                    : "Upcoming Booking"}
              </CardTitle>
              <CardDescription className="text-foreground/80 mt-1 flex flex-col gap-1">
                {end ? (
                  <span>
                    {format(start, "h:mm a")} – {format(end, "h:mm a")}
                  </span>
                ) : (
                  <span>Started {format(start, "h:mm a, d MMM")}</span>
                )}
                {!heldSession && isAfter(now, start) && (
                  <span className="text-xs opacity-80">Please check your spam folder for OTPs.</span>
                )}
              </CardDescription>
            </div>
            <div className="text-right">
              <div className="text-2xl font-bold tracking-tight">
                {heldSession || isAfter(now, start) ? "In Progress" : "Soon"}
              </div>
              <div className="text-xs font-medium text-muted-foreground flex items-center justify-end gap-1">
                <Clock className="size-3" />
                {timeRemaining}
              </div>
            </div>
          </div>
        </CardHeader>

        <CardContent>
          <div className="space-y-3">
            {heldSession ? (
              <Alert className="bg-green-500/10 text-green-700 border-green-500/20 dark:text-green-400">
                <CheckCircle2 className="size-4" color="currentColor" />
                <AlertTitle>You have the key</AlertTitle>
                <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                  <span>
                    {role === "execom" || role === "admin"
                      ? "EXE-COM custody active. Return the key to the locker when finished, or hand it over."
                      : "Please return it to the locker before the session ends, or hand it over to another member."}
                  </span>

                  {pendingHandover && pendingHandover.from_user_id === user?.id ? (
                    <div className="flex flex-wrap items-center gap-2 bg-background/60 rounded-md p-1.5 border">
                      <span className="text-xs font-medium px-1">
                        OTP sent to{" "}
                        {(pendingHandover.to_profile as any)?.full_name || pendingHandover.to_email}
                      </span>
                      <Button size="sm" variant="default" className="h-7 text-xs" onClick={openNewHandoverModal}>
                        Verify OTP
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 text-xs text-destructive hover:text-destructive"
                        disabled={respondToHandover.isPending}
                        onClick={() =>
                          respondToHandover.mutate({
                            id: pendingHandover.id,
                            action: "cancel",
                          })
                        }
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <Button
                      size="sm"
                      variant="outline"
                      className="bg-background/50 border-green-500/30 hover:bg-green-500/20"
                      onClick={openNewHandoverModal}
                    >
                      <ArrowRightLeft className="mr-2 size-4" />
                      Handover
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            ) : otpStatus?.used_at ? (
              <Alert className="bg-green-500/10 text-green-700 border-green-500/20 dark:text-green-400">
                <CheckCircle2 className="size-4" color="currentColor" />
                <AlertTitle>Locker Unlocked</AlertTitle>
                <AlertDescription>
                  Your OTP was used. (Waiting for hardware to confirm key removal...)
                </AlertDescription>
              </Alert>
            ) : otpStatus?.locked_until && new Date(otpStatus.locked_until) > now ? (
              <Alert variant="destructive">
                <AlertCircle className="size-4" />
                <AlertTitle>Locker Temporarily Locked</AlertTitle>
                <AlertDescription>
                  Too many incorrect PIN attempts. The keypad is locked until{" "}
                  {format(new Date(otpStatus.locked_until), "h:mm a")}.
                </AlertDescription>
              </Alert>
            ) : isAfter(now, start) ? (
              <Alert className="bg-primary/10 text-primary border-primary/20">
                <AlertCircle className="size-4" color="currentColor" />
                <AlertTitle>Action Required</AlertTitle>
                <AlertDescription>
                  Your session has started. Check your college email for the 6-digit OTP to unlock
                  the hardware locker.
                </AlertDescription>
              </Alert>
            ) : (
              <div className="text-sm text-muted-foreground">
                Your OTP will be emailed to you when the session begins.
              </div>
            )}
          </div>
        </CardContent>

        {/* Handover Modal (Step 1: Email -> Step 2: Verify OTP + 30s Resend) */}
        <Dialog open={isHandoverOpen} onOpenChange={setIsHandoverOpen}>
          <DialogContent className="sm:max-w-md">
            {modalStep === "email" ? (
              <>
                <DialogHeader>
                  <DialogTitle className="flex items-center gap-2">
                    <ArrowRightLeft className="size-5 text-primary" />
                    Handover Key
                  </DialogTitle>
                  <DialogDescription>
                    Enter the TKMCE email address of the person receiving the key.
                  </DialogDescription>
                </DialogHeader>

                <div className="grid gap-4 py-4">
                  <div className="grid gap-2">
                    <Label htmlFor="handover-receiver-email">Receiver TKMCE Email</Label>
                    <Input
                      id="handover-receiver-email"
                      type="email"
                      placeholder="name@tkmce.ac.in"
                      value={handoverEmail}
                      onChange={(e) => {
                        setHandoverEmail(e.target.value);
                        if (handoverError) setHandoverError("");
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && isEmailValid && !initiateHandover.isPending) {
                          initiateHandover.mutate();
                        }
                      }}
                    />
                    {handoverEmail.trim().length > 0 && !isEmailValid && (
                      <p className="text-xs text-destructive">
                        Please enter a valid email address ending in @tkmce.ac.in.
                      </p>
                    )}
                    {handoverError && <p className="text-sm text-destructive">{handoverError}</p>}
                  </div>
                </div>

                <DialogFooter>
                  <Button variant="outline" onClick={() => setIsHandoverOpen(false)}>
                    Cancel
                  </Button>
                  <Button
                    onClick={() => initiateHandover.mutate()}
                    disabled={!isEmailValid || initiateHandover.isPending}
                  >
                    {initiateHandover.isPending ? (
                      <>
                        <Loader2 className="mr-2 size-4 animate-spin" />
                        Sending OTP...
                      </>
                    ) : (
                      "Send OTP"
                    )}
                  </Button>
                </DialogFooter>
              </>
            ) : (
              <>
                <DialogHeader>
                  <DialogTitle className="flex items-center gap-2">
                    <ShieldCheck className="size-5 text-primary" />
                    Verify OTP
                  </DialogTitle>
                  <DialogDescription>
                    Enter the six-digit OTP sent to <strong>{receiverEmailDisplay}</strong>.
                  </DialogDescription>
                </DialogHeader>

                <div className="space-y-4 py-4">
                  <div className="flex flex-col items-center gap-3">
                    <InputOTP
                      maxLength={6}
                      inputMode="numeric"
                      pattern="[0-9]*"
                      value={otpInput}
                      onChange={(val) => {
                        setOtpInput(val.replace(/\D/g, "").slice(0, 6));
                        if (otpError) setOtpError("");
                      }}
                    >
                      <InputOTPGroup>
                        <InputOTPSlot index={0} />
                        <InputOTPSlot index={1} />
                        <InputOTPSlot index={2} />
                        <InputOTPSlot index={3} />
                        <InputOTPSlot index={4} />
                        <InputOTPSlot index={5} />
                      </InputOTPGroup>
                    </InputOTP>
                    <p className="text-xs text-muted-foreground">
                      OTP expires in 5 minutes. Digits 0–9 only.
                    </p>
                  </div>

                  {otpError && (
                    <Alert variant="destructive">
                      <AlertCircle className="size-4" />
                      <AlertDescription>{otpError}</AlertDescription>
                    </Alert>
                  )}

                  <div className="flex items-center justify-center pt-1">
                    {resendCountdown > 0 ? (
                      <span className="text-xs text-muted-foreground">
                        Resend OTP in {resendCountdown} seconds
                      </span>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={resendHandoverOtp.isPending}
                        onClick={() => resendHandoverOtp.mutate()}
                        className="text-xs text-primary"
                      >
                        <RefreshCw
                          className={`mr-1.5 size-3.5 ${resendHandoverOtp.isPending ? "animate-spin" : ""}`}
                        />
                        {resendHandoverOtp.isPending ? "Resending..." : "Resend OTP"}
                      </Button>
                    )}
                  </div>
                </div>

                <DialogFooter className="flex-col sm:flex-row gap-2">
                  <Button
                    variant="outline"
                    onClick={() => setIsHandoverOpen(false)}
                    disabled={verifyHandoverOtp.isPending}
                  >
                    Close
                  </Button>
                  <Button
                    onClick={() => verifyHandoverOtp.mutate()}
                    disabled={otpInput.length !== 6 || verifyHandoverOtp.isPending}
                  >
                    {verifyHandoverOtp.isPending ? (
                      <>
                        <Loader2 className="mr-2 size-4 animate-spin" />
                        Verifying...
                      </>
                    ) : (
                      "Verify & Handover"
                    )}
                  </Button>
                </DialogFooter>
              </>
            )}
          </DialogContent>
        </Dialog>
      </Card>
    </>
  );
}
