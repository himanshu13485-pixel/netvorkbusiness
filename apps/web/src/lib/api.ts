import { io, Socket } from 'socket.io-client';

export class ApiError extends Error { constructor(message: string, readonly status: number, readonly code?: string) { super(message); } }

let token: string | null = null;
let refreshing: Promise<boolean> | null = null;
let socket: Socket | null = null;
const IMP = 'nvb_view_as';
const imp = () => { try { return sessionStorage.getItem(IMP); } catch { return null; } };

export function setToken(t: string | null) { token = t; if (socket) { socket.disconnect(); socket = null; } }
/** Opens a customer's account in this tab only. The staff member's own sign-in stays in the cookie. */
export function viewAs(t: string) { sessionStorage.setItem(IMP, t); location.href = '/app'; }
export function stopViewing() { sessionStorage.removeItem(IMP); location.href = '/admin/companies'; }

export function refresh(): Promise<boolean> {
  const as = imp();
  if (as && token !== as) { token = as; return Promise.resolve(true); }
  if (as) { sessionStorage.removeItem(IMP); location.href = '/admin/companies'; return Promise.resolve(false); }
  refreshing ??= fetch('/api/auth/refresh', { method: 'POST' }).then(async (r) => { if (!r.ok) { token = null; return false; } token = (await r.json()).accessToken; return true; }).catch(() => false).finally(() => { refreshing = null; });
  return refreshing;
}

export async function api<T = any>(method: string, path: string, body?: unknown, retry = true): Promise<T> {
  const form = body instanceof FormData;
  let r: Response;
  try {
    r = await fetch(`/api/${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body && !form ? { 'content-type': 'application/json' } : {}) }, body: body ? (form ? body : JSON.stringify(body)) : undefined });
  } catch { throw new ApiError('Cannot reach the server. Check your connection and try again.', 0); }
  if (r.status === 401 && retry && !/^auth\/(login|2fa|signup|refresh|reset|accept)/.test(path) && (await refresh())) return api(method, path, body, false);
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new ApiError(data?.message ?? (r.status >= 502 ? 'The server is not responding. Try again in a moment.' : 'Something went wrong'), r.status, data?.code);
  return data;
}
export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b?: unknown) => api<T>('POST', p, b ?? {});
export const patch = <T = any>(p: string, b?: unknown) => api<T>('PATCH', p, b ?? {});
export const del = <T = any>(p: string) => api<T>('DELETE', p);
export const qs = (o: Record<string, any>) => { const s = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])).toString(); return s ? `?${s}` : ''; };
export async function upload(file: File) { const f = new FormData(); f.set('file', file); return post<{ id: string; kind: string; name: string; url: string; mime: string }>('media', f); }
export async function download(path: string, name: string) {
  const go = () => fetch(`/api/${path}`, { headers: { authorization: `Bearer ${token}` } });
  let r = await go(); if (r.status === 401 && (await refresh())) r = await go();
  if (!r.ok) throw new ApiError('The download failed', r.status);
  const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
export function live() { socket ??= io({ path: '/ws', auth: (cb) => cb({ token }), transports: ['websocket'] }).on('connect_error', async (e) => { if (e.message === 'unauthorized' && (await refresh())) setTimeout(() => socket?.connect(), 1000); }); return socket; }
