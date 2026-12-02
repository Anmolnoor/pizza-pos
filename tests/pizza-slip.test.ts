/**
 * The pizza shop's receipt and kitchen slip, printed through the real print paths and read back
 * from the ESC/POS bytes: order number, order type, customer and items in double-size text, the
 * item and topping prices beside them in normal text, one line per topping, TOTAL and the payment
 * status big. A store on any other setup profile keeps FloCafe's own layouts.
 *
 * Sample prices: a large pizza 23.00, a topping 2.25, half a topping 1.13, GST 5%.
 *
 * Run: npm run test:pizza-slip
 */
const {
  assertOrThrow,
  assertEqualOrThrow,
  runCases,
  createApp,
  startServer,
  api,
} = require('./helpers/pizza-print-harness');
const { measureEscPos } = require('./helpers/receipt-column-measure');
const net = require('node:net');
const { initDatabase, getDatabase, upsertSettings } = require('../main/db');
const { registerRoutes } = require('../main/routes/index');
const { escPosToText, printKOTDetailed, prepareReceipt } = require('../main/printers/thermal');
const { getEffectiveOrderItems } = require('../main/routes/printers');
const sample = require('./fixtures/pizza-sample-menu.json');

const COLUMNS = 42;
const RULE = '-'.repeat(COLUMNS);
const json = (value: unknown) => JSON.stringify(value, null, 1);

const part = (pizzaId: string, more: object = {}) => ({
  pizzaId,
  removed: [],
  ...more,
});
const pizza = (parts: object) => ({
  kind: 'pizza',
  v: 1,
  sizeId: 'large',
  ...parts,
});
const pepperoni = {
  product_id: 'pz-classic',
  variant_id: 'pz-classic-large',
  quantity: 1,
  modifier_selection: pizza({
    whole: part('classic', { added: ['mushrooms', 'bacon'] }),
  }),
  addons: [{ id: 'ad-topping', quantity: 2 }],
};
const halfAndHalf = {
  product_id: 'pz-half-and-half',
  variant_id: 'pz-half-and-half-large',
  quantity: 1,
  modifier_selection: pizza({
    halves: [part('island', { added: ['bacon'] }), part('classic', { extra: ['Cheese'] })],
  }),
  addons: [{ id: 'ad-topping-half', quantity: 2 }],
};

/** A double-size name with a normal-size amount at the right edge of the same printed line. */
const priced = (big: string, amount: string) =>
  big + ' '.repeat(COLUMNS - 2 * big.length - amount.length) + amount;
/** A normal-size label and amount across the full width. */
const row = (label: string, amount: string) =>
  label + ' '.repeat(COLUMNS - label.length - amount.length) + amount;
/** A double-size label and amount across the double-size width. */
const bigRow = (label: string, amount: string) =>
  label + ' '.repeat(COLUMNS / 2 - label.length - amount.length) + amount;

const ITEMS = [
  priced('1 Classic', '23.00'),
  '  Pepperoni (Large)',
  priced('  + Bacon', '2.25'),
  priced('  + Mushrooms', '2.25'),
  '',
  priced('1 Half & Half', '23.00'),
  '  (Large)',
  '  1ST HALF: Island',
  priced('    + Bacon', '1.13'),
  '  2ND HALF: Classic',
  '  Pepperoni',
  priced('    + EXTRA Cheese', '1.13'),
];
const CONTACT = ['Alex', '+16045550123', '1 Example Street'];
const HEADER = (title: string, type: string) => [
  title,
  '#ORD-20261130-0003',
  type,
  'Nov 30, 2026 8:44 PM',
];
const CHANGE = [row('Cash Received', '$60.00'), row('Change Returned', '$4.60')];
const TOTALS = [row('Subtotal', '$52.76'), row('GST @5%', '$2.64'), bigRow('TOTAL', '$55.40')];

/** ESC J 12: feed 12 dots, about 1.5 mm, so double-size lines do not touch. */
const GAP = Buffer.from([0x1b, 0x4a, 0x0c]);

