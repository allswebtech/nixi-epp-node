import * as build from './build.js';
import { invalid } from './errors.js';
import { NS } from './namespaces.js';
import { dayOf, resData, transferData } from './parse.js';
import { meta, type Runner } from './runner.js';
import type { PollAckResult, PollResult } from './types.js';

export class PollCommands {
  readonly #r: Runner;

  constructor(runner: Runner) {
    this.#r = runner;
  }

  /** The oldest message in the registry's queue (count 0 and id null when it is empty). Call `ack(id)` after handling it. */
  async request(): Promise<PollResult> {
    return this.#r.exclusive(async () => {
      const res = await this.#r.send('poll:req', (id) => build.poll('req', null, id));
      const q = res.msgQ;
      const trn = resData(res, NS.domain, 'trnData');
      const empty = res.code === 1300 || !q;
      return {
        ...meta(res),
        count: empty ? 0 : q.count,
        id: empty ? null : q.id,
        qDate: empty ? null : q.qDate,
        date: { qDate: empty ? null : dayOf(q.qDate) },
        text: empty ? null : q.message,
        transfer: trn ? transferData(trn) : null,
      };
    });
  }

  /** Remove a message from the queue. */
  async ack(id: string): Promise<PollAckResult> {
    if (typeof id !== 'string' || !/^[\x21-\x7E]{1,64}$/.test(id)) throw invalid('the message id must be the id poll.request() returned');
    return this.#r.exclusive(async () => {
      const res = await this.#r.send('poll:ack', (t) => build.poll('ack', id, t));
      return { ...meta(res), count: res.msgQ?.count ?? 0, id: res.msgQ?.id ?? null };
    });
  }
}
