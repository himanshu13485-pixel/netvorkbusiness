import { z } from 'zod';

export type Component = Record<string, any> & { type: string };
export interface TemplateLike { components: unknown; category: string; parameterFormat: string }
const VAR = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
export const varsIn = (s: string) => [...new Set([...String(s ?? '').matchAll(VAR)].map((m) => m[1]))];
const part = (c: Component[], t: string) => c.find((x) => x.type?.toUpperCase() === t);
export const comps = (t: { components: unknown }) => (Array.isArray(t.components) ? (t.components as Component[]) : []);

/** Values a template needs when sent. Keys: header.X, body.X, button.N, header.media */
export function templateParams(t: TemplateLike): { key: string; label: string; example?: string; media?: string }[] {
  const c = comps(t), out: { key: string; label: string; example?: string; media?: string }[] = [];
  if (t.category === 'AUTHENTICATION') return [{ key: 'body.1', label: 'Verification code' }];
  const h = part(c, 'HEADER'), b = part(c, 'BODY'), btns: any[] = part(c, 'BUTTONS')?.buttons ?? [];
  const named = (comp: any, k: string, n: string) => comp?.example?.[`${k}_named_params`]?.find((p: any) => p.param_name === n)?.example;
  if (h?.format?.toUpperCase() === 'TEXT') varsIn(h.text).forEach((v, i) => out.push({ key: `header.${v}`, label: `Header {{${v}}}`, example: named(h, 'header_text', v) ?? h.example?.header_text?.[i] }));
  else if (h && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(h.format?.toUpperCase())) out.push({ key: 'header.media', label: `Header ${h.format.toLowerCase()}`, media: h.format.toLowerCase() });
  varsIn(b?.text ?? '').forEach((v, i) => out.push({ key: `body.${v}`, label: `Body {{${v}}}`, example: named(b, 'body_text', v) ?? b?.example?.body_text?.[0]?.[i] }));
  btns.forEach((x, i) => {
    if (x.type === 'URL' && varsIn(x.url).length) out.push({ key: `button.${i}`, label: `Link ending for "${x.text}"`, example: [].concat(x.example ?? [])[0] });
    if (x.type === 'COPY_CODE') out.push({ key: `button.${i}`, label: 'Coupon code', example: [].concat(x.example ?? [])[0] });
  });
  return out;
}

/** Builds the `components` array for the send request. Throws when a value is missing. */
export function buildSend(t: TemplateLike, values: Record<string, string>, mediaId?: string, mediaName?: string) {
  const need = (k: string) => {
    // Meta rejects new lines, tabs and long runs of spaces inside variables.
    const v = String(values[k] ?? '').replace(/[\n\t\r]+/g, ' ').replace(/ {4,}/g, '   ').trim();
    if (!v) throw new Error(`Missing value for ${k}`);
    return v;
  };
  if (t.category === 'AUTHENTICATION') {
    const code = need('body.1');
    return [{ type: 'body', parameters: [{ type: 'text', text: code }] }, { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }];
  }
  const out: any[] = [], c = comps(t), named = t.parameterFormat === 'NAMED';
  const texts = (scope: string, src: string) => varsIn(src).sort((a, b) => (named ? 0 : Number(a) - Number(b))).map((v) => ({ type: 'text', ...(named ? { parameter_name: v } : {}), text: need(`${scope}.${v}`) }));
  const h = part(c, 'HEADER'), b = part(c, 'BODY');
  const fmt = h?.format?.toLowerCase();
  if (fmt === 'text' && varsIn(h!.text).length) out.push({ type: 'header', parameters: texts('header', h!.text) });
  if (['image', 'video', 'document'].includes(fmt)) {
    if (!mediaId) throw new Error(`This template needs a header ${fmt}`);
    out.push({ type: 'header', parameters: [{ type: fmt, [fmt]: { id: mediaId, ...(fmt === 'document' && mediaName ? { filename: mediaName } : {}) } }] });
  }
  if (b && varsIn(b.text).length) out.push({ type: 'body', parameters: texts('body', b.text) });
  ((part(c, 'BUTTONS')?.buttons ?? []) as any[]).forEach((x, i) => {
    if (x.type === 'URL' && varsIn(x.url).length) out.push({ type: 'button', sub_type: 'url', index: String(i), parameters: [{ type: 'text', text: encodeURI(need(`button.${i}`)) }] });
    if (x.type === 'COPY_CODE') out.push({ type: 'button', sub_type: 'copy_code', index: String(i), parameters: [{ type: 'coupon_code', coupon_code: need(`button.${i}`) }] });
  });
  return out;
}

/** Text shown in the inbox for a sent template. */
export function renderTemplate(t: TemplateLike, values: Record<string, string>) {
  if (t.category === 'AUTHENTICATION') return 'Verification code sent'; // never store the code
  const c = comps(t), fill = (scope: string, s: string) => s.replace(VAR, (_, v) => values[`${scope}.${v}`] ?? `{{${v}}}`);
  const h = part(c, 'HEADER'), b = part(c, 'BODY'), f = part(c, 'FOOTER');
  return [h?.format?.toUpperCase() === 'TEXT' ? fill('header', h.text) : '', fill('body', b?.text ?? ''), f?.text ?? ''].filter(Boolean).join('\n\n');
}

