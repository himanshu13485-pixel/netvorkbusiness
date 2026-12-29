import { CheckCircle2, Circle } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useSession } from '../lib/session';
import { Badge, date, Load, num, Page, Section, useQ } from '../lib/ui';
export function HomePage() {
  const { me, can } = useSession(), q = useQ('analytics/home', { refetchInterval: 60_000 });
  return <Page title={`Hello, ${me!.user.name.split(' ')[0]}`}><Load q={q}>{(d: any) => {
    const steps: [string, string, boolean, string, string][] = ([['number', 'Connect a WhatsApp number', d.setup.number, 'channels', 'channels.manage'], ...('wallet' in d.setup ? [['wallet', 'Add money to your message wallet', d.setup.wallet, 'billing?tab=wallet', 'billing.manage']] : []), ['template', 'Get a message template approved', d.setup.template, 'templates', 'templates.manage'], ['contacts', 'Add your contacts', d.setup.contacts, 'contacts', 'contacts.manage'], ['campaign', 'Send your first campaign', d.setup.campaign, 'campaigns/new', 'campaigns.manage'], ['team', 'Invite a teammate', d.setup.team, 'team', 'team.manage']] as any).filter((s: any) => can(s[4]));
    const todo = steps.filter((s) => !s[2]).length;
    return <div className="grid gap-5">
      {d.problems.map((p: any) => <div key={p.name} className="rounded-lg bg-bads px-5 py-4 text-bad"><b>{p.name} needs attention.</b> {p.statusDetail ?? ''} {can('channels.manage') && <Link className="underline" to="/app/channels">Open WhatsApp numbers</Link>}</div>)}
      <div className="grid gap-5 lg:grid-cols-[1.3fr_1fr]">
        <section className="rounded-lg bg-night p-6 text-white"><h2 className="text-xl">Conversations waiting</h2><div className="mt-4 flex flex-wrap gap-x-10 gap-y-4">{[['Yours', d.mine, 'mine'], ['Unassigned', d.unassigned, 'unassigned'], ['All open', d.open, 'all']].map(([l, n, s]) => <Link key={l} to={`/app/inbox?scope=${s}`} className="group"><div className="font-display text-5xl font-bold tabular-nums">{num(n)}</div><div className="text-white/75 underline-offset-4 group-hover:underline">{l}</div></Link>)}</div><p className="mt-6 border-t border-white/15 pt-4 text-white/75">In the last 24 hours you received {num(d.received)} and sent {num(d.sent)} messages.</p></section>
        {todo > 0 ? <Section title="Get set up" about={`${steps.length - todo} of ${steps.length} done`}><ul className="grid gap-1">{steps.map(([k, l, ok, to]) => <li key={k}><Link to={`/app/${to}`} className="flex items-center gap-3 rounded-md px-2 py-1.5 hover:bg-paper">{ok ? <CheckCircle2 size={19} className="text-ok" aria-label="Done" /> : <Circle size={19} className="text-mute" aria-label="To do" />}<span className={ok ? 'text-mute' : ''}>{l}</span></Link></li>)}</ul></Section> : <Section title="Contacts"><Link to="/app/contacts" className="font-display text-4xl font-bold hover:underline">{num(d.contacts)}</Link><p className="mt-2 text-mute">people you can message</p></Section>}
      </div>
      {d.recent.length > 0 && <Section title="Recent campaigns">{d.recent.map((c: any) => <Link key={c.id} to={`/app/campaigns/${c.id}`} className="flex items-center justify-between gap-3 border-b border-line py-2.5 last:border-0 hover:text-plum"><span className="min-w-0 truncate font-medium">{c.name}</span><span className="flex shrink-0 items-center gap-3 text-mute"><span className="hidden sm:inline">{num(c.total)} people</span>{date(c.createdAt)}<Badge s={c.status} /></span></Link>)}</Section>}
    </div>; }}</Load></Page>;
}
