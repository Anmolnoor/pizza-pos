/**
 * The pizza shop's receipt and kitchen slip: one layout for both, the order number, order type,
 * customer and items in double-size text, item and topping prices beside them in normal text,
 * one line per topping, TOTAL and whether it is paid in double size. Totals, taxes and payments
 * come from FloCafe's bill document, so the numbers are the ones the classic receipt prints.
 */
import { getDatabase, getSettingValue, parseDbTimestamp } from '../db';
import { getCurrencyFractionDigits } from '../countries';
import { buildBillPrintContext, buildBillPrintData } from '../printers/document-classic';
import {
  RECEIPT_BRANDING,
  buildEscPos,
  formatCurrency,
  formatVariantItemHeading,
  normalizeThermalText,
  parseVariantSelection,
  resolveCurrencyPrefix,
  type PrintWarning,
} from '../printers/formatting-helpers';
import type { PrinterCutMode } from '../printers/profiles';
import {
  buildBillDocument,
  isKotItemPending,
  paymentDisplayRows,
  type PrintDocument,
  type PrintDocumentBlock,
  type SemanticLabel,
} from '../../shared/print';
import { kotContactLines, kotScheduleLine } from '../../shared/print/kot-contact';
import {
  GENERIC_THERMAL_CAPABILITIES,
  type ThermalPrinterCapabilities,
} from '../../shared/print/thermal-capabilities';
import { physicalColumnsForTextSize } from '../../shared/print/text-size';
import { displayCellWidth, truncateToDisplayCells } from '../../shared/print/width';
import { receiptChargeLines } from '../../shared/charges';
import { isExcludedFromBillReceipt } from '../../shared/order-item-status';
import type { SlipChange } from '../../shared/pizza/ticket';
import { HALF_TOPPING_ADDON, TOPPING_ADDON, isToppingAddon } from '../../shared/pizza/toppings';
import { withSlipChanges } from './order-recipe';

/** An order, bill, item or add-on row as the print routes load it. */
type Row = Record<string, unknown>;

/** A store set up with the pizza profile prints the slip layout. */
export const isPizzaShop = (): boolean => getSettingValue('setup_profile') === 'pizza';

export interface SlipPrintOptions {
  /** Layout columns, as `resolvePrinterContext` gives them. */
  readonly columns: number;
  readonly cutMode: PrinterCutMode;
  readonly capabilities?: ThermalPrinterCapabilities;
  readonly warnings?: PrintWarning[];
}

const BIG = (text: string) =>
  `{BOLD}{DOUBLE_HEIGHT}{DOUBLE_WIDTH}${text}{/DOUBLE_WIDTH}{/DOUBLE_HEIGHT}{/BOLD}`;
const ORDER_TYPES: Record<string, string> = {
  delivery: 'DELIVERY',
  takeaway: 'PICKUP',
  dine_in: 'DINE IN',
};

/** Word wrap: the first line takes `first` cells, the others `rest`; a word too long is cut. */
function wrap(text: string, first: number, rest = first): string[] {
  const lines: string[] = [];
  const width = () => Math.max(1, lines.length === 0 ? first : rest);
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const joined = line ? `${line} ${word}` : word;
    if (displayCellWidth(joined) <= width()) {
      line = joined;
      continue;
    }
    if (line) lines.push(line);
    line = word;
    while (displayCellWidth(line) > width()) {
      const piece = truncateToDisplayCells(line, width()) || line.slice(0, 1);
      lines.push(piece);
      line = line.slice(piece.length);
    }
  }
  if (line || lines.length === 0) lines.push(line);
  return lines;
}

/**
 * One printed line: `big` in double size from the left edge, `amount` in normal size at the right.
 * The line format has one size per line, so this line is written as its own bytes.
 */
function pricedLine(big: string, amount: string, columns: number): string {
  // ponytail: ASCII only; a menu name outside it prints '?'. Encode by code page if one ever needs it.
  const ascii = (text: string) => Buffer.from(text.replace(/[^\x20-\x7e]/g, '?'), 'ascii');
  const pad = Math.max(1, columns - 2 * displayCellWidth(big) - displayCellWidth(amount));
  const bytes = Buffer.concat([
    Buffer.from([0x1b, 0x61, 0x00, 0x1b, 0x21, 0x38, 0x1b, 0x45, 0x01]),
    ascii(big),
    Buffer.from([0x1b, 0x21, 0x00, 0x1b, 0x45, 0x00]),
    ascii(' '.repeat(pad) + amount),
    Buffer.from([0x0a]),
  ]);
  return `{RAW_BYTES:${bytes.toString('base64')}}`;
}

