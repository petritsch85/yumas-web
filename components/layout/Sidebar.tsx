'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  LayoutDashboard,
  MessageCircle,
  Store,
  MapPin,
  UtensilsCrossed,
  Wrench,
  Users,
  Package,
  FlaskConical,
  Utensils,
  ClipboardList,
  LayoutList,
  Factory,
  TrendingUp,
  CalendarDays,
  BarChart3,
  Banknote,
  TrendingDown,
  Building2,
  FilePlus,
  FileCheck,
  BookOpen,
  UserSquare,
  FolderOpen,
  LogOut,
  KeyRound,
  Truck,
  Target,
  ChevronDown,
  ChevronRight,
  FileUp,
  LineChart,
  Bike,
  TableProperties,
  PartyPopper,
  Inbox,
  Settings2,
  ShoppingBag,
  SearchX,
  CalendarCheck,
  ListTodo,
} from 'lucide-react';
import { supabase } from '@/lib/supabase-browser';
import { Bell, BellOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Profile } from '@/types';
import type { AppPermissions } from '@/types';
import { useT } from '@/lib/i18n';

type ChildItem = {
  labelKey: string;
  href: string;
  icon: React.ComponentType<{ size?: number; style?: React.CSSProperties }>;
  managerOnly?: boolean; // hidden from role === 'staff'
  permKey?: keyof AppPermissions; // shown only if staff has this permission
};

type NavItem = {
  labelKey: string;
  href: string;
  icon: React.ComponentType<{ size?: number; style?: React.CSSProperties }>;
  children?: ChildItem[];
  permKey?: keyof AppPermissions;
  adminOnly?: boolean;
  managerOnly?: boolean; // hidden from staff roles
  staffOnly?: boolean;   // hidden from admin and manager (staff-facing items only)
};

type NavGroup = {
  labelKey: string;
  items: NavItem[];
  adminOnly?: boolean;
};

