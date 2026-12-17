import { createFileRoute } from "@tanstack/react-router";
import { AppShell, PageHeading } from "@/components/AppShell";
import { AnimatedSection } from "@/components/crob";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { PhoneCall } from "lucide-react";

export const Route = createFileRoute("/help")({
  component: HelpPage,
});

function HelpPage() {
  return (
    <AppShell>
      <PageHeading
        title="Help & Support"
        subtitle="Need assistance with the C-ROB Key Locker? Contact an administrator."
      />
      <AnimatedSection animation="fade-in" delay={100}>
        <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
          <Card className="panel glow-subtle border-border/50 bg-card/60">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <PhoneCall className="size-5 text-primary" /> Admin 1
              </CardTitle>
              <CardDescription>CHAIR PERSON</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              <p className="text-sm font-medium">Name: JINU V</p>
              <a
                href="tel:+916235671139"
                className="text-sm text-primary hover:underline block"
              >
                Mobile: +91 62356 71139
              </a>
            </CardContent>
          </Card>

          <Card className="panel glow-subtle border-border/50 bg-card/60">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <PhoneCall className="size-5 text-primary" /> Admin 2
              </CardTitle>
              <CardDescription>VICE CHAIR</CardDescription>
            </CardHeader>
            <CardContent className="space-y-2">
              <p className="text-sm font-medium">Name: SHAHUL</p>
              <a
                href="tel:+916235671139"
                className="text-sm text-primary hover:underline block"
              >
                Mobile: +91 62356 71139
              </a>
            </CardContent>
          </Card>
        </div>
      </AnimatedSection>
    </AppShell>
  );
}
