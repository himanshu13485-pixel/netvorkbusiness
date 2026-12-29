export const TENANT_PERMISSIONS = {
  'inbox.view': 'See conversations assigned to them or unassigned',
  'inbox.viewAll': 'See every conversation',
  'inbox.reply': 'Reply to customers',
  'inbox.assign': 'Assign conversations to teammates',
  'contacts.view': 'View contacts',
  'contacts.manage': 'Create, edit, import and delete contacts',
  'contacts.export': 'Export contacts',
  'campaigns.view': 'View campaigns and results',
  'campaigns.manage': 'Create and send campaigns',
  'templates.view': 'View message templates',
  'templates.manage': 'Create and submit templates',
  'automation.view': 'View chatbot flows',
  'automation.manage': 'Build and publish chatbot flows and AI',
  'analytics.view': 'View reports',
  'channels.manage': 'Connect and configure WhatsApp numbers',
  'team.manage': 'Invite teammates and edit roles',
  'settings.manage': 'Edit company settings',
  'billing.manage': 'Manage subscription, wallet and invoices',
  'developer.manage': 'Manage API keys, webhooks and integrations',
} as const;
export type TenantPermission = keyof typeof TENANT_PERMISSIONS;
export const ALL_TENANT = Object.keys(TENANT_PERMISSIONS) as TenantPermission[];

export const PLATFORM_PERMISSIONS = {
  'companies.view': 'View companies',
  'companies.manage': 'Edit, suspend and create companies',
  'companies.impersonate': 'Log in as a company user',
  'plans.manage': 'Edit plans and coupons',
  'finance.view': 'View payments, invoices and revenue',
  'finance.manage': 'Adjust wallets, record payments, edit rate cards',
  'support.manage': 'Answer support tickets',
  'announcements.manage': 'Publish announcements',
  'audit.view': 'View the audit log',
  'system.manage': 'Platform settings and system health',
} as const;
export type PlatformPermission = keyof typeof PLATFORM_PERMISSIONS;
export const ALL_PLATFORM = Object.keys(PLATFORM_PERMISSIONS) as PlatformPermission[];

export const SYSTEM_ROLES: { key: string; name: string; permissions: TenantPermission[] }[] = [
  { key: 'OWNER', name: 'Owner', permissions: ALL_TENANT },
  { key: 'ADMIN', name: 'Admin', permissions: ALL_TENANT.filter((p) => p !== 'billing.manage') },
  {
    key: 'MANAGER', name: 'Manager',
    permissions: ['inbox.view', 'inbox.viewAll', 'inbox.reply', 'inbox.assign', 'contacts.view', 'contacts.manage', 'contacts.export',
      'campaigns.view', 'campaigns.manage', 'templates.view', 'templates.manage', 'automation.view', 'automation.manage', 'analytics.view'],
  },
  { key: 'AGENT', name: 'Agent', permissions: ['inbox.view', 'inbox.reply', 'contacts.view', 'templates.view'] },
];

export const FEATURES = {
  campaigns: 'Broadcast campaigns',
  flows: 'Chatbot flow builder',
  ai: 'AI assistant',
  api: 'REST API and API campaigns',
  webhooks: 'Outgoing webhooks',
  integrations: 'Store integrations',
  roles: 'Custom roles',
} as const;
export type Feature = keyof typeof FEATURES;
export const LIMITS = {
  users: 'Team members', numbers: 'WhatsApp numbers', contacts: 'Contacts',
  messagesPerMonth: 'Outgoing messages per month', flows: 'Active chatbot flows', apiKeys: 'API keys',
} as const;
export type Limit = keyof typeof LIMITS;
