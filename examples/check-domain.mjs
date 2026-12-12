// Is a name free, and what does it cost?
//   node examples/check-domain.mjs example.in example.co.in
import { NixiEppClient } from 'nixi-epp';

import { options } from './options.mjs';

const names = process.argv.slice(2);
if (!names.length) names.push('example.in');

const client = new NixiEppClient(options);
const result = await client.withSession(async (c) => {
  const fee = c.extensions.includes('urn:ietf:params:xml:ns:fee-0.7') ? { fee: { command: 'create', years: 1 } } : {};
  return c.domain.check(names, fee);
});
for (const d of result.domains) {
  console.log(`${d.name}: ${d.available ? 'available' : `taken (${d.reason ?? 'no reason given'})`}${d.fee ? `, ${d.fee.total} ${d.fee.currency}` : ''}`);
}
