// The same API from CommonJS.
//   node examples/commonjs.cjs example.in
const { NixiEppClient } = require('nixi-epp');

const client = new NixiEppClient({
  environment: process.env.NIXI_ENV || 'ote',
  clientId: process.env.NIXI_CLIENT_ID || 'example_in',
  password: process.env.NIXI_PASSWORD,
  certificate: process.env.NIXI_CERT || '/etc/nixi-epp/client.crt',
  privateKey: process.env.NIXI_KEY || '/etc/nixi-epp/client.key',
});

client
  .withSession((c) => c.domain.info(process.argv[2] || 'example.in'))
  .then((info) => console.log(info.name, info.statuses, info.date.exDate))
  .catch((err) => {
    console.error(err.kind, err.message);
    process.exitCode = 1;
  });
