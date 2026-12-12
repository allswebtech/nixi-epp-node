// Check the certificate and key offline, before the first connection:
//   node examples/check-credentials.mjs
import { checkCredentials } from 'nixi-epp';

import { options } from './options.mjs';

const report = checkCredentials(options);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.problems.length ? 1 : 0;
