import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Crown, LogOut, Mail, MoreHorizontal, Trash2, UserPlus, X } from "lucide-react";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import type { GroupMember } from "@shared/types";
import { Confirm } from "@/components/confirm";
import { PageHeader } from "@/components/page";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useMe } from "@/hooks/use-me";
import { api, errorMessage } from "@/lib/api";
import { initials, timeAgo } from "@/lib/format";

function MemberActions({
  member,
  groupName,
  onSetRole,
  onRemove,
}: {
  member: GroupMember;
  groupName: string;
  onSetRole: (role: "owner" | "member") => void;
  onRemove: () => void;
}) {
  const [confirming, setConfirming] = useState<"role" | "remove" | null>(null);
  const close = (open: boolean) => !open && setConfirming(null);
  const name = member.name ?? member.email ?? "this person";
  const isOwner = member.role === "owner";
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${name}`}>
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto max-w-64">
          <DropdownMenuItem onSelect={() => setConfirming("role")}>
            <Crown /> {isOwner ? "Take away owner role" : "Make owner"}
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onSelect={() => setConfirming("remove")}>
            <Trash2 /> <span className="min-w-0 wrap-anywhere">Remove {name} from group</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Confirm
        open={confirming === "role"}
        onOpenChange={close}
        title={isOwner ? `Take away ${name}'s owner role?` : `Make ${name} an owner?`}
        description={
          isOwner
            ? "They stay in the group and keep getting its notifications, but can no longer manage it."
            : "Owners can invite and remove people, change who is an owner, and delete the group."
        }
        confirmLabel={isOwner ? "Take away" : "Make owner"}
        destructive={isOwner}
        onConfirm={() => onSetRole(isOwner ? "member" : "owner")}
      />
      <Confirm
        open={confirming === "remove"}
        onOpenChange={close}
        title={`Remove ${name}?`}
        description={`They'll stop getting notifications from ${groupName}. To rejoin, they'll need a new invitation.`}
        confirmLabel="Remove"
        onConfirm={onRemove}
      />
    </>
  );
}