const NAV_GROUPS: NavGroup[] = [
  {
    labelKey: 'sidebar.groups.overview',
    items: [
      { labelKey: 'sidebar.nav.dashboard', href: '/', icon: LayoutDashboard },
      { labelKey: 'sidebar.nav.chat', href: '/chat', icon: MessageCircle },
      { labelKey: 'sidebar.nav.todo', href: '/todo', icon: ListTodo, adminOnly: true },
    ],
  },
  {
    labelKey: 'sidebar.groups.data',
    items: [
      { labelKey: 'sidebar.nav.menus',     href: '/products/menus',      icon: UtensilsCrossed, permKey: 'products' },
      {
        labelKey: 'sidebar.nav.products', href: '/products', icon: Package, permKey: 'products',
        children: [
          { labelKey: 'sidebar.nav.rawMaterials', href: '/products/raw-materials', icon: Package },
          { labelKey: 'sidebar.nav.finished',     href: '/products/finished',      icon: Utensils },
        ],
      },
      { labelKey: 'sidebar.nav.locations', href: '/settings/locations',   icon: MapPin,        adminOnly: true },
      { labelKey: 'sidebar.nav.machines',  href: '/coming-soon/machines', icon: Wrench,        adminOnly: true },
      { labelKey: 'sidebar.nav.team',      href: '/settings/users',       icon: Users,         adminOnly: true },
    ],
  },
  {
    labelKey: 'sidebar.groups.plReports',
    items: [
      { labelKey: 'sidebar.nav.stats',          href: '/pl-reports/stats',           icon: BarChart3,   permKey: 'pl_reports' },
      { labelKey: 'sidebar.nav.salesReports',   href: '/pl-reports/sales-reports',   icon: LineChart,   permKey: 'pl_reports',
        children: [
          // The parent row only expands, so the page itself needs its own entry.
          { labelKey: 'sidebar.nav.salesReportsPl', href: '/pl-reports/sales-reports', icon: LineChart },
          { labelKey: 'sidebar.nav.wolt',           href: '/pl-reports/sales-reports/wolt', icon: Bike },
          { labelKey: 'sidebar.nav.lieferando',     href: '/pl-reports/sales-reports/lieferando', icon: Bike },
          { labelKey: 'sidebar.nav.webshop',        href: '/pl-reports/sales-reports/webshop', icon: ShoppingBag },
          { labelKey: 'sidebar.nav.openTable',      href: '/pl-reports/sales-reports/opentable', icon: CalendarCheck },
        ],
      },
      { labelKey: 'sidebar.nav.analysis', href: '/pl-reports/analysis/sales', icon: TrendingUp, permKey: 'pl_reports',
        children: [
          { labelKey: 'sidebar.nav.analysisSales', href: '/pl-reports/analysis/sales', icon: TrendingUp },
        ],
      },
      { labelKey: 'sidebar.nav.ustva', href: '/pl-reports/ustva', icon: FileCheck, permKey: 'pl_reports' },
      { labelKey: 'sidebar.nav.datev', href: '/pl-reports/datev', icon: BookOpen, permKey: 'pl_reports' },
      { labelKey: 'sidebar.nav.productDetails', href: '/pl-reports/product-details', icon: ShoppingBag, permKey: 'pl_reports' },
    ],
  },
  {
    labelKey: 'sidebar.groups.supplyChain',
    items: [
      { labelKey: 'sidebar.nav.suppliers', href: '/suppliers', icon: Store, permKey: 'suppliers' },
      {
        labelKey: 'sidebar.nav.inventory', href: '/inventory', icon: ClipboardList, permKey: 'inventory',
        children: [
          { labelKey: 'sidebar.nav.inventoryLists',   href: '/inventory/lists',          icon: LayoutList,   managerOnly: true },
          { labelKey: 'sidebar.nav.addNewInventory',  href: '/inventory/add',            icon: FilePlus,      permKey: 'inventory' },
          { labelKey: 'sidebar.nav.currentInventory', href: '/inventory/overview',        icon: BarChart3,    permKey: 'inventory_current' },
          { labelKey: 'sidebar.nav.inventoryReports', href: '/inventory/counts',          icon: ClipboardList, managerOnly: true },
          { labelKey: 'sidebar.nav.usageForecast',    href: '/inventory/usage-forecast',  icon: TrendingDown,  managerOnly: true },
        ],
      },
      {
        labelKey: 'sidebar.nav.delivery', href: '/delivery', icon: Truck, permKey: 'delivery', managerOnly: true,
        children: [
          { labelKey: 'sidebar.nav.stages',           href: '/delivery',             icon: Truck },
          { labelKey: 'sidebar.nav.deliveryCycles',  href: '/delivery/cycles',      icon: CalendarDays, managerOnly: true },
          { labelKey: 'sidebar.nav.deliveryReports', href: '/delivery/reports',     icon: ClipboardList, managerOnly: true },
        ],
      },
      { labelKey: 'sidebar.nav.packing',  href: '/delivery?view=packer', icon: Package, staffOnly: true, permKey: 'packer' },
      { labelKey: 'sidebar.nav.delivery', href: '/delivery?view=driver', icon: Truck,   staffOnly: true, permKey: 'driver' },
      { labelKey: 'sidebar.nav.recipes', href: '/products/semi-finished', icon: FlaskConical, permKey: 'production' },
      { labelKey: 'sidebar.nav.controlling', href: '/coming-soon/controlling', icon: TrendingUp,   adminOnly: true },
    ],
  },
  {
    labelKey: 'sidebar.groups.analysis',
    adminOnly: true,
    items: [
      { labelKey: 'sidebar.nav.counterparties', href: '/counterparties', icon: Building2 },
      {
        labelKey: 'sidebar.nav.sales', href: '/sales', icon: TrendingUp,
        children: [
          { labelKey: 'sidebar.nav.salesOrderbird',   href: '/sales/orderbird',   icon: Store },
          { labelKey: 'sidebar.nav.salesWolt',        href: '/sales/wolt',        icon: Store },
          { labelKey: 'sidebar.nav.salesLieferando',  href: '/sales/lieferando',  icon: Store },
          { labelKey: 'sidebar.nav.salesWebshop',     href: '/sales/webshop',     icon: ShoppingBag },
          { labelKey: 'sidebar.nav.salesTooGoodToGo', href: '/sales/too-good-to-go', icon: Store },
          { labelKey: 'sidebar.nav.outgoing',         href: '/bills/outgoing',       icon: FileCheck, permKey: 'bills_create' },
        ],
      },
      {
        labelKey: 'sidebar.nav.bills', href: '/bills', icon: FilePlus, permKey: 'bills',
        children: [
          { labelKey: 'sidebar.nav.staffCosts', href: '/bills/staff',   icon: Users },
          { labelKey: 'sidebar.nav.incoming',   href: '/bills',          icon: FilePlus,  permKey: 'bills' },
          { labelKey: 'sidebar.nav.cogs',       href: '/bills/cogs',    icon: Package },
          { labelKey: 'sidebar.nav.costsOther', href: '/bills/other',   icon: FolderOpen },
        ],
      },
      { labelKey: 'sidebar.nav.cashFlowCheck', href: '/cashflow', icon: Banknote },
      { labelKey: 'sidebar.nav.monthClose', href: '/monatsabschluss', icon: FolderOpen },
      { labelKey: 'sidebar.nav.eventContacts', href: '/event-contacts', icon: Users },
      { labelKey: 'sidebar.nav.purchasedGoods', href: '/items',    icon: Package },
      {
        labelKey: 'sidebar.nav.analytics', href: '/analytics', icon: SearchX,
        children: [
          { labelKey: 'sidebar.nav.unmatchedCFs', href: '/analytics',          icon: SearchX },
          { labelKey: 'sidebar.nav.groupPnl',     href: '/analytics/pnl',      icon: LineChart },
          { labelKey: 'sidebar.nav.storePnls',    href: '/analytics/store-pnl',    icon: Store },
          { labelKey: 'sidebar.nav.shiftReports', href: '/analytics/shift-reports', icon: ClipboardList },
          { labelKey: 'sidebar.nav.cogs',         href: '/analysis/cogs',           icon: TrendingDown },
        ],
      },
    ],
  },
  {
    labelKey: 'sidebar.groups.settings',
    adminOnly: true,
    items: [
      { labelKey: 'sidebar.nav.users',      href: '/settings/users',      icon: Users },
      { labelKey: 'sidebar.nav.categories', href: '/settings/categories', icon: FolderOpen },
    ],
  },
];

