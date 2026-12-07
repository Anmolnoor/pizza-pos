/** Writes the kitchen ticket text for a recipe: a heading and ready-wrapped detail lines. */
import { DETAIL_LINE_INDENT } from '../print/detail-lines';
import { displayCellWidth, truncateToDisplayCells } from '../print/width';
import type {
  DealRecipe,
  OrderLineRecipe,
  PizzaCatalog,
  PizzaPart,
  PizzaRecipe,
  TicketLines,
} from './types';

/** The one detail line of a recipe that could not be written out. */
export const RECIPE_NOT_PRINTED = 'RECIPE NOT PRINTED - CHECK ORDER';

/** Cuts text that has no place to break into pieces of at most `width` cells. */
function chop(text: string, width: number): string[] {
  const pieces: string[] = [];
  for (let rest = text; rest;) {
    const piece = truncateToDisplayCells(rest, width) || rest;
    pieces.push(piece);
    rest = rest.slice(piece.length);
  }
  return pieces;
}

/** Wraps at commas. An item too wide for a line wraps on spaces, NO, EXTRA or ADD staying with its word. */
function wrap(text: string, width: number): string[] {
  const fits = (value: string) => displayCellWidth(value) <= width;
  const units = text
    .split(', ')
    .join(',\n')
    .split('\n')
    .flatMap((item) => (fits(item) ? [item] : (item.match(/(?:(?:NO|EXTRA|ADD|\+) )?\S+/g) ?? [])))
    .flatMap((unit) => (fits(unit) ? [unit] : chop(unit, width)));
  const lines: string[] = [];
  for (const unit of units) {
    const last = lines.length - 1;
    if (last >= 0 && fits(`${lines[last]} ${unit}`)) lines[last] += ` ${unit}`;
    else lines.push(unit);
  }
  return lines;
}

/** Names the menu gives a recipe's ids. An id the menu no longer has reads as the id. */
function namesOf(catalog: PizzaCatalog) {
  const pizza = (id: string) => catalog.pizzas.find((entry) => entry.id === id)?.name ?? id;
  const drink = (id: string) => catalog.drinks.find((entry) => entry.id === id)?.label ?? id;
  const topping = (id: string) =>
    catalog.toppings?.items.find((entry) => entry.id === id)?.label ?? id;
  const heading = (recipe: PizzaRecipe) => {
    const size = catalog.sizes.find((entry) => entry.id === recipe.sizeId)?.label ?? recipe.sizeId;
    return `${size} ${recipe.whole ? pizza(recipe.whole.pizzaId) : 'Half & Half'}`;
  };
  return { pizza, drink, topping, heading };
}

/** A pizza's cook and cut notes as one line, or '' when it has neither. */
const notesOf = (pizza: PizzaRecipe) =>
  [pizza.cook, pizza.cut].filter(Boolean).join(', ').replace(/-/g, ' ');

/** A pizza's spice level as its own line, or ''; `EXTRA-HOT` stays whole when a slip wraps it. */
const spiceOf = (pizza: PizzaRecipe) => (pizza.spice ? `SPICE: ${pizza.spice.toUpperCase()}` : '');

