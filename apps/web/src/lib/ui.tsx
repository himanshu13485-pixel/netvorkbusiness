import { useMutation, useQuery, useQueryClient, type UseQueryOptions } from '@tanstack/react-query';
import { Check, CheckCheck, ChevronLeft, ChevronRight, Loader2, Search, X } from 'lucide-react';
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { Link } from 'react-router-dom';
import { get } from './api';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');
export const num = (n: any) => Number(n ?? 0).toLocaleString('en-IN');
export const money = (n: any, currency = 'INR') => new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 2 }).format(Number(n ?? 0));
export const date = (d: any) => (d ? new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
export const dateTime = (d: any) => (d ? new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '');
export const ago = (d: any) => { const s = (Date.now() - +new Date(d)) / 1000; if (s < 60) return 'now'; if (s < 3600) return `${Math.floor(s / 60)}m`; if (s < 86400) return `${Math.floor(s / 3600)}h`; if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`; return new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }); };
export const words = (s?: string | null) => { const t = String(s ?? '').replace(/[_.]/g, ' ').toLowerCase(); return t.charAt(0).toUpperCase() + t.slice(1); };
export const phoneText = (p?: string | null) => (p ? `+${p}` : '');

// ── data ──
export const useQ = <T = any,>(path: string | null, opts?: Partial<UseQueryOptions<T>>) => useQuery<T>({ queryKey: [path?.split(/[/?]/)[0], path], queryFn: () => get<T>(path!), enabled: !!path, ...opts });
export function useAct<A = void>(fn: (a: A) => Promise<any>, o: { done?: string | ((r: any, a: A) => string | void); refresh?: string[]; then?: (r: any, a: A) => void } = {}) {
  const qc = useQueryClient(), toast = useToast();
  return useMutation({
    mutationFn: fn,
    onSuccess: async (r, a) => { const m = typeof o.done === 'function' ? o.done(r, a) : o.done; if (m) toast(m); o.then?.(r, a); await Promise.all((o.refresh ?? []).map((k) => qc.invalidateQueries({ queryKey: [k] }))); },
    onError: (e: any) => toast(e.message, 'bad'),
  });
}

// ── toasts ──
const ToastCtx = createContext<(m: string, kind?: 'ok' | 'bad') => void>(() => {});
export const useToast = () => useContext(ToastCtx);
export function Toasts({ children }: { children: ReactNode }) {
  const [list, set] = useState<{ id: number; m: string; kind: string }[]>([]);
  const add = useCallback((m: string, kind = 'ok') => { const id = Date.now() + Math.random(); set((l) => [...l.slice(-2), { id, m, kind }]); setTimeout(() => set((l) => l.filter((x) => x.id !== id)), kind === 'bad' ? 7000 : 3500); }, []);
  return <ToastCtx.Provider value={add}>{children}<div className="fixed bottom-4 left-1/2 z-[70] flex w-[min(92vw,26rem)] -translate-x-1/2 flex-col gap-2" role="status" aria-live="polite">{list.map((t) => <div key={t.id} className={cx('flex items-start gap-3 rounded-md px-4 py-3 text-white shadow-lg', t.kind === 'bad' ? 'bg-bad' : 'bg-night')}><span className="flex-1">{t.m}</span><button aria-label="Dismiss" onClick={() => set((l) => l.filter((x) => x.id !== t.id))}><X size={16} /></button></div>)}</div></ToastCtx.Provider>;
}

// ── controls ──
type Kind = 'main' | 'plain' | 'quiet' | 'danger' | 'gold';
const kinds: Record<Kind, string> = { main: 'bg-plum text-white hover:bg-plumd', plain: 'border border-line bg-white text-ink hover:border-plum/50 hover:bg-plums/40', quiet: 'text-plum hover:bg-plums', danger: 'border border-bad/30 bg-white text-bad hover:bg-bads', gold: 'bg-gold text-night hover:bg-[#ffb91f]' };
const btn = (k: Kind, small?: boolean, extra?: string) => cx('inline-flex items-center justify-center gap-2 rounded-md font-medium whitespace-nowrap transition-colors disabled:opacity-50', small ? 'min-h-8 px-2.5 text-sm' : 'min-h-10 px-4', kinds[k], extra);
export function Button({ kind = 'main', small, busy, className, children, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: Kind; small?: boolean; busy?: boolean }) {
  return <button type="button" {...p} disabled={p.disabled || busy} className={btn(kind, small, className)}>{busy && <Loader2 size={16} className="animate-spin" />}{children}</button>;
}
export const LinkButton = ({ to, kind = 'main', small, className, children }: { to: string; kind?: Kind; small?: boolean; className?: string; children: ReactNode }) => <Link to={to} className={btn(kind, small, className)}>{children}</Link>;
export function Field({ label, hint, error, children, className }: { label: string; hint?: ReactNode; error?: string; children: (id: string) => ReactNode; className?: string }) {
  const id = useId();
  return <div className={cx('min-w-0', className)}><label htmlFor={id} className="mb-1 block font-medium">{label}</label>{children(id)}{error ? <p className="mt-1 text-sm text-bad">{error}</p> : hint && <p className="mt-1 text-sm text-mute">{hint}</p>}</div>;
}
export const Input = ({ label, hint, wrap, ...p }: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: ReactNode; wrap?: string }) => <Field label={label} hint={hint} className={wrap}>{(id) => <input id={id} {...p} className={cx('input', p.className)} />}</Field>;
export const Area = ({ label, hint, wrap, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string; hint?: ReactNode; wrap?: string }) => <Field label={label} hint={hint} className={wrap}>{(id) => <textarea id={id} rows={4} {...p} className={cx('input', p.className)} />}</Field>;
export const Select = ({ label, hint, wrap, options, blank, ...p }: SelectHTMLAttributes<HTMLSelectElement> & { label: string; hint?: ReactNode; wrap?: string; blank?: string; options: ([string, string] | string)[] }) => <Field label={label} hint={hint} className={wrap}>{(id) => <select id={id} {...p} className="input">{blank !== undefined && <option value="">{blank}</option>}{options.map((o) => { const [v, l] = Array.isArray(o) ? o : [o, words(o)]; return <option key={v} value={v}>{l}</option>; })}</select>}</Field>;
export function Check2({ label, hint, checked, onChange, disabled }: { label: ReactNode; hint?: ReactNode; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return <label className={cx('flex items-start gap-3', disabled && 'opacity-60')}><input type="checkbox" className="mt-1 size-4 shrink-0 accent-plum" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} /><span><span className="block">{label}</span>{hint && <span className="block text-sm text-mute">{hint}</span>}</span></label>;
}
export function SearchBox({ value, onChange, placeholder = 'Search' }: { value: string; onChange: (v: string) => void; placeholder?: string }) {
  const [v, set] = useState(value); const cb = useRef(onChange); cb.current = onChange;
  useEffect(() => { const t = setTimeout(() => cb.current(v), 300); return () => clearTimeout(t); }, [v]);
  return <div className="relative min-w-0 flex-1 sm:max-w-xs"><Search size={16} className="pointer-events-none absolute left-3 top-3 text-mute" /><input type="search" aria-label={placeholder} placeholder={placeholder} className="input pl-9" value={v} onChange={(e) => set(e.target.value)} /></div>;
}

// ── structure ──
export const Page = ({ title, about, actions, children, wide }: { title: ReactNode; about?: ReactNode; actions?: ReactNode; children: ReactNode; wide?: boolean }) => <div className={cx('mx-auto w-full px-4 py-6 sm:px-8', wide ? 'max-w-[1500px]' : 'max-w-6xl')}><div className="mb-6 flex flex-wrap items-end justify-between gap-3"><div className="min-w-0"><h1 className="text-2xl leading-tight sm:text-[28px]">{title}</h1>{about && <p className="mt-1 max-w-2xl text-mute">{about}</p>}</div>{actions && <div className="flex flex-wrap gap-2">{actions}</div>}</div>{children}</div>;
export const Section = ({ title, about, actions, children, className }: { title?: ReactNode; about?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) => <section className={cx('panel p-5', className)}>{(title || actions) && <div className="mb-4 flex flex-wrap items-start justify-between gap-3"><div>{title && <h2 className="text-lg">{title}</h2>}{about && <p className="max-w-2xl text-sm text-mute">{about}</p>}</div>{actions}</div>}{children}</section>;
export const Spin = ({ className }: { className?: string }) => <div className={cx('flex justify-center p-10 text-mute', className)}><Loader2 className="animate-spin" aria-label="Loading" /></div>;
export const Empty = ({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) => <div className="mx-auto max-w-md px-6 py-14 text-center"><h3 className="text-lg">{title}</h3>{children && <p className="mt-1 text-mute">{children}</p>}{action && <div className="mt-4 flex justify-center">{action}</div>}</div>;
export const Problem = ({ error, retry }: { error: any; retry?: () => void }) => <div className="panel mx-auto max-w-lg p-6 text-center"><p>{error?.message ?? 'This could not be loaded.'}</p>{retry && <Button kind="plain" small className="mt-3" onClick={retry}>Try again</Button>}</div>;
/** Shows loading and error states once, so pages only describe the result. */
export function Load<T>({ q, children }: { q: { data?: T; error: any; isLoading: boolean; refetch: () => any }; children: (d: T) => ReactNode }) { if (q.data !== undefined) return <>{children(q.data)}</>; if (q.error) return <Problem error={q.error} retry={() => q.refetch()} />; return <Spin />; }

const tones: Record<string, string> = { ok: 'bg-oks text-ok', bad: 'bg-bads text-bad', warn: 'bg-golds text-goldd', plum: 'bg-plums text-plumd', off: 'bg-paper text-mute' };
const map: Record<string, string> = { APPROVED: 'ok', ACTIVE: 'ok', CONNECTED: 'ok', COMPLETED: 'ok', PAID: 'ok', DELIVERED: 'ok', READ: 'ok', OPTED_IN: 'ok', DONE: 'ok', RESOLVED: 'ok', GREEN: 'ok', REJECTED: 'bad', FAILED: 'bad', DISABLED: 'bad', EXPIRED: 'bad', SUSPENDED: 'bad', RESTRICTED: 'bad', TOKEN_INVALID: 'bad', PAYMENT_ISSUE: 'bad', OPTED_OUT: 'bad', RED: 'bad', DISCONNECTED: 'bad', PAUSED: 'warn', PENDING: 'warn', PAST_DUE: 'warn', TRIALING: 'warn', WAITING: 'warn', RETRYING: 'warn', YELLOW: 'warn', HIGH: 'warn', RUNNING: 'plum', SCHEDULED: 'plum', OPEN: 'plum', SENT: 'plum', CREATED: 'off' };
export const Badge = ({ s, children, tone }: { s?: string | null; children?: ReactNode; tone?: keyof typeof tones }) => <span className={cx('inline-flex items-center gap-1 rounded px-2 py-0.5 text-sm font-medium whitespace-nowrap', tones[tone ?? map[s ?? ''] ?? 'off'])}>{children ?? words(s)}</span>;

export function Table<T extends { id: string }>({ cols, rows, onRow, empty }: { cols: { h: string; c: (r: T) => ReactNode; right?: boolean; hide?: boolean }[]; rows: T[]; onRow?: (r: T) => void; empty?: ReactNode }) {
  if (!rows.length) return <div className="panel">{empty ?? <Empty title="Nothing here yet" />}</div>;
  return <div className="panel overflow-x-auto"><table className="w-full border-collapse"><thead><tr className="border-b border-line">{cols.map((c) => <th key={c.h} scope="col" className={cx('th', c.right && 'text-right', c.hide && 'hidden md:table-cell')}>{c.h}</th>)}</tr></thead><tbody>{rows.map((r) => <tr key={r.id} onClick={onRow && ((e) => { if (!(e.target as HTMLElement).closest('a,button,input,label')) onRow(r); })} className={cx('border-b border-line last:border-0', onRow && 'cursor-pointer hover:bg-plums/30')}>{cols.map((c) => <td key={c.h} className={cx('td', c.right && 'text-right tabular-nums', c.hide && 'hidden md:table-cell')}>{c.c(r)}</td>)}</tr>)}</tbody></table></div>;
}
export const Pager = ({ page, total, size = 25, onPage }: { page: number; total: number; size?: number; onPage: (p: number) => void }) => total <= size ? null : <div className="mt-3 flex items-center justify-end gap-2 text-mute"><span className="tabular-nums">{num((page - 1) * size + 1)} to {num(Math.min(page * size, total))} of {num(total)}</span><Button kind="plain" small aria-label="Previous page" disabled={page === 1} onClick={() => onPage(page - 1)}><ChevronLeft size={16} /></Button><Button kind="plain" small aria-label="Next page" disabled={page * size >= total} onClick={() => onPage(page + 1)}><ChevronRight size={16} /></Button></div>;
export const Tabs = ({ tabs, value, onChange }: { tabs: ([string, string] | string)[]; value: string; onChange: (v: string) => void }) => <div role="tablist" className="mb-5 flex gap-1 overflow-x-auto border-b border-line">{tabs.map((t) => { const [v, l] = Array.isArray(t) ? t : [t, t]; return <button key={v} role="tab" aria-selected={v === value} onClick={() => onChange(v)} className={cx('-mb-px border-b-[3px] px-3 py-2 font-medium whitespace-nowrap', v === value ? 'border-gold text-ink' : 'border-transparent text-mute hover:text-ink')}>{l}</button>; })}</div>;

export function Modal({ title, onClose, children, wide, footer }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean; footer?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null), close = useRef(onClose); close.current = onClose;
  useEffect(() => { const d = ref.current!; if (!d.open) d.showModal(); return () => d.close(); }, []);
  return <dialog ref={ref} aria-label={title} onCancel={(e) => { e.preventDefault(); close.current(); }} onMouseDown={(e) => { if (e.target === ref.current) close.current(); }} className={cx('m-auto max-h-[90dvh] w-[calc(100vw-2rem)] overflow-hidden rounded-lg bg-white p-0 text-ink shadow-2xl backdrop:bg-night/50', wide ? 'max-w-3xl' : 'max-w-lg')}><div className="flex max-h-[90dvh] flex-col"><div className="flex items-center justify-between border-b border-line px-5 py-3"><h2 className="text-lg">{title}</h2><button aria-label="Close" className="rounded p-1.5 hover:bg-paper" onClick={onClose}><X size={18} /></button></div><div className="overflow-y-auto p-5">{children}</div>{footer && <div className="flex flex-wrap justify-end gap-2 border-t border-line px-5 py-3">{footer}</div>}</div></dialog>;
}
export function useConfirm() {
  const [s, set] = useState<{ title: string; body: ReactNode; yes: string; go: () => Promise<any> | void } | null>(null), [busy, setBusy] = useState(false), toast = useToast();
  const el = s && <Modal title={s.title} onClose={() => set(null)} footer={<><Button kind="plain" onClick={() => set(null)}>Keep it</Button><Button kind="danger" busy={busy} onClick={async () => { setBusy(true); try { await s.go(); set(null); } catch (e: any) { toast(e.message, 'bad'); } setBusy(false); }}>{s.yes}</Button></>}>{s.body}</Modal>;
  return [el, set] as const;
}
export function CopyBox({ value, label }: { value: string; label?: string }) { const toast = useToast(); return <div>{label && <div className="mb-1 font-medium">{label}</div>}<div className="flex items-center gap-2 rounded-md border border-line bg-paper p-1.5 pl-3"><code className="min-w-0 flex-1 overflow-x-auto text-sm whitespace-nowrap">{value}</code><Button kind="plain" small onClick={() => navigator.clipboard.writeText(value).then(() => toast('Copied'), () => toast('Select the text and copy it', 'bad'))}>Copy</Button></div></div>; }

/** Signature element: how far a message got, each stage nested in the one before. */
export function Rail({ stats, total, tall }: { stats: { sent: number; delivered: number; read: number; replied: number }; total: number; tall?: boolean }) {
  const steps = [['Sent', stats.sent, '#d9c8e6'], ['Delivered', stats.delivered, '#a878c8'], ['Read', stats.read, '#6a2c91'], ['Replied', stats.replied, '#f5a800']] as const, max = Math.max(total, 1);
  if (!tall) return <div className="relative h-2.5 w-full min-w-28 overflow-hidden rounded-full bg-paper" role="img" aria-label={steps.map(([l, v]) => `${l} ${v}`).join(', ')}>{steps.map(([l, v, c]) => <div key={l} className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${(v / max) * 100}%`, background: c }} />)}</div>;
  return <div className="grid gap-2.5">{steps.map(([l, v, c]) => <div key={l} className="grid grid-cols-[5.5rem_1fr_7rem] items-center gap-3"><span className="font-medium">{l}</span><div className="h-7 rounded bg-paper"><div className="h-full rounded transition-[width] duration-500" style={{ width: `${(v / max) * 100}%`, minWidth: v ? 4 : 0, background: c }} /></div><span className="text-right tabular-nums"><b>{num(v)}</b> <span className="text-mute">{Math.round((v / max) * 100)}%</span></span></div>)}</div>;
}
export const Ticks = ({ s }: { s: string }) => s === 'READ' ? <CheckCheck size={15} className="text-plum" aria-label="Read" /> : s === 'DELIVERED' ? <CheckCheck size={15} className="text-mute" aria-label="Delivered" /> : s === 'SENT' ? <Check size={15} className="text-mute" aria-label="Sent" /> : s === 'FAILED' ? <X size={15} className="text-bad" aria-label="Failed" /> : <Loader2 size={13} className="animate-spin text-mute" aria-label="Sending" />;

