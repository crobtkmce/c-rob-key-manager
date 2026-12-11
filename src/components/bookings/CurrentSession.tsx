import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { format, formatDistanceToNow, isAfter, isBefore, addHours } from "date-fns";
import { AlertCircle, CheckCircle2, Clock, KeyRound, ArrowRightLeft, MailCheck } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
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

export function CurrentSession() {
  const { user, role } = useAuth();
  const queryClient = useQueryClient();
  const now = new Date();

  // 1. Fetch if the user currently holds the physical key
  const { data: heldSession, isLoading: loadingHeld } = useQuery({
    queryKey: ["held_session", user?.id],
    queryFn: async () => {
      if (!user || !supabase) return null;
      const { data, error } = await supabase
        .from("key_sessions")
        .select("id, booking_id, started_at, bookings(start_time, duration_hours)")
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
          "id, session_id, from_user_id, to_user_id, from_email, to_email, status, expires_at, created_at, from_profile:from_user_id(full_name), to_profile:to_user_id(full_name)",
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

  // Handover Mutations
  const [handoverEmail, setHandoverEmail] = useState("");
  const [handoverOtp, setHandoverOtp] = useState("");
  const [handoverStep, setHandoverStep] = useState<"email" | "otp">("email");
  const [activeHandoverId, setActiveHandoverId] = useState<string | null>(null);
  const [isHandoverOpen, setIsHandoverOpen] = useState(false);
  const [handoverError, setHandoverError] = useState("");
  const [sentConfirmation, setSentConfirmation] = useState<string | null>(null);

  const initiateHandover = useMutation({
    mutationFn: async () => {
      if (!handoverEmail.trim() || !heldSession || !user) {
        throw new Error("Please enter the recipient's TKMCE email address.");
      }

      const raw = handoverEmail.trim().toLowerCase();
      const targetEmail = raw.includes("@") ? raw : `${raw}@tkmce.ac.in`;

      if (!/^[^\s@]+@tkmce\.ac\.in$/i.test(targetEmail)) {
        throw new Error("Only valid @tkmce.ac.in email addresses are allowed.");
      }

      if (user.email && targetEmail === user.email.toLowerCase()) {
        throw new Error("You cannot initiate a handover to yourself.");
      }

      const { data, error } = await supabase!.functions.invoke("key-handover", {
        body: {
          action: "initiate",
          target_email: targetEmail,
          session_id: heldSession.id,
          origin_url: window.location.origin,
        },
      });

      if (error) {
        let msg = error.message || "Failed to initiate handover";
        try {
          const ctx = await (error as any).context?.json?.();
          if (ctx?.error) msg = ctx.error;
        } catch {
          // ignore parse error
        }
        throw new Error(msg);
      }
      if (data?.error) {
        throw new Error(data.error);
      }

      return { targetEmail, handoverId: data?.data?.id as string | undefined };
    },
    onSuccess: ({ targetEmail, handoverId }) => {
      setHandoverError("");
      setHandoverOtp("");
      setActiveHandoverId(handoverId ?? null);
      setHandoverStep("otp");
      setSentConfirmation(targetEmail);
      toast.success(`Handover OTP sent to ${targetEmail}`);
      queryClient.invalidateQueries({ queryKey: ["handovers", user?.id] });
      queryClient.invalidateQueries({ queryKey: ["held_session", user?.id] });
      queryClient.invalidateQueries({ queryKey: ["admin_current_session"] });
      queryClient.invalidateQueries({ queryKey: ["global_key_status"] });
    },
    onError: (e: any) => setHandoverError(e.message),
  });

  const verifyHandoverOtp = useMutation({
    mutationFn: async () => {
      const targetHandoverId = activeHandoverId || pendingHandover?.id;
      const trimmedOtp = handoverOtp.trim();
      if (!targetHandoverId) {
        throw new Error("No active handover request found.");
      }
      if (!/^[1-9]{6}$/.test(trimmedOtp)) {
        throw new Error("Please enter the valid 6-digit OTP (digits 1-9).");
      }

      const { data, error } = await supabase!.functions.invoke("key-handover", {
        body: {
          action: "verify_otp",
          handover_id: targetHandoverId,
          otp: trimmedOtp,
        },
      });

      if (error) {
        let msg = error.message || "Failed to verify OTP";
        try {
          const ctx = await (error as any).context?.json?.();
          if (ctx?.error) msg = ctx.error;
        } catch {
          // ignore parse error
        }
        throw new Error(msg);
      }
      if (data?.error) {
        throw new Error(data.error);
      }
      return data;
    },
    onSuccess: () => {
      setIsHandoverOpen(false);
      setHandoverEmail("");
      setHandoverOtp("");
      setHandoverStep("email");
      setActiveHandoverId(null);
      setHandoverError("");
      setSentConfirmation(null);
      toast.success("Key handed over successfully!");
      queryClient.invalidateQueries({ queryKey: ["handovers", user?.id] });
      queryClient.invalidateQueries({ queryKey: ["held_session", user?.id] });
      queryClient.invalidateQueries({ queryKey: ["admin_current_session"] });
      queryClient.invalidateQueries({ queryKey: ["global_key_status"] });
    },
    onError: (e: any) => setHandoverError(e.message),
  });

  const respondToHandover = useMutation({
    mutationFn: async ({
      id,
      action,
    }: {
      id: string;
      action: "reject" | "cancel";
      sessionId: string;
    }) => {
      const { data, error } = await supabase!.functions.invoke("key-handover", {
        body: {
          action,
          handover_id: id,
        },
      });

      if (error) {
        throw new Error(error.message || "Failed to update handover");
      }
      if (data?.error) {
        throw new Error(data.error);
      }
    },
    onSuccess: (_data, variables) => {
      setSentConfirmation(null);
      toast.success(
        variables.action === "cancel" ? "Handover request cancelled." : "Handover request declined.",
      );
      queryClient.invalidateQueries({ queryKey: ["handovers", user?.id] });
      queryClient.invalidateQueries({ queryKey: ["held_session", user?.id] });
      queryClient.invalidateQueries({ queryKey: ["admin_current_session"] });
      queryClient.invalidateQueries({ queryKey: ["global_key_status"] });
    },
    onError: (e: any) => {
      toast.error(e.message || "Failed to update handover");
    },
  });

  if (loadingHeld || loadingUpcoming) return null;

  // Render Logic
  const activeBooking = heldSession?.bookings || upcomingBooking;

  if (!activeBooking && !heldSession && !(pendingHandover && pendingHandover.to_user_id === user?.id)) {
    return null; // Nothing to show
  }

  const start = activeBooking
    ? new Date(activeBooking.start_time)
    : heldSession
      ? new Date(heldSession.started_at)
      : now;
  const end = activeBooking ? addHours(start, activeBooking.duration_hours) : null;
  const timeRemaining = end
    ? isAfter(now, start)
      ? formatDistanceToNow(end)
      : `Starts in ${formatDistanceToNow(start)}`
    : `Held for ${formatDistanceToNow(start)}`;

  return (
    <>
      {pendingHandover && pendingHandover.to_user_id === user?.id && (
        <Alert className="mb-4 border-primary/40 bg-primary/10">
          <KeyRound className="size-4 text-primary" />
          <AlertTitle className="text-primary">Incoming Key Handover Request</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3 mt-1">
            <span>
              <strong>{(pendingHandover.from_profile as any)?.full_name || pendingHandover.from_email}</strong> wants to transfer the key-holding session to you. Check your email for the 6-digit OTP.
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
                    sessionId: pendingHandover.session_id,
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
      {(activeBooking || heldSession) && (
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
              <span>
                {end
                  ? `${format(start, "h:mm a")} – ${format(end, "h:mm a")}`
                  : `Started at ${format(start, "h:mm a")}`}
              </span>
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
            <div className="space-y-3">
              <Alert className="bg-green-500/10 text-green-700 border-green-500/20 dark:text-green-400">
                <CheckCircle2 className="size-4" color="currentColor" />
                <AlertTitle>You have the key</AlertTitle>
                <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                  <span>
                    {role === "execom" || role === "admin"
                      ? "EXE-COM custody active. Return the key to the locker when finished, or hand it over to another member."
                      : "Please return it to the locker before the session ends."}
                  </span>

                  {pendingHandover && pendingHandover.from_user_id === user?.id ? (
                    <div className="flex items-center gap-2 bg-background/50 rounded-md p-1.5 border">
                      <span className="text-xs font-medium">
                        OTP sent to {(pendingHandover.to_profile as any)?.full_name || pendingHandover.to_email}
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-6 text-xs"
                        onClick={() => {
                          setHandoverError("");
                          setHandoverOtp("");
                          setActiveHandoverId(pendingHandover.id);
                          setHandoverEmail(pendingHandover.to_email || "");
                          setHandoverStep("otp");
                          setIsHandoverOpen(true);
                        }}
                      >
                        Enter OTP
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 text-xs text-destructive hover:text-destructive"
                        disabled={respondToHandover.isPending}
                        onClick={() =>
                          respondToHandover.mutate({
                            id: pendingHandover.id,
                            action: "cancel",
                            sessionId: pendingHandover.session_id,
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
                      onClick={() => {
                        setHandoverError("");
                        setHandoverOtp("");
                        setHandoverStep("email");
                        setActiveHandoverId(null);
                        setIsHandoverOpen(true);
                      }}
                    >
                      <ArrowRightLeft className="mr-2 size-4" />
                      Handover
                    </Button>
                  )}
                </AlertDescription>
              </Alert>

              {sentConfirmation && pendingHandover?.from_user_id === user?.id && (
                <Alert className="border-primary/30 bg-primary/5">
                  <MailCheck className="size-4 text-primary" />
                  <AlertTitle>Handover Request Sent</AlertTitle>
                  <AlertDescription>
                    An OTP and verification link have been emailed to <strong>{sentConfirmation}</strong>. Once they verify the OTP, please physically hand over the key to them.
                  </AlertDescription>
                </Alert>
              )}
            </div>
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
                Your session has started. Check your college email for the 6-digit OTP to unlock the
                hardware locker.
              </AlertDescription>
            </Alert>
          ) : (
            <div className="text-sm text-muted-foreground">
              Your OTP will be emailed to you when the session begins.
            </div>
          )}
        </div>
      </CardContent>

      <Dialog open={isHandoverOpen} onOpenChange={setIsHandoverOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {handoverStep === "email" ? "Handover Key" : "Enter Handover OTP"}
            </DialogTitle>
            <DialogDescription>
              {handoverStep === "email"
                ? "Enter the @tkmce.ac.in email address of the member receiving the key."
                : `An OTP has been sent to ${handoverEmail || pendingHandover?.to_email || "the recipient"}. Ask them for the 6-digit OTP and enter it below to complete the handover.`}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            {handoverStep === "email" ? (
              <div className="grid gap-2">
                <Label htmlFor="email">Recipient&apos;s TKMCE Email</Label>
                <Input
                  id="email"
                  type="email"
                  placeholder="studentname@tkmce.ac.in"
                  value={handoverEmail}
                  onChange={(e) => {
                    setHandoverEmail(e.target.value);
                    if (handoverError) setHandoverError("");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !initiateHandover.isPending) {
                      initiateHandover.mutate();
                    }
                  }}
                />
                <p className="text-xs text-muted-foreground">
                  Must be a @tkmce.ac.in email address.
                </p>
              </div>
            ) : (
              <div className="grid gap-2">
                <Label htmlFor="handover-otp">6-Digit OTP</Label>
                <Input
                  id="handover-otp"
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="Enter 6-digit OTP"
                  value={handoverOtp}
                  onChange={(e) => {
                    setHandoverOtp(e.target.value.replace(/\D/g, "").slice(0, 6));
                    if (handoverError) setHandoverError("");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !verifyHandoverOtp.isPending) {
                      verifyHandoverOtp.mutate();
                    }
                  }}
                />
              </div>
            )}
            {handoverError && <p className="text-sm text-destructive">{handoverError}</p>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsHandoverOpen(false)}>
              Cancel
            </Button>
            {handoverStep === "email" ? (
              <Button onClick={() => initiateHandover.mutate()} disabled={initiateHandover.isPending}>
                {initiateHandover.isPending ? "Sending OTP..." : "Send OTP"}
              </Button>
            ) : (
              <Button onClick={() => verifyHandoverOtp.mutate()} disabled={verifyHandoverOtp.isPending}>
                {verifyHandoverOtp.isPending ? "Verifying..." : "Complete Handover"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      </Card>
      )}
    </>
  );
}
