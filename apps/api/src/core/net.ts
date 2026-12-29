import { lookup as dnsLookup } from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { config } from './config';

// Company-supplied URLs (webhooks, chatbot HTTP steps) must not reach our own network.
const blocked = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const)
  blocked.addSubnet(net, bits, 'ipv4');

export function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) return blocked.check(ip, 'ipv4');
  // Only globally routable IPv6 (2000::/3) is allowed, minus tunnels that embed IPv4.
  const v = ip.toLowerCase();
  return !/^[23][0-9a-f]{3}:/.test(v) || v.startsWith('2002:') || /^2001:0?:|^2001:0000:|^2001:db8:/.test(v);
}

export class UnsafeUrlError extends Error {}

export function assertPublicUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new UnsafeUrlError('Invalid URL'); }
  if (config.ALLOW_PRIVATE_URLS) return u;
  if (u.protocol !== 'https:') throw new UnsafeUrlError('URL must use https');
  if (u.username || u.password) throw new UnsafeUrlError('URL must not contain credentials');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isPrivateIp(host)) throw new UnsafeUrlError('URL points to a private address');
  return u;
}

/** HTTP call to a company-supplied URL: checks the resolved address, no redirects, size and time limits. */
export function safeRequest(raw: string, opts: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number; maxBytes?: number } = {}) {
  const u = assertPublicUrl(raw);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = mod.request(u, {
      method: opts.method ?? 'POST',
      headers: { 'user-agent': 'NetvorkBusiness/1.0', ...opts.headers },
      // Validating inside lookup closes the DNS-rebinding gap between check and connect.
      lookup: (host, o: any, cb: any) => dnsLookup(host, { ...o, all: true }, (err, list: any) => {
        if (err) return cb(err);
        const ok = config.ALLOW_PRIVATE_URLS ? list : list.filter((a: any) => !isPrivateIp(a.address));
        if (!ok.length) return cb(new UnsafeUrlError('URL resolves to a private address'));
        return o?.all ? cb(null, ok) : cb(null, ok[0].address, ok[0].family);
      }),
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > (opts.maxBytes ?? 256_000)) req.destroy(new Error('Response too large'));
        else chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new Error('Request timed out')), opts.timeoutMs ?? 10_000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(opts.body);
  });
}
