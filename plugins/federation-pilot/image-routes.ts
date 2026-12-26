import type {BbPluginApi} from '@get-bb/plugin-sdk';
import {z} from 'zod';
import type {RemoteConfig} from './configuration.ts';
import {PrimaryCollisionError} from './ownership.ts';
import {allowsDirectRead} from './request-origin.ts';
import {ImageTransferError, isImagePath, validateImage} from './image-format.ts';

type Upstream = {status: number; contentType: string; bodyBase64: string};
type Dependencies = {
  selected(serverId: string): Promise<RemoteConfig>;
  exclusive(c: RemoteConfig, ids: string[]): Promise<void>;
  get(c: RemoteConfig, path: string): Promise<Upstream>;
};
const identity = {serverId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/), projectId: z.string().regex(/^proj_[a-z0-9]+$/)};
const contentQuery = z.object({...identity, path: z.string().refine(isImagePath)}).strict();

export function registerImageRoutes(bb: BbPluginApi, deps: Dependencies) {
  async function authorize(serverId: string, projectId: string, previous?: RemoteConfig) {
    const c = await deps.selected(serverId);
    if (c.projectId !== projectId || projectId === 'proj_personal') throw new ImageTransferError(403, 'Image is outside the configured remote project.');
    if (previous && JSON.stringify(c) !== JSON.stringify(previous)) throw new ImageTransferError(409, 'Remote configuration changed during image transfer.');
    if (!c.permissions.includes('read')) throw new ImageTransferError(403, 'Remote read scope is required.');
    await deps.exclusive(c, [projectId]);
    const current = await deps.selected(serverId);
    if (JSON.stringify(c) !== JSON.stringify(current)) throw new ImageTransferError(409, 'Remote configuration changed during image transfer.');
    return c;
  }
  function failure(e: unknown): Response {
    const primary = e instanceof PrimaryCollisionError;
    const status = primary ? 409 : e instanceof ImageTransferError ? e.status : 503;
    return Response.json({error: {code: primary ? 'federation_primary_owner' : 'federation_image_error', message: e instanceof Error ? e.message : 'Image transfer failed'}}, {
      status, headers: {'cache-control': 'no-store', ...(primary ? {'x-bb-federation-primary': e.id} : {})},
    });
  }
  bb.http.route('POST', '/image-upload', ctx =>
    ctx.json({error:{code:'federation_write_unavailable', message:'Remote attachment upload is disabled under this policy.'}}, 403));
  bb.http.route('GET', '/image-content', async ctx => {
    try {
      const url = new URL(ctx.req.url);
      if ([...url.searchParams.keys()].length !== 3) throw new ImageTransferError(400, 'Invalid image address.');
      const parsed = contentQuery.safeParse(Object.fromEntries(url.searchParams));
      if (!parsed.success) throw new ImageTransferError(400, 'Invalid image address.');
      const {serverId, projectId, path} = parsed.data;
      const c = await authorize(serverId, projectId);
      if (!allowsDirectRead(c, ctx.req.raw.headers)) throw new ImageTransferError(403, 'Agent reads are not enabled for this server.');
      const result = await deps.get(c, `/api/v1/projects/${projectId}/attachments/content?${new URLSearchParams({path})}`);
      await authorize(serverId, projectId, c);
      if (result.status !== 200) throw new ImageTransferError(result.status >= 400 && result.status < 600 ? result.status : 502, `Remote image returned HTTP ${result.status}.`);
      const bytes = Buffer.from(result.bodyBase64, 'base64');
      const mime = validateImage(bytes, result.contentType.split(';')[0].trim().toLowerCase());
      // Only inert raster media crosses this same-origin GET. Never forward
      // upstream headers, HTML, SVG, redirects, cookies or authorization.
      return new Response(bytes, {headers: {'content-type': mime, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'referrer-policy': 'no-referrer'}});
    } catch (e) { return failure(e); }
  });
}