/** ESC J 12: a 1.5 mm feed under a double-size line, which the printer otherwise prints touching the next. */
const GAP = `{RAW_BYTES:${Buffer.from([0x1b, 0x4a, 0x0c]).toString('base64')}}`;

/** Collects token lines for `buildEscPos` at `columns` normal-size cells a line. */
function slipWriter(columns: number, capabilities: ThermalPrinterCapabilities) {
  const half = Math.floor(columns / 2);
  const lines = ['{INIT}'];
  const clean = (text: string) =>
    normalizeThermalText(text.replace(/\s+/g, ' ').trim(), capabilities);
  const pushBig = (line: string) => lines.push(line, GAP);
  const writer = {
    lines,
    rule: () => lines.push('-'.repeat(columns)),
    blank: () => lines.push(''),
    left: (text: string) => {
      lines.push(...wrap(clean(text), columns));
    },
    center: (text: string) => {
      for (const line of wrap(clean(text), columns)) lines.push(`{CENTER}${line}{/CENTER}`);
    },
    bigCenter: (text: string) => {
      for (const line of wrap(clean(text), half)) pushBig(`{CENTER}${BIG(line)}{/CENTER}`);
    },
    /** Double-size text at `indent`, its later lines `hang` further in; `amount` beside the first. */
    big: (text: string, indent = 0, amount = '', hang = 0) => {
      const first = amount ? Math.floor((columns - displayCellWidth(amount) - 1) / 2) : half;
      const rows = wrap(clean(text), first - indent, half - indent - hang);
      rows.forEach((row, index) => {
        const line = ' '.repeat(indent + (index === 0 ? 0 : hang)) + row;
        pushBig(index === 0 && amount ? pricedLine(line, amount, columns) : BIG(line));
      });
    },
    row: (label: string, amount: string) => {
      const rows = wrap(clean(label), columns - displayCellWidth(amount) - 1);
      lines.push(...rows.slice(0, -1));
      const last = rows[rows.length - 1];
      lines.push(
        last +
          ' '.repeat(Math.max(1, columns - displayCellWidth(last) - displayCellWidth(amount))) +
          amount,
      );
    },
    bigRow: (label: string, amount: string) => {
      const text = clean(label);
      const pad = half - displayCellWidth(text) - displayCellWidth(amount);
      if (pad >= 1) pushBig(BIG(text + ' '.repeat(pad) + amount));
      else writer.big(`${text} ${amount}`);
    },
  };
  return writer;
}
type SlipWriter = ReturnType<typeof slipWriter>;

const labelOf = (label: SemanticLabel) => label.primary;
const paymentLabel = (label: SemanticLabel) =>
  label.conceptId !== undefined
    ? label.primary
    : label.primary.charAt(0).toUpperCase() + label.primary.slice(1);
const digits = (text: string) => text.replace(/\D/g, '');

function blockOf<K extends PrintDocumentBlock['kind']>(document: PrintDocument, kind: K) {
  return document.blocks.find(
    (block): block is Extract<PrintDocumentBlock, { kind: K }> => block.kind === kind,
  );
}

/** The bill document for `bill`, and how it writes money: bare on item lines, with the symbol on totals. */
function billDocument(
  order: Row,
  bill: Row,
  business: Row,
  columns: number,
  isReprint: boolean,
  capabilities: ThermalPrinterCapabilities,
) {
  const context = buildBillPrintContext({ columns, language: 'en', business });
  const document = buildBillDocument(buildBillPrintData(order, bill, business, isReprint), context);
  const prefix = resolveCurrencyPrefix(
    context.currencySymbol,
    false,
    capabilities,
    false,
    context.currency,
  );
  const digitsAfter = getCurrencyFractionDigits(context.currency);
  // The prefix carries alignment padding for the classic layout's columns; the slip aligns itself.
  const money = (amount: number, symbol = false) =>
    formatCurrency(
      amount,
      symbol ? prefix.trim() : '',
      context.locale,
      context.trimDecimals,
      digitsAfter,
    );
  const round = (amount: number) => Math.round(amount * 10 ** digitsAfter) / 10 ** digitsAfter;
  return { document, money, round };
}
type Money = ReturnType<typeof billDocument>['money'];