/** WhatsApp text formatting, rendered as React nodes so customer text can never become HTML. */
export function Wa({ text }: { text: string }) {
  const out: ReactNode[] = []; const re = /(https?:\/\/[^\s]+)|(?<![\p{L}\p{N}*])\*(\S(?:[^*\n]*\S)?)\*(?![\p{L}\p{N}*])|(?<![\p{L}\p{N}_])_(\S(?:[^_\n]*\S)?)_(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}~])~(\S(?:[^~\n]*\S)?)~(?![\p{L}\p{N}~])/gu; let last = 0, m: RegExpExecArray | null;
  while ((m = re.exec(text))) { out.push(text.slice(last, m.index)); const k = m.index; out.push(m[1] ? <a key={k} href={m[1]} target="_blank" rel="noopener noreferrer" className="text-plum underline">{m[1]}</a> : m[2] ? <b key={k}>{m[2]}</b> : m[3] ? <i key={k}>{m[3]}</i> : <s key={k}>{m[4]}</s>); last = re.lastIndex; }
  out.push(text.slice(last)); return <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{out}</span>;
}
/** Phone-style preview of a template. */
export function TemplatePreview({ components, values = {}, headerUrl, category }: { components: any[]; values?: Record<string, string>; headerUrl?: string | null; category?: string }) {
  const find = (t: string) => components?.find((c) => c.type?.toUpperCase() === t), fill = (scope: string, s = '') => s.replace(/\{\{\s*(\w+)\s*\}\}/g, (x, k) => values[`${scope}.${k}`] || x);
  const h = find('HEADER'), b = find('BODY'), f = find('FOOTER'), btns = find('BUTTONS')?.buttons ?? [], fmt = h?.format?.toUpperCase();
  return <div className="rounded-lg bg-[#e9e1ef] p-4"><div className="max-w-xs rounded-lg rounded-tl-none bg-white shadow-sm"><div className="p-3">
    {fmt === 'TEXT' && <div className="mb-1 font-semibold">{fill('header', h.text)}</div>}
    {['IMAGE', 'VIDEO', 'DOCUMENT'].includes(fmt) && (headerUrl && fmt === 'IMAGE' ? <img src={headerUrl} alt="" className="mb-2 max-h-44 w-full rounded object-cover" /> : <div className="mb-2 grid h-28 place-items-center rounded bg-paper text-mute">{words(fmt)}</div>)}
    {category === 'AUTHENTICATION' ? <Wa text={'*123456* is your verification code. For your security, do not share this code.'} /> : <Wa text={fill('body', b?.text) || 'Your message appears here'} />}
    {(f?.text || f?.code_expiration_minutes) && <div className="mt-1 text-sm text-mute">{f.text ?? `This code expires in ${f.code_expiration_minutes} minutes.`}</div>}
  </div>{btns.map((x: any, i: number) => <div key={i} className="border-t border-line py-2 text-center font-medium text-plum">{x.text ?? (x.type === 'OTP' || x.type === 'COPY_CODE' ? 'Copy code' : words(x.type))}</div>)}</div></div>;
}
export function FilePick({ label, accept, onFile, busy }: { label: string; accept?: string; onFile: (f: File) => void; busy?: boolean }) { const r = useRef<HTMLInputElement>(null); return <><input ref={r} type="file" hidden accept={accept} onChange={(e) => { const f = e.target.files?.[0]; if (f) onFile(f); e.target.value = ''; }} /><Button kind="plain" busy={busy} onClick={() => r.current?.click()}>{label}</Button></>; }
