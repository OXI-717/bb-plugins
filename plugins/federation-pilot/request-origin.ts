import type {RemoteConfig} from './configuration.ts';

/**
 * Direct requests follow `allowAgentReads` too; the BB page reads as before. Browsers send `Origin`
 * with POST and WebSocket requests, `Sec-Fetch-Site` or `Referer` with images. This applies the
 * setting to ordinary clients and is not authentication.
 */
export const allowsDirectRead = (c: RemoteConfig, headers: Headers) =>
  c.allowAgentReads || ['origin', 'sec-fetch-site', 'referer'].some(name => headers.has(name));
