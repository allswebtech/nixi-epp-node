// A Next.js route handler (app/api/domains/check/route.ts). Node.js runtime: EPP needs node:tls.
// Certificate and key come as PEM text from environment variables, so no file is needed.
import { NixiEppClient, isNixiEppError } from 'nixi-epp';

export const runtime = 'nodejs';

function client(): NixiEppClient {
  return new NixiEppClient({
    environment: process.env.NIXI_ENV === 'production' ? 'production' : 'ote',
    clientId: process.env.NIXI_CLIENT_ID!,
    password: process.env.NIXI_PASSWORD!,
    certificate: process.env.NIXI_CERT_PEM!,
    privateKey: process.env.NIXI_KEY_PEM!,
  });
}

export async function GET(request: Request): Promise<Response> {
  const names = new URL(request.url).searchParams.getAll('name').slice(0, 20);
  if (!names.length) return Response.json({ error: 'add ?name=example.in' }, { status: 400 });
  try {
    const result = await client().withSession((c) => c.domain.check(names));
    return Response.json({ domains: result.domains });
  } catch (err) {
    if (isNixiEppError(err) && err.kind === 'validation') return Response.json({ error: err.message }, { status: 400 });
    if (isNixiEppError(err) && err.retryable) return Response.json({ error: 'the registry is busy, try again' }, { status: 503 });
    throw err;
  }
}