// ── Validation before submitting to Meta (limits from Meta's template component reference) ──
const button = z.discriminatedUnion('type', [
  z.object({ type: z.literal('QUICK_REPLY'), text: z.string().trim().min(1).max(40) }),
  z.object({ type: z.literal('URL'), text: z.string().trim().min(1).max(40), url: z.string().url().max(2000), example: z.array(z.string()).optional() }),
  z.object({ type: z.literal('PHONE_NUMBER'), text: z.string().trim().min(1).max(40), phone_number: z.string().regex(/^\+?\d{6,20}$/, 'Enter the number with country code') }),
  z.object({ type: z.literal('COPY_CODE'), example: z.string().trim().min(1).max(20) }),
]);
export const templateDto = z.object({
  accountId: z.string(),
  name: z.string().trim().regex(/^[a-z0-9_]{1,512}$/, 'Use only lowercase letters, numbers and underscores'),
  language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2,3})?$/),
  category: z.enum(['MARKETING', 'UTILITY', 'AUTHENTICATION']),
  header: z.object({ format: z.enum(['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT']), text: z.string().max(60).optional(), mediaId: z.string().optional() }).nullish(),
  body: z.string().max(1024).default(''),
  footer: z.string().max(60).nullish(),
  buttons: z.array(button).max(10).default([]),
  examples: z.record(z.string(), z.string().trim().max(500)).default({}),
  codeExpiryMinutes: z.number().int().min(1).max(90).optional(),
}).superRefine((t, ctx) => {
  const bad = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (t.category === 'AUTHENTICATION') return;
  if (!t.body.trim()) bad('body', 'Write the message body');
  const vars = varsIn(t.body), head = t.header?.format === 'TEXT' ? varsIn(t.header.text ?? '') : [];
  const numeric = [...vars, ...head].every((v) => /^\d+$/.test(v));
  if (![...vars, ...head].every((v) => /^\d+$/.test(v)) && ![...vars, ...head].every((v) => /^[a-z][a-z0-9_]*$/.test(v))) bad('body', 'Use either {{1}}, {{2}} or named variables like {{first_name}}, not both');
  if (numeric && vars.map(Number).sort((a, b) => a - b).some((v, i) => v !== i + 1)) bad('body', 'Number variables in order starting at {{1}}');
  if (/^\s*\{\{/.test(t.body) || /\}\}\s*$/.test(t.body)) bad('body', 'The body cannot start or end with a variable');
  if (head.length > 1) bad('header', 'A header can use one variable');
  if (t.header?.format === 'TEXT' && !t.header.text?.trim()) bad('header', 'Write the header text or remove the header');
  if (t.header && t.header.format !== 'TEXT' && !t.header.mediaId) bad('header', 'Upload a sample file for the header');
  for (const v of vars) if (!t.examples[`body.${v}`]) bad('examples', `Add an example for {{${v}}}`);
  for (const v of head) if (!t.examples[`header.${v}`]) bad('examples', `Add an example for the header {{${v}}}`);
  const n = (k: string) => t.buttons.filter((b) => b.type === k).length;
  if (n('URL') > 2) bad('buttons', 'Use at most 2 link buttons');
  if (n('PHONE_NUMBER') > 1) bad('buttons', 'Use at most 1 call button');
  if (n('COPY_CODE') > 1) bad('buttons', 'Use at most 1 coupon button');
  const kinds = t.buttons.map((b) => b.type === 'QUICK_REPLY');
  if (kinds.filter((k, i) => i > 0 && k !== kinds[i - 1]).length > 1) bad('buttons', 'Keep quick replies together, before or after the other buttons');
  t.buttons.forEach((b) => { if (b.type === 'URL') { const v = varsIn(b.url); if (v.length > 1 || (v.length && !/\}\}$/.test(b.url))) bad('buttons', 'A link can have one variable, at the very end'); if (v.length && !b.example?.[0]) bad('buttons', 'Add an example link ending'); } });
});
export type TemplateInput = z.infer<typeof templateDto>;

export function toComponents(t: TemplateInput, headerHandle?: string): { components: Component[]; parameterFormat: 'NAMED' | 'POSITIONAL' } {
  if (t.category === 'AUTHENTICATION') return {
    parameterFormat: 'POSITIONAL',
    components: [{ type: 'BODY', add_security_recommendation: true }, ...(t.codeExpiryMinutes ? [{ type: 'FOOTER', code_expiration_minutes: t.codeExpiryMinutes }] : []), { type: 'BUTTONS', buttons: [{ type: 'OTP', otp_type: 'COPY_CODE' }] }],
  };
  const head = t.header?.format === 'TEXT' ? varsIn(t.header.text!) : [], body = varsIn(t.body);
  const named = [...head, ...body].some((v) => !/^\d+$/.test(v));
  const ex = (scope: 'header' | 'body', vars: string[]) => {
    if (!vars.length) return {};
    const vals = [...vars].sort((a, b) => (named ? 0 : Number(a) - Number(b))).map((v) => ({ param_name: v, example: t.examples[`${scope}.${v}`] }));
    if (named) return { example: { [`${scope}_text_named_params`]: vals } };
    return { example: scope === 'body' ? { body_text: [vals.map((v) => v.example)] } : { header_text: vals.map((v) => v.example) } };
  };
  return {
    parameterFormat: named ? 'NAMED' : 'POSITIONAL',
    components: [
      ...(t.header ? [t.header.format === 'TEXT' ? { type: 'HEADER', format: 'TEXT', text: t.header.text, ...ex('header', head) } : { type: 'HEADER', format: t.header.format, ...(headerHandle ? { example: { header_handle: [headerHandle] } } : {}) }] : []),
      { type: 'BODY', text: t.body, ...ex('body', body) },
      ...(t.footer ? [{ type: 'FOOTER', text: t.footer }] : []),
      ...(t.buttons.length ? [{ type: 'BUTTONS', buttons: t.buttons.map((b) => (b.type === 'URL' && !varsIn(b.url).length ? { type: b.type, text: b.text, url: b.url } : b)) }] : []),
    ],
  };
}
