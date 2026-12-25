// Grounded support. Facts come only from the tools below, which are scoped to the caller.
// An LLM (optional) may phrase the answer; it is discarded if it states a status that is not true.
import { notFound } from '../errors.js';
import { STATUSES } from './orders.js';

const minutes = (from, to = new Date()) => Math.max(0, Math.round((to - from) / 60000));

const REASONS = {
  NOT_DELAYED: 'It is within the expected time.',
  PAYMENT_PENDING: 'We have not received a successful payment, so the restaurant cannot accept it.',
  RESTAURANT_NOT_ACCEPTED: 'The restaurant has not accepted it yet.',
  KITCHEN_SLOW: 'The kitchen is taking longer than usual to prepare it.',
  NO_RIDER_AVAILABLE: 'It is ready, but no rider has accepted it yet.',
  RIDER_SLOW_TO_PICKUP: 'A rider is assigned but has not picked it up yet.',
  RIDER_SIGNAL_LOST: 'We have not had a location update from the rider recently.',
  SLOW_IN_TRANSIT: 'The trip to you is taking longer than expected.',
};

/** Rule-based, from timestamps. The same inputs always give the same label. */
export function classifyDelay(o, riderOnline, now = new Date()) {
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return 'NOT_DELAYED';
  const over = (since, limit) => since && minutes(since, now) >= limit;
  if (o.status === 'PLACED') {
    if (o.payment_status === 'PENDING') return over(o.created_at, 5) ? 'PAYMENT_PENDING' : 'NOT_DELAYED';
    return over(o.paid_at, 5) ? 'RESTAURANT_NOT_ACCEPTED' : 'NOT_DELAYED';
  }
  if (o.status === 'ACCEPTED') return over(o.accepted_at, 20) ? 'KITCHEN_SLOW' : 'NOT_DELAYED';
  if (o.rider_id && !riderOnline) return 'RIDER_SIGNAL_LOST';
  if (o.status === 'READY') {
    if (!o.rider_id) return over(o.ready_at, 3) ? 'NO_RIDER_AVAILABLE' : 'NOT_DELAYED';
    return over(o.assigned_at, 10) ? 'RIDER_SLOW_TO_PICKUP' : 'NOT_DELAYED';
  }
  return over(o.picked_up_at, 30) ? 'SLOW_IN_TRANSIT' : 'NOT_DELAYED';
}

