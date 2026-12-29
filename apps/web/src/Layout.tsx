import { useQueryClient } from '@tanstack/react-query';
import { Bell, Bot, BarChart3, Building2, ChevronDown, CreditCard, FileText, Home, IndianRupee, LifeBuoy, Link2, LogOut, Megaphone, Menu, MessageSquare, Phone, Plug, ScrollText, Send, Settings, ShieldCheck, Sparkles, Tags, UserRound, Users, UsersRound, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { live, post, stopViewing } from './lib/api';
import { useSession } from './lib/session';
import { ago, Badge, cx, date, Empty, useAct, useQ, useToast } from './lib/ui';
import { Logo } from './pages/Public';

type Item = [string, string, any, string?];
const groups: { name: string; items: Item[] }[] = [
  { name: '', items: [['', 'Home', Home], ['inbox', 'Inbox', MessageSquare, 'inbox.view'], ['contacts', 'Contacts', Users, 'contacts.view']] },
  { name: 'Send', items: [['campaigns', 'Campaigns', Send, 'campaigns.view'], ['templates', 'Templates', FileText, 'templates.view'], ['links', 'Chat links', Link2, 'contacts.view']] },
  { name: 'Automate', items: [['flows', 'Chatbots', Bot, 'automation.view'], ['ai', 'AI assistant', Sparkles, 'automation.view'], ['analytics', 'Reports', BarChart3, 'analytics.view']] },
  { name: 'Company', items: [['channels', 'WhatsApp numbers', Phone, 'channels.manage'], ['team', 'Team', UsersRound, 'team.manage'], ['developers', 'API and stores', Plug, 'developer.manage'], ['billing', 'Billing', CreditCard, 'billing.manage'], ['settings', 'Settings', Settings], ['support', 'Help', LifeBuoy]] },
];
const adminGroups: { name: string; items: Item[] }[] = [
  { name: '', items: [['', 'Overview', BarChart3, 'companies.view'], ['companies', 'Companies', Building2, 'companies.view'], ['tickets', 'Support tickets', LifeBuoy, 'support.manage']] },
  { name: 'Money', items: [['plans', 'Plans and coupons', Tags, 'companies.view'], ['rates', 'Message prices', IndianRupee, 'finance.view'], ['payments', 'Payments', CreditCard, 'finance.view']] },
  { name: 'Platform', items: [['staff', 'Staff', ShieldCheck, 'SUPER'], ['announcements', 'Announcements', Megaphone, 'announcements.manage'], ['audit', 'Audit log', ScrollText, 'audit.view'], ['settings', 'Settings', Settings, 'system.manage'], ['system', 'System health', Plug, 'system.manage'], ['profile', 'Your profile', UserRound]] },
];
const Nav = ({ base, groups, allow, badge }: { base: string; groups: { name: string; items: Item[] }[]; allow: (p?: string) => boolean; badge?: Record<string, number> }) => <nav className="flex-1 overflow-y-auto px-3 pb-4">{groups.map((g) => { const items = g.items.filter((i) => allow(i[3])); return items.length ? <div key={g.name} className="mt-4 first:mt-1">{g.name && <div className="px-3 pb-1 text-sm text-white/55">{g.name}</div>}{items.map(([to, label, Icon]) => <NavLink key={to} end={to === ''} to={`${base}/${to}`} className={({ isActive }) => cx('flex min-h-9 items-center gap-3 rounded-md px-3 text-white/85 hover:bg-night2', isActive && 'bg-night2 font-medium text-white shadow-[inset_3px_0_0_var(--color-gold)]')}><Icon size={17} aria-hidden />{label}{!!badge?.[to] && <span className="ml-auto rounded-full bg-gold px-1.5 text-sm font-semibold text-night tabular-nums">{badge[to]}</span>}</NavLink>)}</div> : null; })}</nav>;

function Frame({ side, top, children }: { side: React.ReactNode; top: React.ReactNode; children: React.ReactNode }) {
  const [open, set] = useState(false), loc = useLocation(); useEffect(() => set(false), [loc.pathname]);
  return <div className="flex h-dvh overflow-hidden"><a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:bg-white focus:p-3">Skip to content</a>
    {open && <button aria-label="Close menu" className="fixed inset-0 z-30 bg-night/50 lg:hidden" onClick={() => set(false)} />}
    <aside className={cx('fixed inset-y-0 left-0 z-40 flex w-60 flex-col bg-night text-white transition-transform lg:static lg:visible lg:translate-x-0', open ? 'translate-x-0' : 'invisible -translate-x-full')}>{side}</aside>
    <div className="flex min-w-0 flex-1 flex-col"><header className="no-print flex h-14 shrink-0 items-center gap-2 border-b border-line bg-white px-3 sm:px-5"><button aria-label="Open menu" className="rounded p-2 hover:bg-paper lg:hidden" onClick={() => set(true)}><Menu size={20} /></button>{top}</header><main id="main" className="min-h-0 flex-1 overflow-y-auto">{children}</main></div></div>;
}
function UserMenu() {
  const { me, signOut, reload } = useSession(), nav = useNavigate(), qc = useQueryClient(), [open, set] = useState(false), loc = useLocation(); useEffect(() => set(false), [loc.pathname]);
  const item = 'flex w-full items-center gap-2 px-4 py-2 text-left hover:bg-paper';
  return <div className="relative"><button aria-expanded={open} aria-haspopup="menu" onClick={() => set(!open)} className="flex items-center gap-2 rounded-md px-2 py-1.5 hover:bg-paper"><span className="grid size-8 place-items-center rounded-full bg-plums font-semibold text-plumd" aria-hidden>{me!.user.name[0]?.toUpperCase()}</span><span className="hidden sm:block">{me!.user.name}</span><ChevronDown size={15} /></button>
    {open && <><button className="fixed inset-0 z-40 cursor-default" aria-label="Close menu" onClick={() => set(false)} /><div role="menu" className="absolute right-0 z-50 mt-1 w-64 rounded-md border border-line bg-white py-1 shadow-xl"><div className="border-b border-line px-4 py-2"><div className="truncate font-medium">{me!.user.email}</div></div>
      {me!.companies.length > 1 && !me!.impersonating && <div className="border-b border-line py-1">{me!.companies.map((c) => <button key={c.id} className={item} onClick={async () => { await post('auth/switch', { companyId: c.id }); qc.clear(); await reload(); nav('/app'); set(false); }}><Building2 size={16} /><span className="truncate">{c.name}</span>{c.id === me!.company?.id && <Badge tone="ok">Current</Badge>}</button>)}</div>}
      {me!.platform && <Link className={item} to="/admin"><ShieldCheck size={16} />Admin panel</Link>}{(me!.company || me!.platform) && <Link className={item} to={me!.platform && (!me!.company || loc.pathname.startsWith('/admin')) ? '/admin/profile' : '/app/settings?tab=profile'}><Settings size={16} />Profile and security</Link>}{!me!.impersonating && <button className={item} onClick={async () => { await signOut(); nav('/login'); }}><LogOut size={16} />Sign out</button>}</div></>}</div>;
}
function Bells() {
  const q = useQ('notifications', { refetchInterval: 60_000 }), [open, set] = useState(false), read = useAct(() => post('notifications/read'), { refresh: ['notifications'] }), nav = useNavigate();
  return <div className="relative"><button aria-label={`Notifications, ${q.data?.unread ?? 0} unread`} className="relative rounded-md p-2 hover:bg-paper" onClick={() => { set(!open); if (!open && q.data?.unread) read.mutate(); }}><Bell size={19} />{!!q.data?.unread && <span className="absolute top-0.5 right-0.5 grid min-w-4.5 place-items-center rounded-full bg-gold px-1 text-xs font-semibold text-night">{q.data.unread > 9 ? '9+' : q.data.unread}</span>}</button>
    {open && <><button className="fixed inset-0 z-40 cursor-default" aria-label="Close notifications" onClick={() => set(false)} /><div className="absolute right-0 z-50 mt-1 max-h-96 w-[min(90vw,22rem)] overflow-y-auto rounded-md border border-line bg-white shadow-xl">{q.data?.rows.length ? q.data.rows.map((n: any) => <button key={n.id} className="block w-full border-b border-line px-4 py-3 text-left last:border-0 hover:bg-paper" onClick={() => { set(false); if (n.link) nav(n.link); }}><div className="flex justify-between gap-3"><b className="font-medium">{n.title}</b><span className="shrink-0 text-sm text-mute">{ago(n.createdAt)}</span></div>{n.body && <div className="text-mute">{n.body}</div>}</button>) : <Empty title="No notifications" />}</div></>}</div>;
}

export function AppLayout() {
  const { me, can, signOut } = useSession(), qc = useQueryClient(), toast = useToast(), c = me!.company!, inbox = useQ(can('inbox.view') ? 'inbox?scope=mine&unread=true' : null), ann = useQ('company/announcements', { staleTime: 300_000 }), [hidden, hide] = useState<string[]>([]);
  useEffect(() => {
    const s = live(), refreshInbox = () => qc.invalidateQueries({ queryKey: ['inbox'] });
    const note = (n: any) => { qc.invalidateQueries({ queryKey: ['notifications'] }); if (['CAMPAIGN', 'TEMPLATE'].includes(n.type)) { qc.invalidateQueries({ queryKey: ['campaigns'] }); qc.invalidateQueries({ queryKey: ['templates'] }); } if (n.type !== 'PAYMENT') toast(n.title); };
    s.on('notification', note); for (const e of ['message', 'message.status', 'message.updated', 'conversation.updated', 'conversation.assigned']) s.on(e, refreshInbox);
    return () => { s.off('notification', note); for (const e of ['message', 'message.status', 'message.updated', 'conversation.updated', 'conversation.assigned']) s.off(e, refreshInbox); };
  }, [c.id]);
  if (c.status === 'SUSPENDED') return <div className="grid min-h-dvh place-items-center p-6 text-center"><div className="max-w-md"><h1 className="text-2xl">This company account is suspended</h1><p className="my-3 text-mute">Contact support to restore access. Your data is safe.</p><button className="text-plum underline" onClick={() => signOut()}>Sign out</button></div></div>;
  const soon = c.periodEnd && +new Date(c.periodEnd) - Date.now() < 5 * 864e5;
  return <Frame side={<><Link to="/app" className="px-5 py-4"><Logo light /></Link><Nav base="/app" groups={groups} allow={(p) => !p || can(p)} badge={{ inbox: inbox.data?.rows.length ?? 0 }} /></>} top={<><div className="min-w-0 flex-1 truncate font-medium">{c.name}</div><Bells /><UserMenu /></>}>
    {me!.impersonating && <div className="flex flex-wrap items-center justify-center gap-3 bg-gold px-4 py-2 text-night">You are viewing {c.name} as support. The company can see this in its activity log.<button className="font-semibold underline" onClick={stopViewing}>Leave</button></div>}
    {!c.active ? <div className="bg-bads px-4 py-2 text-center text-bad">Your subscription has ended, so sending is paused. {can('billing.manage') ? <Link className="font-semibold underline" to="/app/billing">Choose a plan</Link> : 'Ask your account owner to renew it.'}</div> : (c.subscription === 'PAST_DUE' || (c.subscription === 'TRIALING' && soon)) && can('billing.manage') && <div className="bg-golds px-4 py-2 text-center text-goldd">{c.subscription === 'PAST_DUE' ? 'Your plan is due for renewal.' : `Your trial ends on ${date(c.periodEnd)}.`} <Link className="font-semibold underline" to="/app/billing">Open billing</Link></div>}
    {(ann.data ?? []).filter((a: any) => !hidden.includes(a.id)).map((a: any) => <div key={a.id} className={cx('flex items-start gap-3 px-4 py-2', a.level === 'WARNING' ? 'bg-golds text-goldd' : 'bg-plums text-plumd')}><span className="flex-1"><b>{a.title}</b> {a.body}</span><button aria-label="Dismiss" onClick={() => hide([...hidden, a.id])}><X size={16} /></button></div>)}
    <Outlet /></Frame>;
}
export function AdminLayout() { const { me } = useSession(), p = me!.platform!; return <Frame side={<><Link to="/admin" className="px-5 pt-4 pb-1"><Logo light /></Link><div className="px-5 pb-3 text-gold">Admin panel</div><Nav base="/admin" groups={adminGroups} allow={(x) => p.role === 'SUPER_ADMIN' || (x !== 'SUPER' && (!x || p.permissions.includes(x)))} /></>} top={<><div className="flex-1" /><UserMenu /></>}><Outlet /></Frame>; }
