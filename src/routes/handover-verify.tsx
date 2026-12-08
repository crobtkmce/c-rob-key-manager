import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { AuthLayout } from "@/components/AuthLayout";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { useAuth } from "@/hooks/useAuth";
import { supabase } from "@/lib/supabase";

export const Route = createFileRoute("/handover-verify")({
  ssr: false,
  validateSearch: (search: Record<string, unknown>) => ({
    id:
      typeof search["id"] === "string"
        ? search["id"]
        : typeof search["request"] === "string"
          ? search["request"]
          : "",
  }),
  component: HandoverVerifyPage,
});

function HandoverVerifyPage() {
  const { id } = Route.useSearch();
  const { user, role, loading, signOut } = useAuth();
  const queryClient = useQueryClient();

  const [otp, setOtp] = useState("");
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [completedInfo, setCompletedInfo] = useState<{
    from_name: string;
    to_name: string;
    is_execom: boolean;
  } | null>(null);
  const [signInBusy, setSignInBusy] = useState(false);

  const dashboardPath = role === "admin" ? "/admin" : role === "execom" ? "/execom" : "/member";

  const {
    data: requestRes,
    isLoading: loadingRequest,
    error: requestError,
    refetch,
  } = useQuery({
    queryKey: ["handover_verify_request", id, user?.id],
    enabled: Boolean(id && user && supabase),
    queryFn: async () => {
      const { data, error } = await supabase!.functions.invoke("key-handover", {
        body: { action: "get_request", handover_id: id },
      });
      if (error) {
        let msg = error.message || "Failed to load handover request.";
        let code = "ERROR";
        let intended_email: string | undefined;
        try {
          const ctx = await (error as any).context?.json?.();
          if (ctx?.error) msg = ctx.error;
          if (ctx?.code) code = ctx.code;
          if (ctx?.intended_email) intended_email = ctx.intended_email;
        } catch {
          // ignore
        }
        return { ok: false as const, error: msg, code, intended_email };
      }
      if (data?.error) {
        return {
          ok: false as const,
          error: data.error as string,
          code: (data.code as string) || "ERROR",
          intended_email: data.intended_email as string | undefined,
        };
      }
      return { ok: true as const, data: data.data, is_recipient: data.is_recipient as boolean };
    },
    retry: false,
  });

  const verifyMutation = useMutation({
    mutationFn: async () => {
      if (!id || otp.trim().length !== 6) {
        throw new Error("Please enter the 6-digit OTP from your email.");
      }
      const { data, error } = await supabase!.functions.invoke("key-handover", {
        body: {
          action: "verify_otp",
          handover_id: id,
          otp: otp.trim(),
        },
      });

      if (error) {
        let msg = error.message || "Verification failed.";
        try {
          const ctx = await (error as any).context?.json?.();
          if (ctx?.error) msg = ctx.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      if (data?.error) {
        throw new Error(data.error);
      }
      return data.data;
    },
    onSuccess: (data) => {
      setVerifyError(null);
      setCompletedInfo(data);
      toast.success("Key handover verified and completed!");
      queryClient.invalidateQueries({ queryKey: ["handovers"] });
      queryClient.invalidateQueries({ queryKey: ["held_session"] });
      queryClient.invalidateQueries({ queryKey: ["global_key_status"] });
      queryClient.invalidateQueries({ queryKey: ["admin_current_session"] });
      queryClient.invalidateQueries({ queryKey: ["admin_key_handovers"] });
      queryClient.invalidateQueries({ queryKey: ["admin_handover_audit_history"] });
    },
    onError: (err: any) => {
      setVerifyError(err.message || "Invalid or expired OTP.");
      refetch();
    },
  });

  const rejectMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await supabase!.functions.invoke("key-handover", {
        body: { action: "reject", handover_id: id },
      });
      if (error) throw new Error(error.message || "Failed to decline handover.");
      if (data?.error) throw new Error(data.error);
    },
    onSuccess: () => {
      toast.info("Handover request declined.");
      refetch();
    },
    onError: (err: any) => {
      toast.error(err.message || "Failed to decline handover.");
    },
  });

  async function handleGoogleSignIn() {
    if (!supabase) return;
    setSignInBusy(true);
    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: window.location.href,
        queryParams: { access_type: "offline", prompt: "consent" },
      },
    });
    if (error) {
      setSignInBusy(false);
      toast.error(error.message);
    }
  }

  if (loading) {
    return (
      <div className="flex min-h-screen bg-background items-center justify-center flex-col gap-4">
        <Loader2 className="size-8 animate-spin text-primary" />
        <div className="text-muted-foreground font-display tracking-wider">
          Loading Key Handover Verification...
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <AuthLayout
        title="Verify Key Handover"
        subtitle="Sign in with your @tkmce.ac.in account to verify and accept the key handover."
      >
        <div className="space-y-4">
          <Alert>
            <KeyRound className="size-4" />
            <AlertTitle>Authentication Required</AlertTitle>
            <AlertDescription>
              Only the intended recipient can verify this handover OTP.
            </AlertDescription>
          </Alert>
          <Button
            type="button"
            variant="crobSecondary"
            className="w-full h-12 rounded-xl"
            onClick={handleGoogleSignIn}
            disabled={signInBusy}
          >
            <LogIn className="mr-2 size-4" />
            {signInBusy ? "Connecting..." : "Continue with Google (@tkmce.ac.in)"}
          </Button>
        </div>
      </AuthLayout>
    );
  }

  if (!id) {
    return (
      <AuthLayout title="Invalid Link" subtitle="No handover request ID was provided.">
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>Missing Handover ID</AlertTitle>
          <AlertDescription>
            Please open the verification link directly from your C-ROB handover email.
          </AlertDescription>
        </Alert>
        <Button asChild className="w-full mt-4" variant="outline">
          <Link to={dashboardPath}>
            <ArrowLeft className="mr-2 size-4" />
            Back to Dashboard
          </Link>
        </Button>
      </AuthLayout>
    );
  }

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <Card className="w-full max-w-lg panel border-primary/30 shadow-lg">
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="flex items-center gap-2 text-primary">
              <KeyRound className="size-5" />
              Key Handover Verification
            </CardTitle>
            <Button asChild variant="ghost" size="sm">
              <Link to={dashboardPath}>
                <ArrowLeft className="mr-1 size-4" />
                Dashboard
              </Link>
            </Button>
          </div>
          <CardDescription>
            Signed in as <span className="font-medium text-foreground">{user.email}</span>
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-5">
          {completedInfo ? (
            <div className="space-y-4">
              <Alert className="bg-green-500/10 text-green-700 border-green-500/30 dark:text-green-400">
                <CheckCircle2 className="size-5" />
                <AlertTitle className="text-base">Handover Completed Successfully!</AlertTitle>
                <AlertDescription className="mt-2 space-y-2">
                  <p>
                    Key-holding ownership has been transferred from{" "}
                    <strong>{completedInfo.from_name}</strong> to{" "}
                    <strong>{completedInfo.to_name}</strong>.
                  </p>
                  <p className="font-medium">
                    Important: Please physically collect the C-ROB key from{" "}
                    {completedInfo.from_name} now.
                  </p>
                  {completedInfo.is_execom && (
                    <p className="text-xs opacity-90">
                      As an EXE-COM member, your session will remain active until you return the
                      key or hand it over.
                    </p>
                  )}
                </AlertDescription>
              </Alert>

              <Button asChild className="w-full">
                <Link to={dashboardPath}>Go to My Dashboard</Link>
              </Button>
            </div>
          ) : loadingRequest ? (
            <div className="flex items-center justify-center py-8 gap-3 text-muted-foreground">
              <Loader2 className="size-5 animate-spin" />
              <span>Loading handover details...</span>
            </div>
          ) : requestError || !requestRes?.ok ? (
            <div className="space-y-4">
              <Alert variant="destructive">
                <ShieldAlert className="size-4" />
                <AlertTitle>Cannot Access Handover Request</AlertTitle>
                <AlertDescription>
                  {requestRes && !requestRes.ok
                    ? requestRes.error
                    : "Failed to load handover request."}
                  {requestRes && !requestRes.ok && requestRes.intended_email && (
                    <div className="mt-2 text-xs">
                      Intended recipient: <strong>{requestRes.intended_email}</strong>
                    </div>
                  )}
                </AlertDescription>
              </Alert>

              {requestRes && !requestRes.ok && requestRes.code === "UNAUTHORIZED" && (
                <Button variant="outline" className="w-full" onClick={() => signOut()}>
                  <LogOut className="mr-2 size-4" />
                  Sign Out &amp; Switch Account
                </Button>
              )}
            </div>
          ) : (
            (() => {
              const handover = requestRes.data;
              const status = String(handover.status || "").toUpperCase();
              const isPending = status === "PENDING" || status === "PENDING_ACCEPTANCE";
              const isExpired = status === "EXPIRED" || new Date() > new Date(handover.expires_at);
              const fromName =
                handover.from_profile?.full_name || handover.from_email || "Current Key Holder";

              if (!requestRes.is_recipient) {
                return (
                  <Alert variant="destructive">
                    <ShieldAlert className="size-4" />
                    <AlertTitle>Not the Intended Recipient</AlertTitle>
                    <AlertDescription>
                      This handover request is intended for{" "}
                      <strong>{handover.to_email}</strong>. You are signed in as{" "}
                      <strong>{user.email}</strong>.
                    </AlertDescription>
                  </Alert>
                );
              }

              if (status === "COMPLETED") {
                return (
                  <Alert>
                    <CheckCircle2 className="size-4" />
                    <AlertTitle>Already Completed</AlertTitle>
                    <AlertDescription>
                      This handover request has already been verified and completed. OTPs cannot be
                      reused.
                    </AlertDescription>
                  </Alert>
                );
              }

              if (isExpired) {
                return (
                  <Alert variant="destructive">
                    <Clock className="size-4" />
                    <AlertTitle>OTP Expired</AlertTitle>
                    <AlertDescription>
                      This handover OTP has expired (or exceeded maximum attempts). Please ask{" "}
                      <strong>{fromName}</strong> to initiate a new handover request.
                    </AlertDescription>
                  </Alert>
                );
              }

              if (!isPending) {
                return (
                  <Alert>
                    <AlertCircle className="size-4" />
                    <AlertTitle>Request {status}</AlertTitle>
                    <AlertDescription>
                      This handover request is no longer pending (status: {status}).
                    </AlertDescription>
                  </Alert>
                );
              }

              const attemptsRemaining = Math.max(
                0,
                (handover.max_attempts ?? 5) - (handover.attempts ?? 0),
              );

              return (
                <div className="space-y-5">
                  <div className="rounded-lg border bg-muted/40 p-4 space-y-2 text-sm">
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">From Key Holder:</span>
                      <span className="font-medium">{fromName}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Recipient:</span>
                      <span className="font-medium">{handover.to_email}</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">OTP Expires At:</span>
                      <span className="font-medium">
                        {format(new Date(handover.expires_at), "h:mm a, d MMM")}
                      </span>
                    </div>
                  </div>

                  <div className="space-y-3 flex flex-col items-center">
                    <label className="text-sm font-medium text-center">
                      Enter the 6-digit OTP sent to your email
                    </label>
                    <InputOTP
                      maxLength={6}
                      value={otp}
                      onChange={(val) => {
                        setOtp(val.replace(/\D/g, ""));
                        if (verifyError) setVerifyError(null);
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
                      {attemptsRemaining} attempt(s) remaining
                    </p>
                  </div>

                  {verifyError && (
                    <Alert variant="destructive">
                      <AlertCircle className="size-4" />
                      <AlertTitle>Verification Failed</AlertTitle>
                      <AlertDescription>{verifyError}</AlertDescription>
                    </Alert>
                  )}

                  <div className="flex gap-3">
                    <Button
                      variant="outline"
                      className="flex-1"
                      disabled={rejectMutation.isPending || verifyMutation.isPending}
                      onClick={() => rejectMutation.mutate()}
                    >
                      Decline
                    </Button>
                    <Button
                      className="flex-1"
                      disabled={otp.length !== 6 || verifyMutation.isPending}
                      onClick={() => verifyMutation.mutate()}
                    >
                      {verifyMutation.isPending ? (
                        <>
                          <Loader2 className="mr-2 size-4 animate-spin" />
                          Verifying...
                        </>
                      ) : (
                        <>
                          <ShieldCheck className="mr-2 size-4" />
                          Verify &amp; Accept
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              );
            })()
          )}
        </CardContent>
      </Card>
    </div>
  );
}