export function createSupport({ db, tracking, locations, config, log }) {
  async function describe(order) {
    const loc = order.rider_id ? await locations.get(order.rider_id) : null;
    const reason = classifyDelay(order, Boolean(loc));
    return {
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      cancel_reason: order.cancel_reason,
      rider_assigned: Boolean(order.rider_id),
      minutes_since_placed: minutes(order.created_at, order.delivered_at ?? new Date()),
      eta_minutes: ['DELIVERED', 'CANCELLED'].includes(order.status)
        ? null : Math.ceil((await tracking.eta(order, loc)) / 60),
      delay_reason: reason,
      delay_explanation: REASONS[reason],
    };
  }

  const tools = (customerId) => ({
    async get_order_status({ order_id }) {
      const order = /^[0-9a-f-]{36}$/i.test(order_id ?? '') &&
        await db.one('SELECT * FROM orders WHERE id = $1 AND customer_id = $2', [order_id, customerId]);
      return order ? describe(order) : { error: 'ORDER_NOT_FOUND' };
    },
    async list_my_orders() {
      return db.query(
        'SELECT id AS order_id, status, created_at FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 5',
        [customerId],
      );
    },
  });

  function template(f) {
    const state = {
      PLACED: 'has been placed and is waiting for the restaurant',
      ACCEPTED: 'has been accepted and is being prepared',
      READY: f.rider_assigned ? 'is ready and your rider is on the way to collect it' : 'is ready and we are finding a rider',
      PICKED_UP: 'has been picked up and is on its way to you',
      DELIVERED: 'has been delivered',
      CANCELLED: 'was cancelled',
    }[f.status];
    let text = `Your order ${state} (status: ${f.status}).`;
    if (f.delay_reason !== 'NOT_DELAYED') text += ` ${f.delay_explanation}`;
    else if (f.eta_minutes !== null) text += ' I do not see an unusual delay.';
    if (f.eta_minutes !== null) text += ` Estimated arrival in about ${f.eta_minutes} minutes.`;
    if (f.payment_status === 'REFUND_PENDING') text += ' A refund is pending.';
    return text;
  }

  // Any status word in the reply must be the real one.
  const grounded = (answer, facts) =>
    STATUSES.every((s) => s === facts.status || !new RegExp(`\\b${s.replace('_', '[ _-]')}\\b`, 'i').test(answer));

  async function askLlm(question, facts, run, trace) {
    const messages = [
      {
        role: 'system',
        content: 'You are Tomato support. Call get_order_status before answering. Use only facts from tool results. ' +
          'Never guess a status, time or cause. Be brief.',
      },
      { role: 'user', content: `Order id: ${facts.order_id}\nQuestion: ${question}` },
    ];
    const specs = [
      { name: 'get_order_status', description: 'Live status, ETA and delay reason for one order', parameters: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'] } },
      { name: 'list_my_orders', description: 'The customer\'s recent orders', parameters: { type: 'object', properties: {} } },
    ].map((f) => ({ type: 'function', function: f }));

    for (let turn = 0; turn < 3; turn++) {
      const res = await fetch(`${config.llmBaseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.llmApiKey}` },
        body: JSON.stringify({ model: config.llmModel, messages, tools: specs, temperature: 0 }),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
      const message = (await res.json()).choices[0].message;
      if (!message.tool_calls?.length) return message.content;
      messages.push(message);
      for (const call of message.tool_calls) {
        const args = JSON.parse(call.function.arguments || '{}');
        const out = Object.hasOwn(run, call.function.name)
          ? await run[call.function.name](args) : { error: 'UNKNOWN_TOOL' };
        trace.push({ tool: call.function.name, args });
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(out) });
      }
    }
    return null;
  }

  async function ask(customerId, { question, order_id: orderId }) {
    const run = tools(customerId);
    const trace = [];
    let id = orderId ?? /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(question)?.[0];
    if (!id) {
      const mine = await run.list_my_orders();
      trace.push({ tool: 'list_my_orders', args: {} });
      id = (mine.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)) ?? mine[0])?.order_id;
      if (!id) return { answer: 'I could not find any orders on your account.', order_id: null, status: null, delay_reason: null, tool_calls: trace, source: 'rules' };
    }
    const facts = await run.get_order_status({ order_id: id });
    trace.push({ tool: 'get_order_status', args: { order_id: id } });
    if (facts.error) throw notFound('Order');

    let answer;
    let source = 'rules';
    if (config.llmBaseUrl && config.llmApiKey && config.llmModel) {
      try {
        const text = await askLlm(question, facts, run, trace);
        if (text && grounded(text, facts)) [answer, source] = [text, 'llm'];
      } catch (err) {
        log.warn({ err: err.message }, 'LLM unavailable, using rules');
      }
    }
    return {
      answer: answer ?? template(facts),
      order_id: facts.order_id,
      status: facts.status,
      eta_minutes: facts.eta_minutes,
      delay_reason: facts.delay_reason,
      tool_calls: trace,
      source,
    };
  }

  async function delays() {
    const rows = await db.query(
      `SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 200`,
    );
    const orders = [];
    for (const row of rows) {
      const f = await describe(row);
      if (f.delay_reason !== 'NOT_DELAYED') {
        orders.push({ order_id: f.order_id, status: f.status, delay_reason: f.delay_reason, minutes_since_placed: f.minutes_since_placed });
      }
    }
    const counts = {};
    for (const o of orders) counts[o.delay_reason] = (counts[o.delay_reason] ?? 0) + 1;
    return { counts, orders };
  }

  if (!config.llmApiKey) log.info('LLM not configured: support uses rule-based answers');
  return { ask, delays };
}