export function GroupDetailPage() {
  const { id = "" } = useParams();
  const { user } = useMe();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const group = useQuery({ queryKey: ["group", id], queryFn: () => api.group(id) });
  const [email, setEmail] = useState("");

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["group", id] });
    void qc.invalidateQueries({ queryKey: ["groups"] });
  };
  const onError = (e: unknown) => toast.error(errorMessage(e));

  const invite = useMutation({
    mutationFn: () => api.invite(id, email),
    onSuccess: (inv) => {
      setEmail("");
      // The same words every time, and true every time: an earlier decline still stands, and
      // owners aren't told about it (see migration 0005).
      toast.success(`Invitation open for ${inv.email}`, {
        description:
          "It lasts 30 days. They can accept it on their Groups page if that's their verified sign-in email and they haven't already declined.",
      });
      refresh();
    },
    onError,
  });
  const cancelInvite = useMutation({ mutationFn: (inviteId: string) => api.cancelInvite(id, inviteId), onSuccess: refresh, onError });
  const mute = useMutation({ mutationFn: (muted: boolean) => api.updateMember(id, user.id, { muted }), onSuccess: refresh, onError });
  const setRole = useMutation({
    mutationFn: (m: { userId: string; role: "owner" | "member" }) => api.updateMember(id, m.userId, { role: m.role }),
    onSuccess: refresh,
    onError,
  });
  const removeMember = useMutation({
    mutationFn: (userId: string) => api.removeMember(id, userId),
    onSuccess: (_, userId) => {
      if (userId === user.id) navigate("/groups");
      refresh();
    },
    onError,
  });
  const deleteGroup = useMutation({
    mutationFn: () => api.deleteGroup(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["groups"] });
      navigate("/groups");
    },
    onError,
  });

  if (group.isPending) return <Skeleton className="mt-8 h-40 w-full" />;
  if (group.isError) return <p className="py-8 text-sm text-destructive">{errorMessage(group.error)}</p>;

  const g = group.data;
  const canManage = g.myRole === "owner" || user.role === "admin";
  const members = g.members ?? [];
  const invites = g.invites ?? [];

  return (
    <>
      <Button variant="ghost" size="sm" asChild className="mt-4 -ml-2">
        <Link to="/groups">
          <ArrowLeft /> Groups
        </Link>
      </Button>
      <PageHeader
        title={g.name}
        description={
          <>
            <span className="font-mono">group:{g.slug}</span>
            {g.description && ` · ${g.description}`}
          </>
        }
      />

      <div className="space-y-6">
        {g.myRole && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Your notifications</CardTitle>
              <CardDescription>
                While muted, messages to this group still arrive in your feed, but nothing pops up on your devices, not even
                for urgent alerts. The same goes for direct messages from people you only share muted groups with, unless
                they're an admin.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-wrap items-center justify-between gap-4">
              <label className="flex items-center gap-2 text-sm">
                <Switch checked={g.muted} onCheckedChange={(v) => mute.mutate(v)} /> Mute this group on
                all my devices
              </label>
              <Confirm
                title={`Leave ${g.name}?`}
                description="You'll stop receiving its notifications. To rejoin, you'll need a new invitation from an owner."
                confirmLabel="Leave"
                onConfirm={() => removeMember.mutateAsync(user.id)}
              >
                <Button variant="outline" size="sm">
                  <LogOut /> Leave group
                </Button>
              </Confirm>
            </CardContent>
          </Card>
        )}

        <section className="space-y-3">
          <h2 className="text-sm font-medium text-muted-foreground">
            {members.length} {members.length === 1 ? "member" : "members"}
          </h2>
          {canManage && (
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                invite.mutate();
              }}
            >
              <Input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="Invite someone by email"
                aria-label="Email address"
              />
              <Button type="submit" disabled={invite.isPending}>
                <UserPlus /> Invite
              </Button>
            </form>
          )}
          <ul className="divide-y rounded-xl border">
            {members.map((m) => (
              <li key={m.userId} className="flex items-center gap-3 p-3">
                <Avatar className="size-8">
                  {m.picture && <AvatarImage src={m.picture} alt="" />}
                  <AvatarFallback>{initials(m.name, m.email)}</AvatarFallback>
                </Avatar>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium wrap-anywhere">
                    {m.name ?? m.email} {m.userId === user.id && <span className="text-muted-foreground">(you)</span>}
                  </p>
                  <p className="text-xs wrap-anywhere text-muted-foreground">
                    {m.name && m.email ? `${m.email} · ` : ""}joined {timeAgo(m.joinedAt)}
                  </p>
                </div>
                {m.role === "owner" && <Badge variant="secondary">Owner</Badge>}
                {m.muted && <Badge variant="outline">Notifications off</Badge>}
                {canManage && m.userId !== user.id && (
                  <MemberActions
                    member={m}
                    groupName={g.name}
                    onSetRole={(role) => setRole.mutate({ userId: m.userId, role })}
                    onRemove={() => removeMember.mutate(m.userId)}
                  />
                )}
              </li>
            ))}
          </ul>
        </section>

        {canManage && invites.length > 0 && (
          <section className="space-y-3">
            <h2 className="text-sm font-medium text-muted-foreground">
              {invites.length} pending {invites.length === 1 ? "invitation" : "invitations"}
            </h2>
            <ul className="divide-y rounded-xl border">
              {invites.map((inv) => (
                <li key={inv.id} className="flex items-center gap-3 p-3">
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                    <Mail className="size-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium wrap-anywhere">{inv.email}</p>
                    <p className="text-xs wrap-anywhere text-muted-foreground">
                      Invited {timeAgo(inv.createdAt)}
                      {inv.invitedBy ? ` by ${inv.invitedBy}` : ""} · not joined yet
                    </p>
                  </div>
                  {inv.role === "owner" && <Badge variant="secondary">As owner</Badge>}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Cancel the invitation for ${inv.email}`}
                    disabled={cancelInvite.isPending}
                    onClick={() => cancelInvite.mutate(inv.id)}
                  >
                    <X />
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {canManage && (
          <Confirm
            title={`Delete ${g.name}?`}
            description="Everyone is removed and the group address stops working. Past messages stay in feeds."
            onConfirm={() => deleteGroup.mutateAsync()}
          >
            <Button variant="destructive">
              <Trash2 /> Delete group
            </Button>
          </Confirm>
        )}
      </div>
    </>
  );
}