/** What a deal comes with besides its pizzas: drinks, the wing flavour and the sold description. */
function dealExtras(catalog: PizzaCatalog, recipe: DealRecipe): string[] {
  const { drink } = namesOf(catalog);
  const lines: string[] = [];
  const pops = Object.entries(recipe.pops ?? {}).map(([id, count]) => `${count} ${drink(id)}`);
  if (pops.length > 0) lines.push(`POP: ${pops.join(', ')}`);
  if (recipe.twoLitre) lines.push(`2L: ${drink(recipe.twoLitre)}`);
  if (recipe.wingFlavour) {
    const flavours = catalog.sides.find((side) => side.id === 'wings')?.modifier?.options ?? [];
    const flavour = flavours.find((option) => option.id === recipe.wingFlavour);
    lines.push(`WINGS: ${flavour?.label ?? recipe.wingFlavour}`);
  }
  const deal = catalog.deals.find((entry) => entry.id === recipe.dealId);
  // What comes with the deal whatever is chosen, as sold; an older recipe reads the menu in force.
  const includes = String(recipe.includes ?? deal?.description ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (includes) lines.push(`INCLUDES: ${includes}`);
  return lines;
}

/**
 * Detail lines stay within `columns` less the print layer's indent, so the print
 * layer never re-wraps them. An id the menu no longer has prints as the id.
 */
export function ticketLines(
  catalog: PizzaCatalog,
  recipe: OrderLineRecipe,
  columns: number,
): TicketLines {
  // A width that is not a positive number still gets one cell, so every line stays as narrow as it can.
  const width = Math.max(1, Math.floor(columns) - DETAIL_LINE_INDENT.length) || 1;
  const detailLines: string[] = [];
  const add = (indent: number, text: string) => {
    for (const line of wrap(text.toUpperCase(), width - indent))
      detailLines.push(' '.repeat(indent) + line);
  };
  const { pizza: pizzaName, topping: toppingName, heading } = namesOf(catalog);
  const headingOf = (pizza: PizzaRecipe) => heading(pizza).toUpperCase();
  /** Indian style, what comes off, what there is more of, what is added: a line each, or none. */
  const addChanges = (indent: number, part: PizzaPart) => {
    const line = (word: string, names: string[]) => {
      if (names.length > 0) add(indent, names.map((name) => `${word} ${name}`).join(', '));
    };
    if (part.indian) add(indent, 'INDIAN STYLE');
    line('NO', part.removed);
    line('EXTRA', part.extra ?? []);
    line('ADD', (part.added ?? []).map(toppingName));
  };
  const addPizza = (indent: number, pizza: PizzaRecipe) => {
    if (pizza.whole) addChanges(indent, pizza.whole);
    (pizza.halves ?? []).forEach((half, index) => {
      add(indent, `${index === 0 ? '1ST' : '2ND'}: ${pizzaName(half.pizzaId)}`);
      addChanges(indent + 2, half);
    });
    for (const note of [notesOf(pizza), spiceOf(pizza)]) if (note) add(indent, note);
  };

  if (recipe.kind === 'pizza') {
    addPizza(0, recipe);
    return { heading: headingOf(recipe), detailLines };
  }

  recipe.pizzas.forEach((pizza, index) => {
    add(0, `${index + 1}) ${headingOf(pizza)}`);
    addPizza(3, pizza);
  });
  for (const line of dealExtras(catalog, recipe)) add(0, line);
  const deal = catalog.deals.find((entry) => entry.id === recipe.dealId);
  return { heading: (deal?.name ?? recipe.dealId).toUpperCase(), detailLines };
}

/** One line of a recipe on a slip; `charge` names the topping add-on that pays for it. */
export interface SlipChange {
  readonly text: string;
  readonly indent: number;
  readonly charge?: 'whole' | 'half';
}

/**
 * A recipe as slip lines: each removed, extra and added topping on a line of its own, so each
 * charged one can carry its price. Indents are in cells, relative to the item heading.
 */
export function slipChanges(catalog: PizzaCatalog, recipe: OrderLineRecipe): SlipChange[] {
  const { pizza: pizzaName, topping, heading } = namesOf(catalog);
  const changes: SlipChange[] = [];
  const addPart = (indent: number, part: PizzaPart, charge: 'whole' | 'half') => {
    if (part.indian) changes.push({ indent, text: '+ INDIAN STYLE', charge });
    for (const name of part.removed) changes.push({ indent, text: `NO ${name}` });
    for (const name of part.extra ?? []) changes.push({ indent, text: `+ EXTRA ${name}`, charge });
    for (const id of part.added ?? []) changes.push({ indent, text: `+ ${topping(id)}`, charge });
  };
  const addPizza = (indent: number, pizza: PizzaRecipe) => {
    if (pizza.whole) addPart(indent, pizza.whole, 'whole');
    (pizza.halves ?? []).forEach((half, index) => {
      changes.push({
        indent,
        text: `${index === 0 ? '1ST' : '2ND'} HALF: ${pizzaName(half.pizzaId)}`,
      });
      addPart(indent + 2, half, 'half');
    });
    const notes = notesOf(pizza).toUpperCase();
    for (const text of [notes, spiceOf(pizza)]) if (text) changes.push({ indent, text });
  };
  if (recipe.kind === 'pizza') {
    addPizza(0, recipe);
    return changes;
  }
  recipe.pizzas.forEach((pizza, index) => {
    changes.push({ indent: 0, text: `${index + 1}) ${heading(pizza)}` });
    addPizza(3, pizza);
  });
  for (const text of dealExtras(catalog, recipe)) changes.push({ indent: 0, text });
  return changes;
}
