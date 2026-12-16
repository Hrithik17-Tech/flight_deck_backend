import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';

/**
 * The visitor's address. Behind Render, requests pass Cloudflare and then a varying number of Render
 * proxies, so counting proxy hops is unreliable. Cloudflare always writes the real visitor address
 * into CF-Connecting-IP (it overwrites any value a caller sends), so on Render the API reads that
 * header (CLIENT_IP_HEADER=cf-connecting-ip). Only set CLIENT_IP_HEADER where a trusted proxy always
 * overwrites the header; anywhere else a caller could fake it. Without it, the proxy-hop count decides.
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** The visitor's address, set on every request before any limit or handler runs. */
    clientIp: string;
  }
}

export function clientIpOf(req: Pick<FastifyRequest, 'headers' | 'ip'>, header?: string): string {
  if (!header) return req.ip;
  const raw = req.headers[header];
  const value = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  return isIP(value) ? value : req.ip;
}
