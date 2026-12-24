import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Inbox,
  KeyRound,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Music,
  Send,
  ShieldCheck,
  Smartphone,
  Sun,
  Users,
} from "lucide-react";
import { useTheme } from "next-themes";
import { useEffect, useLayoutEffect } from "react";
import { NavLink, Outlet, useLocation, useNavigate, useNavigationType } from "react-router";
import { toast } from "sonner";
import type { PushPayload } from "@shared/types";
import { FlareMark } from "@/components/brand";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  useSidebar,
} from "@/components/ui/sidebar";
import { useMe } from "@/hooks/use-me";
import { usePushActive } from "@/hooks/use-push-active";
import { api } from "@/lib/api";
import { unreadCountQuery } from "@/lib/feed-cache";
import { initials } from "@/lib/format";
import { signOut } from "@/lib/session";
import { playSound } from "@/lib/sounds";
import { cn } from "@/lib/utils";

const MAIN_NAV = [
  { to: "/", label: "Feed", icon: Inbox, end: true },
  { to: "/send", label: "Send", icon: Send },
  { to: "/devices", label: "Devices", icon: Smartphone },
];

const MANAGE_NAV = [
  { to: "/apps", label: "Apps & API keys", icon: KeyRound },
  { to: "/groups", label: "Groups", icon: Users },
  { to: "/sounds", label: "Sounds", icon: Music },
  { to: "/docs", label: "API docs", icon: BookOpen },
];

function useUnreadCount() {
  const q = useQuery({ ...unreadCountQuery, refetchInterval: usePushActive() ? 5 * 60_000 : 60_000 });
  return q.data?.unread ?? 0;
}

/** Group invitations waiting for an answer. Shares its query with the Groups page, which lists them. */
function useInviteCount() {
  const q = useQuery({ queryKey: ["invites"], queryFn: api.myInvites, refetchInterval: 5 * 60_000 });
  return q.data?.length ?? 0;
}

/**
 * Opens each page at the top. Back and forward are left to the browser, which returns to where
 * the page was scrolled, and changes to the query string alone don't move it.
 */
function useScrollToTop() {
  const { pathname } = useLocation();
  const type = useNavigationType();
  useLayoutEffect(() => {
    if (type !== "POP") window.scrollTo(0, 0);
  }, [pathname]); // not `type`: only a new path is a new page
}

/** Listens for messages from the service worker: new pushes, navigation requests and refreshes. */
function useServiceWorkerEvents() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (e: MessageEvent) => {
      const msg = e.data as { type?: string; payload?: PushPayload; path?: string };
      if (msg?.type === "flare:push" && msg.payload) {
        void qc.invalidateQueries({ queryKey: ["feed"] });
        const p = msg.payload;
        if (document.visibilityState === "visible") {
          if (p.priority >= 0 && p.sound !== "none") playSound(p.sound, p.soundUrl);
          if (p.priority === 2) toast.error(p.title, { description: p.body });
        }
      } else if (msg?.type === "flare:navigate" && msg.path) {
        navigate(msg.path);
        void qc.invalidateQueries({ queryKey: ["feed"] });
      } else if (msg?.type === "flare:refresh") {
        void qc.invalidateQueries({ queryKey: ["feed"] });
      }
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [qc, navigate]);
}

function NavItems({ items, badges }: { items: typeof MAIN_NAV; badges?: Record<string, number> }) {
  const location = useLocation();
  const { setOpenMobile } = useSidebar();
  return (
    <SidebarMenu>
      {items.map((item) => {
        const active = item.end ? location.pathname === item.to : location.pathname.startsWith(item.to);
        const count = badges?.[item.to] ?? 0;
        return (
          <SidebarMenuItem key={item.to}>
            <SidebarMenuButton asChild isActive={active} tooltip={item.label}>
              <NavLink to={item.to} end={item.end} onClick={() => setOpenMobile(false)}>
                <item.icon />
                <span>{item.label}</span>
              </NavLink>
            </SidebarMenuButton>
            {count > 0 && <SidebarMenuBadge>{count > 99 ? "99+" : count}</SidebarMenuBadge>}
          </SidebarMenuItem>
        );
      })}
    </SidebarMenu>
  );
}