function writeHeader(write: SlipWriter, title: string, order: Row, timezone?: string) {
  if (title) write.bigCenter(title);
  write.bigCenter(`#${String(order?.order_number ?? '').replace(/^#/, '')}`);
  const type = String(order?.type ?? '').trim();
  write.bigCenter(ORDER_TYPES[type] ?? type.replace(/_/g, ' ').toUpperCase());
  const at = parseDbTimestamp(String(order?.created_at ?? ''));
  const zone = { timeZone: timezone || undefined };
  const date = new Intl.DateTimeFormat('en-US', {
    ...zone,
    dateStyle: 'medium',
  }).format(at);
  const time = new Intl.DateTimeFormat('en-US', {
    ...zone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(at);
  write.center(`${date} ${time}`);
}

/** Lines between two rules, left out with their rules when there are none. */
function writeBlock(write: SlipWriter, lines: string[]) {
  const shown = lines.filter((line) => line.trim().length > 0);
  if (shown.length === 0) return;
  write.rule();
  for (const line of shown) write.big(line);
}

/** The customer's name, unless it is only their phone number again, then the other contact lines. */
function contactLines(name: string, phone: string, rest: string[]): string[] {
  const sameAsPhone = digits(name).length > 0 && digits(name) === digits(phone);
  return [sameAsPhone ? '' : name, phone, ...rest];
}

/**
 * Each item: quantity and name with its price before toppings, then each recipe change, a charged
 * topping with its price, the other add-ons with theirs, and the item's note. The amounts add up
 * to the line's subtotal.
 */
function writeItems(write: SlipWriter, items: Row[], money: Money, round: (n: number) => number) {
  write.rule();
  (withSlipChanges(items) as Row[]).forEach((item, index) => {
    if (index > 0) write.blank();
    const quantity = Number(item?.quantity) || 0;
    const addons = addonList(item?.addons);
    const changes: SlipChange[] = Array.isArray(item?.slipChanges) ? item.slipChanges : [];
    const charge = (addon: Row) =>
      round((Number(addon?.price) || 0) * (Number(addon?.quantity) || 1) * quantity);
    const toppingPrice = (id: string) =>
      Number(addons.find((addon) => addon?.id === id)?.price) || 0;
    const base = round(
      (Number(item?.subtotal) || 0) - addons.reduce((sum, addon) => sum + charge(addon), 0),
    );
    const heading = formatVariantItemHeading(
      String(item?.product_name ?? ''),
      parseVariantSelection(item?.variant_selection),
    );
    const prefix = `${quantity} `;
    write.big(prefix + heading, 0, money(base), displayCellWidth(prefix));
    for (const change of changes) {
      const id = change.charge === 'half' ? HALF_TOPPING_ADDON : TOPPING_ADDON;
      const amount = change.charge ? money(round(toppingPrice(id) * quantity)) : '';
      write.big(change.text, 2 + change.indent, amount);
    }
    // The recipe lines name each charged topping; a recipe that could not be read keeps the add-on line.
    const toppingsShown = changes.some((change) => change.charge);
    for (const addon of addons) {
      if (toppingsShown && isToppingAddon(addon?.id)) continue;
      const count = Number(addon?.quantity) || 1;
      const amount = charge(addon);
      write.big(
        `+ ${addon?.name ?? ''}${count > 1 ? ` x${count}` : ''}`,
        2,
        amount ? money(amount) : '',
      );
    }
    const note = String(item?.special_instructions ?? '').trim();
    if (note) write.big(`>> ${note}`, 2);
  });
}

function addonList(value: unknown): Row[] {
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  return Array.isArray(list)
    ? list.filter((addon): addon is Row => Boolean(addon) && typeof addon === 'object')
    : [];
}

/** Subtotal, discount, charges and taxes in normal size, then TOTAL in double size. */
function writeTotals(write: SlipWriter, document: PrintDocument, money: Money) {
  const totals = blockOf(document, 'totals');
  if (!totals) return;
  write.rule();
  const sum = (label: string, amount: number, sign = '') =>
    write.row(label, sign + money(amount, true));
  sum(labelOf(totals.subtotal.label), totals.subtotal.amount);
  if (totals.discount) sum(labelOf(totals.discount.label), totals.discount.amount, '-');
  // An itemised charge breakdown replaces the standard rows it covers, as on the classic receipt.
  const charges = receiptChargeLines(totals.chargesBreakdown);
  const itemised = new Set(charges.map((charge) => charge.id));
  if (totals.serviceCharge && !itemised.has('service_charge'))
    sum(labelOf(totals.serviceCharge.label), totals.serviceCharge.amount);
  if (totals.deliveryCharge)
    sum(labelOf(totals.deliveryCharge.label), totals.deliveryCharge.amount);
  if (totals.packagingCharge && !itemised.has('packaging_charge'))
    sum(labelOf(totals.packagingCharge.label), totals.packagingCharge.amount);
  for (const charge of charges) sum(charge.name, charge.amount);
  const breakdown = blockOf(document, 'tax-breakdown')?.lines ?? [];
  for (const line of breakdown)
    sum(`${labelOf(line.label)}${line.rate === null ? '' : ` @${line.rate}%`}`, line.amount);
  if (breakdown.length === 0 && totals.tax) sum(labelOf(totals.tax.label), totals.tax.amount);
  write.bigRow(labelOf(totals.grandTotal.label), money(totals.grandTotal.amount, true));
}

/**
 * PAID and how, with any cash received and change; REFUNDED for a refunded bill; or what is still
 * due, after what was paid.
 */
function writePayment(
  write: SlipWriter,
  document: PrintDocument,
  money: Money,
  status: 'paid' | 'refunded' | 'due',
  due: number,
) {
  const payments = blockOf(document, 'payments')?.lines ?? [];
  const rows = (line: (typeof payments)[number], from: number) => {
    for (const row of paymentDisplayRows(line).slice(from))
      write.row(paymentLabel(row.label), money(row.amount, true));
  };
  if (status !== 'paid') {
    for (const line of payments) rows(line, 0);
    write.big(status === 'refunded' ? 'REFUNDED' : `PAYMENT DUE - ${money(due, true)}`);
    return;
  }
  const methods = [...new Set(payments.map((line) => paymentLabel(line.label)))].join(', ');
  write.big(methods ? `PAID - ${methods}` : 'PAID');
  for (const line of payments) rows(line, 1);
}

function encode(
  write: SlipWriter,
  options: SlipPrintOptions,
  capabilities: ThermalPrinterCapabilities,
  columns: number,
): Buffer {
  write.lines.push('{CUT}');
  return buildEscPos(
    write.lines,
    false,
    { cutMode: options.cutMode, columns, language: 'en', capabilities },
    options.warnings,
  );
}

/**
 * The slip has its own text sizes, so it lays out at the paper's full width whatever text size the
 * printer is set to, and in text mode, which it needs for its double-size lines.
 */
function slipCapabilities(options: SlipPrintOptions) {
  const given = options.capabilities ?? GENERIC_THERMAL_CAPABILITIES;
  const columns = physicalColumnsForTextSize(options.columns, given.textSize ?? 'normal');
  const capabilities: ThermalPrinterCapabilities = {
    ...given,
    textSize: 'normal',
    raster: { ...given.raster, enabled: false },
  };
  return { columns, capabilities };
}

/** The customer receipt for a bill, from the same order, bill and business rows the classic receipt takes. */
export function pizzaReceipt(
  order: Row,
  bill: Row,
  business: Row,
  isReprint: boolean,
  options: SlipPrintOptions,
): Buffer {
  const { columns, capabilities } = slipCapabilities(options);
  const items = (Array.isArray(order?.items) ? order.items : []).filter(
    (item: { status?: string | null }) => !isExcludedFromBillReceipt(item?.status),
  );
  const { document, money, round } = billDocument(
    order,
    bill,
    business,
    columns,
    isReprint,
    capabilities,
  );
  const write = slipWriter(columns, capabilities);
  const banner = blockOf(document, 'message')?.reprintBanner;
  if (banner) write.bigCenter(`** ${labelOf(banner)} **`);
  writeHeader(
    write,
    blockOf(document, 'business-header')?.name?.text ?? '',
    order,
    String(business?.timezone ?? ''),
  );
  const customer = blockOf(document, 'customer');
  writeBlock(
    write,
    contactLines(customer?.name?.text ?? '', customer?.phone?.text ?? '', [
      customer?.address?.text ?? '',
    ]),
  );
  writeItems(write, items, money, round);
  writeTotals(write, document, money);
  const balance = Number(bill?.balance);
  writePayment(
    write,
    document,
    money,
    bill?.payment_status === 'paid'
      ? 'paid'
      : bill?.payment_status === 'refunded'
        ? 'refunded'
        : 'due',
    Number.isFinite(balance) && bill?.balance !== null ? balance : Number(bill?.total) || 0,
  );
  write.rule();
  const meta = blockOf(document, 'document-meta');
  if (meta) write.left(`${labelOf(meta.invoiceNumberLabel)} ${meta.invoiceNumber.text}`);
  const shop = blockOf(document, 'business-header');
  if (shop?.address) write.center(shop.address.text);
  if (shop?.phone && shop.phoneLabel)
    write.center(`${labelOf(shop.phoneLabel)}: ${shop.phone.text}`);
  if (shop?.taxId) write.center(`${labelOf(shop.taxId.label)}: ${shop.taxId.value.text}`);
  if (shop?.instagramHandle) write.center(shop.instagramHandle.text);
  const footer = blockOf(document, 'message')?.footerNote?.text ?? '';
  if (footer.trim()) write.center(footer);
  write.blank();
  write.center(RECEIPT_BRANDING);
  return encode(write, options, capabilities, columns);
}

/**
 * The kitchen slip: the receipt's layout with the station on top and no invoice lines. The totals
 * are the order's; it is paid or refunded when every bill of the order is, and due otherwise. `order` is the
 * kitchen ticket's order, with the customer contact fields it merges in.
 */
export function pizzaKitchenSlip(
  order: Row,
  items: Row[],
  stationName: string,
  timezone: string | undefined,
  options: SlipPrintOptions,
): Buffer {
  const { columns, capabilities } = slipCapabilities(options);
  const bills = (
    order?.id === undefined || order?.id === null
      ? []
      : getDatabase().prepare('SELECT * FROM bills WHERE order_id = ? ORDER BY id').all(order.id)
  ) as Row[];
  const business = {
    country: getSettingValue('country') ?? '',
    currency: getSettingValue('currency') ?? '',
    timezone,
    show_tax_breakdown: getSettingValue('bill_show_tax_breakdown') !== 'false',
    trim_decimals: getSettingValue('printer_trim_decimals') === 'true',
  };
  const payments = bills.flatMap((bill) => addonList(bill.payment_details));
  const { document, money, round } = billDocument(
    { ...order, items: [] },
    { ...order, bill_number: '', payment_details: payments },
    business,
    columns,
    false,
    capabilities,
  );
  const write = slipWriter(columns, capabilities);
  writeHeader(write, String(stationName ?? '').toUpperCase(), order, timezone);
  const contact = kotContactLines(order, order?.show_customer_contact);
  const text = (concept: string) => contact.find((line) => line.concept === concept)?.text ?? '';
  const note = [order?.special_instructions, order?.order_notes, order?.orderNotes, order?.notes]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
    ?.trim();
  const deliveryNote = text('print.deliverySlip.deliveryNote');
  writeBlock(write, [
    kotScheduleLine(order, order?.show_scheduled_time === true, 'en-US', timezone) ?? '',
    ...contactLines(
      String((order?.customer as Row | undefined)?.name ?? order?.customer_name ?? '').trim(),
      text('print.numberShort'),
      [text('print.deliverySlip.address'), deliveryNote ? `Delivery note: ${deliveryNote}` : ''],
    ),
    note ? `NOTE: ${note}` : '',
  ]);
  writeItems(
    write,
    items.filter((item) => isKotItemPending(item?.status)),
    money,
    round,
  );
  writeTotals(write, document, money);
  const due =
    bills.length > 0
      ? bills.reduce((sum, bill) => sum + (Number(bill.balance) || 0), 0)
      : Number(order?.total) || 0;
  writePayment(
    write,
    document,
    money,
    (['paid', 'refunded'].find(
      (status) => bills.length > 0 && bills.every((bill) => bill.payment_status === status),
    ) as 'paid' | 'refunded' | undefined) ?? 'due',
    due,
  );
  return encode(write, options, capabilities, columns);
}
