import { AppShell } from "@/components/shell/app-shell";
import { requireMember } from "@/lib/auth";
import { waitingCount } from "@/lib/drafting/waiting";

// Every page in the app group needs a signed-in member of the active agency. requireMember
// redirects to /sign-in or /no-agency otherwise.
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const member = await requireMember();
  const waiting = await waitingCount(member);
  return <AppShell waiting={waiting}>{children}</AppShell>;
}