function UserMenu() {
  const { user } = useMe();
  const { theme, setTheme } = useTheme();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton size="lg" className="data-[state=open]:bg-sidebar-accent">
          <Avatar className="size-8">
            {user.picture && <AvatarImage src={user.picture} alt="" />}
            <AvatarFallback>{initials(user.name, user.email)}</AvatarFallback>
          </Avatar>
          <div className="grid flex-1 text-left text-sm leading-tight">
            <span className="truncate font-medium">{user.name ?? user.email}</span>
            {user.name && <span className="truncate text-xs text-muted-foreground">{user.email}</span>}
          </div>
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-(--radix-dropdown-menu-trigger-width) min-w-56">
        {/* The collapsed rail shows only the avatar, so name the account here too. */}
        <DropdownMenuLabel className="grid max-w-64 gap-0.5">
          <span className="truncate text-sm text-foreground">{user.name ?? user.email}</span>
          {user.name && user.email && <span className="truncate font-normal">{user.email}</span>}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Theme</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={theme} onValueChange={setTheme}>
          <DropdownMenuRadioItem value="system">
            <Monitor /> System
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="light">
            <Sun /> Light
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark">
            <Moon /> Dark
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={signOut}>
          <LogOut /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AppSidebar() {
  const { user } = useMe();
  const unread = useUnreadCount();
  const invites = useInviteCount();
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" asChild>
              <NavLink to="/">
                <FlareMark className="size-8 shrink-0" />
                <span className="text-base font-semibold tracking-tight group-data-[collapsible=icon]:hidden">Flare</span>
              </NavLink>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <NavItems items={MAIN_NAV} badges={{ "/": unread }} />
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarGroup>
          <SidebarGroupLabel>Manage</SidebarGroupLabel>
          <SidebarGroupContent>
            <NavItems items={MANAGE_NAV} badges={{ "/groups": invites }} />
          </SidebarGroupContent>
        </SidebarGroup>
        {user.role === "admin" && (
          <SidebarGroup>
            <SidebarGroupLabel>Admin</SidebarGroupLabel>
            <SidebarGroupContent>
              <NavItems items={[{ to: "/admin", label: "Users", icon: ShieldCheck }]} />
            </SidebarGroupContent>
          </SidebarGroup>
        )}
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <UserMenu />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}

/** Bottom tab bar for phones. "More" opens the sidebar as a sheet. */
function MobileTabBar() {
  const location = useLocation();
  const { setOpenMobile } = useSidebar();
  const unread = useUnreadCount();
  const invites = useInviteCount();
  const tab = "flex flex-1 flex-col items-center gap-0.5 py-2 text-[11px] font-medium text-muted-foreground";
  // Pages reached through the sheet have no tab of their own, so "More" stands in for them.
  const inMore = [...MANAGE_NAV.map((item) => item.to), "/admin"].some((to) => location.pathname.startsWith(to));
  return (
    <nav className="fixed inset-x-0 bottom-0 z-20 flex border-t bg-background/95 pb-safe backdrop-blur md:hidden">
      {MAIN_NAV.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.end}
          className={({ isActive }) => cn(tab, isActive && "text-primary")}
        >
          <span className="relative">
            <item.icon className="size-5" />
            {item.to === "/" && unread > 0 && (
              <Badge className="absolute -top-2 -right-3 h-4 min-w-4 px-1 text-[10px]">{unread > 99 ? "99+" : unread}</Badge>
            )}
          </span>
          {item.label}
        </NavLink>
      ))}
      <button type="button" className={cn(tab, inMore && "text-primary")} onClick={() => setOpenMobile(true)}>
        <span className="relative">
          <Menu className="size-5" />
          {invites > 0 && (
            <Badge className="absolute -top-2 -right-3 h-4 min-w-4 px-1 text-[10px]">{invites > 99 ? "99+" : invites}</Badge>
          )}
        </span>
        More
      </button>
    </nav>
  );
}

export function AppShell() {
  useServiceWorkerEvents();
  useScrollToTop();
  return (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset>
        <div className="mx-auto w-full max-w-4xl px-4 pt-safe pb-24 sm:px-6 md:pb-10">
          <Outlet />
        </div>
      </SidebarInset>
      <MobileTabBar />
    </SidebarProvider>
  );
}