type SidebarProps = { isOpen: boolean; onClose: () => void };

/** Every child route in the nav, used to resolve prefix ambiguity. */
const ALL_CHILD_HREFS = NAV_GROUPS.flatMap(g => g.items.flatMap(i => i.children?.map(c => c.href) ?? []));

/**
 * Does `href` own the current path?
 *
 * An exact match always wins. A prefix match counts only when no other nav
 * route is a longer match — otherwise "/bills" (Incoming bills) claims
 * "/bills/outgoing" and lights up Costs while the user is in Sales.
 */
function routeMatches(pathname: string | null, href: string): boolean {
  const path = pathname ?? '';
  if (path === href) return true;
  if (!path.startsWith(href + '/')) return false;
  return !ALL_CHILD_HREFS.some(other =>
    other !== href && other.length > href.length &&
    (path === other || path.startsWith(other + '/')),
  );
}

export default function Sidebar({ isOpen, onClose }: SidebarProps) {
  const pathname = usePathname();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { t } = useT();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  // Close on any navigation — pathname OR search-param changes (e.g. ?view=packer vs ?view=driver)
  useEffect(() => { onClose(); }, [pathname, searchParams?.toString()]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const toExpand: string[] = [];
    for (const group of NAV_GROUPS) {
      for (const item of group.items) {
        if (item.children) {
          const childActive = item.children.some((c) => routeMatches(pathname, c.href));
          if (childActive) toExpand.push(item.href);
        }
      }
    }
    if (toExpand.length > 0) {
      setExpanded(prev => {
        const next = new Set(prev);
        for (const href of toExpand) next.add(href);
        return next;
      });
    }
  }, [pathname]);

  const { data: profile = null } = useQuery<Profile | null>({
    queryKey: ['my-profile'],   // shared with dashboard — same cache, one fetch
    queryFn: async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return null;
      const { data } = await supabase.from('profiles').select('*').eq('id', user.id).single();
      return data ? (data as Profile) : null;
    },
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 30_000,    // auto-refresh every 30 s so permission changes propagate
  });

  const handleSignOut = async () => {
    await supabase.auth.signOut();
    router.push('/login');
  };

  const [notifPermission, setNotifPermission] = useState<NotificationPermission | 'unsupported'>('unsupported');
  useEffect(() => {
    if ('Notification' in window) setNotifPermission(Notification.permission);
  }, []);

  const VAPID_PUBLIC_KEY = 'BHIatRmyZ5TbxlYrhey9wPW1BCz8zktL2mZ_hgIYafnitRTvKb-p5vdbdWj0Idym1a7xSrzbM2JzRq-OzOHEJRg';

  const handleEnableNotifications = async () => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      alert('Push notifications are not supported on this browser.');
      return;
    }
    const permission = await Notification.requestPermission();
    setNotifPermission(permission);
    if (permission !== 'granted') return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) return;
      const key = sub.getKey('p256dh');
      const auth = sub.getKey('auth');
      if (!key || !auth) return;
      const res = await fetch('/api/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({
          endpoint: sub.endpoint,
          p256dh: btoa(String.fromCharCode(...new Uint8Array(key))),
          auth: btoa(String.fromCharCode(...new Uint8Array(auth))),
        }),
      });
      if (!res.ok) alert('Failed to save subscription: ' + res.status);
    } catch (err) {
      alert('Push setup failed: ' + String(err));
    }
  };

  function urlBase64ToUint8Array(base64String: string) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
  }

  const isActive = (href: string) => {
    if (href === '/') return pathname === '/';
    if (href.includes('?')) {
      const [hrefPath, hrefQuery] = href.split('?');
      if (pathname !== hrefPath) return false;
      const params = new URLSearchParams(hrefQuery);
      for (const [key, value] of params.entries()) {
        if (searchParams?.get(key) !== value) return false;
      }
      return true;
    }
    return pathname === href || (pathname ?? '').startsWith(href + '/');
  };

  const isAdmin   = profile?.role === 'admin';
  const isManager = profile?.role === 'manager';
  const isStaff   = !isAdmin && !isManager; // any staff_* or plain staff
  const perms     = profile?.permissions ?? {};

  const canSeeItem = (item: NavItem): boolean => {
    if (item.staffOnly && !isStaff) return false;
    if (isAdmin) return true;
    if (item.adminOnly) return false;
    if (item.managerOnly && isStaff) return false;
    // Inventory: show if user has submission OR view permission
    if (item.permKey === 'inventory') {
      return !!(perms as any).inventory || !!(perms as any).inventory_current;
    }
    // Bills: show parent if user has full bills OR bills_create
    if (item.permKey === 'bills') {
      return !!(perms as any).bills || !!(perms as any).bills_create;
    }
    // Delivery (manager dropdown): uses the delivery flag
    if (item.permKey === 'delivery') return !!(perms as any).delivery;
    if (item.permKey) return !!perms[item.permKey];
    return true;
  };

  const visibleGroups = NAV_GROUPS
    .filter(group => isAdmin || !group.adminOnly)
    .map(group => ({ ...group, items: group.items.filter(canSeeItem) }))
    .filter(group => group.items.length > 0);

  const toggleExpanded = (href: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(href)) next.delete(href);
      else next.add(href);
      return next;
    });
  };

  return (
    <div
      className={`fixed inset-y-0 left-0 z-40 w-60 flex flex-col overflow-y-auto transition-transform duration-300 ease-in-out md:translate-x-0 ${isOpen ? 'translate-x-0' : '-translate-x-full'}`}
      style={{ backgroundColor: '#1B5E20' }}
    >
      {/* Logo */}
      <div className="px-5 py-5 border-b border-white/10">
        <div className="text-white font-bold text-xl tracking-tight">Yumas</div>
        <div className="text-white/60 text-xs mt-0.5">{t('sidebar.inventoryManager')}</div>
      </div>

      {/* Nav */}
      <nav className="flex-1 px-3 py-4 space-y-5 overflow-y-auto">
        {visibleGroups.map((group) => (
          <div key={group.labelKey}>
            <div className="px-2 mb-1 text-white/40 text-xs font-semibold tracking-wider">
              {t(group.labelKey)}
            </div>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const hasChildren = !!item.children?.length;
                // For items with children, active only when a child route is active (not by prefix)
                const active = hasChildren
                  ? item.children!.some(c => routeMatches(pathname, c.href))
                  : isActive(item.href);
                const isComingSoon = item.href.startsWith('/coming-soon');
                const isExpanded = expanded.has(item.href);

                return (
                  <div key={item.href}>
                    {hasChildren ? (
                      <button
                        onClick={() => toggleExpanded(item.href)}
                        className={`w-full flex items-center gap-3 rounded-lg text-sm font-medium transition-colors px-3 py-2 ${
                          active ? 'text-white' : 'text-white/70 hover:text-white hover:bg-white/10'
                        }`}
                        style={active ? { backgroundColor: '#2E7D32' } : undefined}
                      >
                        <Icon size={16} />
                        <span className="truncate flex-1 text-left">{t(item.labelKey)}</span>
                        {isExpanded
                          ? <ChevronDown size={14} className="flex-shrink-0 opacity-60" />
                          : <ChevronRight size={14} className="flex-shrink-0 opacity-60" />
                        }
                      </button>
                    ) : (
                      <Link
                        href={item.href}
                        className={`flex items-center gap-3 rounded-lg text-sm font-medium transition-colors px-3 py-2 ${
                          active
                            ? 'text-white'
                            : isComingSoon
                            ? 'text-white/40 cursor-default pointer-events-none'
                            : 'text-white/70 hover:text-white hover:bg-white/10'
                        }`}
                        style={active ? { backgroundColor: '#2E7D32' } : undefined}
                      >
                        <Icon size={16} />
                        <span className="truncate">{t(item.labelKey)}</span>
                        {isComingSoon && (
                          <span className="ml-auto text-white/30 text-xs">{t('sidebar.soon')}</span>
                        )}
                      </Link>
                    )}

                    {hasChildren && isExpanded && (
                      <div className="mt-0.5 space-y-0.5">
                        {item.children!.filter(c => {
                          if (c.permKey) return isAdmin || !!(perms as any)[c.permKey];
                          if (c.managerOnly) return !isStaff;
                          return true;
                        }).map((child) => {
                          const ChildIcon = child.icon;
                          const childActive = pathname === child.href;
                          return (
                            <Link
                              key={child.href}
                              href={child.href}
                              className={`flex items-center gap-3 rounded-lg text-xs font-medium transition-colors px-3 py-1.5 ml-4 ${
                                childActive
                                  ? 'text-white'
                                  : 'text-white/50 hover:text-white/80 hover:bg-white/10'
                              }`}
                              style={childActive ? { backgroundColor: '#2E7D32' } : undefined}
                            >
                              <ChildIcon size={14} />
                              <span className="truncate">{t(child.labelKey)}</span>
                            </Link>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* User footer */}
      <div className="px-4 py-4 border-t border-white/10 flex-shrink-0">
        {profile && (
          <div className="mb-3">
            <div className="text-white text-sm font-medium truncate">{profile.full_name}</div>
            <div className="text-white/50 text-xs capitalize">
              {isAdmin ? 'Admin' : isManager ? 'Manager' : 'Staff'}
            </div>
          </div>
        )}
        <Link
          href="/account"
          className="flex items-center gap-2 text-white/70 hover:text-white text-sm transition-colors w-full mb-2"
        >
          <KeyRound size={15} />
          Change Password
        </Link>
        {notifPermission !== 'unsupported' && (
          notifPermission === 'granted' ? (
            <button
              onClick={handleEnableNotifications}
              className="flex items-center gap-2 text-white/40 hover:text-white/70 text-sm w-full mb-2 transition-colors"
            >
              <Bell size={15} />
              <span>Notifications on</span>
            </button>
          ) : notifPermission === 'denied' ? (
            <div className="flex items-center gap-2 text-white/30 text-sm w-full mb-2 px-0.5">
              <BellOff size={15} />
              <span>Notifications blocked</span>
            </div>
          ) : (
            <button
              onClick={handleEnableNotifications}
              className="flex items-center gap-2 text-white/70 hover:text-white text-sm transition-colors w-full mb-2"
            >
              <Bell size={15} />
              Enable notifications
            </button>
          )
        )}
        <button
          onClick={handleSignOut}
          className="flex items-center gap-2 text-white/70 hover:text-white text-sm transition-colors w-full"
        >
          <LogOut size={15} />
          {t('sidebar.signOut')}
        </button>
      </div>
    </div>
  );
}
