import { lazy, Suspense, type ComponentType, type ReactNode } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { AdminLayout, AppLayout } from './Layout';
import { useSession } from './lib/session';
import { Empty, LinkButton, Page, Spin } from './lib/ui';
import { Forgot, Invite, Landing, Login, Reset, Signup, Verify } from './pages/Public';
const pick = <K extends string>(load: () => Promise<Record<K, any>>, k: K) => lazy<ComponentType<{ admin?: boolean }>>(() => load().then((m) => ({ default: m[k] })));
const C = () => import('./pages/Company'), A = () => import('./pages/admin/Admin'), S = () => import('./pages/Support');
const Home = pick(() => import('./pages/Home'), 'HomePage'), Inbox = pick(() => import('./pages/Inbox'), 'InboxPage'), Contacts = pick(() => import('./pages/Contacts'), 'ContactsPage');
const Campaigns = pick(() => import('./pages/Campaigns'), 'CampaignsPage'), NewCampaign = pick(() => import('./pages/Campaigns'), 'NewCampaign'), CampaignDetail = pick(() => import('./pages/Campaigns'), 'CampaignDetail');
const Templates = pick(() => import('./pages/Templates'), 'TemplatesPage'), TemplateEditor = pick(() => import('./pages/Templates'), 'TemplateEditor'), Flows = pick(() => import('./pages/Flows'), 'FlowsPage'), FlowEditor = pick(() => import('./pages/Flows'), 'FlowEditor');
const Channels = pick(C, 'ChannelsPage'), Links = pick(C, 'LinksPage'), Ai = pick(C, 'AiPage'), Analytics = pick(C, 'AnalyticsPage'), Team = pick(C, 'TeamPage'), Developers = pick(C, 'DevelopersPage'), Billing = pick(C, 'BillingPage'), Settings = pick(C, 'SettingsPage'), AdminProfile = pick(C, 'AdminProfile');
const Tickets = pick(S, 'TicketsPage'), Ticket = pick(S, 'TicketPage'), Invoice = pick(S, 'InvoicePage');
const Overview = pick(A, 'AdminOverview'), Companies = pick(A, 'AdminCompanies'), Company = pick(A, 'AdminCompany'), Plans = pick(A, 'AdminPlans'), Rates = pick(A, 'AdminRates'), Payments = pick(A, 'AdminPayments'), Staff = pick(A, 'AdminStaff'), Announcements = pick(A, 'AdminAnnouncements'), Audit = pick(A, 'AdminAudit'), PSettings = pick(A, 'AdminSettings'), System = pick(A, 'AdminSystem');

const Missing = () => <Page title="Page not found"><Empty title="There is nothing at this address" action={<LinkButton to="/">Go to the start</LinkButton>} /></Page>;
function Guard({ admin }: { admin?: boolean }) {
  const { me, ready } = useSession(), loc = useLocation();
  if (!ready) return <Spin className="pt-40" />; if (!me) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`} replace />;
  if (admin) return me.platform ? <AdminLayout /> : <Navigate to="/app" replace />;
  if (!me.company) return me.platform ? <Navigate to="/admin" replace /> : <Page title="No company"><Empty title="You are not part of a company">Ask your company's admin to invite you again.</Empty></Page>;
  return <AppLayout />;
}
/** The API enforces access; this only avoids showing a page that cannot load. */
const Can = ({ p, children }: { p: string; children?: ReactNode }) => { const { can } = useSession(); return can(p) ? <>{children ?? <Outlet />}</> : <Page title="No access"><Empty title="Your role does not include this page">Ask your company's admin if you need it.</Empty></Page>; };
const W = ({ children }: { children: ReactNode }) => <Suspense fallback={<Spin className="pt-24" />}>{children}</Suspense>;
const c = (p: string, el: ReactNode) => <W><Can p={p}>{el}</Can></W>, w = (el: ReactNode) => <W>{el}</W>;
export function App() {
  return <Routes>
    <Route path="/" element={<Landing />} /><Route path="/login" element={<Login />} /><Route path="/signup" element={<Signup />} /><Route path="/forgot" element={<Forgot />} /><Route path="/reset-password" element={<Reset />} /><Route path="/verify-email" element={<Verify />} /><Route path="/invite" element={<Invite />} />
    <Route path="/app" element={<Guard />}>
      <Route index element={w(<Home />)} /><Route path="inbox/:id?" element={c('inbox.view', <Inbox />)} /><Route path="contacts" element={c('contacts.view', <Contacts />)} />
      <Route path="campaigns" element={c('campaigns.view', <Campaigns />)} /><Route path="campaigns/new" element={c('campaigns.manage', <NewCampaign />)} /><Route path="campaigns/:id" element={c('campaigns.view', <CampaignDetail />)} />
      <Route path="templates" element={c('templates.view', <Templates />)} /><Route path="templates/:id" element={c('templates.manage', <TemplateEditor />)} /><Route path="links" element={c('contacts.view', <Links />)} />
      <Route path="flows" element={c('automation.view', <Flows />)} /><Route path="flows/:id" element={c('automation.view', <FlowEditor />)} /><Route path="ai" element={c('automation.view', <Ai />)} /><Route path="analytics" element={c('analytics.view', <Analytics />)} />
      <Route path="channels" element={c('channels.manage', <Channels />)} /><Route path="team" element={c('team.manage', <Team />)} /><Route path="developers" element={c('developer.manage', <Developers />)} />
      <Route path="billing" element={c('billing.manage', <Billing />)} /><Route path="invoices/:id" element={c('billing.manage', <Invoice />)} /><Route path="settings" element={w(<Settings />)} /><Route path="support" element={w(<Tickets />)} /><Route path="support/:id" element={w(<Ticket />)} /><Route path="*" element={<Missing />} />
    </Route>
    <Route path="/admin" element={<Guard admin />}>
      <Route index element={w(<Overview />)} /><Route path="companies" element={w(<Companies />)} /><Route path="companies/:id" element={w(<Company />)} /><Route path="plans" element={w(<Plans />)} /><Route path="rates" element={w(<Rates />)} /><Route path="payments" element={w(<Payments />)} /><Route path="invoices/:id" element={w(<Invoice admin />)} />
      <Route path="staff" element={w(<Staff />)} /><Route path="tickets" element={w(<Tickets admin />)} /><Route path="tickets/:id" element={w(<Ticket admin />)} /><Route path="announcements" element={w(<Announcements />)} /><Route path="audit" element={w(<Audit />)} /><Route path="settings" element={w(<PSettings />)} /><Route path="system" element={w(<System />)} /><Route path="profile" element={w(<AdminProfile />)} /><Route path="*" element={<Missing />} />
    </Route><Route path="*" element={<Missing />} />
  </Routes>;
}
