import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { useState } from "react";
import { Navigate } from "react-router";
import { toast } from "sonner";
import type { User } from "@shared/types";
import { Confirm } from "@/components/confirm";
import { PageHeader } from "@/components/page";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useMe } from "@/hooks/use-me";
import { type AdminUser, api, errorMessage } from "@/lib/api";
import { initials, timeAgo } from "@/lib/format";

/** Changes whether someone can use Flare. Taking access away asks first; giving it back doesn't. */
function StatusSelect({ user, disabled, onChange }: { user: AdminUser; disabled: boolean; onChange: (s: User["status"]) => void }) {
  const [asking, setAsking] = useState<"pending" | "disabled">("disabled");
  const [open, setOpen] = useState(false);
  const name = user.name ?? user.email ?? "this user";
  return (
    <>
      <Select
        value={user.status}
        disabled={disabled}
        onValueChange={(status) => {
          if (status === "disabled" || (status === "pending" && user.status === "active")) {
            setAsking(status);
            setOpen(true);
          } else onChange(status as User["status"]);
        }}
      >
        <SelectTrigger size="sm" className="ml-auto w-28 max-sm:data-[size=sm]:h-10" aria-label={`Status for ${name}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="active">Active</SelectItem>
          <SelectItem value="pending">Pending</SelectItem>
          <SelectItem value="disabled">Disabled</SelectItem>
        </SelectContent>
      </Select>
      <Confirm
        open={open}
        onOpenChange={setOpen}
        title={asking === "disabled" ? `Disable ${name}?` : `Put ${name} back to pending?`}
        description={
          asking === "disabled"
            ? "They're signed out everywhere, stop getting messages, and their API keys stop working. You can make them active again later."
            : "They can't use Flare, stop getting messages, and their API keys stop working until an admin approves them again."
        }
        confirmLabel={asking === "disabled" ? "Disable" : "Make pending"}
        onConfirm={() => onChange(asking)}
      />
    </>
  );
}

export function AdminPage() {
  const { user: me } = useMe();
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ["admin-users"], queryFn: api.adminUsers, enabled: me.role === "admin" });
  const update = useMutation({
    mutationFn: ({ id, status }: { id: string; status: User["status"] }) => api.updateUser(id, { status }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["admin-users"] }),
    onError: (e) => toast.error(errorMessage(e)),
  });

  if (me.role !== "admin") return <Navigate to="/" replace />;

  const pending = users.data?.filter((u) => u.status === "pending") ?? [];

  const row = (u: AdminUser) => (
    <li key={u.id} className="flex flex-wrap items-center gap-3 p-3">
      <Avatar className="size-8">
        {u.picture && <AvatarImage src={u.picture} alt="" />}
        <AvatarFallback>{initials(u.name, u.email)}</AvatarFallback>
      </Avatar>
      {/* The basis makes the controls wrap below on phones instead of squeezing the identity. */}
      <div className="min-w-0 grow basis-48">
        <p className="text-sm font-medium wrap-anywhere">
          {u.name ?? u.email} {u.id === me.id && <span className="text-muted-foreground">(you)</span>}
        </p>
        <p className="text-xs wrap-anywhere text-muted-foreground">
          {u.name && u.email ? `${u.email} · ` : ""}
          {u.deviceCount} devices · {u.appCount} apps · {u.lastLoginAt ? `seen ${timeAgo(u.lastLoginAt)}` : "never signed in"}
        </p>
      </div>
      {u.status === "pending" ? (
        <Button size="sm" className="ml-auto" onClick={() => update.mutate({ id: u.id, status: "active" })}>
          <Check /> Approve
        </Button>
      ) : (
        <>
          <StatusSelect user={u} disabled={u.id === me.id} onChange={(status) => update.mutate({ id: u.id, status })} />
          {u.role === "admin" && (
            <Badge variant="secondary" title="Granted by the identity provider's admin role">
              Admin
            </Badge>
          )}
        </>
      )}
    </li>
  );

  return (
    <>
      <PageHeader
        title="Users"
        description="Everyone who has signed in with your identity provider. New users wait here for approval. Admin rights come from the provider's admin role."
      />
      <div className="space-y-6">
        {pending.length > 0 && (
          <section className="space-y-3">
            <h2 className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
              Waiting for approval <Badge>{pending.length}</Badge>
            </h2>
            <ul className="divide-y rounded-xl border border-primary/40">{pending.map(row)}</ul>
          </section>
        )}
        <section className="space-y-3">
          <h2 className="text-sm font-medium text-muted-foreground">All users</h2>
          <ul className="divide-y rounded-xl border">{users.data?.filter((u) => u.status !== "pending").map(row)}</ul>
        </section>
      </div>
    </>
  );
}