/** Printed rows, and which of them are double size, read from the bytes. */
function read(bytes: Buffer) {
  const measured = measureEscPos(bytes);
  for (const line of measured.lines)
    assertOrThrow(line.cells <= COLUMNS, `"${line.text}" fits ${COLUMNS} columns`);
  // The bytes after each printed line, up to the next line's end.
  const after: Buffer[] = [];
  for (let start = 0, end; (end = bytes.indexOf(0x0a, start)) !== -1; start = end + 1)
    after.push(bytes.subarray(end + 1, bytes.indexOf(0x0a, end + 1) >>> 0));
  return {
    rows: measured.lines.map((line: any) => line.text),
    big: (text: string) =>
      measured.lines.some((line: any) => line.text === text && !line.fontASingleSize),
    /** A gap under every double-size line and under no other. */
    gapped: measured.lines.every(
      (line: any, index: number) => Boolean(after[index]?.includes(GAP)) === !line.fontASingleSize,
    ),
  };
}

async function main() {
  const app = createApp({});
  registerRoutes(app);
  const { baseUrl } = await startServer(app);
  initDatabase();
  const db = getDatabase();
  const setup = await api(baseUrl, '/api/auth/setup/initialize', {
    method: 'POST',
    body: {
      name: 'Pizza Owner',
      email: 'owner@example.com',
      password: 'TestPass123',
      business_type: 'restaurant',
      business_name: 'Sample Pizza Shop',
      setup_profile: 'pizza',
      terms_accepted: true,
      owner_approval_pin: '5678',
      owner_approval_pin_confirmation: '5678',
      country: 'CA',
      currency: 'CAD',
      timezone: 'America/Vancouver',
    },
  });
  assertEqualOrThrow(setup.status, 200, 'first-time setup accepts the pizza profile');
  // The kitchen slip reads the store's time zone from its settings.
  upsertSettings({ timezone: 'UTC' });
  const headers = { Authorization: `Bearer ${setup.data.access_token}` };
  const post = (path: string, body: object) =>
    api(baseUrl, path, { method: 'POST', headers, body });
  assertEqualOrThrow(
    (await post('/api/pizza/menu/import', sample)).status,
    200,
    'the sample menu loads',
  );
  db.prepare(
    `INSERT INTO customers (id, name, phone, is_active, created_at, updated_at)
     VALUES ('cust-alex', 'Alex', '+16045550123', 1, datetime('now'), datetime('now'))`,
  ).run();

  // A loopback socket stands in for the kitchen printer and keeps what it is sent.
  const jobs: Buffer[] = [];
  const server = net.createServer((socket: any) => {
    const chunks: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', () => {});
    socket.on('close', () => jobs.push(Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const printer = {
    id: 'capture',
    name: 'Capture',
    connection_type: 'network',
    ip_address: '127.0.0.1',
    port: server.address().port,
    paper_width: 'cols-42',
    text_size: 'normal',
  };
  db.prepare(
    `INSERT INTO printers (id, name, connection_type, ip_address, port, paper_width, is_default)
     VALUES ('capture', 'Capture', 'network', '127.0.0.1', ?, 'cols-42', 1)`,
  ).run(printer.port);

  /** An order placed through the API, then made the delivery in the photos, loaded as printing loads it. */
  async function placeOrder(type: 'delivery' | 'takeaway', note = '') {
    const created = await post('/api/orders', {
      type: 'takeaway',
      items: [pepperoni, halfAndHalf],
    });
    assertEqualOrThrow(
      created.status,
      201,
      `the order is accepted (${created.data?.error ?? created.status})`,
    );
    const id = created.data.order.id;
    // Each case prints the number in the photos, so the order before it gives the number up.
    db.prepare(
      "UPDATE orders SET order_number = 'old-' || id WHERE order_number = 'ORD-20261130-0003'",
    ).run();
    db.prepare(
      "UPDATE bills SET bill_number = 'old-' || id WHERE bill_number = 'INV-20261130-0003'",
    ).run();
    db.prepare(
      `UPDATE orders SET order_number = 'ORD-20261130-0003', created_at = '2026-11-30 20:44:00',
       type = ?, customer_id = ?, delivery_address = ?, special_instructions = ? WHERE id = ?`,
    ).run(
      type,
      type === 'delivery' ? 'cust-alex' : null,
      type === 'delivery' ? '1 Example Street' : null,
      note || null,
      id,
    );
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as any;
    order.items = getEffectiveOrderItems(db, String(id));
    if (order.customer_id) order.customer = { name: 'Alex' };
    return order;
  }
  /** Generates the bill and records it paid in cash, $60.00 handed over. */
  async function payInCash(order: any) {
    const generated = await post('/api/bills/generate', { order_id: order.id });
    assertEqualOrThrow(
      generated.status,
      201,
      `the bill is generated (${generated.data?.error ?? generated.status})`,
    );
    const id = generated.data.bill.id;
    db.prepare(
      `UPDATE bills SET bill_number = 'INV-20261130-0003', payment_status = 'paid', paid_amount = total,
       balance = 0, payment_details = ? WHERE id = ?`,
    ).run(
      JSON.stringify([
        {
          method: 'cash',
          amount: 55.4,
          tendered_amount: 60,
          change_amount: 4.6,
        },
      ]),
      id,
    );
    return db.prepare('SELECT * FROM bills WHERE id = ?').get(id);
  }
  async function kitchenSlip(order: any) {
    const sent = await printKOTDetailed(order, order.items, 'Kitchen', false, printer);
    assertOrThrow(sent.ok, `the kitchen slip is sent (${sent.detail ?? 'ok'})`);
    for (let waited = 0; jobs.length === 0 && waited < 5000; waited += 20)
      await new Promise((resolve) => setTimeout(resolve, 20));
    const printed = read(jobs.pop() ?? Buffer.alloc(0));
    // A network job ends with the printer's status request, which prints nothing.
    const last = printed.rows[printed.rows.length - 1];
    if (last !== undefined && !/[\x20-\x7e]/.test(last)) printed.rows.pop();
    return printed;
  }
  const business = (order: any) => ({
    name: 'Sample Pizza Shop',
    country: 'CA',
    currency: 'CAD',
    timezone: 'UTC',
    show_tax_breakdown: true,
    customer_name: order.customer_id ? 'Alex' : '',
    customer_phone: order.customer_id ? '+16045550123' : '',
  });
  const receipt = (order: any, bill: any) =>
    read(prepareReceipt(order, bill, business(order), 'classic').data);
  const same = (actual: string[], expected: string[], label: string) =>
    assertEqualOrThrow(json(actual), json(expected), `${label} prints line for line`);

  await runCases('pizza-slip', {
    'Case 1: a paid delivery receipt prints the approved layout': async () => {
      const order = await placeOrder('delivery');
      const bill = await payInCash(order);
      const printed = receipt(order, bill);
      same(
        printed.rows,
        [
          ...HEADER('Sample Pizza Shop', 'DELIVERY'),
          RULE,
          ...CONTACT,
          RULE,
          ...ITEMS,
          RULE,
          ...TOTALS,
          'PAID - Cash',
          ...CHANGE,
          RULE,
          'Invoice #: INV-20261130-0003',
          '',
          'Built with love by anmolnoor',
        ],
        'the receipt',
      );
      assertOrThrow(printed.gapped, 'every double-size line on the receipt has a gap under it');
      const preview = escPosToText(prepareReceipt(order, bill, business(order), 'classic').data);
      assertOrThrow(!/[\x00-\x09\x0b-\x1f]/.test(preview), 'the text preview has no printer bytes');
      for (const text of ['#ORD-20261130-0003', 'DELIVERY', 'Alex', '1 Example Street'])
        assertOrThrow(printed.big(text), `${text} is double size`);
      for (const text of [ITEMS[0], ITEMS[2], bigRow('TOTAL', '$55.40'), 'PAID - Cash'])
        assertOrThrow(printed.big(text), `"${text}" has double-size text`);
      for (const text of ['Nov 30, 2026 8:44 PM', TOTALS[0], 'Invoice #: INV-20261130-0003'])
        assertOrThrow(!printed.big(text), `"${text}" is normal size`);
    },

    'Case 2: the kitchen slip is the receipt with the station on top': async () => {
      const order = await placeOrder('delivery');
      await payInCash(order);
      const printed = await kitchenSlip(order);
      same(
        printed.rows,
        [
          ...HEADER('KITCHEN', 'DELIVERY'),
          RULE,
          ...CONTACT,
          RULE,
          ...ITEMS,
          RULE,
          ...TOTALS,
          'PAID - Cash',
          ...CHANGE,
        ],
        'the kitchen slip',
      );
      assertOrThrow(printed.gapped, 'every double-size line on the slip has a gap under it');
      assertOrThrow(printed.big('KITCHEN'), 'the station is double size');
      db.prepare("UPDATE bills SET payment_status = 'refunded' WHERE order_id = ?").run(order.id);
      const refunded = await kitchenSlip(order);
      assertOrThrow(refunded.big('REFUNDED'), 'a slip for a refunded order says REFUNDED');
      assertOrThrow(
        !refunded.rows.some((text: string) => /PAYMENT DUE/.test(text)),
        'and not PAYMENT DUE',
      );
    },

    'Case 3: a pay-later pickup slip says what is due and prints the note': async () => {
      const order = await placeOrder('takeaway', 'Pay at pickup');
      const printed = await kitchenSlip(order);
      same(
        printed.rows,
        [
          ...HEADER('KITCHEN', 'PICKUP'),
          RULE,
          'NOTE: Pay at pickup',
          RULE,
          ...ITEMS,
          RULE,
          ...TOTALS,
          'PAYMENT DUE - $55.40',
        ],
        'the pay-later slip',
      );
    },

    'Case 4: a long charge keeps its amount, the shop footer prints, a refund says so':
      async () => {
        const order = await placeOrder('delivery');
        const bill = (await payInCash(order)) as any;
        const longFee = 'Delivery Fee for Orders Outside Our Standard Zone';
        const refunded = {
          ...bill,
          payment_status: 'refunded',
          charges_breakdown: JSON.stringify([
            { id: 'zone', name: longFee, type: 'fixed', amount: 10, calculation_basis: 'net' },
          ]),
        };
        const shop = {
          ...business(order),
          address: '1 Sample Road, Sampletown',
          phone: '+16045550100',
          taxRegistrationNumber: '123456789 RT0001',
          show_tax_id: true,
        };
        const printed = read(prepareReceipt(order, refunded, shop, 'classic').data);

        const at = printed.rows.indexOf('Delivery Fee for Orders Outside Our');
        same(
          printed.rows.slice(at, at + 2),
          ['Delivery Fee for Orders Outside Our', row('Standard Zone', '$10.00')],
          'a label too long for one line wraps and keeps the whole amount',
        );
        assertOrThrow(printed.big('REFUNDED'), 'a refunded bill says REFUNDED');
        assertOrThrow(
          !printed.rows.some((text: string) => /PAYMENT DUE|PAID/.test(text)),
          'and neither PAID nor PAYMENT DUE',
        );
        assertOrThrow(
          printed.rows.includes('1 Sample Road, Sampletown'),
          'the shop address prints',
        );
        assertOrThrow(
          printed.rows.some((text: string) => text.endsWith(': +16045550100')),
          'the shop phone prints',
        );
        assertOrThrow(
          printed.rows.some((text: string) => text.endsWith(': 123456789 RT0001')),
          'the GST registration number prints',
        );
      },

    'Case 5: a store on another setup profile keeps the FloCafe layouts': async () => {
      upsertSettings({ setup_profile: 'express' });
      try {
        const order = await placeOrder('delivery');
        const printed = receipt(order, await payInCash(order));
        assertOrThrow(
          printed.rows.some((text: string) => /^Item\s+Qty\s+Amount$/.test(text)),
          'the classic receipt keeps its item table',
        );
        const ticket = await kitchenSlip(order);
        assertOrThrow(
          ticket.rows.includes('KITCHEN ORDER TICKET'),
          'the kitchen ticket keeps its banner',
        );
      } finally {
        upsertSettings({ setup_profile: 'pizza' });
      }
    },
  });
  server.close();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
