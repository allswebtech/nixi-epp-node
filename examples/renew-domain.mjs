// Renew for one year. The current expiry day comes from info(); a repeated run with an old
// day is refused by the registry, so the domain is never renewed twice by mistake.
//   node examples/renew-domain.mjs example.in
import { NixiEppClient } from 'nixi-epp';

import { options } from './options.mjs';

const name = process.argv[2] ?? 'example.in';
const client = new NixiEppClient(options);

const renewed = await client.withSession(async (c) => {
  const info = await c.domain.info(name);
  return c.domain.renew(name, info.date.exDate, 1);
});
console.log(`${renewed.name} now expires on ${renewed.date.exDate}`);
