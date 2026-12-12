// Preload for the tests of the OT&E suite's production guard: every socket connection throws, so
// a guard that failed could never reach a real registry.
const net = require('node:net');

net.Socket.prototype.connect = function blocked() {
  throw new Error('NETWORK BLOCKED by the test preload');
};
