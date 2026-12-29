import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { get, post, refresh, setToken } from './api';

export interface Me {
  user: { id: string; name: string; email: string; phone?: string; emailVerified: boolean; twoFactor: boolean };
  platform: { role: string; permissions: string[] } | null; impersonating: boolean; companies: { id: string; name: string; role: string }[];
  company: null | { id: string; name: string; status: string; timezone: string; currency: string; messageBilling: 'DIRECT' | 'WALLET'; role: string; permissions: string[]; available: boolean; plan?: string; subscription?: string; periodEnd?: string; active: boolean; features: string[] };
}
interface S { me: Me | null; ready: boolean; reload: () => Promise<Me | null>; signedIn: (token: string) => Promise<Me | null>; signOut: () => Promise<void>; can: (p: string) => boolean; has: (f: string) => boolean }
const C = createContext<S>(null as any);
export const useSession = () => useContext(C);
export function Session({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null), [ready, setReady] = useState(false), qc = useQueryClient();
  const reload = useCallback(async () => { try { const m = await get<Me>('auth/me'); setMe(m); return m; } catch { setMe(null); return null; } }, []);
  useEffect(() => { refresh().then((ok) => (ok ? reload() : null)).finally(() => setReady(true)); }, [reload]);
  const signedIn = async (t: string) => { qc.clear(); setToken(t); return reload(); };
  const signOut = async () => { await post('auth/logout').catch(() => {}); setToken(null); qc.clear(); setMe(null); };
  return <C.Provider value={{ me, ready, reload, signedIn, signOut, can: (p) => !!me?.company?.permissions.includes(p), has: (f) => !!me?.company?.features.includes(f) }}>{children}</C.Provider>;
}
